import { renameSync, rmSync, writeFileSync } from 'node:fs'
import { z } from 'zod'

// Reaching a web app as Adwin, the way Gemini and ChatGPT are Synced: requests
// carrying his session cookies, the session store that keeps them, and parsing
// what the web app answers.

/** The subset of `fetch` the web apps need; tests inject fakes. */
export type Fetch = (url: string, init: RequestInit) => Promise<Response>

/** A chat as a web app lists it. */
export type ListedChat = { threadId: string; title: string; updatedAt: Date }

/** Runs a parser, naming what didn't parse when a web app's format changed. */
export const parseOrThrow = <T>(what: string, parse: () => T) => {
  try {
    return parse()
  } catch (cause) {
    if (!(cause instanceof Error)) throw cause
    const detail =
      cause instanceof z.ZodError ? z.prettifyError(cause) : cause.message
    throw new Error(`${what} didn't parse: ${detail}`, { cause })
  }
}

/** Writes a session store atomically, readable by its owner only. */
export const saveSessionStore = (file: string, session: object) => {
  const temporary = `${file}.tmp`
  // A file left by an interrupted save would keep its mode.
  rmSync(temporary, { force: true })
  writeFileSync(temporary, JSON.stringify(session), { mode: 0o600 })
  renameSync(temporary, file)
}

type RequestOptions = Omit<RequestInit, 'headers'> & {
  headers?: Record<string, string>
}

/**
 * Sends requests with the jar's cookies, `pace` milliseconds apart, updating
 * the jar with the cookies the web app sets or clears and calling
 * `onSetCookies` when it did.
 */
export const createRequest = ({
  jar,
  fetch,
  userAgent,
  onSetCookies = () => undefined,
  pace = 0,
}: {
  jar: Map<string, string>
  fetch: Fetch
  /** The browser the session came from, so the web app sees one device. */
  userAgent: string
  onSetCookies?: () => void
  pace?: number
}) => {
  let sentAny = false
  return async (url: string, init: RequestOptions = {}) => {
    if (sentAny) await Bun.sleep(pace)
    sentAny = true
    const response = await fetch(url, {
      ...init,
      // A signed-out redirect is judged by the caller, not followed.
      redirect: 'manual',
      headers: {
        'User-Agent': userAgent,
        Cookie: [...jar].map(([name, value]) => `${name}=${value}`).join('; '),
        ...init.headers,
      },
    })
    const setCookies = response.headers.getSetCookie()
    for (const header of setCookies) {
      const cookie = Bun.Cookie.parse(header)
      // Sending back a cookie the web app cleared can sign the session out.
      // Max-Age overrides Expires.
      const cleared =
        cookie.value === '' ||
        (cookie.maxAge === undefined ? cookie.isExpired() : cookie.maxAge <= 0)
      if (cleared) jar.delete(cookie.name)
      else jar.set(cookie.name, cookie.value)
    }
    if (setCookies.length > 0) onSetCookies()
    return response
  }
}
