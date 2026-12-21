import { beforeAll, describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { createFakeHost, createTestApp } from '~/testing/fakeHost'

const testApp = createTestApp({ hosts: ['hive', 'crefil'] })

beforeAll(async () => {
  const hive = createFakeHost(testApp.root, 'hive')
  const crefil = createFakeHost(testApp.root, 'crefil')
  hive.addThread({
    id: 'old',
    title: 'Fix login',
    updatedAt: '2026-11-01T00:00:00.000Z',
  })
  crefil.addThread({
    id: 'thread:delegated-task:abc',
    title: '認証の調査',
    updatedAt: '2026-11-02T00:00:00.000Z',
  })
  hive.addThread({
    id: 'new',
    title: 'Deploy nas',
    updatedAt: '2026-11-03T00:00:00.000Z',
  })
  await testApp.sync()
})

const list = async (query: Record<string, string> = {}) => {
  const response = await testApp.handle(
    `/threads?${new URLSearchParams(query)}`,
  )
  expect(response.status).toBe(200)
  const { threads } = z
    .object({ threads: z.array(z.object({ threadId: z.string() })) })
    .parse(await response.json())
  return threads.map(({ threadId }) => threadId)
}

describe('GET /threads', () => {
  test('lists Threads from every Host, most recently updated first', async () => {
    const response = await testApp.handle('/threads')
    expect(await response.json()).toEqual({
      threads: [
        expect.objectContaining({
          host: 'hive',
          threadId: 'new',
          title: 'Deploy nas',
          updatedAt: '2026-11-03T00:00:00.000Z',
          archived: false,
          link: expect.stringMatching(/^t3-thread:\/\/v2\/.+\/new$/),
        }),
        expect.objectContaining({ threadId: 'thread:delegated-task:abc' }),
        expect.objectContaining({ threadId: 'old' }),
      ],
    })
  })

  test('narrows by update time, Host and count', async () => {
    for (const since of ['2026-11-02', '2026-11-02T09:00:00+09:00']) {
      expect(await list({ since })).toEqual([
        'new',
        'thread:delegated-task:abc',
      ])
    }
    expect(await list({ host: 'hive' })).toEqual(['new', 'old'])
    expect(await list({ limit: '1' })).toEqual(['new'])
  })

  test('rejects a limit over 1000', async () => {
    const response = await testApp.handle('/threads?limit=1001')
    expect(response.status).toBe(422)
  })
})
