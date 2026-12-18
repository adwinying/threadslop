import type { FakeHost } from '~/testing/fakeHost'
import { Database } from 'bun:sqlite'
import { beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { restore } from '~/snapshot'
import {
  createFakeHost,
  createTestApp,
  testNow,
  waitForSync,
} from '~/testing/fakeHost'

const rows = (db: Database, table: string) =>
  db.query(`SELECT * FROM ${table} ORDER BY rowid`).all()

const createHive = (root: string) => {
  const host = createFakeHost(root, 'hive')
  host.addThread({
    id: 'thread-1',
    title: 'Fix login',
    updatedAt: '2026-11-01T00:00:00.000Z',
  })
  host.addMessage({
    id: 'item-1',
    threadId: 'thread-1',
    ordinal: 1,
    role: 'user',
    text: 'Why does the login redirect loop?',
    updatedAt: '2026-11-01T00:00:01.000Z',
  })
  return host
}

let hive: FakeHost
let testApp: ReturnType<typeof createTestApp>

beforeEach(() => {
  // mayonaca has no fixture, so its query script fails like an offline Host.
  testApp = createTestApp({ hosts: ['mayonaca', 'hive'] })
  hive = createHive(testApp.root)
})

const handle = (path: string) => testApp.handle(path)

const sync = () => testApp.sync()

describe('POST /sync with a failing Host', () => {
  test('syncs the other Hosts and /health shows the failure', async () => {
    await sync()

    const search = await handle('/search?q=redirect')
    expect(await search.json()).toEqual({
      hits: [expect.objectContaining({ host: 'hive', threadId: 'thread-1' })],
    })

    const health = await handle('/health')
    expect(health.status).toBe(200)
    expect(await health.json()).toEqual({
      syncing: false,
      hosts: [
        {
          host: 'mayonaca',
          environmentId: null,
          lastSuccessAt: null,
          lastError: expect.stringContaining('no such file'),
          lastErrorAt: testNow.toISOString(),
        },
        {
          host: 'hive',
          environmentId: hive.environmentId,
          lastSuccessAt: testNow.toISOString(),
          lastError: null,
          lastErrorAt: null,
        },
      ],
    })
  })

  test('clears the failure once the Host syncs', async () => {
    await sync()
    createFakeHost(testApp.root, 'mayonaca')

    await sync()

    const health = await handle('/health')
    expect(await health.json()).toEqual(
      expect.objectContaining({
        hosts: expect.arrayContaining([
          expect.objectContaining({
            host: 'mayonaca',
            lastSuccessAt: testNow.toISOString(),
            lastError: null,
            lastErrorAt: null,
          }),
        ]),
      }),
    )
  })
})

describe('two POST /sync calls during one Sync', () => {
  test('start it, then report it running, and run it once', async () => {
    const post = () => testApp.handle('/sync', { method: 'POST' })

    const first = await post()
    const second = await post()
    await waitForSync(testApp.handle)

    expect(first.status).toBe(202)
    expect(await first.json()).toEqual({ status: 'started' })
    expect(second.status).toBe(202)
    expect(await second.json()).toEqual({ status: 'running' })
    expect(
      testApp.queries.filter(({ operation }) => operation === 'signatures'),
    ).toEqual([
      { label: 'mayonaca', operation: 'signatures' },
      { label: 'hive', operation: 'signatures' },
    ])
  })
})

describe('/health during a Sync', () => {
  test('reports syncing until the Sync is done', async () => {
    await testApp.handle('/sync', { method: 'POST' })

    const during = await (await handle('/health')).json()
    await waitForSync(testApp.handle)
    const after = await (await handle('/health')).json()

    expect(during).toEqual(expect.objectContaining({ syncing: true }))
    expect(after).toEqual(expect.objectContaining({ syncing: false }))
  })
})

describe('POST /sync when the Sync itself fails', () => {
  test('logs the failure and ends the Sync', async () => {
    const error = spyOn(console, 'error').mockImplementation(() => undefined)
    testApp = createTestApp({
      clock: () => {
        throw new Error('clock broke')
      },
    })

    const response = await sync()

    expect(response.status).toBe(202)
    expect(error).toHaveBeenCalledWith('Sync failed:', new Error('clock broke'))
    error.mockRestore()
  })
})

describe('the Sync cron job', () => {
  test('runs every 5 minutes', () => {
    expect(testApp.app.store.cron.sync.getPattern()).toBe('*/5 * * * *')
  })

  test('joins a Sync already started by POST /sync', async () => {
    const [response] = await Promise.all([
      sync(),
      testApp.app.store.cron.sync.trigger(),
    ])

    expect(response.status).toBe(202)
    expect(
      testApp.queries.filter(({ operation }) => operation === 'signatures'),
    ).toHaveLength(2)
  })
})

describe('cron jobs in a test app', () => {
  test('never fire on their own', () => {
    const jobs = Object.values(testApp.app.store.cron)

    expect(jobs.map((job) => job.isRunning())).toEqual([false, false])
  })
})

describe('the Snapshot cron job', () => {
  test('runs daily at 05:45 Asia/Tokyo', () => {
    const { snapshot } = testApp.app.store.cron

    expect(snapshot.getPattern()).toBe('45 5 * * *')
    expect(snapshot.options.timezone).toBe('Asia/Tokyo')
  })

  test('writes a Snapshot to the data directory that restores the same rows and search', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'data-'))
    const database = new Database(':memory:', { strict: true })
    testApp = createTestApp({ database, dataDir })
    createHive(testApp.root).addMessage({
      id: 'item-2',
      threadId: 'thread-1',
      ordinal: 2,
      role: 'assistant',
      // JSON leaves U+2028 unescaped, and node:readline splits lines on it since Bun 1.4.
      text: 'Pasted from a PDF:\u2028the cookie is never set.',
      updatedAt: '2026-11-01T00:00:02.000Z',
    })
    await sync()

    await testApp.app.store.cron.snapshot.trigger()

    expect(readdirSync(dataDir)).toEqual(['threadslop.backup.jsonl'])
    const restoredFile = join(dataDir, 'restored.sqlite')
    await restore(join(dataDir, 'threadslop.backup.jsonl'), restoredFile)
    const restored = new Database(restoredFile, { readonly: true })
    for (const table of ['hosts', 'threads', 'signatures', 'items']) {
      expect(rows(restored, table)).toEqual(rows(database, table))
    }
    expect(rows(restored, 'items')).toHaveLength(2)
    expect(
      restored
        .query("SELECT rowid FROM items_fts WHERE items_fts MATCH 'redirect'")
        .all(),
    ).toHaveLength(1)
  })

  test('restore refuses to overwrite an archive', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'data-'))
    const existing = join(dataDir, 'threadslop.sqlite')
    writeFileSync(existing, 'keep me')

    // oxlint-disable-next-line typescript/await-thenable -- bun-types types `rejects` as sync, but it returns a Promise
    await expect(restore('unused.jsonl', existing)).rejects.toThrow(
      'already exists',
    )
    expect(readFileSync(existing, 'utf8')).toBe('keep me')
  })
})
