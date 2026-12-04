/** Environment, HTTP deadlines and errors shared by the web tools. */

/** Matches the manifest version; also every tool's User-Agent suffix. */
export const VERSION = '0.4.0'

export const DEFAULT_TIMEOUT_MS = 15_000
/** The host aborts its own fetch at 30 s; asking for more cannot succeed. */
const MAX_TIMEOUT_MS = 30_000
const MIN_TIMEOUT_MS = 250

/** `true` for an address that reaches this machine (127/8, ::1, localhost). */
export function isLoopbackHostname(hostname) {
  const host = String(hostname ?? '').trim().toLowerCase().replace(/^\[/, '').replace(/\]$/, '')
  if (host === 'localhost' || host === '::1' || host === '0:0:0:0:0:0:0:1') return true
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
}

/** The network deadline in milliseconds; out-of-range values fall back. */
export function timeoutMs() {
  return readTimeout(process.env['Z1_WEB_TIMEOUT_MS'], DEFAULT_TIMEOUT_MS)
}

/** Parse a timeout, clamped to what the host can actually honour. */
export function readTimeout(raw, fallback) {
  if (raw === undefined || String(raw).trim() === '') return fallback
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0) return fallback
  return Math.min(Math.max(Math.trunc(value), MIN_TIMEOUT_MS), MAX_TIMEOUT_MS)
}

/**
 * Remove `user:pass@` from a URL for display. Returns the input unchanged when
 * it does not parse, so a broken value is still visible in an error message.
 */
export function redactUrl(url) {
  if (typeof url !== 'string') return String(url)
  try {
    const parsed = new URL(url)
    if (parsed.username === '' && parsed.password === '') return url
    parsed.username = ''
    parsed.password = ''
    return parsed.toString()
  } catch {
    return url.replace(/\/\/[^/@\s]*@/, '//')
  }
}

/** A failure with a machine-readable kind and, where relevant, a status. */
export class WebError extends Error {
  /**
   * @param {'unreachable'|'timeout'|'denied'|'http'|'invalid'} kind
   * @param {string} message
   * @param {{ status?: number, body?: string, cause?: unknown }} [extra]
   */
  constructor(kind, message, extra = {}) {
    super(message)
    this.name = 'WebError'
    this.kind = kind
    if (extra.status !== undefined) this.status = extra.status
    if (extra.body !== undefined) this.body = extra.body
    if (extra.cause !== undefined) this.cause = extra.cause
  }
}

const UNREACHABLE_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ECONNABORTED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EADDRNOTAVAIL',
  'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
])

function codeOf(error) {
  if (error === null || typeof error !== 'object') return undefined
  const code = error.code
  if (typeof code === 'string') return code
  return codeOf(error.cause)
}

/** True for the shapes a dead server or a bad hostname produces. */
function looksUnreachable(error) {
  if (codeOf(error) !== undefined && UNREACHABLE_CODES.has(codeOf(error))) return true
  const message = error instanceof Error ? error.message : String(error)
  if (/fetch failed|network|socket hang up|connect ECONN|getaddrinfo/i.test(message)) return true
  return error !== null && typeof error === 'object' && error.cause !== undefined && looksUnreachable(error.cause)
}

/** Classify anything `ctx.net.request` (or the deadline) can throw. */
export function toWebError(error) {
  if (error instanceof WebError) return error
  const name = error instanceof Error ? error.name : ''
  const message = error instanceof Error ? error.message : String(error)

  if (name === 'AbortError' || name === 'TimeoutError') {
    return new WebError('timeout', 'the request was aborted by the host deadline', { cause: error })
  }
  if (/net\.request denied|not granted|not in the allowlist/i.test(message)) {
    return new WebError('denied', message, { cause: error })
  }
  if (looksUnreachable(error)) {
    return new WebError('unreachable', message, { cause: error })
  }
  return new WebError('invalid', message, { cause: error })
}

/**
 * GET a URL through the host broker and return the decoded body.
 *
 * The deadline races the broker call because `ctx.net.request` takes no
 * `signal`: the host's own 30 s abort still applies to the socket, and this
 * only decides when *we* stop waiting.
 *
 * @param {{ net: { request: (req: object) => Promise<object> } }} ctx
 * @param {string} url
 * @param {{ headers?: Record<string, string>, timeout?: number }} [options]
 * @returns {Promise<{ status: number, headers: Record<string, string>, body: string, truncated: boolean, ms: number, url: string }>}
 */
export async function requestText(ctx, url, options = {}) {
  if (ctx === null || typeof ctx !== 'object' || ctx.net === undefined || typeof ctx.net.request !== 'function') {
    throw new WebError('invalid', 'ctx.net.request is not available in this worker')
  }
  const timeout = options.timeout ?? timeoutMs()
  const started = Date.now()
  let timer

  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new WebError('timeout', `no answer within ${timeout} ms`))
    }, timeout)
  })

  try {
    const response = await Promise.race([
      ctx.net.request({
        url,
        method: 'GET',
        headers: options.headers ?? {},
      }),
      deadline,
    ])
    if (response === null || typeof response !== 'object') {
      throw new WebError('invalid', 'ctx.net.request returned no response object')
    }
    const status = typeof response.status === 'number' ? response.status : 0
    const body = typeof response.body === 'string' ? response.body : ''
    return {
      status,
      headers: response.headers ?? {},
      body,
      truncated: response.truncated === true,
      ms: Date.now() - started,
      // The host follows redirects itself, so the URL it actually landed on is
      // the only correct base for relative links and the honest one to show.
      // Older SDKs do not send it, and the requested URL is the fallback.
      url: typeof response.url === 'string' && response.url !== '' ? response.url : url,
    }
  } catch (error) {
    throw toWebError(error)
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Look up a response header case-insensitively; the host preserves the wire
 * casing, which is not guaranteed to be lower-case.
 */
export function header(headers, name) {
  const wanted = name.toLowerCase()
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (key.toLowerCase() === wanted) return String(value)
  }
  return undefined
}

/**
 * A header as an integer, or `undefined` when absent or not a number. Quota
 * headers are the reason: they arrive as strings and a proxy may omit them.
 */
export function headerInt(headers, name) {
  const raw = header(headers, name)
  if (raw === undefined || raw.trim() === '') return undefined
  const value = Number(raw)
  return Number.isFinite(value) ? Math.trunc(value) : undefined
}

/**
 * GET a URL and try to parse it as JSON, without deciding what a non-2xx
 * answer means. Public APIs disagree (`400` = unknown site for Stack
 * Exchange, `422` = bad query for GitHub), so the status, headers and raw body
 * come back untouched and the caller classifies them.
 *
 * @returns {Promise<{ status: number, headers: Record<string, string>, body: string, data: unknown, json: boolean, truncated: boolean, ms: number }>}
 */
export async function requestJson(ctx, url, options = {}) {
  const response = await requestText(ctx, url, options)
  let data
  let json = false
  try {
    data = JSON.parse(response.body)
    json = true
  } catch {
    data = undefined
  }
  return { ...response, data, json }
}

/** The first line of a JSON error body, clipped, for an actionable message. */
export function bodyMessage(body, max = 200) {
  if (typeof body !== 'string' || body.trim() === '') return ''
  try {
    const parsed = JSON.parse(body)
    if (parsed !== null && typeof parsed === 'object') {
      const message = parsed['message'] ?? parsed['error_message']
      if (typeof message === 'string' && message.trim() !== '') {
        return message.replace(/\s+/g, ' ').trim().slice(0, max)
      }
    }
  } catch {
    // Not JSON: fall through to the raw excerpt.
  }
  return body.replace(/\s+/g, ' ').trim().slice(0, max)
}

