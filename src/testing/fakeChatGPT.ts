import type { Fetch } from '~/web'
import { saveChatGPTSession, sessionCookie } from '~/chatgpt'

const token = 'fake-session-token'
const accessToken = 'fake-access-token'

export type NodeFixture = {
  /** The node's ID, which its message shares. */
  id: string
  /** Defaults to the node listed before it, or the root for the first. */
  parent?: string
  role: 'user' | 'assistant' | 'system' | 'tool'
  /** The author's name, e.g. the tool a tool message comes from. */
  name?: string
  /** The message's text, as its one part. */
  text?: string
  /** Replaces the text content, e.g. with thoughts or an image. */
  content?: Record<string, unknown>
  /** Who the message is for: `all`, or the tool an assistant calls. */
  recipient?: string
  metadata?: Record<string, unknown>
  /** ISO time the message was written. */
  at: string
}

export type ChatFixture = {
  id: string
  title: string
  /** ISO time the chat started; defaults to `updatedAt`. */
  createdAt?: string
  /** ISO time of the chat's last update, as the list reports it. */
  updatedAt: string
  archived?: boolean
  /** The custom GPT the chat is with. */
  gizmoId?: string
  /** The chat's messages; each follows the one before unless it names a parent. */
  nodes?: NodeFixture[]
  /** The node the ChatGPT UI shows last; defaults to the last node. */
  currentNode?: string
}

export type DotMessageFixture = {
  /** Tells the message apart within its room. */
  id: string
  from: 'adwin' | 'dot'
  text: string | null
  /** ISO time the message was sent. */
  at: string
  /** ISO time of its last edit; defaults to `at`. */
  updatedAt?: string
  /** ISO time it was deleted. */
  deletedAt?: string
}

export type DotFixture = {
  id: string
  roomId: string
  /** ISO time the Dot was set up. */
  createdAt: string
  /** The room's messages, oldest first. */
  messages: DotMessageFixture[]
}

/** The most messages chatgpt.com sends a page of; a larger limit is a 422. */
const dotPageLimit = 32

const dotMessage =
  (roomId: string) =>
  ({ id, from, text, at, updatedAt, deletedAt }: DotMessageFixture) => ({
    id: `${roomId}~${roomId}~CalpicoMessage~Sentinel_${id}`,
    role: 'user',
    account_user_id:
      from === 'dot' ? 'calpico-member-fake' : 'user-fake__account-fake',
    content: { text, attachments: [] },
    created_at: at,
    updated_at: updatedAt ?? at,
    deleted_at: deletedAt ?? null,
    reactions: {},
    reply_to: null,
    preview: text,
  })

export type ListRequest = {
  offset: number
  limit: number
  order: string | null
  archived: boolean
}

const listedChat = ({
  id,
  title,
  createdAt,
  updatedAt,
  archived,
  gizmoId,
}: ChatFixture) => ({
  id,
  title,
  create_time: createdAt ?? updatedAt,
  update_time: updatedAt,
  mapping: null,
  current_node: null,
  conversation_template_id: null,
  gizmo_id: gizmoId ?? null,
  is_archived: archived ?? false,
  workspace_id: null,
})

/** Epoch seconds, as a conversation gives its times. */
const toEpoch = (iso: string) => Date.parse(iso) / 1000

const rootId = 'client-created-root'

const toMessage = ({
  id,
  role,
  name,
  text,
  content,
  recipient,
  metadata,
  at,
}: NodeFixture) => ({
  id,
  author: { role, name: name ?? null, metadata: {} },
  create_time: toEpoch(at),
  update_time: null,
  content: content ?? { content_type: 'text', parts: [text ?? ''] },
  status: 'finished_successfully',
  end_turn: role === 'assistant' ? true : null,
  weight: 1,
  metadata: metadata ?? {},
  recipient: recipient ?? 'all',
  channel: null,
})

/** A conversation as chatgpt.com sends it: a tree of nodes under a root. */
const conversation = (chat: ChatFixture) => {
  const nodes = chat.nodes ?? []
  const parentOf = (node: NodeFixture, index: number) =>
    node.parent ?? nodes[index - 1]?.id ?? rootId
  const childrenOf = (id: string) =>
    nodes
      .filter((node, index) => parentOf(node, index) === id)
      .map((node) => node.id)
  return {
    title: chat.title,
    create_time: toEpoch(chat.createdAt ?? chat.updatedAt),
    update_time: toEpoch(chat.updatedAt),
    mapping: Object.fromEntries([
      [
        rootId,
        {
          id: rootId,
          message: null,
          parent: null,
          children: childrenOf(rootId),
        },
      ],
      ...nodes.map((node, index) => [
        node.id,
        {
          id: node.id,
          message: toMessage(node),
          parent: parentOf(node, index),
          children: childrenOf(node.id),
        },
      ]),
    ]),
    moderation_results: [],
    current_node: chat.currentNode ?? nodes.at(-1)?.id ?? rootId,
    conversation_id: chat.id,
    gizmo_id: chat.gizmoId ?? null,
    is_archived: chat.archived ?? false,
    default_model_slug: 'gpt-5',
  }
}

/**
 * A `fetch` that answers like chatgpt.com, from fixtures. Any other request
 * fails, so tests never reach chatgpt.com.
 */
export const createFakeChatGPT = () => {
  // The cookies chatgpt.com accepts: the latest it set for each name, or
  // undefined for one it cleared, which signs the session out if sent back.
  const accepted = new Map<string, string | undefined>([[sessionCookie, token]])
  const chats = new Map<string, ChatFixture>()
  const dots = new Map<string, DotFixture>()
  let dotPageRequests: string[] = []
  let listRequests: ListRequest[] = []
  let reads: string[] = []
  const failedReads = new Map<string, number>()
  let unsent: [name: string, value: string | undefined][] = []
  let signedIn = true
  let challenged: { path: string; header: boolean } | undefined
  let sessionStatus: number | undefined

  const hasSessionCookies = (header: string) => {
    const sent = header.split('; ')
    return [...accepted].every(([name, value]) =>
      value === undefined
        ? !sent.some((pair) => pair.startsWith(`${name}=`))
        : sent.includes(`${name}=${value}`),
    )
  }

  /** A response that sets or clears the cookies not yet sent. */
  const respond = (body: BodyInit | null, init: ResponseInit = {}) => {
    const headers = new Headers(init.headers)
    for (const [name, value] of unsent) {
      accepted.set(name, value)
      headers.append(
        'Set-Cookie',
        value === undefined
          ? `${name}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax`
          : `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax`,
      )
    }
    unsent = []
    return new Response(body, { ...init, headers })
  }

  const respondJson = (body: unknown) =>
    respond(JSON.stringify(body), {
      headers: { 'Content-Type': 'application/json' },
    })

  const fetch: Fetch = async (url, init) => {
    const { origin, pathname, searchParams } = new URL(url)
    if (origin !== 'https://chatgpt.com') {
      throw new Error(`fake ChatGPT has no route for ${url}`)
    }
    if (challenged !== undefined && pathname.startsWith(challenged.path)) {
      // What Cloudflare sends a client it won't let through.
      return respond(
        '<!DOCTYPE html><title>Just a moment...</title><script src="/cdn-cgi/challenge-platform/h/g/orchestrate/chl_page/v1"></script>',
        {
          status: 403,
          headers: {
            'Content-Type': 'text/html',
            ...(challenged.header && { 'cf-mitigated': 'challenge' }),
          },
        },
      )
    }
    const cookieHeader = new Headers(init.headers).get('Cookie') ?? ''
    const authorized = signedIn && hasSessionCookies(cookieHeader)

    if (pathname === '/api/auth/session') {
      if (sessionStatus !== undefined) {
        return respond(null, { status: sessionStatus })
      }
      // next-auth answers a signed-out session with an empty object.
      return respondJson(
        authorized
          ? {
              user: { id: 'user-fake', name: 'Adwin' },
              expires: '2027-02-14T00:00:00.000Z',
              accessToken,
            }
          : {},
      )
    }

    const bearer = new Headers(init.headers).get('Authorization')
    const authorizedApi = authorized && bearer === `Bearer ${accessToken}`

    const readId = pathname.match(/^\/backend-api\/conversation\/([^/]+)$/)?.[1]
    if (readId !== undefined) {
      if (!authorizedApi) return respond(null, { status: 401 })
      reads.push(readId)
      const status = failedReads.get(readId)
      if (status !== undefined) {
        failedReads.delete(readId)
        return respond(null, { status })
      }
      const chat = chats.get(readId)
      return chat === undefined
        ? respond(null, { status: 404 })
        : respondJson(conversation(chat))
    }

    if (pathname === '/backend-api/conversations') {
      if (!authorizedApi) return respond(null, { status: 401 })
      const offset = Number(searchParams.get('offset'))
      const limit = Number(searchParams.get('limit'))
      const archived = searchParams.get('is_archived') === 'true'
      listRequests.push({
        offset,
        limit,
        order: searchParams.get('order'),
        archived,
      })
      const listed = [...chats.values()]
        .filter((chat) => (chat.archived ?? false) === archived)
        .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      return respondJson({
        items: listed.slice(offset, offset + limit).map(listedChat),
        total: listed.length,
        limit,
        offset,
        has_missing_conversations: false,
      })
    }

    if (pathname === '/backend-api/tbo') {
      if (!authorizedApi) return respond(null, { status: 401 })
      return respondJson({
        items: [...dots.values()].map(({ id, roomId, createdAt }) => ({
          id,
          messaging_room_id: roomId,
          aeon_kind: 'orbit',
          status: 'active',
          created_at: createdAt,
          updated_at: createdAt,
        })),
        cursor: null,
      })
    }

    const roomId = pathname.match(
      /^\/backend-api\/messaging\/rooms\/([^/]+)\/messages$/,
    )?.[1]
    if (roomId !== undefined) {
      if (!authorizedApi) return respond(null, { status: 401 })
      const limit = Number(searchParams.get('limit'))
      if (limit > dotPageLimit) return respond(null, { status: 422 })
      const before = searchParams.get('before')
      dotPageRequests.push(roomId)
      const dot = [...dots.values()].find((d) => d.roomId === roomId)
      if (dot === undefined) return respond(null, { status: 404 })
      const messages = dot.messages.map(dotMessage(roomId))
      const end =
        before === null
          ? messages.length
          : messages.findIndex(({ id }) => id === before)
      // Newest first across pages, oldest first within one.
      return respondJson({
        items: messages.slice(Math.max(0, end - limit), Math.max(0, end)),
        prev_cursor: null,
        next_cursor: null,
      })
    }

    throw new Error(`fake ChatGPT has no route for ${url}`)
  }

  return {
    fetch,
    /** Every conversations list request since the last clear, in order. */
    listRequests: () => [...listRequests],
    /** The ID of every chat read since the last clear, in order. */
    reads: () => [...reads],
    /** Forgets the requests so far, so a test sees only the next Sync's. */
    /** The room of every Dot message page requested since the last clear. */
    dotPageRequests: () => [...dotPageRequests],
    clearRequests: () => {
      listRequests = []
      reads = []
      dotPageRequests = []
    },
    /** Adds a chat, or replaces the one with the same ID. */
    putChat: (chat: ChatFixture) => {
      chats.set(chat.id, chat)
    },
    /** Adds a Dot, or replaces the one with the same ID. */
    putDot: (dot: DotFixture) => {
      dots.set(dot.id, dot)
    },
    /** Stores a session for this fake in the data directory, as install-chatgpt does. */
    storeSession: (dataDir: string) => {
      saveChatGPTSession(dataDir, { cookies: { [sessionCookie]: token } })
    },
    /** Sets a cookie with the next response and accepts only it from then on. */
    issueCookie: (name: string, value: string) => {
      unsent.push([name, value])
    },
    /** Clears a cookie with the next response, and signs out any request still sending it. */
    clearCookie: (name: string) => {
      unsent.push([name, undefined])
    },
    /** Removes a chat, as when Adwin deletes it. */
    removeChat: (id: string) => {
      chats.delete(id)
    },
    /** Answers the next read of the chat with `status`. */
    failRead: (id: string, status: number) => {
      failedReads.set(id, status)
    },
    /** Ends the session, as ChatGPT does when it signs the token out. */
    signOut: () => {
      signedIn = false
    },
    /** Answers the session exchange with `status`, as when ChatGPT is down. */
    failSession: (status: number) => {
      sessionStatus = status
    },
    /**
     * Answers requests under `path` with a Cloudflare challenge page, marked
     * by its `cf-mitigated` header unless `header` is false.
     */
    challenge: (path = '/', { header = true } = {}) => {
      challenged = { path, header }
    },
  }
}

export type FakeChatGPT = ReturnType<typeof createFakeChatGPT>
