import { readCsrfToken, withCsrfHeader } from '@stacksjs/browser/composables/csrf'

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

async function ensureCsrfCookie(): Promise<void> {
  if (readCsrfToken()) return
  try {
    await fetch('/api/health', {
      method: 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
    })
  }
  catch {}
}

function normalizeHeaders(input?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {}
  if (!input) return out
  if (input instanceof Headers) {
    input.forEach((value, key) => { out[key] = value })
    return out
  }
  if (Array.isArray(input)) {
    for (const [key, value] of input) out[key] = value
    return out
  }
  return { ...input }
}

/**
 * Browser-safe same-origin API helper that attaches Stacks' `X-CSRF-Token`
 * double-submit header on mutating requests and recovers once if the cookie rotates.
 */
export async function dashboardApiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const method = (init.method ?? 'GET').toUpperCase()
  const isSafe = SAFE_METHODS.has(method)

  if (!isSafe) await ensureCsrfCookie()

  const baseHeaders = normalizeHeaders(init.headers)
  const headers = isSafe ? baseHeaders : withCsrfHeader(baseHeaders)

  let res = await fetch(path, {
    ...init,
    method,
    headers,
    credentials: 'same-origin',
    cache: 'no-store',
  })

  if (!isSafe && (res.status === 403 || res.status === 419)) {
    try {
      await fetch('/api/health', { method: 'GET', credentials: 'same-origin', cache: 'no-store' })
      res = await fetch(path, {
        ...init,
        method,
        headers: withCsrfHeader(baseHeaders),
        credentials: 'same-origin',
        cache: 'no-store',
      })
    }
    catch {}
  }

  return res
}
