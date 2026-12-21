import type { Database } from 'bun:sqlite'
import type { ItemScope } from '~/itemScope'
import { chatgptChatUrl, chatgptLabel } from '~/chatgpt'
import { geminiChatUrl, geminiLabel } from '~/gemini'
import { inScopeSql, roleOf } from '~/itemScope'

type Key = { host: string; threadId: string }

/** Sources whose Threads open in a web app rather than T3 Code. */
const webChatUrls = new Map([
  [geminiLabel, geminiChatUrl],
  [chatgptLabel, chatgptChatUrl],
])

export const threadLink = ({
  host,
  environmentId,
  threadId,
}: Key & { environmentId: string | null }) =>
  webChatUrls.get(host)?.(threadId) ??
  `t3-thread://v2/${environmentId}/${threadId}`

export type ThreadListOptions = { since?: Date; host?: string; limit: number }

export const createThreadList = (db: Database) => {
  const query = db.query<
    {
      host: string
      environmentId: string | null
      threadId: string
      title: string
      project: string | null
      createdAt: string
      updatedAt: string
      archived: number
    },
    { since: string | null; host: string | null; limit: number }
  >(
    `SELECT t.host, h.environment_id AS environmentId, t.thread_id AS threadId,
            t.title, t.project_title AS project, t.created_at AS createdAt,
            t.updated_at AS updatedAt, t.archived_at IS NOT NULL AS archived
     FROM threads t
     JOIN hosts h ON h.label = t.host
     WHERE ($since IS NULL OR t.updated_at >= $since)
       AND ($host IS NULL OR t.host = $host)
     ORDER BY t.updated_at DESC
     LIMIT $limit`,
  )

  /** Archived Threads, most recently updated first. */
  return ({ since, host, limit }: ThreadListOptions) =>
    query
      .all({
        // Stored timestamps are UTC ISO with milliseconds, so they compare as text.
        since: since?.toISOString() ?? null,
        host: host ?? null,
        limit,
      })
      .map((row) => ({
        ...row,
        archived: row.archived === 1,
        link: threadLink(row),
      }))
}

export const createThreadReader = (db: Database) => {
  const threadQuery = db.query<
    {
      host: string
      id: string
      title: string
      projectTitle: string | null
      workspaceRoot: string | null
      createdAt: string
      updatedAt: string
      archivedAt: string | null
    },
    Key
  >(
    `SELECT host, thread_id AS id, title, project_title AS projectTitle,
            workspace_root AS workspaceRoot, created_at AS createdAt,
            updated_at AS updatedAt, archived_at AS archivedAt
     FROM threads WHERE host = $host AND thread_id = $threadId`,
  )
  const itemsQuery = db.query<
    {
      id: string
      type: string
      status: string
      ordinal: number
      createdAt: string
      completedAt: string | null
      updatedAt: string
      text: string
      payload: string
    },
    Key & { all: boolean }
  >(
    `SELECT item_id AS id, type, status, ordinal, created_at AS createdAt,
            completed_at AS completedAt, updated_at AS updatedAt,
            search_text AS text, payload
     FROM items i
     WHERE host = $host AND thread_id = $threadId AND ${inScopeSql}
     ORDER BY ordinal`,
  )

  /** The archived Thread and its Items in ordinal order, if it exists. */
  return (host: string, threadId: string, scope: ItemScope) => {
    const thread = threadQuery.get({ host, threadId })
    return (
      thread && {
        thread: { ...thread, archived: thread.archivedAt !== null },
        items: itemsQuery
          .all({ host, threadId, all: scope === 'all' })
          .map((item) => ({ ...item, role: roleOf(item.type) })),
      }
    )
  }
}
