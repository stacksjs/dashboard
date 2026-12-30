const SERVER_URL_KEY = 'dashboard.serverUrl'
const API_TOKEN_KEY = 'dashboard.apiToken'
const TV_BOARD_SLUG_KEY = 'dashboard.tvBoardSlug'

let cachedServerUrl = ''
let cachedApiToken = ''
let cachedTvBoardSlug = ''

interface CraftStorageApi {
  get?: (key: string) => Promise<unknown> | unknown
  set?: (key: string, value: string) => Promise<unknown> | unknown
  remove?: (key: string) => Promise<unknown> | unknown
}

function getCraft(): { storage?: CraftStorageApi; secureStorage?: CraftStorageApi } | null {
  const c = (globalThis as any).craft
  return c && typeof c === 'object' ? c : null
}

function normalizeStoredString(val: unknown): string {
  if (typeof val === 'string') return val.trim()
  if (val && typeof val === 'object' && 'value' in (val as Record<string, unknown>)) {
    const inner = (val as Record<string, unknown>).value
    return typeof inner === 'string' ? inner.trim() : ''
  }
  return ''
}

export function normalizeNativeServerUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (!trimmed) return ''
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  }
  catch {
    throw new Error('Server URL must be a valid http:// or https:// address (for example https://dash.stacksjs.com).')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Server URL must start with http:// or https://.')
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/, '')
}

export function getNativeServerUrl(): string {
  return cachedServerUrl
}

export function hasNativeApiToken(): boolean {
  return cachedApiToken.length > 0
}

export function getPairedTvBoardSlug(): string {
  return cachedTvBoardSlug
}

export function getNativeServerLabel(): string {
  if (!cachedServerUrl) return 'Embedded Agent'
  try {
    return new URL(cachedServerUrl).host
  }
  catch {
    return cachedServerUrl
  }
}

export async function hydrateNativeConnection(): Promise<{
  serverUrl: string
  hasToken: boolean
  tvBoardSlug: string
}> {
  const craft = getCraft()
  try {
    if (craft?.storage?.get) {
      const rawUrl = normalizeStoredString(await craft.storage.get(SERVER_URL_KEY))
      cachedServerUrl = rawUrl ? normalizeNativeServerUrl(rawUrl) : ''
      cachedTvBoardSlug = normalizeStoredString(await craft.storage.get(TV_BOARD_SLUG_KEY))
    }
  }
  catch {}
  try {
    if (craft?.secureStorage?.get) {
      cachedApiToken = normalizeStoredString(await craft.secureStorage.get(API_TOKEN_KEY))
    }
  }
  catch {}
  return {
    serverUrl: cachedServerUrl,
    hasToken: cachedApiToken.length > 0,
    tvBoardSlug: cachedTvBoardSlug,
  }
}

export async function saveNativeConnection(
  serverUrl: string,
  apiToken?: string | null,
): Promise<{ serverUrl: string; hasToken: boolean }> {
  const normalizedUrl = normalizeNativeServerUrl(serverUrl)
  cachedServerUrl = normalizedUrl

  const craft = getCraft()
  try {
    if (normalizedUrl) {
      await craft?.storage?.set?.(SERVER_URL_KEY, normalizedUrl)
    }
    else {
      await craft?.storage?.remove?.(SERVER_URL_KEY)
    }
  }
  catch {}

  if (apiToken !== undefined) {
    const cleanToken = (apiToken ?? '').trim()
    cachedApiToken = cleanToken
    try {
      if (cleanToken) {
        await craft?.secureStorage?.set?.(API_TOKEN_KEY, cleanToken)
      }
      else {
        await craft?.secureStorage?.remove?.(API_TOKEN_KEY)
      }
    }
    catch {}
  }

  return {
    serverUrl: cachedServerUrl,
    hasToken: cachedApiToken.length > 0,
  }
}

export async function savePairedTvBoardSlug(boardSlug: string): Promise<void> {
  const clean = boardSlug.trim().toLowerCase()
  cachedTvBoardSlug = clean
  const craft = getCraft()
  try {
    if (clean) {
      await craft?.storage?.set?.(TV_BOARD_SLUG_KEY, clean)
    }
    else {
      await craft?.storage?.remove?.(TV_BOARD_SLUG_KEY)
    }
  }
  catch {}
}

export function nativeApiUrl(path: string): string {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`
  return cachedServerUrl ? `${cachedServerUrl}${normalizedPath}` : normalizedPath
}

export function nativeEventSourceUrl(path: string): string {
  return nativeApiUrl(path)
}

function mergeHeaders(input?: HeadersInit): Record<string, string> {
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

export async function nativeApiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = mergeHeaders(init.headers)
  if (cachedApiToken && !headers['X-Dashboard-Token'] && !headers['x-dashboard-token']) {
    headers['X-Dashboard-Token'] = cachedApiToken
  }
  return fetch(nativeApiUrl(path), {
    cache: 'no-store',
    ...init,
    headers,
  })
}

export interface NativePreloadSnapshot {
  boards: Array<{ slug: string; name: string; columns?: number; rows?: number; isDefault?: boolean }>
  boardBySlug: Record<string, Record<string, any>>
  leaderboard24h: Record<string, any> | null
  teamMembers: Array<Record<string, any>>
  aiAccounts: Array<Record<string, any>>
  integrations: Array<Record<string, any>>
  preloadedAt: number
}

const preloaded: NativePreloadSnapshot = {
  boards: [],
  boardBySlug: {},
  leaderboard24h: null,
  teamMembers: [],
  aiAccounts: [],
  integrations: [],
  preloadedAt: 0,
}

let inFlightPreload: Promise<NativePreloadSnapshot> | null = null

export function getPreloadedDashboardData(): NativePreloadSnapshot {
  return preloaded
}

export function setPreloadedBoard(slug: string, board: Record<string, any>): void {
  preloaded.boardBySlug[slug] = board
  preloaded.preloadedAt = Date.now()
}

export function setPreloadedLeaderboard(data: Record<string, any>): void {
  preloaded.leaderboard24h = data
  preloaded.preloadedAt = Date.now()
}

export function clearPreloadedDashboardData(): void {
  preloaded.boards = []
  preloaded.boardBySlug = {}
  preloaded.leaderboard24h = null
  preloaded.teamMembers = []
  preloaded.aiAccounts = []
  preloaded.integrations = []
  preloaded.preloadedAt = 0
}

/**
 * Preloads core wallboard, leaderboard, and Settings metadata in parallel during
 * the native launch splash window so subsequent navigation across Main, Leaderboard,
 * and Settings renders instantly with zero loading delay.
 */
export async function preloadDashboardData(initialSlug = 'studio'): Promise<NativePreloadSnapshot> {
  if (inFlightPreload) return inFlightPreload

  inFlightPreload = (async () => {
    await hydrateNativeConnection()
    const slug = (initialSlug || cachedTvBoardSlug || 'studio').trim() || 'studio'

    const fetchJson = async (path: string): Promise<any | null> => {
      try {
        const res = await nativeApiFetch(path)
        if (!res.ok) return null
        return await res.json()
      }
      catch {
        return null
      }
    }

    const [boardsData, boardData, lbData, membersData, accountsData, integrationsData] = await Promise.all([
      fetchJson('/api/boards'),
      fetchJson(`/api/boards/${encodeURIComponent(slug)}`),
      fetchJson('/api/ai-leaderboard?window=24h'),
      fetchJson('/api/team-members'),
      fetchJson('/api/ai-accounts'),
      fetchJson('/api/integrations'),
    ])

    if (Array.isArray(boardsData?.boards)) preloaded.boards = boardsData.boards
    if (boardData && typeof boardData === 'object') preloaded.boardBySlug[slug] = boardData
    if (lbData && typeof lbData === 'object') preloaded.leaderboard24h = lbData
    if (Array.isArray(membersData?.members)) preloaded.teamMembers = membersData.members
    if (Array.isArray(accountsData?.accounts)) preloaded.aiAccounts = accountsData.accounts
    if (Array.isArray(integrationsData?.integrations)) preloaded.integrations = integrationsData.integrations
    preloaded.preloadedAt = Date.now()
    return preloaded
  })().finally(() => {
    inFlightPreload = null
  })

  return inFlightPreload
}
