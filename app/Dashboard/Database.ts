import { Database } from 'bun:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { detectGridCollisions, parseGridPosition } from './GridPosition'
import { encryptSecret, generatePairingCode, sha256Hex, verifyTokenHash } from './SecretCipher'
import { tileBus } from './TileBus'

export interface BoardRecord {
  id: number
  slug: string
  name: string
  description: string
  columns: number
  rows: number
  colTracks: string | null
  rowTracks: string | null
  theme: 'light' | 'dark' | 'device' | 'auto'
  autoThemeLat: number
  autoThemeLng: number
  rotationSeconds: number
  isDefault: boolean
  sortOrder: number
  updatedAt: string
}

export interface TileRecord {
  id: number
  boardId: number
  tileKey: string
  type: string
  title: string
  position: string
  data: Record<string, unknown>
  settings: Record<string, unknown>
  refreshIntervalSeconds: number
  status: 'ok' | 'stale' | 'error' | 'loading'
  errorMessage: string | null
  lastFetchedAt: string | null
  revision: number
  isVisible: boolean
  snapshots?: Array<{ metricKey: string; value: number; recordedAt: string }>
}

export interface IntegrationRecord {
  id: number
  provider: string
  label: string
  config: Record<string, unknown>
  hasSecret: boolean
  enabled: boolean
  lastSyncedAt: string | null
  lastError: string | null
}

let cachedDb: Database | null = null
let cachedDbPath = ''

export function openDashboardDb(dbPath?: string): Database {
  const target = dbPath ?? resolve(process.cwd(), 'database/stacks.sqlite')
  if (cachedDb && cachedDbPath === target) return cachedDb
  if (target !== ':memory:') mkdirSync(dirname(target), { recursive: true })
  const db = new Database(target, { create: true })
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;')
  migrateDashboardSchema(db)
  if (target !== ':memory:') {
    cachedDb = db
    cachedDbPath = target
  }
  return db
}

export function migrateDashboardSchema(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS boards (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      slug TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      columns INTEGER NOT NULL DEFAULT 5,
      rows INTEGER NOT NULL DEFAULT 4,
      col_tracks TEXT,
      row_tracks TEXT,
      theme TEXT NOT NULL DEFAULT 'auto',
      auto_theme_lat REAL NOT NULL DEFAULT 37.7749,
      auto_theme_lng REAL NOT NULL DEFAULT -122.4194,
      rotation_seconds INTEGER NOT NULL DEFAULT 0,
      is_default INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS tiles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      board_id INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
      tile_key TEXT NOT NULL,
      type TEXT NOT NULL,
      title TEXT NOT NULL,
      position TEXT NOT NULL,
      data_json TEXT NOT NULL DEFAULT '{}',
      settings_json TEXT NOT NULL DEFAULT '{}',
      refresh_interval_seconds INTEGER NOT NULL DEFAULT 60,
      status TEXT NOT NULL DEFAULT 'ok',
      error_message TEXT,
      last_fetched_at TEXT,
      revision INTEGER NOT NULL DEFAULT 1,
      is_visible INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(board_id, tile_key)
    );

    CREATE TABLE IF NOT EXISTS tile_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tile_id INTEGER NOT NULL REFERENCES tiles(id) ON DELETE CASCADE,
      metric_key TEXT NOT NULL,
      value REAL NOT NULL,
      recorded_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_tile_snapshots_lookup ON tile_snapshots(tile_id, metric_key, recorded_at);

    CREATE TABLE IF NOT EXISTS integrations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      provider TEXT NOT NULL,
      label TEXT NOT NULL,
      config_json TEXT NOT NULL DEFAULT '{}',
      secret_ciphertext TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      last_synced_at TEXT,
      last_error TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS device_pairings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      device_name TEXT NOT NULL DEFAULT 'Apple TV',
      platform TEXT NOT NULL DEFAULT 'tvos',
      board_slug TEXT NOT NULL DEFAULT 'studio',
      token_hash TEXT,
      issued_token TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `)
}

function mapBoard(row: Record<string, any>): BoardRecord {
  return {
    id: Number(row.id),
    slug: String(row.slug),
    name: String(row.name),
    description: String(row.description ?? ''),
    columns: Number(row.columns),
    rows: Number(row.rows),
    colTracks: row.col_tracks ?? null,
    rowTracks: row.row_tracks ?? null,
    theme: (row.theme as BoardRecord['theme']) || 'auto',
    autoThemeLat: Number(row.auto_theme_lat ?? 37.7749),
    autoThemeLng: Number(row.auto_theme_lng ?? -122.4194),
    rotationSeconds: Number(row.rotation_seconds ?? 0),
    isDefault: Boolean(row.is_default),
    sortOrder: Number(row.sort_order ?? 0),
    updatedAt: String(row.updated_at),
  }
}

function mapTile(row: Record<string, any>): TileRecord {
  let data: Record<string, unknown> = {}
  let settings: Record<string, unknown> = {}
  try { data = JSON.parse(String(row.data_json || '{}')) }
  catch {}
  try { settings = JSON.parse(String(row.settings_json || '{}')) }
  catch {}
  return {
    id: Number(row.id),
    boardId: Number(row.board_id),
    tileKey: String(row.tile_key),
    type: String(row.type),
    title: String(row.title),
    position: String(row.position),
    data,
    settings,
    refreshIntervalSeconds: Number(row.refresh_interval_seconds ?? 60),
    status: (row.status as TileRecord['status']) || 'ok',
    errorMessage: row.error_message ?? null,
    lastFetchedAt: row.last_fetched_at ?? null,
    revision: Number(row.revision ?? 1),
    isVisible: Boolean(row.is_visible),
  }
}

export function listBoards(db: Database): BoardRecord[] {
  const rows = db.query('SELECT * FROM boards ORDER BY is_default DESC, sort_order ASC, id ASC').all() as Record<string, any>[]
  return rows.map(mapBoard)
}

export function getBoardBySlug(db: Database, slug: string): (BoardRecord & { tiles: TileRecord[] }) | null {
  const row = db.query('SELECT * FROM boards WHERE slug = ?').get(slug) as Record<string, any> | null
  if (!row) return null
  const board = mapBoard(row)
  const tileRows = db.query('SELECT * FROM tiles WHERE board_id = ? AND is_visible = 1 ORDER BY id ASC').all(board.id) as Record<string, any>[]
  const tiles = tileRows.map((t) => {
    const mapped = mapTile(t)
    const snaps = db.query('SELECT metric_key, value, recorded_at FROM tile_snapshots WHERE tile_id = ? ORDER BY id DESC LIMIT 24').all(mapped.id) as Record<string, any>[]
    mapped.snapshots = snaps.reverse().map(s => ({ metricKey: String(s.metric_key), value: Number(s.value), recordedAt: String(s.recorded_at) }))
    return mapped
  })
  return { ...board, tiles }
}

/** Spatie-style decoupled TileStore write: persists payload, bumps revision, and broadcasts live SSE. */
export function putTileData(
  db: Database,
  boardSlug: string,
  tileKey: string,
  data: Record<string, unknown>,
  status: TileRecord['status'] = 'ok',
  errorMessage: string | null = null,
): TileRecord | null {
  const board = db.query('SELECT id FROM boards WHERE slug = ?').get(boardSlug) as { id: number } | null
  if (!board) return null
  const now = new Date().toISOString()
  db.query(`
    UPDATE tiles
    SET data_json = ?, status = ?, error_message = ?, last_fetched_at = ?, revision = revision + 1, updated_at = ?
    WHERE board_id = ? AND tile_key = ?
  `).run(JSON.stringify(data), status, errorMessage, now, now, board.id, tileKey)

  const updated = db.query('SELECT * FROM tiles WHERE board_id = ? AND tile_key = ?').get(board.id, tileKey) as Record<string, any> | null
  if (!updated) return null
  const tile = mapTile(updated)
  tileBus.publish({
    type: status === 'error' ? 'tile.error' : 'tile.updated',
    boardSlug,
    tileKey,
    revision: tile.revision,
    payload: tile,
    timestamp: now,
  })
  return tile
}

/** Append a numeric time-series sample for sparklines, keeping a bounded 120-point ring buffer. */
export function recordTileSnapshot(db: Database, tileId: number, metricKey: string, value: number): void {
  if (!Number.isFinite(value)) return
  db.query('INSERT INTO tile_snapshots (tile_id, metric_key, value, recorded_at) VALUES (?, ?, ?, ?)').run(tileId, metricKey, value, new Date().toISOString())
  db.query(`
    DELETE FROM tile_snapshots
    WHERE tile_id = ? AND metric_key = ? AND id NOT IN (
      SELECT id FROM tile_snapshots WHERE tile_id = ? AND metric_key = ? ORDER BY id DESC LIMIT 120
    )
  `).run(tileId, metricKey, tileId, metricKey)
}

export function updateTilePosition(db: Database, tileId: number, position: string): { tile?: TileRecord; collisions?: Array<{ a: string; b: string; cell: string }> } {
  parseGridPosition(position) // validates syntax
  const existing = db.query('SELECT t.*, b.slug, b.columns, b.rows FROM tiles t JOIN boards b ON b.id = t.board_id WHERE t.id = ?').get(tileId) as Record<string, any> | null
  if (!existing) throw new Error(`Tile ${tileId} not found.`)

  const siblings = db.query('SELECT id, position FROM tiles WHERE board_id = ? AND is_visible = 1').all(existing.board_id) as Array<{ id: number; position: string }>
  const candidate = siblings.map(s => ({ id: s.id, position: s.id === tileId ? position : s.position }))
  const collisions = detectGridCollisions(candidate, Number(existing.columns), Number(existing.rows))
  if (collisions.length > 0) return { collisions }

  const now = new Date().toISOString()
  db.query('UPDATE tiles SET position = ?, revision = revision + 1, updated_at = ? WHERE id = ?').run(position, now, tileId)
  const row = db.query('SELECT * FROM tiles WHERE id = ?').get(tileId) as Record<string, any>
  const tile = mapTile(row)
  tileBus.publish({ type: 'board.updated', boardSlug: String(existing.slug), tileKey: tile.tileKey, revision: tile.revision, payload: tile, timestamp: now })
  return { tile }
}

export function saveIntegration(db: Database, provider: string, label: string, config: Record<string, unknown>, secret?: string): IntegrationRecord {
  const ciphertext = secret ? encryptSecret(secret) : null
  const now = new Date().toISOString()
  const existing = db.query('SELECT id, secret_ciphertext FROM integrations WHERE provider = ?').get(provider) as { id: number; secret_ciphertext: string | null } | null
  if (existing) {
    db.query('UPDATE integrations SET label = ?, config_json = ?, secret_ciphertext = ?, updated_at = ? WHERE id = ?')
      .run(label, JSON.stringify(config), ciphertext ?? existing.secret_ciphertext, now, existing.id)
  }
  else {
    db.query('INSERT INTO integrations (provider, label, config_json, secret_ciphertext, enabled, updated_at) VALUES (?, ?, ?, ?, 1, ?)')
      .run(provider, label, JSON.stringify(config), ciphertext, now)
  }
  const row = db.query('SELECT * FROM integrations WHERE provider = ?').get(provider) as Record<string, any>
  return {
    id: Number(row.id),
    provider: String(row.provider),
    label: String(row.label),
    config: JSON.parse(String(row.config_json || '{}')),
    hasSecret: Boolean(row.secret_ciphertext),
    enabled: Boolean(row.enabled),
    lastSyncedAt: row.last_synced_at ?? null,
    lastError: row.last_error ?? null,
  }
}

export function startDevicePairing(db: Database, deviceName = 'Apple TV', platform: 'tvos' | 'macos' = 'tvos'): { code: string; expiresAt: string } {
  const code = generatePairingCode()
  const expiresAt = new Date(Date.now() + 5 * 60_000).toISOString()
  db.query('INSERT INTO device_pairings (code, device_name, platform, status, expires_at) VALUES (?, ?, ?, ?, ?)')
    .run(code, deviceName, platform, 'pending', expiresAt)
  return { code, expiresAt }
}

export function confirmDevicePairing(db: Database, code: string, boardSlug = 'studio'): { ok: boolean; boardSlug?: string; error?: string } {
  const clean = code.replace(/[^A-Za-z0-9]/g, '').toUpperCase()
  const row = db.query('SELECT * FROM device_pairings WHERE code = ?').get(clean) as Record<string, any> | null
  if (!row) return { ok: false, error: 'Pairing code not found.' }
  if (new Date(String(row.expires_at)).getTime() < Date.now()) {
    db.query('UPDATE device_pairings SET status = ? WHERE id = ?').run('expired', row.id)
    return { ok: false, error: 'Pairing code expired.' }
  }
  const token = `sd_tv_${generatePairingCode()}${generatePairingCode()}${generatePairingCode()}`
  db.query('UPDATE device_pairings SET status = ?, board_slug = ?, token_hash = ?, issued_token = ? WHERE id = ?')
    .run('paired', boardSlug, sha256Hex(token), token, row.id)
  return { ok: true, boardSlug }
}

export function pollDevicePairing(db: Database, code: string): { status: string; boardSlug?: string; token?: string } {
  const clean = code.replace(/[^A-Za-z0-9]/g, '').toUpperCase()
  const row = db.query('SELECT * FROM device_pairings WHERE code = ?').get(clean) as Record<string, any> | null
  if (!row) return { status: 'not_found' }
  if (row.status === 'pending' && new Date(String(row.expires_at)).getTime() < Date.now()) {
    db.query('UPDATE device_pairings SET status = ? WHERE id = ?').run('expired', row.id)
    return { status: 'expired' }
  }
  if (row.status === 'paired') {
    const token = row.issued_token ? String(row.issued_token) : undefined
    // Clear plaintext token once handed to the TV device
    if (token) db.query('UPDATE device_pairings SET issued_token = NULL WHERE id = ?').run(row.id)
    return { status: 'paired', boardSlug: String(row.board_slug), token }
  }
  return { status: String(row.status) }
}

export function verifyPairingToken(db: Database, token: string): boolean {
  const rows = db.query('SELECT token_hash FROM device_pairings WHERE status = ? AND token_hash IS NOT NULL').all('paired') as Array<{ token_hash: string }>
  return rows.some(r => verifyTokenHash(token, r.token_hash))
}

export function seedDashboardDatabase(db: Database): void {
  const count = (db.query('SELECT COUNT(*) as c FROM boards').get() as { c: number }).c
  if (count > 0) return

  const now = new Date().toISOString()

  const studio = db.query(`
    INSERT INTO boards (slug, name, description, columns, rows, theme, auto_theme_lat, auto_theme_lng, rotation_seconds, is_default, sort_order)
    VALUES ('studio', 'Stacks HQ · LA', 'Stacks team wallboard — LA weather, Chris & Glenn work, AI token usage, and live ops', 5, 4, 'auto', 34.0522, -118.2437, 0, 1, 0)
    RETURNING id
  `).get() as { id: number }

  const ops = db.query(`
    INSERT INTO boards (slug, name, description, columns, rows, theme, auto_theme_lat, auto_theme_lng, rotation_seconds, is_default, sort_order)
    VALUES ('ops', 'Engineering Ops', 'Live deployments, uptime SLAs, sprint tasks, and host telemetry', 5, 4, 'dark', 34.0522, -118.2437, 60, 0, 1)
    RETURNING id
  `).get() as { id: number }

  const insertTile = db.query(`
    INSERT INTO tiles (board_id, tile_key, type, title, position, data_json, settings_json, refresh_interval_seconds, status, last_fetched_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ok', ?)
  `)

  const studioTiles: Array<[string, string, string, string, Record<string, unknown>, Record<string, unknown>, number]> = [
    ['time-weather', 'time-weather', 'Los Angeles', 'a1:b1', {
      city: 'Los Angeles', tempC: 23, feelsLikeC: 22, condition: 'Sunny & Clear', symbol: 'sun.max.fill', humidity: 44,
      hourly: [
        { hour: '14:00', tempC: 23 }, { hour: '15:00', tempC: 24 }, { hour: '16:00', tempC: 23 },
        { hour: '17:00', tempC: 21 }, { hour: '18:00', tempC: 19 },
      ],
    }, { lat: 34.0522, lng: -118.2437, unit: 'C', timezone: 'America/Los_Angeles' }, 900],
    ['chris-work', 'team-work', 'Chris · Work', 'c1:d1', {
      person: 'Chris', avatar: '/assets/avatars/chris.jpg', role: 'Founder & Core', status: 'In LA Studio', tone: 'operational',
      focus: 'Craft tvOS, STX Native & Pantry', commitsToday: 14, openPrs: 3, accent: '#30D158',
      items: [
        { repo: 'craft', title: 'feat(tvos): native Apple TV host, Focus Engine & Top Shelf', status: 'operational', ago: '12m' },
        { repo: 'pantry', title: 'feat(tvos): App Store Connect, TestFlight & altool release', status: 'operational', ago: '24m' },
      ],
      velocity: [6, 9, 8, 12, 11, 15, 14],
    }, { githubUser: 'chrisbbreuer' }, 120],
    ['glenn-work', 'team-work', 'Glenn · Work', 'e1:e1', {
      person: 'Glenn', avatar: '/assets/avatars/glenn.jpg', role: 'Core', status: 'Focus', tone: 'accent',
      focus: 'ORM & Cloud', commitsToday: 11, openPrs: 2, accent: '#64D2FF',
      items: [
        { repo: 'stacks', title: 'perf(orm): query cache', status: 'operational', ago: '19m' },
        { repo: 'cloud', title: 'feat(edge): zero-downtime', status: 'operational', ago: '1h' },
      ],
      velocity: [5, 7, 9, 8, 10, 12, 11],
    }, { githubUser: 'glennmichael123' }, 120],
    ['ai-tokens', 'ai-token-usage', 'AI Token Usage', 'a2:b2', {
      totalTokens: '14.8M', totalCost: '$42.60', delta: '+18.4%',
      series: [8.2, 9.5, 11.1, 10.4, 12.6, 13.9, 14.8],
      members: [
        { name: 'Chris', avatar: '/assets/avatars/chris.jpg', model: 'Claude · Gemini', tokens: '8.4M', cost: '$24.10', pct: 74, color: '#0A84FF', tone: 'operational', active: true },
        { name: 'Glenn', avatar: '/assets/avatars/glenn.jpg', model: 'Claude · Codex', tokens: '5.1M', cost: '$14.80', pct: 52, color: '#30D158', tone: 'accent', active: true },
        { name: 'CI Agents', model: 'Flash · Review', tokens: '1.3M', cost: '$3.70', pct: 22, color: '#FF9F0A', tone: 'info', active: false },
      ],
    }, {}, 60],
    ['analytics-hq', 'analytics-hq', 'AnalyticsHQ', 'c2:d2', {
      activeVisitors: 418, views24h: '248.6k', delta: '+31.2%', bounceRate: '28.4%', avgSession: '3m 42s',
      series: [142, 168, 154, 192, 218, 204, 249, 264, 286, 312, 348, 418],
      sources: [
        { name: 'github.com', visitors: '84.2k', pct: 48, color: '#0A84FF' },
        { name: 'stacksjs.com', visitors: '62.9k', pct: 34, color: '#64D2FF' },
        { name: 'x.com', visitors: '31.4k', pct: 18, color: '#30D158' },
      ],
    }, {}, 60],
    ['uptime', 'uptime-status', 'StatusHQ', 'e2:e3', {
      overall: 'operational', avgLatencyMs: 34, uptimePct: 99.98,
      monitors: [
        { name: 'stacksjs.com', status: 'operational', latencyMs: 26, uptime: 99.99 },
        { name: 'bughq.org', status: 'operational', latencyMs: 32, uptime: 99.99 },
        { name: 'statushq.org', status: 'operational', latencyMs: 31, uptime: 100.0 },
        { name: 'analyticshq.org', status: 'operational', latencyMs: 38, uptime: 99.98 },
      ],
    }, { urls: ['https://stacksjs.com', 'https://bughq.org', 'https://statushq.org', 'https://analyticshq.org'] }, 60],
    ['tickets', 'issues-tickets', 'BugHQ', 'a3:b3', {
      open: 42, closedToday: 19, newToday: 7, netDelta: '-12 net',
      recent: [
        { id: '#3145', title: 'tvOS Focus Engine Bento UIFocusGuide bridging', state: 'closed', assignee: 'Chris', avatar: '/assets/avatars/chris.jpg' },
        { id: '#3144', title: 'SQLite WAL checkpoint tuning under high SSE fan-out', state: 'open', assignee: 'Glenn', avatar: '/assets/avatars/glenn.jpg' },
      ],
    }, { orgs: ['stacksjs', 'craft-native', 'pantry-pm', 'pickier', 'home-lang', 'zig-utils', 'den-shell', 'dtsxorg', 'bughq', 'analyticshqorg', 'loghqorg', 'hqorgs', 'ReviewOS', 'ReportsHQ', 'mail-os'] }, 120],
    ['log-hq', 'log-hq', 'LogHQ', 'c3:d3', {
      ratePerSec: '4.2k/s', okPct: 99.4, warnPct: 0.52, errPct: 0.08,
      entries: [
        { level: 'INFO', service: 'edge-router', message: 'POST /api/tv/pair/confirm 200 14ms', ago: '2s' },
        { level: 'WARN', service: 'queue-worker', message: 'retry #1 npm-downloads-sync backoff 1.5s', ago: '19s' },
      ],
    }, {}, 30],
    ['downloads', 'ecosystem-downloads', 'Stacks Ecosystem', 'a4:b4', {
      totalMonthly: '19.47M', delta: '+24.8%', packageCount: 665, orgCount: 15,
      series: [12.1, 13.4, 14.8, 15.6, 16.9, 18.2, 19.47],
      packages: [
        { name: '@stacksjs/ts-webp', downloads: '5.43M' },
        { name: '@stacksjs/ts-cloud', downloads: '494k' },
        { name: '@ts-cloud/core', downloads: '484k' },
        { name: '@ts-cloud/aws-types', downloads: '475k' },
      ],
    }, { maintainers: ['chrisbreuer', 'glenn123'], orgs: ['stacksjs', 'craft-native', 'pantry-pm', 'pickier', 'home-lang', 'zig-utils', 'den-shell', 'dtsxorg', 'bughq', 'analyticshqorg', 'loghqorg', 'hqorgs', 'ReviewOS', 'ReportsHQ', 'mail-os'] }, 1800],
    ['now-playing', 'now-playing', 'LA Studio Audio', 'c4:e4', {
      playing: true, source: 'Apple Music', track: 'Midnight City (Instrumental)', artist: 'M83', album: 'Hurry Up, We\'re Dreaming',
      upNext: 'Intro - The xx', progressPct: 64, elapsed: '2:35', duration: '4:03',
    }, {}, 15],
  ]

  for (const [key, type, title, pos, data, settings, interval] of studioTiles) {
    insertTile.run(studio.id, key, type, title, pos, JSON.stringify(data), JSON.stringify(settings), interval, now)
  }

  const opsTiles: Array<[string, string, string, string, Record<string, unknown>, Record<string, unknown>, number]> = [
    ['clocks', 'world-clocks', 'World Clocks', 'a1:a1', {
      zones: [
        { city: 'San Francisco', tz: 'America/Los_Angeles' },
        { city: 'New York', tz: 'America/New_York' },
        { city: 'Antwerp', tz: 'Europe/Brussels' },
        { city: 'Tokyo', tz: 'Asia/Tokyo' },
      ],
    }, {}, 60],
    ['deploys', 'deploy-feed', 'Production Deploys', 'b1:c2', {
      deploys: [
        { app: 'stacks-dashboard', env: 'prod', sha: '8f3c21a', duration: '42s', status: 'operational', ago: '6m ago' },
        { app: 'pantry-registry', env: 'prod', sha: '2a91e4b', duration: '1m 14s', status: 'operational', ago: '48m ago' },
        { app: 'statushq-edge', env: 'prod', sha: 'c74d09e', duration: '31s', status: 'operational', ago: '2h ago' },
      ],
    }, {}, 30],
    ['ops-uptime', 'uptime-status', 'Core Infrastructure', 'd1:e2', {
      overall: 'operational', avgLatencyMs: 31, uptimePct: 99.99,
      monitors: [
        { name: 'Edge Router EU-West', status: 'operational', latencyMs: 22, uptime: 100.0 },
        { name: 'Edge Router US-West', status: 'operational', latencyMs: 19, uptime: 99.99 },
        { name: 'SQLite Primary WAL', status: 'operational', latencyMs: 4, uptime: 100.0 },
        { name: 'Build Runner Mac Studio', status: 'operational', latencyMs: 48, uptime: 99.97 },
      ],
    }, {}, 30],
    ['tasks', 'tasks-markdown', 'Sprint Priorities', 'a2:a4', {
      completed: 5, total: 7,
      items: [
        { text: 'STX 2D CSS Grid IR & SVG Gradients', done: true },
        { text: 'Zig craft_native_grid_v2 C-ABI', done: true },
        { text: 'Craft macOS AppKit Grid + SVG', done: true },
        { text: 'Craft @craft-native/tvos UIKit Host', done: true },
        { text: 'Stacks buddy build:tvos CLI', done: true },
        { text: 'Apple TV Top Shelf Live KPIs', done: false },
        { text: 'Multi-Display Wallboard QA', done: false },
      ],
    }, {}, 60],
    ['ops-latency', 'metrics-sparkline', 'P95 API Latency', 'b3:c4', {
      label: 'Global P95', value: '34', unit: 'ms', delta: '-11.2%', trend: 'up',
      series: [49, 47, 45, 44, 42, 41, 39, 38, 37, 36, 35, 34],
    }, {}, 30],
    ['telemetry', 'system-telemetry', 'Host Telemetry', 'd3:e4', {
      cpuPct: 24, memoryPct: 48, diskPct: 61, uptimeHours: 142,
      loadSeries: [18, 22, 19, 27, 25, 21, 24],
    }, {}, 15],
  ]

  for (const [key, type, title, pos, data, settings, interval] of opsTiles) {
    insertTile.run(ops.id, key, type, title, pos, JSON.stringify(data), JSON.stringify(settings), interval, now)
  }
}
