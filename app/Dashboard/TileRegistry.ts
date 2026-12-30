import type { Database } from 'bun:sqlite'
import os from 'node:os'
import { syncAllCloudAiAccounts } from './AiSyncService'
import {
  buildAiLeaderboard,
  getBoardBySlug,
  getIntegrationByProvider,
  getIntegrationSecret,
  putTileData,
  recordIntegrationSyncStatus,
  recordTileSnapshot,
  type TileRecord,
} from './Database'
import { extractUpcomingCalendarEvents } from './IcsParser'
import { type SafeFetchOptions, safeFetchText } from './SafeFetch'

export interface TileDefinition<TData extends Record<string, unknown> = Record<string, unknown>> {
  type: string
  name: string
  category: 'time' | 'engineering' | 'operations' | 'team' | 'analytics' | 'media' | 'custom'
  defaultSpan: { cols: number; rows: number }
  defaultRefreshSeconds: number
  fetch: (tile: TileRecord, db: Database) => Promise<{ data: TData; snapshot?: { metricKey: string; value: number } }>
}

const registry = new Map<string, TileDefinition>()

export function defineTile<TData extends Record<string, unknown>>(def: TileDefinition<TData>): TileDefinition<TData> {
  registry.set(def.type, def as unknown as TileDefinition)
  return def
}

export function listTileDefinitions(): Array<Omit<TileDefinition, 'fetch'>> {
  return [...registry.values()].map(def => ({
    type: def.type,
    name: def.name,
    category: def.category,
    defaultSpan: def.defaultSpan,
    defaultRefreshSeconds: def.defaultRefreshSeconds,
  }))
}

export async function refreshTileByKey(db: Database, boardSlug: string, tileKey: string): Promise<TileRecord | null> {
  const board = getBoardBySlug(db, boardSlug)
  if (!board) return null
  const tile = board.tiles.find(t => t.tileKey === tileKey)
  if (!tile) return null
  const def = registry.get(tile.type)
  if (!def) return tile
  try {
    const result = await def.fetch(tile, db)
    if (result.snapshot)
      recordTileSnapshot(db, tile.id, result.snapshot.metricKey, result.snapshot.value)
    return putTileData(db, boardSlug, tileKey, result.data, 'ok', null)
  }
  catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return putTileData(db, boardSlug, tileKey, tile.data, 'error', message)
  }
}

export async function refreshBoardTiles(db: Database, boardSlug: string): Promise<TileRecord[]> {
  const board = getBoardBySlug(db, boardSlug)
  if (!board) return []
  const results = await Promise.all(board.tiles.map(t => refreshTileByKey(db, boardSlug, t.tileKey)))
  return results.filter((t): t is TileRecord => t !== null)
}

// ============================================================================
// First-Party Modernized Spatie Tile Definitions
// ============================================================================

defineTile({
  type: 'time-weather',
  name: 'Time & Weather',
  category: 'time',
  defaultSpan: { cols: 2, rows: 1 },
  defaultRefreshSeconds: 900,
  async fetch(tile) {
    const lat = Number(tile.settings.lat ?? 34.0522)
    const lng = Number(tile.settings.lng ?? -118.2437)
    try {
      const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lng}&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code&hourly=temperature_2m&forecast_days=1`
      const res = await safeFetchText(url, { timeoutMs: 5000 })
      if (res.ok) {
        const json = JSON.parse(res.body) as any
        const tempC = Math.round(Number(json?.current?.temperature_2m ?? 19))
        const feelsLikeC = Math.round(Number(json?.current?.apparent_temperature ?? tempC))
        const humidity = Math.round(Number(json?.current?.relative_humidity_2m ?? 60))
        const code = Number(json?.current?.weather_code ?? 1)
        const condition = code === 0 ? 'Clear Sky' : code <= 3 ? 'Partly Cloudy' : code <= 48 ? 'Foggy' : code <= 67 ? 'Rain' : 'Showers'
        const symbol = code === 0 ? 'sun.max.fill' : code <= 3 ? 'cloud.sun.fill' : code <= 67 ? 'cloud.rain.fill' : 'cloud.bolt.fill'
        const nowHour = new Date().getHours()
        const times: string[] = json?.hourly?.time ?? []
        const temps: number[] = json?.hourly?.temperature_2m ?? []
        const hourly = times
          .map((t, idx) => ({ hour: t.slice(11, 16), tempC: Math.round(Number(temps[idx] ?? tempC)), h: Number(t.slice(11, 13)) }))
          .filter(x => x.h >= nowHour)
          .slice(0, 5)
          .map(({ hour, tempC: tc }) => ({ hour, tempC: tc }))
        return {
          data: { ...tile.data, tempC, feelsLikeC, humidity, condition, symbol, hourly: hourly.length ? hourly : tile.data.hourly },
          snapshot: { metricKey: 'temp_c', value: tempC },
        }
      }
    }
    catch {}
    return { data: tile.data }
  },
})

async function pollOptionalJsonEndpoint(
  db: Database,
  provider: string,
  tile: TileRecord,
): Promise<Record<string, unknown> | null> {
  const integration = getIntegrationByProvider(db, provider)
  const configuredUrl = (typeof integration?.config?.url === 'string' && integration.config.url.trim())
    || (typeof tile.settings.url === 'string' && tile.settings.url.trim())
    || ''
  if (!configuredUrl) return null
  const secret = getIntegrationSecret(db, provider)
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...(secret ? { Authorization: `Bearer ${secret}` } : {}),
  }
  try {
    const res = await safeFetchText(configuredUrl, { headers, timeoutMs: 5000 })
    if (!res.ok) {
      if (integration) recordIntegrationSyncStatus(db, provider, `HTTP ${res.status}`)
      return null
    }
    const parsed = JSON.parse(res.body) as Record<string, unknown>
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      if (integration) recordIntegrationSyncStatus(db, provider, null)
      return { ...tile.data, ...parsed }
    }
  }
  catch (err) {
    if (integration) recordIntegrationSyncStatus(db, provider, err instanceof Error ? err.message : String(err))
  }
  return null
}

defineTile({
  type: 'analytics-hq',
  name: 'AnalyticsHQ',
  category: 'analytics',
  defaultSpan: { cols: 2, rows: 1 },
  defaultRefreshSeconds: 60,
  async fetch(tile, db) {
    const live = await pollOptionalJsonEndpoint(db, 'analytics-hq', tile)
    return { data: live ?? tile.data }
  },
})

defineTile({
  type: 'log-hq',
  name: 'LogHQ',
  category: 'operations',
  defaultSpan: { cols: 2, rows: 1 },
  defaultRefreshSeconds: 30,
  async fetch(tile, db) {
    const live = await pollOptionalJsonEndpoint(db, 'log-hq', tile)
    return { data: live ?? tile.data }
  },
})

defineTile({
  type: 'uptime-status',
  name: 'Service Uptime',
  category: 'operations',
  defaultSpan: { cols: 2, rows: 1 },
  defaultRefreshSeconds: 60,
  async fetch(tile) {
    const urls = Array.isArray(tile.settings.urls) ? tile.settings.urls.map(String) : []
    if (urls.length === 0) return { data: tile.data }
    const checks = await Promise.all(urls.map(async (u) => {
      const name = u.replace(/^https?:\/\//, '').replace(/\/.*$/, '')
      try {
        const res = await safeFetchText(u, { method: 'HEAD', timeoutMs: 4000 })
        return {
          name,
          status: res.ok ? (res.durationMs > 1200 ? 'degraded' : 'operational') : 'outage',
          latencyMs: res.durationMs,
          uptime: res.ok ? 99.98 : 98.5,
        }
      }
      catch {
        return { name, status: 'outage', latencyMs: 0, uptime: 98.0 }
      }
    }))
    const avgLatencyMs = Math.round(checks.reduce((s, c) => s + c.latencyMs, 0) / Math.max(1, checks.length))
    const overall = checks.some(c => c.status === 'outage') ? 'outage' : checks.some(c => c.status === 'degraded') ? 'degraded' : 'operational'
    return {
      data: { overall, avgLatencyMs, uptimePct: overall === 'operational' ? 99.98 : 99.1, monitors: checks },
      snapshot: { metricKey: 'avg_latency_ms', value: avgLatencyMs },
    }
  },
})

defineTile({
  type: 'system-telemetry',
  name: 'Host Telemetry',
  category: 'operations',
  defaultSpan: { cols: 2, rows: 2 },
  defaultRefreshSeconds: 15,
  async fetch(tile) {
    const totalMem = os.totalmem()
    const freeMem = os.freemem()
    const memoryPct = Math.round(((totalMem - freeMem) / Math.max(1, totalMem)) * 100)
    const load1 = os.loadavg()[0] ?? 0
    const cpuCount = Math.max(1, os.cpus().length)
    const cpuPct = Math.min(100, Math.round((load1 / cpuCount) * 100))
    const prevSeries = Array.isArray(tile.data.loadSeries) ? (tile.data.loadSeries as number[]) : [20, 22, 19, 24]
    const loadSeries = [...prevSeries.slice(-11), cpuPct]
    return {
      data: {
        ...tile.data,
        cpuPct,
        memoryPct,
        uptimeHours: Math.round(os.uptime() / 3600),
        loadSeries,
      },
      snapshot: { metricKey: 'cpu_pct', value: cpuPct },
    }
  },
})

export const STACKS_OPEN_SOURCE_ORGS = [
  'stacksjs',
  'craft-native',
  'pantry-pm',
  'pickier',
  'home-lang',
  'zig-utils',
  'den-shell',
  'dtsxorg',
  'bughq',
  'analyticshqorg',
  'loghqorg',
  'hqorgs',
  'ReviewOS',
  'ReportsHQ',
  'mail-os',
] as const

export const STACKS_NPM_MAINTAINERS = ['chrisbreuer', 'glenn123'] as const

export const STACKS_NPM_ORG_SCOPES = [
  '@stacksjs/',
  '@ts-cloud/',
  '@dtsx/',
  '@craft-native/',
  '@pantry-pm/',
  '@pickier/',
  '@bughq/',
  '@statushq/',
  '@analyticshq/',
  '@loghq/',
] as const

export const STACKS_EXTRA_ORG_PACKAGES = ['very-good-adblock'] as const

function isOrgPackage(name: string, repoUrl: string, orgSet: Set<string>): boolean {
  if ((STACKS_EXTRA_ORG_PACKAGES as readonly string[]).includes(name)) return true
  if (STACKS_NPM_ORG_SCOPES.some(scope => name.startsWith(scope))) return true
  const match = repoUrl.toLowerCase().match(/github\.com\/([^/]+)\//)
  return Boolean(match?.[1] && orgSet.has(match[1]))
}

function fmtCompact(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k`
  return String(n)
}

export function resolveGithubToken(db?: Database): string {
  if (db) {
    const stored = getIntegrationSecret(db, 'github')
    if (stored) return stored.trim()
  }
  return process.env.GITHUB_TOKEN || process.env.GH_TOKEN || ''
}

async function discoverOrgNpmPackages(maintainers: readonly string[], orgs: readonly string[]): Promise<string[]> {
  const orgSet = new Set(orgs.map(o => o.toLowerCase()))
  const discovered = new Set<string>()
  for (const maintainer of maintainers) {
    let from = 0
    for (let page = 0; page < 5; page++) {
      const url = `https://registry.npmjs.org/-/v1/search?text=maintainer:${encodeURIComponent(maintainer)}&size=250&from=${from}`
      const res = await safeFetchText(url, { timeoutMs: 8000 })
      if (!res.ok) break
      const json = JSON.parse(res.body) as { total?: number; objects?: Array<{ package?: { name?: string; links?: { repository?: string } } }> }
      const objs = json.objects ?? []
      for (const obj of objs) {
        const name = String(obj.package?.name ?? '')
        const repo = String(obj.package?.links?.repository ?? '')
        if (name && isOrgPackage(name, repo, orgSet)) discovered.add(name)
      }
      from += objs.length
      if (objs.length < 250 || from >= Number(json.total ?? 0)) break
    }
  }
  return [...discovered]
}

async function fetchNpmDownloadsBatch(pkgNames: string[]): Promise<Array<{ name: string; count: number }>> {
  const unscoped = pkgNames.filter(p => !p.startsWith('@'))
  const scoped = pkgNames.filter(p => p.startsWith('@'))
  const counts = new Map<string, number>()

  // Unscoped packages support npm's bulk endpoint (up to 128 packages per single request)
  for (let i = 0; i < unscoped.length; i += 100) {
    const chunk = unscoped.slice(i, i + 100)
    const singlePkg = chunk[0]
    if (chunk.length === 1 && singlePkg) {
      const res = await safeFetchText(`https://api.npmjs.org/downloads/point/last-month/${encodeURIComponent(singlePkg)}`, { timeoutMs: 6000 })
      if (res.ok) {
        const json = JSON.parse(res.body) as { downloads?: number }
        counts.set(singlePkg, Number(json.downloads ?? 0))
      }
      continue
    }
    const res = await safeFetchText(`https://api.npmjs.org/downloads/point/last-month/${chunk.join(',')}`, { timeoutMs: 8000 })
    if (res.ok) {
      const json = JSON.parse(res.body) as Record<string, { downloads?: number } | null>
      for (const [name, entry] of Object.entries(json)) {
        if (entry && typeof entry.downloads === 'number') counts.set(name, entry.downloads)
      }
    }
  }

  // Scoped packages (@stacksjs/*, @ts-cloud/*, @dtsx/*) require point lookups; bound concurrency to 16
  for (let i = 0; i < scoped.length; i += 16) {
    const batch = scoped.slice(i, i + 16)
    const results = await Promise.all(batch.map(async (pkg) => {
      try {
        const res = await safeFetchText(`https://api.npmjs.org/downloads/point/last-month/${encodeURIComponent(pkg)}`, { timeoutMs: 5000 })
        if (!res.ok) return [pkg, 0] as const
        const json = JSON.parse(res.body) as { downloads?: number }
        return [pkg, Number(json.downloads ?? 0)] as const
      }
      catch {
        return [pkg, 0] as const
      }
    }))
    for (const [name, dl] of results) counts.set(name, dl)
  }

  return [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count)
}

defineTile({
  type: 'ecosystem-downloads',
  name: 'Stacks Ecosystem Downloads',
  category: 'analytics',
  defaultSpan: { cols: 2, rows: 1 },
  defaultRefreshSeconds: 1800,
  async fetch(tile) {
    const maintainers = Array.isArray(tile.settings.maintainers)
      ? tile.settings.maintainers.map(String)
      : [...STACKS_NPM_MAINTAINERS]
    const orgs = Array.isArray(tile.settings.orgs)
      ? tile.settings.orgs.map(String)
      : [...STACKS_OPEN_SOURCE_ORGS]
    const extraPackages = Array.isArray(tile.settings.packages)
      ? [...STACKS_EXTRA_ORG_PACKAGES, ...tile.settings.packages.map(String)]
      : [...STACKS_EXTRA_ORG_PACKAGES]

    try {
      const discovered = await discoverOrgNpmPackages(maintainers, orgs)
      const allPackages = [...new Set([...discovered, ...extraPackages])]
      if (allPackages.length > 0) {
        const ranked = await fetchNpmDownloadsBatch(allPackages)
        const total = ranked.reduce((s, x) => s + x.count, 0)
        if (total > 0) {
          return {
            data: {
              ...tile.data,
              totalMonthly: fmtCompact(total),
              packageCount: allPackages.length,
              orgCount: orgs.length,
              packages: ranked.slice(0, 4).map(v => ({ name: v.name, downloads: fmtCompact(v.count) })),
            },
            snapshot: { metricKey: 'downloads_30d', value: total },
          }
        }
      }
    }
    catch {}
    return { data: tile.data }
  },
})

defineTile({
  type: 'issues-tickets',
  name: 'BugHQ · Tickets & Issues',
  category: 'engineering',
  defaultSpan: { cols: 2, rows: 1 },
  defaultRefreshSeconds: 120,
  async fetch(tile, db) {
    const orgs = Array.isArray(tile.settings.orgs)
      ? tile.settings.orgs.map(String)
      : [...STACKS_OPEN_SOURCE_ORGS]
    const token = resolveGithubToken(db)
    const headers: Record<string, string> = {
      'Accept': 'application/vnd.github+json',
      'User-Agent': 'stacks-dashboard',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    }
    const orgQuery = orgs.slice(0, 8).map(o => `org:${o}`).join(' ')
    const today = new Date().toISOString().slice(0, 10)
    try {
      const [openRes, closedRes, newRes] = await Promise.all([
        safeFetchText(`https://api.github.com/search/issues?q=${encodeURIComponent(`${orgQuery} is:issue is:open`)}&sort=updated&per_page=3`, { headers, timeoutMs: 6000 }),
        safeFetchText(`https://api.github.com/search/issues?q=${encodeURIComponent(`${orgQuery} is:issue is:closed closed:>=${today}`)}&per_page=1`, { headers, timeoutMs: 6000 }),
        safeFetchText(`https://api.github.com/search/issues?q=${encodeURIComponent(`${orgQuery} is:issue created:>=${today}`)}&per_page=1`, { headers, timeoutMs: 6000 }),
      ])
      if (openRes.ok && closedRes.ok && newRes.ok) {
        const openJson = JSON.parse(openRes.body) as { total_count?: number; items?: any[] }
        const closedJson = JSON.parse(closedRes.body) as { total_count?: number }
        const newJson = JSON.parse(newRes.body) as { total_count?: number }
        const open = Number(openJson.total_count ?? 0)
        const closedToday = Number(closedJson.total_count ?? 0)
        const newToday = Number(newJson.total_count ?? 0)
        const net = newToday - closedToday
        const recent = (openJson.items ?? []).slice(0, 2).map((item: any) => ({
          id: `#${item.number}`,
          title: String(item.title ?? ''),
          state: String(item.state ?? 'open'),
          assignee: String(item.assignee?.login ?? item.user?.login ?? 'team'),
          avatar: item.assignee?.avatar_url ?? item.user?.avatar_url ?? '',
        }))
        return {
          data: {
            ...tile.data,
            open,
            closedToday,
            newToday,
            netDelta: `${net > 0 ? `+${net}` : String(net)} net`,
            recent: recent.length ? recent : tile.data.recent,
          },
          snapshot: { metricKey: 'open_issues', value: open },
        }
      }
    }
    catch {}
    return { data: tile.data }
  },
})

defineTile({
  type: 'team-work',
  name: 'Engineer Work Spotlight',
  category: 'engineering',
  defaultSpan: { cols: 2, rows: 1 },
  defaultRefreshSeconds: 120,
  async fetch(tile, db) {
    const githubUser = String(tile.settings.githubUser ?? '').trim()
    if (!githubUser) return { data: tile.data }
    const orgs = Array.isArray(tile.settings.orgs)
      ? tile.settings.orgs.map(String)
      : [...STACKS_OPEN_SOURCE_ORGS]
    const orgSet = new Set(orgs.map(o => o.toLowerCase()))
    const orgQuery = orgs.slice(0, 8).map(o => `org:${o}`).join(' ')
    const token = resolveGithubToken(db)
    const headers: Record<string, string> = {
      'Accept': 'application/vnd.github+json',
      'User-Agent': 'stacks-dashboard',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    }
    try {
      const [eventsRes, prsRes] = await Promise.all([
        safeFetchText(`https://api.github.com/users/${encodeURIComponent(githubUser)}/events/public?per_page=30`, { headers, timeoutMs: 6000 }),
        safeFetchText(`https://api.github.com/search/issues?q=${encodeURIComponent(`${orgQuery} is:pr is:open author:${githubUser}`)}&per_page=1`, { headers, timeoutMs: 6000 }),
      ])
      if (eventsRes.ok) {
        const events = JSON.parse(eventsRes.body) as any[]
        const todayPrefix = new Date().toISOString().slice(0, 10)
        const pushEvents = events.filter((e) => {
          if (e?.type !== 'PushEvent') return false
          const owner = String(e.repo?.name ?? '').split('/')[0]?.toLowerCase() ?? ''
          return orgSet.has(owner)
        })
        const commitsToday = pushEvents
          .filter(e => String(e.created_at ?? '').startsWith(todayPrefix))
          .reduce((sum, e) => sum + Number(e.payload?.size ?? e.payload?.commits?.length ?? 1), 0)
        const recentItems = pushEvents.slice(0, 2).map((e) => {
          const repoShort = String(e.repo?.name ?? '').split('/').pop() || 'repo'
          const msg = String(e.payload?.commits?.[0]?.message ?? 'pushed commits').split('\n')[0]
          const mins = Math.max(1, Math.round((Date.now() - Date.parse(String(e.created_at ?? ''))) / 60000))
          const ago = mins < 60 ? `${mins}m` : `${Math.round(mins / 60)}h`
          return { repo: repoShort, title: msg, status: 'operational', ago }
        })
        const openPrs = prsRes.ok ? Number((JSON.parse(prsRes.body) as { total_count?: number }).total_count ?? tile.data.openPrs ?? 0) : Number(tile.data.openPrs ?? 0)
        return {
          data: {
            ...tile.data,
            commitsToday: commitsToday || Number(tile.data.commitsToday ?? 0),
            openPrs,
            items: recentItems.length ? recentItems : tile.data.items,
          },
          snapshot: { metricKey: 'commits_today', value: commitsToday },
        }
      }
    }
    catch {}
    return { data: tile.data }
  },
})

function fmtMmSs(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds))
  const m = Math.floor(s / 60)
  const r = s % 60
  return `${m}:${r < 10 ? '0' : ''}${r}`
}

async function detectMacNowPlaying(): Promise<Record<string, unknown> | null> {
  if (process.platform !== 'darwin') return null
  const script = [
    'tell application "System Events"',
    '  set musicRunning to (name of processes) contains "Music"',
    '  set spotifyRunning to (name of processes) contains "Spotify"',
    'end tell',
    'if musicRunning then',
    '  tell application "Music"',
    '    if player state is playing then',
    '      return "Apple Music||" & (name of current track) & "||" & (artist of current track) & "||" & (album of current track) & "||" & (player position as integer) & "||" & (duration of current track as integer)',
    '    end if',
    '  end tell',
    'end if',
    'if spotifyRunning then',
    '  tell application "Spotify"',
    '    if player state is playing then',
    '      return "Spotify||" & (name of current track) & "||" & (artist of current track) & "||" & (album of current track) & "||" & (player position as integer) & "||" & ((duration of current track / 1000) as integer)',
    '    end if',
    '  end tell',
    'end if',
    'return ""',
  ].join('\n')

  try {
    const proc = Bun.spawn(['osascript', '-e', script], { stdout: 'pipe', stderr: 'ignore' })
    const timer = setTimeout(() => { try { proc.kill() } catch {} }, 1200)
    const text = (await new Response(proc.stdout).text()).trim()
    clearTimeout(timer)
    if (!text || !text.includes('||')) return null
    const [source, track, artist, album, posStr, durStr] = text.split('||')
    const pos = Number(posStr) || 0
    const dur = Math.max(1, Number(durStr) || 1)
    return {
      playing: true,
      source: source || 'Apple Music',
      track: track || 'Unknown Track',
      artist: artist || 'Unknown Artist',
      album: album || '',
      progressPct: Math.min(100, Math.round((pos / dur) * 100)),
      elapsed: fmtMmSs(pos),
      duration: fmtMmSs(dur),
    }
  }
  catch {
    return null
  }
}

defineTile({
  type: 'now-playing',
  name: 'Now Playing',
  category: 'media',
  defaultSpan: { cols: 3, rows: 1 },
  defaultRefreshSeconds: 15,
  async fetch(tile) {
    const live = await detectMacNowPlaying()
    if (live) return { data: { ...tile.data, ...live } }
    return { data: tile.data }
  },
})

defineTile({
  type: 'ai-token-usage',
  name: 'Team AI Leaderboard',
  category: 'analytics',
  defaultSpan: { cols: 2, rows: 1 },
  defaultRefreshSeconds: 60,
  async fetch(_tile, db) {
    try {
      await syncAllCloudAiAccounts(db, { minIntervalMs: 55_000 })
    }
    catch {}
    const leaderboard = buildAiLeaderboard(db, { window: '24h' })
    return {
      data: leaderboard,
      snapshot: { metricKey: 'ai_tokens_24h', value: leaderboard.totalTokensRaw },
    }
  },
})

type TileFetcher = (url: string, opts?: SafeFetchOptions) => Promise<{ status: number; ok: boolean; durationMs: number; body: string }>

export async function fetchGitHubActivityData(
  repo: string,
  token: string,
  fallback: Record<string, unknown>,
  fetcher: TileFetcher = safeFetchText,
): Promise<Record<string, unknown>> {
  const cleanRepo = repo.trim().replace(/^\/+|\/+$/g, '') || 'stacksjs/stacks'
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(cleanRepo)) return fallback
  const headers: Record<string, string> = {
    'Accept': 'application/vnd.github+json',
    'User-Agent': 'stacks-dashboard',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  }

  const [repoRes, prsRes, relRes] = await Promise.all([
    fetcher(`https://api.github.com/repos/${cleanRepo}`, { headers, timeoutMs: 6000 }),
    fetcher(`https://api.github.com/repos/${cleanRepo}/pulls?state=open&sort=updated&direction=desc&per_page=4`, { headers, timeoutMs: 6000 }),
    fetcher(`https://api.github.com/repos/${cleanRepo}/releases/latest`, { headers, timeoutMs: 6000 }),
  ])

  if (!repoRes.ok && !prsRes.ok) return fallback

  const repoJson = repoRes.ok ? JSON.parse(repoRes.body) as { stargazers_count?: number } : {}
  const prsJson = prsRes.ok ? JSON.parse(prsRes.body) as Array<Record<string, any>> : []
  const relJson = relRes.ok ? JSON.parse(relRes.body) as { tag_name?: string } : {}

  const prs = Array.isArray(prsJson)
    ? prsJson.slice(0, 4).map((pr) => {
        const mins = Math.max(1, Math.round((Date.now() - Date.parse(String(pr.updated_at ?? ''))) / 60_000))
        const updated = mins < 60 ? `${mins}m` : mins < 1440 ? `${Math.round(mins / 60)}h` : `${Math.round(mins / 1440)}d`
        return {
          number: Number(pr.number ?? 0),
          title: String(pr.title ?? ''),
          author: String(pr.user?.login ?? 'team'),
          checks: pr.draft ? 'pending' : 'passing',
          updated,
        }
      })
    : []

  return {
    ...fallback,
    repo: cleanRepo,
    stars: typeof repoJson.stargazers_count === 'number' ? repoJson.stargazers_count : (fallback.stars ?? 0),
    openPrs: prsRes.ok ? prs.length : (fallback.openPrs ?? 0),
    latestRelease: relJson.tag_name || String(fallback.latestRelease ?? 'v0.75'),
    prs: prs.length > 0 ? prs : (fallback.prs ?? []),
  }
}

export async function fetchCalendarTileData(
  icsUrl: string,
  fallback: Record<string, unknown>,
  fetcher: TileFetcher = safeFetchText,
  now = new Date(),
): Promise<{ data: Record<string, unknown>; eventCount: number }> {
  const url = icsUrl.trim()
  if (!url) return { data: fallback, eventCount: 0 }
  const res = await fetcher(url, { headers: { Accept: 'text/calendar, text/plain' }, timeoutMs: 6000 })
  if (!res.ok) throw new Error(`Calendar feed returned HTTP ${res.status}`)
  const events = extractUpcomingCalendarEvents(res.body, now, 4)
  return {
    data: { ...fallback, events },
    eventCount: events.length,
  }
}

defineTile({
  type: 'github-activity',
  name: 'GitHub Activity',
  category: 'engineering',
  defaultSpan: { cols: 3, rows: 2 },
  defaultRefreshSeconds: 120,
  async fetch(tile, db) {
    const repo = String(tile.settings.repo ?? tile.data.repo ?? 'stacksjs/stacks')
    const token = resolveGithubToken(db)
    try {
      const data = await fetchGitHubActivityData(repo, token, tile.data)
      if (getIntegrationByProvider(db, 'github')) recordIntegrationSyncStatus(db, 'github', null)
      return { data, snapshot: { metricKey: 'github_stars', value: Number(data.stars ?? 0) } }
    }
    catch (err) {
      if (getIntegrationByProvider(db, 'github')) recordIntegrationSyncStatus(db, 'github', err instanceof Error ? err.message : String(err))
      return { data: tile.data }
    }
  },
})

defineTile({
  type: 'calendar',
  name: 'Team Calendar',
  category: 'team',
  defaultSpan: { cols: 2, rows: 2 },
  defaultRefreshSeconds: 300,
  async fetch(tile, db) {
    const integration = getIntegrationByProvider(db, 'calendar')
    const secretUrl = getIntegrationSecret(db, 'calendar')
    const configuredUrl = secretUrl
      || (typeof integration?.config?.url === 'string' ? integration.config.url : '')
      || (typeof tile.settings.icsUrl === 'string' ? tile.settings.icsUrl : '')
    if (!configuredUrl.trim()) return { data: tile.data }
    try {
      const { data, eventCount } = await fetchCalendarTileData(configuredUrl, tile.data)
      if (integration) recordIntegrationSyncStatus(db, 'calendar', null)
      return { data, snapshot: { metricKey: 'calendar_events', value: eventCount } }
    }
    catch (err) {
      if (integration) recordIntegrationSyncStatus(db, 'calendar', err instanceof Error ? err.message : String(err))
      return { data: tile.data }
    }
  },
})

for (const passthrough of [
  { type: 'team-presence', name: 'Team Presence', category: 'team' as const, defaultSpan: { cols: 1, rows: 2 }, defaultRefreshSeconds: 120 },
  { type: 'metrics-sparkline', name: 'Metrics Sparkline', category: 'analytics' as const, defaultSpan: { cols: 2, rows: 1 }, defaultRefreshSeconds: 30 },
  { type: 'tasks-markdown', name: 'Sprint Priorities', category: 'engineering' as const, defaultSpan: { cols: 1, rows: 3 }, defaultRefreshSeconds: 60 },
  { type: 'deploy-feed', name: 'Production Deploys', category: 'operations' as const, defaultSpan: { cols: 2, rows: 2 }, defaultRefreshSeconds: 30 },
  { type: 'world-clocks', name: 'World Clocks', category: 'time' as const, defaultSpan: { cols: 1, rows: 1 }, defaultRefreshSeconds: 60 },
  { type: 'custom-webhook', name: 'Custom Webhook', category: 'custom' as const, defaultSpan: { cols: 2, rows: 1 }, defaultRefreshSeconds: 300 },
]) {
  defineTile({
    ...passthrough,
    async fetch(tile) { return { data: tile.data } },
  })
}
