/**
 * SSRF-guarded HTTP fetcher for user-configured Uptime & ICS Calendar URLs.
 * Blocks cloud metadata / link-local ranges and enforces strict timeout & body limits.
 */
const BLOCKED_HOSTS = [
  /^169\.254\./,
  /^metadata\.google\.internal$/i,
  /^0\.0\.0\.0$/,
  /^::1$/,
  /^fe80:/i,
  /^fc00:/i,
  /^fd[0-9a-f]{2}:/i,
]

export interface SafeFetchOptions {
  method?: string
  headers?: Record<string, string>
  body?: string
  timeoutMs?: number
  maxBytes?: number
  allowLocalhost?: boolean
}

export function assertSafeUrl(rawUrl: string, allowLocalhost = false): URL {
  const parsed = new URL(rawUrl)
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')
    throw new Error(`Unsupported URL protocol: ${parsed.protocol}`)

  const host = parsed.hostname.toLowerCase()
  if (!allowLocalhost && (host === 'localhost' || host === '127.0.0.1' || host.endsWith('.local')))
    throw new Error(`Blocked local host: ${host}`)

  for (const pattern of BLOCKED_HOSTS) {
    if (pattern.test(host))
      throw new Error(`Blocked private/metadata host: ${host}`)
  }
  return parsed
}

export async function safeFetchText(rawUrl: string, options: SafeFetchOptions = {}): Promise<{ status: number; ok: boolean; durationMs: number; body: string }> {
  const url = assertSafeUrl(rawUrl, options.allowLocalhost ?? false)
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 8000)
  const maxBytes = options.maxBytes ?? 2 * 1024 * 1024
  const start = performance.now()

  try {
    const res = await fetch(url.toString(), {
      method: options.method ?? 'GET',
      headers: options.headers,
      body: options.body,
      signal: controller.signal,
      redirect: 'follow',
    })
    const buf = new Uint8Array(await res.arrayBuffer())
    if (buf.byteLength > maxBytes)
      throw new Error(`Response exceeded ${maxBytes} bytes limit`)
    return {
      status: res.status,
      ok: res.ok,
      durationMs: Math.round(performance.now() - start),
      body: new TextDecoder().decode(buf),
    }
  }
  finally {
    clearTimeout(timeout)
  }
}
