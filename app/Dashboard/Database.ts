import { Database } from 'bun:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import {
  type AiConnectionMode,
  type AiUsageBucket,
  estimateAiCostUsd,
  formatCompactTokens,
  formatUsd,
  getAiProvider,
  listAiProviders,
  normalizeAiProvider,
} from './AiProviders'
import { detectGridCollisions, parseGridPosition } from './GridPosition'
import {
  decryptSecret,
  encryptSecret,
  generateIngestToken,
  generatePairingCode,
  maskSecret,
  sha256Hex,
  verifyTokenHash,
} from './SecretCipher'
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
  secretHint: string
  enabled: boolean
  lastSyncedAt: string | null
  lastError: string | null
}

export interface TeamMemberRecord {
  id: number
  slug: string
  name: string
  githubHandle: string
  avatarUrl: string
  role: string
  accentColor: string
  isActive: boolean
  sortOrder: number
  createdAt: string
  updatedAt: string
}

export interface AiAccountRecord {
  id: number
  memberId: number
  memberName?: string
  memberSlug?: string
  memberAvatarUrl?: string
  provider: string
  connectionMode: AiConnectionMode
  label: string
  externalAccountId: string
  config: Record<string, unknown>
  hasSecret: boolean
  secretHint: string
  hasIngestToken: boolean
  enabled: boolean
  lastSyncedAt: string | null
  lastSyncStatus: 'pending' | 'ok' | 'error'
  lastError: string | null
  createdAt: string
  updatedAt: string
}

export interface AiUsageSnapshotInput {
  bucketStart: string
  bucketEnd?: string
  windowKind?: 'hourly' | 'daily' | 'session'
  source?: AiConnectionMode
  model?: string
  inputTokens: number
  outputTokens: number
  cachedTokens?: number
  totalTokens?: number
  estimatedCostUsd?: number
  requestCount?: number
  sessionCount?: number
}

export interface AiProviderBreakdown {
  provider: string
  name: string
  tokens: string
  tokensRaw: number
  cost: string
  costUsd: number
  share: number
  color: string
  connectedCount: number
}

export interface AiDailyTrendPoint {
  date: string
  label: string
  tokens: string
  tokensRaw: number
  cost: string
  costUsd: number
  pct: number
}

export interface AiModelBreakdownEntry {
  model: string
  provider: string
  providerName: string
  color: string
  tokens: string
  tokensRaw: number
  cost: string
  costUsd: number
  share: number
}

export interface AiLeaderboardMember {
  rank: number
  id: number
  slug: string
  name: string
  githubHandle: string
  avatar: string
  role: string
  color: string
  active: boolean
  streakDays: number
  topModel: string
  connectedProviders: string[]
  tokens: string
  tokensRaw: number
  cost: string
  costUsd: number
  tokens24h: string
  tokens24hRaw: number
  cost24h: string
  cost24hUsd: number
  tokens7d: string
  tokens7dRaw: number
  cost7d: string
  cost7dUsd: number
  tokens30d: string
  tokens30dRaw: number
  cost30d: string
  cost30dUsd: number
  pct: number
  lastSyncedAt: string | null
  model: string
  providerMix: Array<{
    provider: string
    name: string
    tokens: string
    tokensRaw: number
    pct: number
    color: string
  }>
}

export interface AiBudgetStatus {
  monthlyBudgetUsd: number
  warnThresholdPct: number
  spend30dUsd: number
  remainingUsd: number
  usedPct: number
  status: 'ok' | 'warning' | 'exceeded'
}

export interface AiLeaderboardPayload extends Record<string, unknown> {
  activeWindow: '24h' | '7d' | '30d'
  hasConnectedAccounts: boolean
  connectedAccountsCount: number
  totalTokens: string
  totalTokensRaw: number
  totalCost: string
  totalCostUsd: number
  delta: string
  budget: AiBudgetStatus | null
  windows: {
    '24h': { totalTokens: string; totalTokensRaw: number; totalCost: string; totalCostUsd: number }
    '7d': { totalTokens: string; totalTokensRaw: number; totalCost: string; totalCostUsd: number }
    '30d': { totalTokens: string; totalTokensRaw: number; totalCost: string; totalCostUsd: number }
  }
  models: AiProviderBreakdown[]
  providers: AiProviderBreakdown[]
  modelBreakdown: AiModelBreakdownEntry[]
  dailyTrend: AiDailyTrendPoint[]
  series: number[]
  members: AiLeaderboardMember[]
  updatedAt: string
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

    CREATE TABLE IF NOT EXISTS team_members (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      slug TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      github_handle TEXT NOT NULL DEFAULT '',
      avatar_url TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL DEFAULT 'Engineer',
      accent_color TEXT NOT NULL DEFAULT '#0A84FF',
      is_active INTEGER NOT NULL DEFAULT 1,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS ai_accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      member_id INTEGER NOT NULL REFERENCES team_members(id) ON DELETE CASCADE,
      provider TEXT NOT NULL,
      connection_mode TEXT NOT NULL DEFAULT 'cloud_api',
      label TEXT NOT NULL DEFAULT '',
      external_account_id TEXT NOT NULL DEFAULT '',
      config_json TEXT NOT NULL DEFAULT '{}',
      secret_ciphertext TEXT,
      secret_hint TEXT NOT NULL DEFAULT '',
      ingest_token_hash TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      last_synced_at TEXT,
      last_sync_status TEXT NOT NULL DEFAULT 'pending',
      last_error TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_ai_accounts_member ON ai_accounts(member_id, provider);

    CREATE TABLE IF NOT EXISTS ai_usage_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id INTEGER NOT NULL REFERENCES ai_accounts(id) ON DELETE CASCADE,
      member_id INTEGER NOT NULL REFERENCES team_members(id) ON DELETE CASCADE,
      provider TEXT NOT NULL,
      bucket_start TEXT NOT NULL,
      bucket_end TEXT NOT NULL,
      window_kind TEXT NOT NULL DEFAULT 'hourly',
      source TEXT NOT NULL DEFAULT 'cloud_api',
      model TEXT NOT NULL DEFAULT '',
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cached_tokens INTEGER NOT NULL DEFAULT 0,
      total_tokens INTEGER NOT NULL DEFAULT 0,
      estimated_cost_usd REAL NOT NULL DEFAULT 0,
      request_count INTEGER NOT NULL DEFAULT 0,
      session_count INTEGER NOT NULL DEFAULT 0,
      recorded_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(account_id, bucket_start, window_kind, model)
    );
    CREATE INDEX IF NOT EXISTS idx_ai_usage_lookup ON ai_usage_snapshots(member_id, provider, bucket_start);
    CREATE INDEX IF NOT EXISTS idx_ai_usage_time ON ai_usage_snapshots(bucket_start, account_id);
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

function mapTeamMember(row: Record<string, any>): TeamMemberRecord {
  return {
    id: Number(row.id),
    slug: String(row.slug),
    name: String(row.name),
    githubHandle: String(row.github_handle ?? ''),
    avatarUrl: String(row.avatar_url ?? ''),
    role: String(row.role ?? 'Engineer'),
    accentColor: String(row.accent_color ?? '#0A84FF'),
    isActive: Boolean(row.is_active),
    sortOrder: Number(row.sort_order ?? 0),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  }
}

function mapAiAccount(row: Record<string, any>): AiAccountRecord {
  let config: Record<string, unknown> = {}
  try { config = JSON.parse(String(row.config_json || '{}')) }
  catch {}
  return {
    id: Number(row.id),
    memberId: Number(row.member_id),
    ...(row.member_name !== undefined ? { memberName: String(row.member_name) } : {}),
    ...(row.member_slug !== undefined ? { memberSlug: String(row.member_slug) } : {}),
    ...(row.member_avatar_url !== undefined ? { memberAvatarUrl: String(row.member_avatar_url) } : {}),
    provider: String(row.provider),
    connectionMode: (row.connection_mode === 'local_cli' ? 'local_cli' : 'cloud_api'),
    label: String(row.label ?? ''),
    externalAccountId: String(row.external_account_id ?? ''),
    config,
    hasSecret: Boolean(row.secret_ciphertext),
    secretHint: String(row.secret_hint ?? ''),
    hasIngestToken: Boolean(row.ingest_token_hash),
    enabled: Boolean(row.enabled),
    lastSyncedAt: row.last_synced_at ? String(row.last_synced_at) : null,
    lastSyncStatus: (row.last_sync_status === 'ok' || row.last_sync_status === 'error') ? row.last_sync_status : 'pending',
    lastError: row.last_error ? String(row.last_error) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  }
}

function slugify(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
}

function slugifyMember(name: string): string {
  const base = slugify(name)
  return base || 'member'
}

// ============================================================================
// Team Members CRUD
// ============================================================================

export function seedDefaultTeamMembers(db: Database): void {
  const existing = (db.query('SELECT COUNT(*) as c FROM team_members').get() as { c: number }).c
  if (existing > 0) return

  const now = new Date().toISOString()
  db.query(`
    INSERT INTO team_members (slug, name, github_handle, avatar_url, role, accent_color, is_active, sort_order, created_at, updated_at)
    VALUES
      ('chris', 'Chris', 'chrisbbreuer', '/assets/avatars/chris.jpg', 'Founder & Core', '#0A84FF', 1, 0, ?, ?),
      ('glenn', 'Glenn', 'glennmichael123', '/assets/avatars/glenn.jpg', 'Core', '#30D158', 1, 1, ?, ?)
  `).run(now, now, now, now)
}

export function listTeamMembers(db: Database): TeamMemberRecord[] {
  const rows = db.query('SELECT * FROM team_members ORDER BY sort_order ASC, id ASC').all() as Record<string, any>[]
  return rows.map(mapTeamMember)
}

export function getTeamMemberById(db: Database, id: number): TeamMemberRecord | null {
  const row = db.query('SELECT * FROM team_members WHERE id = ?').get(id) as Record<string, any> | null
  return row ? mapTeamMember(row) : null
}

export function createTeamMember(db: Database, input: {
  name: string
  slug?: string
  githubHandle?: string
  avatarUrl?: string
  role?: string
  accentColor?: string
}): TeamMemberRecord {
  const now = new Date().toISOString()
  const baseSlug = slugifyMember(input.slug || input.githubHandle || input.name)
  let slug = baseSlug
  let suffix = 2
  while (db.query('SELECT 1 FROM team_members WHERE slug = ?').get(slug)) {
    slug = `${baseSlug}-${suffix++}`
  }

  const maxSort = (db.query('SELECT COALESCE(MAX(sort_order), -1) as m FROM team_members').get() as { m: number }).m
  const handle = (input.githubHandle ?? '').replace(/^@/, '').trim()
  const avatarUrl = (input.avatarUrl ?? '').trim() || (handle ? `https://github.com/${encodeURIComponent(handle)}.png?size=96` : '')
  const role = (input.role ?? '').trim() || 'Engineer'
  const accentColor = (input.accentColor ?? '').trim() || '#64D2FF'

  const inserted = db.query(`
    INSERT INTO team_members (slug, name, github_handle, avatar_url, role, accent_color, is_active, sort_order, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
    RETURNING *
  `).get(slug, input.name.trim(), handle, avatarUrl, role, accentColor, maxSort + 1, now, now) as Record<string, any>

  return mapTeamMember(inserted)
}

export function updateTeamMember(db: Database, id: number, patch: {
  name?: string
  githubHandle?: string
  avatarUrl?: string
  role?: string
  accentColor?: string
  isActive?: boolean
}): TeamMemberRecord | null {
  const existing = getTeamMemberById(db, id)
  if (!existing) return null
  const now = new Date().toISOString()
  const nextName = patch.name !== undefined ? patch.name.trim() : existing.name
  const nextHandle = patch.githubHandle !== undefined ? patch.githubHandle.replace(/^@/, '').trim() : existing.githubHandle
  const nextAvatar = patch.avatarUrl !== undefined ? patch.avatarUrl.trim() : existing.avatarUrl
  const nextRole = patch.role !== undefined ? patch.role.trim() : existing.role
  const nextColor = patch.accentColor !== undefined ? patch.accentColor.trim() : existing.accentColor
  const nextActive = patch.isActive !== undefined ? (patch.isActive ? 1 : 0) : (existing.isActive ? 1 : 0)

  const row = db.query(`
    UPDATE team_members
    SET name = ?, github_handle = ?, avatar_url = ?, role = ?, accent_color = ?, is_active = ?, updated_at = ?
    WHERE id = ?
    RETURNING *
  `).get(nextName, nextHandle, nextAvatar, nextRole, nextColor, nextActive, now, id) as Record<string, any> | null

  return row ? mapTeamMember(row) : null
}

export function deleteTeamMember(db: Database, id: number): boolean {
  const result = db.query('DELETE FROM team_members WHERE id = ?').run(id)
  return result.changes > 0
}

// ============================================================================
// AI Accounts CRUD & Encrypted Credential Management
// ============================================================================

export function listAiAccounts(db: Database, memberId?: number): AiAccountRecord[] {
  const sql = `
    SELECT a.*, m.name AS member_name, m.slug AS member_slug, m.avatar_url AS member_avatar_url
    FROM ai_accounts a
    JOIN team_members m ON m.id = a.member_id
    ${memberId !== undefined ? 'WHERE a.member_id = ?' : ''}
    ORDER BY m.sort_order ASC, a.id ASC
  `
  const rows = (memberId !== undefined ? db.query(sql).all(memberId) : db.query(sql).all()) as Record<string, any>[]
  return rows.map(mapAiAccount)
}

export function getAiAccountById(db: Database, id: number): AiAccountRecord | null {
  const row = db.query(`
    SELECT a.*, m.name AS member_name, m.slug AS member_slug, m.avatar_url AS member_avatar_url
    FROM ai_accounts a
    JOIN team_members m ON m.id = a.member_id
    WHERE a.id = ?
  `).get(id) as Record<string, any> | null
  return row ? mapAiAccount(row) : null
}

/** Internal-only helper: decrypts stored API key/OAuth token in memory. Never expose to HTTP responses or logs. */
export function getAiAccountSecret(db: Database, id: number, appKey?: string): string | null {
  const row = db.query('SELECT secret_ciphertext FROM ai_accounts WHERE id = ?').get(id) as { secret_ciphertext: string | null } | null
  if (!row?.secret_ciphertext) return null
  return decryptSecret(row.secret_ciphertext, appKey)
}

export function createAiAccount(db: Database, input: {
  memberId: number
  provider: string
  connectionMode: AiConnectionMode
  label?: string
  externalAccountId?: string
  config?: Record<string, unknown>
  secret?: string
  enabled?: boolean
}, appKey?: string): { account: AiAccountRecord; ingestToken: string } {
  const canonical = normalizeAiProvider(input.provider)
  if (!canonical) throw new Error(`Unsupported AI provider "${input.provider}".`)
  const member = getTeamMemberById(db, input.memberId)
  if (!member) throw new Error(`Team member ${input.memberId} not found.`)

  const providerDef = getAiProvider(canonical)
  const now = new Date().toISOString()
  const cleanSecret = (input.secret ?? '').trim()
  const ciphertext = cleanSecret ? encryptSecret(cleanSecret, appKey) : null
  const secretHint = cleanSecret ? maskSecret(cleanSecret) : ''
  const ingestToken = generateIngestToken()
  const ingestHash = sha256Hex(ingestToken)
  const label = (input.label ?? '').trim() || `${member.name} · ${providerDef?.shortName ?? canonical}`

  const inserted = db.query(`
    INSERT INTO ai_accounts (
      member_id, provider, connection_mode, label, external_account_id, config_json,
      secret_ciphertext, secret_hint, ingest_token_hash, enabled, last_sync_status, created_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
    RETURNING id
  `).get(
    input.memberId,
    canonical,
    input.connectionMode,
    label,
    (input.externalAccountId ?? '').trim(),
    JSON.stringify(input.config ?? {}),
    ciphertext,
    secretHint,
    ingestHash,
    input.enabled === false ? 0 : 1,
    now,
    now,
  ) as { id: number }

  const account = getAiAccountById(db, inserted.id)!
  return { account, ingestToken }
}

export function updateAiAccount(db: Database, id: number, patch: {
  label?: string
  connectionMode?: AiConnectionMode
  externalAccountId?: string
  config?: Record<string, unknown>
  secret?: string
  enabled?: boolean
}, appKey?: string): AiAccountRecord | null {
  const existingRow = db.query('SELECT * FROM ai_accounts WHERE id = ?').get(id) as Record<string, any> | null
  if (!existingRow) return null
  const now = new Date().toISOString()

  let nextCipher = existingRow.secret_ciphertext as string | null
  let nextHint = String(existingRow.secret_hint ?? '')
  if (patch.secret !== undefined) {
    const clean = patch.secret.trim()
    nextCipher = clean ? encryptSecret(clean, appKey) : null
    nextHint = clean ? maskSecret(clean) : ''
  }

  const nextLabel = patch.label !== undefined ? patch.label.trim() : String(existingRow.label ?? '')
  const nextMode = patch.connectionMode ?? (existingRow.connection_mode === 'local_cli' ? 'local_cli' : 'cloud_api')
  const nextExt = patch.externalAccountId !== undefined ? patch.externalAccountId.trim() : String(existingRow.external_account_id ?? '')
  const nextConfig = patch.config !== undefined ? JSON.stringify(patch.config) : String(existingRow.config_json ?? '{}')
  const nextEnabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : Number(existingRow.enabled ?? 1)

  db.query(`
    UPDATE ai_accounts
    SET label = ?, connection_mode = ?, external_account_id = ?, config_json = ?,
        secret_ciphertext = ?, secret_hint = ?, enabled = ?, updated_at = ?
    WHERE id = ?
  `).run(nextLabel, nextMode, nextExt, nextConfig, nextCipher, nextHint, nextEnabled, now, id)

  return getAiAccountById(db, id)
}

export function deleteAiAccount(db: Database, id: number): boolean {
  const result = db.query('DELETE FROM ai_accounts WHERE id = ?').run(id)
  return result.changes > 0
}

export function rotateAiAccountIngestToken(db: Database, id: number): { account: AiAccountRecord; ingestToken: string } | null {
  const existing = getAiAccountById(db, id)
  if (!existing) return null
  const ingestToken = generateIngestToken()
  const now = new Date().toISOString()
  db.query('UPDATE ai_accounts SET ingest_token_hash = ?, updated_at = ? WHERE id = ?')
    .run(sha256Hex(ingestToken), now, id)
  const updated = getAiAccountById(db, id)!
  return { account: updated, ingestToken }
}

export function verifyAiAccountIngestToken(db: Database, accountId: number, token: string): boolean {
  const row = db.query('SELECT ingest_token_hash, enabled FROM ai_accounts WHERE id = ?').get(accountId) as { ingest_token_hash: string | null; enabled: number } | null
  if (!row || !row.enabled || !row.ingest_token_hash) return false
  return verifyTokenHash(token, row.ingest_token_hash)
}

export function markAiAccountSyncStatus(
  db: Database,
  accountId: number,
  status: 'ok' | 'error' | 'pending',
  errorMessage: string | null = null,
): AiAccountRecord | null {
  const now = new Date().toISOString()
  db.query(`
    UPDATE ai_accounts
    SET last_sync_status = ?, last_error = ?, last_synced_at = CASE WHEN ? = 'ok' THEN ? ELSE last_synced_at END, updated_at = ?
    WHERE id = ?
  `).run(status, errorMessage, status, now, now, accountId)
  return getAiAccountById(db, accountId)
}

// ============================================================================
// AI Usage Snapshots & Live Leaderboard Aggregation
// ============================================================================

export function recordAiUsageSnapshots(
  db: Database,
  accountId: number,
  snapshots: ReadonlyArray<AiUsageSnapshotInput | AiUsageBucket>,
): { inserted: number; account: AiAccountRecord } {
  const account = getAiAccountById(db, accountId)
  if (!account) throw new Error(`AI account ${accountId} not found.`)

  const now = new Date().toISOString()
  const upsert = db.query(`
    INSERT INTO ai_usage_snapshots (
      account_id, member_id, provider, bucket_start, bucket_end, window_kind, source,
      model, input_tokens, output_tokens, cached_tokens, total_tokens,
      estimated_cost_usd, request_count, session_count, recorded_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(account_id, bucket_start, window_kind, model) DO UPDATE SET
      bucket_end = excluded.bucket_end,
      source = excluded.source,
      input_tokens = excluded.input_tokens,
      output_tokens = excluded.output_tokens,
      cached_tokens = excluded.cached_tokens,
      total_tokens = excluded.total_tokens,
      estimated_cost_usd = excluded.estimated_cost_usd,
      request_count = excluded.request_count,
      session_count = excluded.session_count,
      recorded_at = excluded.recorded_at
  `)

  const tx = db.transaction((items: ReadonlyArray<AiUsageSnapshotInput | AiUsageBucket>) => {
    let count = 0
    for (const item of items) {
      const startMs = Date.parse(item.bucketStart)
      if (!Number.isFinite(startMs)) continue
      const bucketStart = new Date(startMs).toISOString()
      const endMs = item.bucketEnd ? Date.parse(item.bucketEnd) : startMs + 3_600_000
      const bucketEnd = new Date(Number.isFinite(endMs) ? endMs : startMs + 3_600_000).toISOString()
      const windowKind = item.windowKind ?? 'hourly'
      const source = item.source ?? account.connectionMode
      const model = (item.model ?? '').trim().slice(0, 120) || account.provider
      const inputTokens = Math.max(0, Math.round(item.inputTokens || 0))
      const outputTokens = Math.max(0, Math.round(item.outputTokens || 0))
      const cachedTokens = Math.max(0, Math.round(item.cachedTokens || 0))
      const totalTokens = Math.max(inputTokens + outputTokens + cachedTokens, Math.round(item.totalTokens || 0))
      const estimatedCostUsd = typeof item.estimatedCostUsd === 'number' && Number.isFinite(item.estimatedCostUsd)
        ? Math.max(0, Math.round(item.estimatedCostUsd * 10_000) / 10_000)
        : estimateAiCostUsd(account.provider, inputTokens, outputTokens, cachedTokens, model)
      const requestCount = Math.max(0, Math.round(item.requestCount ?? 1))
      const sessionCount = Math.max(0, Math.round(item.sessionCount ?? 1))

      upsert.run(
        account.id,
        account.memberId,
        account.provider,
        bucketStart,
        bucketEnd,
        windowKind,
        source,
        model,
        inputTokens,
        outputTokens,
        cachedTokens,
        totalTokens,
        estimatedCostUsd,
        requestCount,
        sessionCount,
        now,
      )
      count++
    }
    db.query('UPDATE ai_accounts SET last_synced_at = ?, last_sync_status = ?, last_error = NULL, updated_at = ? WHERE id = ?')
      .run(now, 'ok', now, account.id)
    return count
  })

  const inserted = tx(snapshots)
  return { inserted, account: getAiAccountById(db, accountId)! }
}

export function buildAiLeaderboard(
  db: Database,
  options: { window?: '24h' | '7d' | '30d'; now?: Date } = {},
): AiLeaderboardPayload {
  const now = options.now ?? new Date()
  const nowMs = now.getTime()
  const activeWindow = options.window ?? '24h'

  const iso24h = new Date(nowMs - 24 * 3_600_000).toISOString()
  const iso48h = new Date(nowMs - 48 * 3_600_000).toISOString()
  const iso7d = new Date(nowMs - 7 * 86_400_000).toISOString()
  const iso30d = new Date(nowMs - 30 * 86_400_000).toISOString()
  const activeCutoffMs = nowMs - 2 * 3_600_000

  const members = listTeamMembers(db).filter(m => m.isActive)
  const accounts = listAiAccounts(db).filter(a => a.enabled)
  const registeredProviders = listAiProviders()

  const snapshots = db.query(`
    SELECT member_id, provider, model, bucket_start, total_tokens, estimated_cost_usd
    FROM ai_usage_snapshots
    WHERE bucket_start >= ?
  `).all(iso30d) as Array<{
    member_id: number
    provider: string
    model: string
    bucket_start: string
    total_tokens: number
    estimated_cost_usd: number
  }>

  const accountsByMember = new Map<number, AiAccountRecord[]>()
  const connectedCountByProvider = new Map<string, number>()
  for (const acct of accounts) {
    const list = accountsByMember.get(acct.memberId) ?? []
    list.push(acct)
    accountsByMember.set(acct.memberId, list)
    connectedCountByProvider.set(acct.provider, (connectedCountByProvider.get(acct.provider) ?? 0) + 1)
  }

  interface MemberTotals {
    t24h: number; c24h: number
    t7d: number; c7d: number
    t30d: number; c30d: number
    byProvider: Map<string, { tokens: number; cost: number }>
    byModel: Map<string, number>
    activeDays: Set<string>
  }
  const memberStats = new Map<number, MemberTotals>()
  const ensureMemberStats = (id: number): MemberTotals => {
    let s = memberStats.get(id)
    if (!s) {
      s = { t24h: 0, c24h: 0, t7d: 0, c7d: 0, t30d: 0, c30d: 0, byProvider: new Map(), byModel: new Map(), activeDays: new Set() }
      memberStats.set(id, s)
    }
    return s
  }

  let team24hTokens = 0; let team24hCost = 0
  let prev24hTokens = 0
  let team7dTokens = 0; let team7dCost = 0
  let team30dTokens = 0; let team30dCost = 0
  const teamByProvider = new Map<string, { tokens: number; cost: number }>()
  const teamByModel = new Map<string, { model: string; provider: string; tokens: number; cost: number }>()
  const dailySeries = [0, 0, 0, 0, 0, 0, 0]
  const trendDays = activeWindow === '30d' ? 14 : 7
  const trendBuckets = new Map<string, { tokens: number; cost: number }>()
  const trendDates: string[] = []
  for (let i = trendDays - 1; i >= 0; i--) {
    const d = new Date(nowMs - i * 86_400_000).toISOString().slice(0, 10)
    trendDates.push(d)
    trendBuckets.set(d, { tokens: 0, cost: 0 })
  }

  const activeCutoffIso = activeWindow === '30d' ? iso30d : activeWindow === '7d' ? iso7d : iso24h

  for (const snap of snapshots) {
    const tokens = Math.max(0, Number(snap.total_tokens) || 0)
    const cost = Math.max(0, Number(snap.estimated_cost_usd) || 0)
    const ts = snap.bucket_start
    const dayKey = ts.slice(0, 10)
    const ms = ensureMemberStats(snap.member_id)

    if (tokens > 0 && dayKey.length === 10) {
      ms.activeDays.add(dayKey)
    }

    ms.t30d += tokens
    ms.c30d += cost
    team30dTokens += tokens
    team30dCost += cost

    const trendEntry = trendBuckets.get(dayKey)
    if (trendEntry) {
      trendEntry.tokens += tokens
      trendEntry.cost += cost
    }

    if (ts >= iso7d) {
      ms.t7d += tokens
      ms.c7d += cost
      team7dTokens += tokens
      team7dCost += cost
      const daysAgo = Math.floor((nowMs - Date.parse(ts)) / 86_400_000)
      if (daysAgo >= 0 && daysAgo < 7) {
        const idx = 6 - daysAgo
        dailySeries[idx] = (dailySeries[idx] ?? 0) + tokens
      }
    }
    if (ts >= iso24h) {
      ms.t24h += tokens
      ms.c24h += cost
      team24hTokens += tokens
      team24hCost += cost
    }
    else if (ts >= iso48h) {
      prev24hTokens += tokens
    }

    if (ts >= activeCutoffIso) {
      const mp = ms.byProvider.get(snap.provider) ?? { tokens: 0, cost: 0 }
      mp.tokens += tokens
      mp.cost += cost
      ms.byProvider.set(snap.provider, mp)

      const tp = teamByProvider.get(snap.provider) ?? { tokens: 0, cost: 0 }
      tp.tokens += tokens
      tp.cost += cost
      teamByProvider.set(snap.provider, tp)

      const modelName = (snap.model || '').trim() || getAiProvider(snap.provider)?.shortName || snap.provider
      ms.byModel.set(modelName, (ms.byModel.get(modelName) ?? 0) + tokens)
      const modelKey = `${snap.provider}::${modelName}`
      const tm = teamByModel.get(modelKey) ?? { model: modelName, provider: snap.provider, tokens: 0, cost: 0 }
      tm.tokens += tokens
      tm.cost += cost
      teamByModel.set(modelKey, tm)
    }
  }

  const activeTotalTokens = activeWindow === '30d' ? team30dTokens : activeWindow === '7d' ? team7dTokens : team24hTokens
  const activeTotalCost = activeWindow === '30d' ? team30dCost : activeWindow === '7d' ? team7dCost : team24hCost

  let delta = 'Live'
  if (prev24hTokens > 0 && team24hTokens > 0) {
    const pct = ((team24hTokens - prev24hTokens) / prev24hTokens) * 100
    delta = `${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%`
  }
  else if (team24hTokens > 0) {
    delta = '+100%'
  }
  else if (accounts.length === 0) {
    delta = 'Unlinked'
  }

  const providerIds = new Set<string>(registeredProviders.map(p => p.id))
  for (const key of teamByProvider.keys()) providerIds.add(key)

  const providers: AiProviderBreakdown[] = [...providerIds].map((pid) => {
    const meta = getAiProvider(pid)
    const totals = teamByProvider.get(pid) ?? { tokens: 0, cost: 0 }
    const share = activeTotalTokens > 0 ? Math.round((totals.tokens / activeTotalTokens) * 100) : 0
    return {
      provider: pid,
      name: meta?.shortName ?? pid,
      tokens: formatCompactTokens(totals.tokens),
      tokensRaw: totals.tokens,
      cost: formatUsd(totals.cost),
      costUsd: Math.round(totals.cost * 100) / 100,
      share,
      color: meta?.color ?? '#64D2FF',
      connectedCount: connectedCountByProvider.get(pid) ?? 0,
    }
  })

  const computeStreakDays = (activeDays: Set<string>): number => {
    const todayKey = new Date(nowMs).toISOString().slice(0, 10)
    const yesterdayKey = new Date(nowMs - 86_400_000).toISOString().slice(0, 10)
    let cursorOffset = activeDays.has(todayKey) ? 0 : activeDays.has(yesterdayKey) ? 1 : -1
    if (cursorOffset < 0) return 0
    let streak = 0
    while (cursorOffset < 30) {
      const key = new Date(nowMs - cursorOffset * 86_400_000).toISOString().slice(0, 10)
      if (!activeDays.has(key)) break
      streak++
      cursorOffset++
    }
    return streak
  }

  // Build ranked member entries
  const rawMembers = members.map((m) => {
    const s = memberStats.get(m.id) ?? { t24h: 0, c24h: 0, t7d: 0, c7d: 0, t30d: 0, c30d: 0, byProvider: new Map(), byModel: new Map(), activeDays: new Set<string>() }
    const memberAccounts = accountsByMember.get(m.id) ?? []
    const connectedProviders = [...new Set(memberAccounts.map(a => a.provider))]
    const lastSyncedAt = memberAccounts
      .map(a => a.lastSyncedAt)
      .filter((v): v is string => Boolean(v))
      .sort()
      .pop() ?? null
    const syncedRecently = lastSyncedAt ? Date.parse(lastSyncedAt) >= activeCutoffMs : false
    const active = syncedRecently || s.t24h > 0
    const streakDays = computeStreakDays(s.activeDays)
    const topModelEntry = [...s.byModel.entries()].sort((a, b) => b[1] - a[1])[0]
    const topModel = topModelEntry ? topModelEntry[0] : ''

    const selectedTokens = activeWindow === '30d' ? s.t30d : activeWindow === '7d' ? s.t7d : s.t24h
    const selectedCost = activeWindow === '30d' ? s.c30d : activeWindow === '7d' ? s.c7d : s.c24h

    const providerMix = providers.map((p) => {
      const mp = s.byProvider.get(p.provider) ?? { tokens: 0, cost: 0 }
      const pct = selectedTokens > 0 ? Math.round((mp.tokens / selectedTokens) * 100) : 0
      return {
        provider: p.provider,
        name: p.name,
        tokens: formatCompactTokens(mp.tokens),
        tokensRaw: mp.tokens,
        pct,
        color: p.color,
      }
    })

    const activeProviderNames = connectedProviders.map(pid => getAiProvider(pid)?.shortName ?? pid)
    return {
      rank: 0,
      id: m.id,
      slug: m.slug,
      name: m.name,
      githubHandle: m.githubHandle,
      avatar: m.avatarUrl,
      role: m.role,
      color: m.accentColor,
      active,
      streakDays,
      topModel,
      connectedProviders,
      tokens: formatCompactTokens(selectedTokens),
      tokensRaw: selectedTokens,
      cost: formatUsd(selectedCost),
      costUsd: Math.round(selectedCost * 100) / 100,
      tokens24h: formatCompactTokens(s.t24h),
      tokens24hRaw: s.t24h,
      cost24h: formatUsd(s.c24h),
      cost24hUsd: Math.round(s.c24h * 100) / 100,
      tokens7d: formatCompactTokens(s.t7d),
      tokens7dRaw: s.t7d,
      cost7d: formatUsd(s.c7d),
      cost7dUsd: Math.round(s.c7d * 100) / 100,
      tokens30d: formatCompactTokens(s.t30d),
      tokens30dRaw: s.t30d,
      cost30d: formatUsd(s.c30d),
      cost30dUsd: Math.round(s.c30d * 100) / 100,
      pct: 0,
      lastSyncedAt,
      model: activeProviderNames.length > 0 ? activeProviderNames.join(' · ') : 'Not connected',
      providerMix,
      _sortOrder: m.sortOrder,
    }
  })

  rawMembers.sort((a, b) =>
    (b.tokensRaw - a.tokensRaw)
    || (b.tokens7dRaw - a.tokens7dRaw)
    || (b.tokens30dRaw - a.tokens30dRaw)
    || (b.connectedProviders.length - a.connectedProviders.length)
    || (a._sortOrder - b._sortOrder),
  )

  const leaderTokens = Math.max(1, rawMembers[0]?.tokensRaw ?? 0)
  const rankedMembers: AiLeaderboardMember[] = rawMembers.map((entry, idx) => ({
    rank: idx + 1,
    id: entry.id,
    slug: entry.slug,
    name: entry.name,
    githubHandle: entry.githubHandle,
    avatar: entry.avatar,
    role: entry.role,
    color: entry.color,
    active: entry.active,
    streakDays: entry.streakDays,
    topModel: entry.topModel,
    connectedProviders: entry.connectedProviders,
    tokens: entry.tokens,
    tokensRaw: entry.tokensRaw,
    cost: entry.cost,
    costUsd: entry.costUsd,
    tokens24h: entry.tokens24h,
    tokens24hRaw: entry.tokens24hRaw,
    cost24h: entry.cost24h,
    cost24hUsd: entry.cost24hUsd,
    tokens7d: entry.tokens7d,
    tokens7dRaw: entry.tokens7dRaw,
    cost7d: entry.cost7d,
    cost7dUsd: entry.cost7dUsd,
    tokens30d: entry.tokens30d,
    tokens30dRaw: entry.tokens30dRaw,
    cost30d: entry.cost30d,
    cost30dUsd: entry.cost30dUsd,
    pct: entry.tokensRaw > 0 ? Math.max(6, Math.round((entry.tokensRaw / leaderTokens) * 100)) : 0,
    lastSyncedAt: entry.lastSyncedAt,
    model: entry.model,
    providerMix: entry.providerMix,
  }))

  const peakTrendTokens = Math.max(1, ...trendDates.map(d => trendBuckets.get(d)?.tokens ?? 0))
  const dailyTrend: AiDailyTrendPoint[] = trendDates.map((date) => {
    const entry = trendBuckets.get(date) ?? { tokens: 0, cost: 0 }
    const dt = new Date(`${date}T00:00:00Z`)
    const label = dt.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })
    return {
      date,
      label,
      tokens: formatCompactTokens(entry.tokens),
      tokensRaw: entry.tokens,
      cost: formatUsd(entry.cost),
      costUsd: Math.round(entry.cost * 100) / 100,
      pct: entry.tokens > 0 ? Math.max(8, Math.round((entry.tokens / peakTrendTokens) * 100)) : 0,
    }
  })

  const modelBreakdown: AiModelBreakdownEntry[] = [...teamByModel.values()]
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, 6)
    .map((m) => {
      const meta = getAiProvider(m.provider)
      return {
        model: m.model,
        provider: m.provider,
        providerName: meta?.shortName ?? m.provider,
        color: meta?.color ?? '#64D2FF',
        tokens: formatCompactTokens(m.tokens),
        tokensRaw: m.tokens,
        cost: formatUsd(m.cost),
        costUsd: Math.round(m.cost * 100) / 100,
        share: activeTotalTokens > 0 ? Math.max(1, Math.round((m.tokens / activeTotalTokens) * 100)) : 0,
      }
    })

  const budgetRow = getIntegrationByProvider(db, 'ai-budget')
  let budget: AiBudgetStatus | null = null
  if (budgetRow && budgetRow.enabled) {
    const monthlyBudgetUsd = Number(budgetRow.config?.monthlyBudgetUsd ?? 0)
    if (Number.isFinite(monthlyBudgetUsd) && monthlyBudgetUsd > 0) {
      const warnThresholdPct = Math.max(1, Math.min(100, Math.round(Number(budgetRow.config?.warnThresholdPct ?? 80) || 80)))
      const spend30dUsd = Math.round(team30dCost * 100) / 100
      const usedPct = Math.round((spend30dUsd / monthlyBudgetUsd) * 100)
      const remainingUsd = Math.round(Math.max(0, monthlyBudgetUsd - spend30dUsd) * 100) / 100
      const status: AiBudgetStatus['status'] = usedPct >= 100 ? 'exceeded' : usedPct >= warnThresholdPct ? 'warning' : 'ok'
      budget = { monthlyBudgetUsd, warnThresholdPct, spend30dUsd, remainingUsd, usedPct, status }
    }
  }

  return {
    activeWindow,
    hasConnectedAccounts: accounts.length > 0,
    connectedAccountsCount: accounts.length,
    totalTokens: formatCompactTokens(activeTotalTokens),
    totalTokensRaw: activeTotalTokens,
    totalCost: formatUsd(activeTotalCost),
    totalCostUsd: Math.round(activeTotalCost * 100) / 100,
    delta,
    budget,
    windows: {
      '24h': {
        totalTokens: formatCompactTokens(team24hTokens),
        totalTokensRaw: team24hTokens,
        totalCost: formatUsd(team24hCost),
        totalCostUsd: Math.round(team24hCost * 100) / 100,
      },
      '7d': {
        totalTokens: formatCompactTokens(team7dTokens),
        totalTokensRaw: team7dTokens,
        totalCost: formatUsd(team7dCost),
        totalCostUsd: Math.round(team7dCost * 100) / 100,
      },
      '30d': {
        totalTokens: formatCompactTokens(team30dTokens),
        totalTokensRaw: team30dTokens,
        totalCost: formatUsd(team30dCost),
        totalCostUsd: Math.round(team30dCost * 100) / 100,
      },
    },
    models: providers,
    providers,
    modelBreakdown,
    dailyTrend,
    series: dailySeries.map(v => Math.round((v / 1_000_000) * 100) / 100),
    members: rankedMembers,
    updatedAt: now.toISOString(),
  }
}

export function syncAiLeaderboardTile(db: Database, boardSlug = 'studio'): { tile: TileRecord | null; leaderboard: AiLeaderboardPayload } {
  const leaderboard = buildAiLeaderboard(db, { window: '24h' })
  const tile = putTileData(db, boardSlug, 'ai-tokens', leaderboard, 'ok', null)
  if (tile) {
    recordTileSnapshot(db, tile.id, 'ai_tokens_24h', leaderboard.totalTokensRaw)
    tileBus.publish({
      type: 'leaderboard.updated',
      boardSlug,
      tileKey: 'ai-tokens',
      revision: tile.revision,
      payload: leaderboard,
      timestamp: leaderboard.updatedAt,
    })
  }
  return { tile, leaderboard }
}

export interface TeamMemberAiDetail {
  window: '24h' | '7d' | '30d'
  member: AiLeaderboardMember
  accounts: Array<{
    id: number
    provider: string
    connectionMode: AiConnectionMode
    label: string
    lastSyncStatus: 'pending' | 'ok' | 'error'
    lastSyncedAt: string | null
    enabled: boolean
  }>
  dailyTrend: AiDailyTrendPoint[]
  modelBreakdown: Array<AiModelBreakdownEntry & { requestCount: number }>
  updatedAt: string
}

export function getTeamMemberAiDetail(
  db: Database,
  memberId: number,
  options?: { window?: '24h' | '7d' | '30d'; now?: Date },
): TeamMemberAiDetail | null {
  const window = options?.window ?? '7d'
  const now = options?.now ?? new Date()
  const nowMs = now.getTime()
  const board = buildAiLeaderboard(db, { window, now })
  const member = board.members.find(m => m.id === memberId)
  if (!member) return null

  const accounts = listAiAccounts(db, memberId).map(a => ({
    id: a.id,
    provider: a.provider,
    connectionMode: a.connectionMode,
    label: a.label,
    lastSyncStatus: a.lastSyncStatus,
    lastSyncedAt: a.lastSyncedAt,
    enabled: a.enabled,
  }))

  const isoWindow = new Date(
    nowMs - (window === '30d' ? 30 * 86_400_000 : window === '7d' ? 7 * 86_400_000 : 24 * 3_600_000),
  ).toISOString()
  const iso14d = new Date(nowMs - 14 * 86_400_000).toISOString()
  const queryStart = isoWindow < iso14d ? isoWindow : iso14d

  const snaps = db.query(`
    SELECT provider, model, bucket_start, total_tokens, estimated_cost_usd, request_count
    FROM ai_usage_snapshots
    WHERE member_id = ? AND bucket_start >= ?
  `).all(memberId, queryStart) as Array<{
    provider: string
    model: string
    bucket_start: string
    total_tokens: number
    estimated_cost_usd: number
    request_count: number
  }>

  const trendDates: string[] = []
  const trendMap = new Map<string, { tokens: number; cost: number }>()
  for (let i = 13; i >= 0; i--) {
    const d = new Date(nowMs - i * 86_400_000).toISOString().slice(0, 10)
    trendDates.push(d)
    trendMap.set(d, { tokens: 0, cost: 0 })
  }

  const byModel = new Map<string, { model: string; provider: string; tokens: number; cost: number; requests: number }>()
  let windowTotalTokens = 0

  for (const s of snaps) {
    const tokens = Math.max(0, Number(s.total_tokens) || 0)
    const cost = Math.max(0, Number(s.estimated_cost_usd) || 0)
    const reqs = Math.max(0, Number(s.request_count) || 0)
    const dayKey = s.bucket_start.slice(0, 10)
    const dayEntry = trendMap.get(dayKey)
    if (dayEntry) {
      dayEntry.tokens += tokens
      dayEntry.cost += cost
    }
    if (s.bucket_start >= isoWindow) {
      windowTotalTokens += tokens
      const modelName = (s.model || '').trim() || getAiProvider(s.provider)?.shortName || s.provider
      const mk = `${s.provider}::${modelName}`
      const curr = byModel.get(mk) ?? { model: modelName, provider: s.provider, tokens: 0, cost: 0, requests: 0 }
      curr.tokens += tokens
      curr.cost += cost
      curr.requests += reqs
      byModel.set(mk, curr)
    }
  }

  const peakTokens = Math.max(1, ...trendDates.map(d => trendMap.get(d)?.tokens ?? 0))
  const dailyTrend: AiDailyTrendPoint[] = trendDates.map((date) => {
    const entry = trendMap.get(date) ?? { tokens: 0, cost: 0 }
    const label = new Date(`${date}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })
    return {
      date,
      label,
      tokens: formatCompactTokens(entry.tokens),
      tokensRaw: entry.tokens,
      cost: formatUsd(entry.cost),
      costUsd: Math.round(entry.cost * 100) / 100,
      pct: entry.tokens > 0 ? Math.max(8, Math.round((entry.tokens / peakTokens) * 100)) : 0,
    }
  })

  const modelBreakdown = [...byModel.values()]
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, 8)
    .map((m) => {
      const meta = getAiProvider(m.provider)
      return {
        model: m.model,
        provider: m.provider,
        providerName: meta?.shortName ?? m.provider,
        color: meta?.color ?? '#64D2FF',
        tokens: formatCompactTokens(m.tokens),
        tokensRaw: m.tokens,
        cost: formatUsd(m.cost),
        costUsd: Math.round(m.cost * 100) / 100,
        share: windowTotalTokens > 0 ? Math.max(1, Math.round((m.tokens / windowTotalTokens) * 100)) : 0,
        requestCount: m.requests,
      }
    })

  return {
    window,
    member,
    accounts,
    dailyTrend,
    modelBreakdown,
    updatedAt: now.toISOString(),
  }
}

// ============================================================================
// Boards, Tiles, Integrations & Apple TV Pairings
// ============================================================================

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

export function updateTile(
  db: Database,
  tileId: number,
  patch: {
    title?: string
    position?: string
    refreshIntervalSeconds?: number
    settings?: Record<string, unknown>
  },
): { tile?: TileRecord; collisions?: Array<{ a: string; b: string; cell: string }> } {
  const existing = db.query('SELECT t.*, b.slug, b.columns, b.rows FROM tiles t JOIN boards b ON b.id = t.board_id WHERE t.id = ?').get(tileId) as Record<string, any> | null
  if (!existing) throw new Error(`Tile ${tileId} not found.`)

  const nextPos = patch.position !== undefined ? patch.position.trim().toLowerCase() : String(existing.position)
  if (patch.position !== undefined) {
    parseGridPosition(nextPos)
    const siblings = db.query('SELECT id, position FROM tiles WHERE board_id = ? AND is_visible = 1').all(existing.board_id) as Array<{ id: number; position: string }>
    const candidate = siblings.map(s => ({ id: s.id, position: s.id === tileId ? nextPos : s.position }))
    const collisions = detectGridCollisions(candidate, Number(existing.columns), Number(existing.rows))
    if (collisions.length > 0) return { collisions }
  }

  const nextTitle = patch.title !== undefined ? patch.title.trim() : String(existing.title)
  const nextInterval = patch.refreshIntervalSeconds !== undefined
    ? Math.max(15, Math.min(86_400, Math.round(patch.refreshIntervalSeconds)))
    : Number(existing.refresh_interval_seconds)
  const nextSettings = patch.settings !== undefined
    ? JSON.stringify(patch.settings)
    : String(existing.settings_json || '{}')

  const now = new Date().toISOString()
  db.query(`
    UPDATE tiles
    SET title = ?, position = ?, refresh_interval_seconds = ?, settings_json = ?, revision = revision + 1, updated_at = ?
    WHERE id = ?
  `).run(nextTitle, nextPos, nextInterval, nextSettings, now, tileId)

  const row = db.query('SELECT * FROM tiles WHERE id = ?').get(tileId) as Record<string, any>
  const tile = mapTile(row)
  tileBus.publish({ type: 'board.updated', boardSlug: String(existing.slug), tileKey: tile.tileKey, revision: tile.revision, payload: tile, timestamp: now })
  return { tile }
}

export interface BoardExportBundle {
  version: 1
  exportedAt: string
  board: {
    slug: string
    name: string
    description: string
    columns: number
    rows: number
    theme: 'light' | 'dark' | 'device' | 'auto'
    autoThemeLat: number
    autoThemeLng: number
    rotationSeconds: number
  }
  tiles: Array<{
    tileKey: string
    type: string
    title: string
    position: string
    settings: Record<string, unknown>
    refreshIntervalSeconds: number
  }>
}

export function exportBoardBundle(db: Database, slug: string): BoardExportBundle | null {
  const board = getBoardBySlug(db, slug)
  if (!board) return null
  return {
    version: 1,
    exportedAt: new Date().toISOString(),
    board: {
      slug: board.slug,
      name: board.name,
      description: board.description,
      columns: board.columns,
      rows: board.rows,
      theme: board.theme,
      autoThemeLat: board.autoThemeLat,
      autoThemeLng: board.autoThemeLng,
      rotationSeconds: board.rotationSeconds,
    },
    tiles: board.tiles.map(t => ({
      tileKey: t.tileKey,
      type: t.type,
      title: t.title,
      position: t.position,
      settings: t.settings,
      refreshIntervalSeconds: t.refreshIntervalSeconds,
    })),
  }
}

export function importBoardBundle(
  db: Database,
  bundle: {
    board: {
      slug?: string
      name: string
      description?: string
      columns?: number
      rows?: number
      theme?: 'light' | 'dark' | 'device' | 'auto'
      autoThemeLat?: number
      autoThemeLng?: number
      rotationSeconds?: number
    }
    tiles: Array<{
      tileKey?: string
      type: string
      title: string
      position: string
      settings?: Record<string, unknown>
      refreshIntervalSeconds?: number
    }>
  },
  options?: { slugOverride?: string },
): { board?: BoardRecord; tileCount?: number; collisions?: Array<{ a: string; b: string; cell: string }> } {
  const columns = Math.max(1, Math.min(12, Math.round(bundle.board.columns ?? 5)))
  const rows = Math.max(1, Math.min(12, Math.round(bundle.board.rows ?? 4)))

  for (const t of bundle.tiles) parseGridPosition(t.position)
  const collisions = detectGridCollisions(
    bundle.tiles.map((t, idx) => ({ id: t.tileKey || `tile-${idx}`, position: t.position })),
    columns,
    rows,
  )
  if (collisions.length > 0) return { collisions }

  const explicitSlug = options?.slugOverride ? slugify(options.slugOverride) : ''
  const baseSlug = explicitSlug || slugify(bundle.board.slug || bundle.board.name) || 'imported-board'
  let finalSlug = baseSlug
  if (explicitSlug) {
    if (db.query('SELECT 1 FROM boards WHERE slug = ?').get(finalSlug))
      throw new Error(`Board "${finalSlug}" already exists.`)
  }
  else {
    let suffix = 2
    while (db.query('SELECT 1 FROM boards WHERE slug = ?').get(finalSlug)) {
      finalSlug = `${baseSlug}-${suffix++}`
    }
  }

  const now = new Date().toISOString()
  const maxOrder = (db.query('SELECT COALESCE(MAX(sort_order), 0) as m FROM boards').get() as { m: number }).m
  db.exec('BEGIN')
  try {
    const boardRow = db.query(`
      INSERT INTO boards (slug, name, description, columns, rows, theme, auto_theme_lat, auto_theme_lng, rotation_seconds, is_default, sort_order, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
      RETURNING *
    `).get(
      finalSlug,
      bundle.board.name.trim(),
      (bundle.board.description ?? '').trim(),
      columns,
      rows,
      bundle.board.theme ?? 'dark',
      Number.isFinite(bundle.board.autoThemeLat) ? bundle.board.autoThemeLat! : 34.0522,
      Number.isFinite(bundle.board.autoThemeLng) ? bundle.board.autoThemeLng! : -118.2437,
      Math.max(0, Math.min(86_400, Math.round(bundle.board.rotationSeconds ?? 0))),
      maxOrder + 1,
      now,
    ) as Record<string, any>

    const usedKeys = new Set<string>()
    const insertTile = db.query(`
      INSERT INTO tiles (board_id, tile_key, type, title, position, data_json, settings_json, refresh_interval_seconds, status, last_fetched_at, updated_at)
      VALUES (?, ?, ?, ?, ?, '{}', ?, ?, 'ok', ?, ?)
    `)

    for (const t of bundle.tiles) {
      const baseKey = slugify(t.tileKey || t.title || t.type) || 'tile'
      let key = baseKey
      let n = 2
      while (usedKeys.has(key)) key = `${baseKey}-${n++}`
      usedKeys.add(key)
      const interval = Math.max(15, Math.min(86_400, Math.round(t.refreshIntervalSeconds ?? 60)))
      insertTile.run(
        boardRow.id,
        key,
        t.type.trim(),
        t.title.trim(),
        t.position.trim().toLowerCase(),
        JSON.stringify(t.settings ?? {}),
        interval,
        now,
        now,
      )
    }

    db.exec('COMMIT')
    return { board: mapBoard(boardRow), tileCount: bundle.tiles.length }
  }
  catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
}

export function addTileToBoard(
  db: Database,
  boardSlug: string,
  input: {
    type: string
    title: string
    position: string
    tileKey?: string
    data?: Record<string, unknown>
    settings?: Record<string, unknown>
    refreshIntervalSeconds?: number
  },
): { tile?: TileRecord; collisions?: Array<{ a: string; b: string; cell: string }> } {
  parseGridPosition(input.position)
  const board = db.query('SELECT id, slug, columns, rows FROM boards WHERE slug = ?').get(boardSlug) as { id: number; slug: string; columns: number; rows: number } | null
  if (!board) throw new Error(`Board "${boardSlug}" not found.`)

  const siblings = db.query('SELECT id, position FROM tiles WHERE board_id = ? AND is_visible = 1').all(board.id) as Array<{ id: number; position: string }>
  const candidate = [
    ...siblings.map(s => ({ id: s.id, position: s.position })),
    { id: 'new-tile', position: input.position },
  ]
  const collisions = detectGridCollisions(candidate, Number(board.columns), Number(board.rows))
  if (collisions.length > 0) return { collisions }

  const baseKey = slugify(input.tileKey || input.title || input.type) || 'tile'
  let tileKey = baseKey
  let suffix = 2
  while (db.query('SELECT 1 FROM tiles WHERE board_id = ? AND tile_key = ?').get(board.id, tileKey)) {
    tileKey = `${baseKey}-${suffix++}`
  }

  const now = new Date().toISOString()
  const interval = Math.max(15, Math.min(86_400, Math.round(input.refreshIntervalSeconds ?? 60)))
  const inserted = db.query(`
    INSERT INTO tiles (board_id, tile_key, type, title, position, data_json, settings_json, refresh_interval_seconds, status, last_fetched_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ok', ?, ?)
    RETURNING *
  `).get(
    board.id,
    tileKey,
    input.type.trim(),
    input.title.trim(),
    input.position.trim().toLowerCase(),
    JSON.stringify(input.data ?? {}),
    JSON.stringify(input.settings ?? {}),
    interval,
    now,
    now,
  ) as Record<string, any>

  const tile = mapTile(inserted)
  tileBus.publish({ type: 'board.updated', boardSlug: board.slug, tileKey: tile.tileKey, revision: tile.revision, payload: tile, timestamp: now })
  return { tile }
}

export function removeTileFromBoard(db: Database, tileId: number): { removed: boolean; boardSlug?: string } {
  const existing = db.query('SELECT t.id, t.tile_key, t.revision, b.slug FROM tiles t JOIN boards b ON b.id = t.board_id WHERE t.id = ?').get(tileId) as { id: number; tile_key: string; revision: number; slug: string } | null
  if (!existing) return { removed: false }
  db.query('DELETE FROM tiles WHERE id = ?').run(tileId)
  tileBus.publish({
    type: 'board.updated',
    boardSlug: existing.slug,
    tileKey: existing.tile_key,
    revision: existing.revision + 1,
    payload: { removedTileId: tileId },
    timestamp: new Date().toISOString(),
  })
  return { removed: true, boardSlug: existing.slug }
}

export function createBoard(
  db: Database,
  input: {
    slug: string
    name: string
    description?: string
    columns?: number
    rows?: number
    theme?: 'light' | 'dark' | 'device' | 'auto'
    rotationSeconds?: number
  },
): BoardRecord {
  const cleanSlug = slugify(input.slug || input.name)
  if (!cleanSlug) throw new Error('Board slug is required.')
  const dup = db.query('SELECT 1 FROM boards WHERE slug = ?').get(cleanSlug)
  if (dup) throw new Error(`Board "${cleanSlug}" already exists.`)
  const columns = Math.max(1, Math.min(12, Math.round(input.columns ?? 5)))
  const rows = Math.max(1, Math.min(12, Math.round(input.rows ?? 4)))
  const theme = input.theme ?? 'dark'
  const rotationSeconds = Math.max(0, Math.min(86_400, Math.round(input.rotationSeconds ?? 0)))
  const maxOrder = (db.query('SELECT COALESCE(MAX(sort_order), 0) as m FROM boards').get() as { m: number }).m
  const row = db.query(`
    INSERT INTO boards (slug, name, description, columns, rows, theme, rotation_seconds, is_default, sort_order)
    VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)
    RETURNING *
  `).get(cleanSlug, input.name.trim(), (input.description ?? '').trim(), columns, rows, theme, rotationSeconds, maxOrder + 1) as Record<string, any>
  return mapBoard(row)
}

export function deleteBoard(db: Database, slug: string): { removed: boolean; error?: string } {
  const row = db.query('SELECT id, is_default FROM boards WHERE slug = ?').get(slug.trim().toLowerCase()) as { id: number; is_default: number } | null
  if (!row) return { removed: false, error: 'Board not found.' }
  if (row.is_default) return { removed: false, error: 'Cannot delete the default board.' }
  db.query('DELETE FROM boards WHERE id = ?').run(row.id)
  return { removed: true }
}

function mapIntegration(row: Record<string, any>): IntegrationRecord {
  let secretHint = ''
  if (row.secret_ciphertext) {
    try {
      secretHint = maskSecret(decryptSecret(String(row.secret_ciphertext)))
    }
    catch {
      secretHint = '••••'
    }
  }
  return {
    id: Number(row.id),
    provider: String(row.provider),
    label: String(row.label),
    config: JSON.parse(String(row.config_json || '{}')),
    hasSecret: Boolean(row.secret_ciphertext),
    secretHint,
    enabled: Boolean(row.enabled),
    lastSyncedAt: row.last_synced_at ?? null,
    lastError: row.last_error ?? null,
  }
}

export function listIntegrations(db: Database): IntegrationRecord[] {
  const rows = db.query('SELECT * FROM integrations ORDER BY updated_at DESC, id DESC').all() as Record<string, any>[]
  return rows.map(mapIntegration)
}

export function getIntegrationById(db: Database, id: number): IntegrationRecord | null {
  const row = db.query('SELECT * FROM integrations WHERE id = ?').get(id) as Record<string, any> | null
  return row ? mapIntegration(row) : null
}

export function getIntegrationByProvider(db: Database, provider: string): IntegrationRecord | null {
  const row = db.query('SELECT * FROM integrations WHERE provider = ?').get(provider.trim().toLowerCase()) as Record<string, any> | null
  return row ? mapIntegration(row) : null
}

export function getIntegrationSecret(db: Database, provider: string): string | null {
  const row = db.query('SELECT secret_ciphertext, enabled FROM integrations WHERE provider = ?').get(provider.trim().toLowerCase()) as { secret_ciphertext: string | null; enabled: number } | null
  if (!row || !row.enabled || !row.secret_ciphertext) return null
  try {
    return decryptSecret(row.secret_ciphertext)
  }
  catch {
    return null
  }
}

export function recordIntegrationSyncStatus(db: Database, providerOrId: string | number, errorMessage: string | null): void {
  const now = new Date().toISOString()
  if (typeof providerOrId === 'number') {
    db.query('UPDATE integrations SET last_synced_at = ?, last_error = ?, updated_at = ? WHERE id = ?')
      .run(now, errorMessage, now, providerOrId)
  }
  else {
    db.query('UPDATE integrations SET last_synced_at = ?, last_error = ?, updated_at = ? WHERE provider = ?')
      .run(now, errorMessage, now, providerOrId.trim().toLowerCase())
  }
}

export function deleteIntegration(db: Database, id: number): boolean {
  const res = db.query('DELETE FROM integrations WHERE id = ?').run(id)
  return res.changes > 0
}

export function saveIntegration(db: Database, provider: string, label: string, config: Record<string, unknown>, secret?: string): IntegrationRecord {
  const normalizedProvider = provider.trim().toLowerCase()
  const ciphertext = secret ? encryptSecret(secret) : null
  const now = new Date().toISOString()
  const existing = db.query('SELECT id, secret_ciphertext FROM integrations WHERE provider = ?').get(normalizedProvider) as { id: number; secret_ciphertext: string | null } | null
  if (existing) {
    db.query('UPDATE integrations SET label = ?, config_json = ?, secret_ciphertext = ?, enabled = 1, last_error = NULL, updated_at = ? WHERE id = ?')
      .run(label, JSON.stringify(config), ciphertext ?? existing.secret_ciphertext, now, existing.id)
  }
  else {
    db.query('INSERT INTO integrations (provider, label, config_json, secret_ciphertext, enabled, updated_at) VALUES (?, ?, ?, ?, 1, ?)')
      .run(normalizedProvider, label, JSON.stringify(config), ciphertext, now)
  }
  const row = db.query('SELECT * FROM integrations WHERE provider = ?').get(normalizedProvider) as Record<string, any>
  return mapIntegration(row)
}

export function startDevicePairing(db: Database, deviceName = 'Apple TV', platform: 'tvos' | 'macos' | 'ios' = 'tvos'): { code: string; expiresAt: string } {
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
  seedDefaultTeamMembers(db)

  const count = (db.query('SELECT COUNT(*) as c FROM boards').get() as { c: number }).c
  if (count > 0) return

  const now = new Date().toISOString()

  const studio = db.query(`
    INSERT INTO boards (slug, name, description, columns, rows, theme, auto_theme_lat, auto_theme_lng, rotation_seconds, is_default, sort_order)
    VALUES ('studio', 'Stacks HQ · LA', 'Stacks team wallboard — LA weather, Chris & Glenn work, AI team leaderboard, and live ops', 5, 4, 'auto', 34.0522, -118.2437, 0, 1, 0)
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

  const initialLeaderboard = buildAiLeaderboard(db, { window: '24h' })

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
    ['ai-tokens', 'ai-token-usage', 'AI Leaderboard', 'a2:b2', initialLeaderboard, {}, 60],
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
        { text: 'Team AI Leaderboard & Account Connections', done: false },
        { text: 'iOS Mobile & Multi-Display Wallboard QA', done: false },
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
