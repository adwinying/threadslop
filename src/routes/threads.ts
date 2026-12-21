import type { createThreadList, createThreadReader } from '~/threads'
import { Elysia, t } from 'elysia'
import { itemScopeSchema } from '~/itemScope'

export const threadRoutes = (
  listThreads: ReturnType<typeof createThreadList>,
  readThread: ReturnType<typeof createThreadReader>,
) =>
  new Elysia()
    .get('/threads', ({ query }) => ({ threads: listThreads(query) }), {
      query: t.Object({
        since: t.Optional(t.Date()),
        host: t.Optional(t.String()),
        limit: t.Integer({ minimum: 1, maximum: 1000, default: 100 }),
      }),
    })
    .get(
      '/threads/:host/:threadId',
      ({ params: { host, threadId }, query: { items }, status }) =>
        readThread(host, threadId, items) ?? status(404, 'Thread not found'),
      { query: t.Object({ items: itemScopeSchema }) },
    )
