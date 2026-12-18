import { Database } from 'bun:sqlite'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  writeFileSync,
} from 'node:fs'
import { link, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { migrate } from '~/archive'

const snapshotFileName = 'threadslop.backup.jsonl'

// Every table but the search index, which restore rebuilds from `items`.
// Parents come before the rows that reference them.
const tables = ['hosts', 'threads', 'signatures', 'items']

// Columns are only TEXT and INTEGER.
type SnapshotLine = {
  table: string
  row: Record<string, string | number | null>
}

/**
 * Writes a consistent copy of the archive to `threadslop.backup.jsonl` in the
 * data directory, for kopia to back up.
 *
 * Plain text in rowid order, so a day's new rows mostly append to the file
 * and kopia stores little more than them. `VACUUM INTO` moved pages and the
 * pointers inside them, so kopia stored the whole copy anew every night.
 */
export const snapshot = async (db: Database, dataDir: string) => {
  const snapshotFile = join(dataDir, snapshotFileName)
  const tempFile = `${snapshotFile}.tmp`
  const fd = openSync(tempFile, 'w')
  try {
    db.transaction(() => {
      for (const table of tables) {
        const rows = db.query(`SELECT * FROM ${table} ORDER BY rowid`)
        for (const row of rows.iterate()) {
          // Unlike writeSync, writes the whole row or throws, e.g. on a full disk.
          writeFileSync(fd, `${JSON.stringify({ table, row })}\n`)
        }
      }
    })()
  } finally {
    closeSync(fd)
  }
  // Same directory, so the rename is atomic and kopia never sees a partial file.
  await rename(tempFile, snapshotFile)
}

// Splits on `\n` alone: node:readline since Bun 1.4 also splits on U+2028 and
// U+2029, which JSON.stringify leaves unescaped inside strings.
async function* readLines(file: string) {
  let rest = ''
  const chunks = Bun.file(file).stream().pipeThrough(new TextDecoderStream())
  for await (const chunk of chunks) {
    const lines = (rest + chunk).split('\n')
    rest = lines.pop() ?? ''
    yield* lines
  }
  if (rest) {
    yield rest
  }
}

/** Rebuilds an archive at `archiveFile` from a Snapshot. Never overwrites one. */
export const restore = async (snapshotFile: string, archiveFile: string) => {
  if (existsSync(archiveFile)) {
    throw new Error(`${archiveFile} already exists`)
  }
  // Built aside, so a failed restore leaves no half-filled archive.
  const tempFile = `${archiveFile}.tmp`
  mkdirSync(dirname(archiveFile), { recursive: true })
  await rm(tempFile, { force: true })
  const db = new Database(tempFile, { create: true, strict: true })
  migrate(db)

  const inserts = new Map(
    tables.map((table) => {
      const columns = db
        .query<{ name: string }, [string]>(
          'SELECT name FROM pragma_table_info(?)',
        )
        .all(table)
        .map(({ name }) => name)
      const insert = db.query(
        `INSERT INTO ${table} (${columns.join(', ')})
         VALUES (${columns.map((column) => `$${column}`).join(', ')})`,
      )
      return [table, insert]
    }),
  )

  db.run('BEGIN')
  for await (const line of readLines(snapshotFile)) {
    const { table, row }: SnapshotLine = JSON.parse(line)
    const insert = inserts.get(table)
    if (!insert) {
      throw new Error(`Unknown table in Snapshot: ${table}`)
    }
    insert.run(row)
  }
  db.run('COMMIT')
  db.close()
  // Unlike rename, link fails if an archive appeared while restoring.
  await link(tempFile, archiveFile)
  await rm(tempFile)
}
