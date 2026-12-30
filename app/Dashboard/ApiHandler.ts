import type { Database } from 'bun:sqlite'
import process from 'node:process'
import {
  InputValidationError,
  parseArrayInput,
  parseBooleanInput,
  parseEnumInput,
  parseNumberInput,
  parseObjectInput,
  parsePositiveId,
  parseTextInput,
  readJsonObject,
} from '@stacksjs/validation/input'
import { type DigestTarget, formatLeaderboardCsv, sendLeaderboardDigest } from './AiDigest'
import {
  type AiConnectionMode,
  buildLocalSyncCommand,
  formatCompactTokens,
  formatUsd,
  listAiProviders,
  normalizeAiProvider,
  resolveProviderBaseUrl,
} from './AiProviders'
import { collectOptInLocalAiAccounts, syncAllCloudAiAccounts, syncSingleAiAccount, testAiAccount } from './AiSyncService'
import { diagnoseLocalAiCollectors, type LocalCollectorOptions } from './LocalAiCollectors'
import {
  addTileToBoard,
  type AiAccountRecord,
  type AiUsageSnapshotInput,
  buildAiLeaderboard,
  confirmDevicePairing,
  createAiAccount,
  createBoard,
  createTeamMember,
  deleteAiAccount,
  deleteBoard,
  deleteIntegration,
  deleteTeamMember,
  exportBoardBundle,
  getAiAccountById,
  getBoardBySlug,
  getIntegrationById,
  getIntegrationSecret,
  getTeamMemberAiDetail,
  importBoardBundle,
  listAiAccounts,
  listBoards,
  listIntegrations,
  listTeamMembers,
  openDashboardDb,
  pollDevicePairing,
  putTileData,
  recordAiUsageSnapshots,
  recordIntegrationSyncStatus,
  recordTileSnapshot,
  removeTileFromBoard,
  rotateAiAccountIngestToken,
  saveIntegration,
  seedDashboardDatabase,
  startDevicePairing,
  syncAiLeaderboardTile,
  updateAiAccount,
  updateTeamMember,
  updateTile,
  updateTilePosition,
  verifyAiAccountIngestToken,
} from './Database'
import { extractUpcomingCalendarEvents } from './IcsParser'
import { assertSafeUrl, safeFetchText } from './SafeFetch'
import { sha256Hex, verifyTokenHash } from './SecretCipher'
import { resolveBoardTheme } from './SolarTheme'
import { tileBus } from './TileBus'
import { listTileDefinitions, refreshBoardTiles, refreshTileByKey } from './TileRegistry'

function json(data: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'private, no-store',
      ...(extraHeaders ?? {}),
    },
  })
}

function validateAvatarUrl(raw: string | null): string {
  if (!raw) return ''
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (trimmed.startsWith('/assets/')) return trimmed
  const parsed = assertSafeUrl(trimmed, false)
  if (parsed.protocol !== 'https:')
    throw new InputValidationError('avatarUrl must be a relative /assets/ path or an https:// URL')
  return parsed.toString()
}

function validateAccentColor(raw: string | null): string | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!/^#[0-9a-f]{6}$/i.test(trimmed))
    throw new InputValidationError('accentColor must be a #RRGGBB hex color')
  return trimmed
}

function validateTileSettings(raw: unknown): Record<string, unknown> {
  const settings = parseObjectInput(raw, 'settings')
  for (const key of ['url', 'icsUrl', 'endpoint'] as const) {
    if (typeof settings[key] === 'string' && settings[key].trim()) {
      assertSafeUrl(settings[key].trim(), false)
    }
  }
  if (Array.isArray(settings.urls)) {
    for (const u of settings.urls) {
      if (typeof u === 'string' && u.trim()) assertSafeUrl(u.trim(), false)
    }
  }
  return settings
}

function validateAiAccountConfig(provider: string, rawConfig: unknown): Record<string, unknown> {
  if (rawConfig === undefined || rawConfig === null) return {}
  const cfg = parseObjectInput(rawConfig, 'config')
  const clean: Record<string, unknown> = {}

  if (cfg.baseUrl !== undefined && cfg.baseUrl !== '') {
    const baseUrl = parseTextInput(cfg.baseUrl, 'config.baseUrl', false, 240)
    if (baseUrl) clean.baseUrl = resolveProviderBaseUrl({ baseUrl }, baseUrl)
  }
  if (cfg.usageEndpointUrl !== undefined && cfg.usageEndpointUrl !== '') {
    const endpoint = parseTextInput(cfg.usageEndpointUrl, 'config.usageEndpointUrl', false, 400)
    if (endpoint) {
      const parsed = assertSafeUrl(endpoint, false)
      if (parsed.protocol !== 'https:')
        throw new InputValidationError('config.usageEndpointUrl must use https://')
      clean.usageEndpointUrl = parsed.toString()
    }
  }
  for (const key of ['workspaceId', 'apiKeyId', 'projectId', 'userId'] as const) {
    if (cfg[key] !== undefined && cfg[key] !== '') {
      const val = parseTextInput(cfg[key], `config.${key}`, false, 160)
      if (val) clean[key] = val
    }
  }
  if (cfg.useBearer !== undefined)
    clean.useBearer = parseBooleanInput(cfg.useBearer, 'config.useBearer') ?? false
  if (cfg.localAgentCollect !== undefined)
    clean.localAgentCollect = parseBooleanInput(cfg.localAgentCollect, 'config.localAgentCollect') ?? false

  // Ensure provider string stays valid when custom config is validated
  if (!normalizeAiProvider(provider))
    throw new InputValidationError(`Unsupported AI provider "${provider}"`)

  return clean
}

function extractBearerToken(req: Request): string {
  const auth = req.headers.get('authorization') || ''
  if (/^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, '').trim()
  return (req.headers.get('x-ingest-token') || '').trim()
}

function extractAdminToken(req: Request): string {
  const headerToken = (req.headers.get('x-dashboard-token') || '').trim()
  if (headerToken) return headerToken
  const auth = req.headers.get('authorization') || ''
  if (/^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, '').trim()
  const cookieHeader = req.headers.get('cookie') || ''
  const match = /(?:^|;\s*)dashboard_api_token=([^;]+)/.exec(cookieHeader)
  return match?.[1] ? decodeURIComponent(match[1].trim()) : ''
}

function requiresAdminToken(method: string, path: string): boolean {
  if (path === '/api/health' || path === '/api/auth/session') return false
  if (method === 'POST' && path === '/api/tv/pair/start') return false
  if (method === 'GET' && /^\/api\/tv\/pair\/[A-Za-z0-9-]+\/status$/i.test(path)) return false
  if (method === 'POST' && /^\/api\/ai-accounts\/\d+\/usage$/i.test(path)) return false
  if (method === 'POST' && /^\/api\/tiles\/[a-z0-9-]+\/push$/i.test(path)) return false
  if (
    method === 'GET'
    && (path === '/api/integrations' || path === '/api/ai-accounts' || path === '/api/ai-accounts/local-doctor' || path === '/api/team-members')
  )
    return true
  return method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS'
}

function parseUsageSnapshot(raw: unknown, fieldPrefix: string): AiUsageSnapshotInput {
  const obj = parseObjectInput(raw, fieldPrefix)

  // Strictly forbid prompt or message content fields to enforce privacy-first telemetry
  for (const forbidden of ['prompt', 'prompts', 'messages', 'content', 'completion', 'transcript']) {
    if (forbidden in obj) {
      throw new InputValidationError(
        `Field "${fieldPrefix}.${forbidden}" is rejected: only aggregate token and session counts may be submitted.`,
      )
    }
  }

  const nowIso = new Date().toISOString()
  const bucketStartRaw = parseTextInput(obj.bucketStart, `${fieldPrefix}.bucketStart`, false, 64) ?? nowIso
  if (!Number.isFinite(Date.parse(bucketStartRaw)))
    throw new InputValidationError(`${fieldPrefix}.bucketStart must be a valid ISO-8601 timestamp`)

  let bucketEnd: string | undefined
  if (obj.bucketEnd !== undefined && obj.bucketEnd !== null && obj.bucketEnd !== '') {
    const rawEnd = parseTextInput(obj.bucketEnd, `${fieldPrefix}.bucketEnd`, false, 64)
    if (rawEnd && !Number.isFinite(Date.parse(rawEnd)))
      throw new InputValidationError(`${fieldPrefix}.bucketEnd must be a valid ISO-8601 timestamp`)
    bucketEnd = rawEnd ?? undefined
  }

  const windowKind = obj.windowKind !== undefined
    ? parseEnumInput(obj.windowKind, `${fieldPrefix}.windowKind`, ['hourly', 'daily', 'session'] as const)
    : 'hourly'
  const source = obj.source !== undefined
    ? parseEnumInput(obj.source, `${fieldPrefix}.source`, ['cloud_api', 'local_cli'] as const)
    : 'local_cli'
  const model = parseTextInput(obj.model, `${fieldPrefix}.model`, false, 120) ?? ''
  const inputTokens = parseNumberInput(obj.inputTokens ?? 0, `${fieldPrefix}.inputTokens`, 0, 10_000_000_000, true) ?? 0
  const outputTokens = parseNumberInput(obj.outputTokens ?? 0, `${fieldPrefix}.outputTokens`, 0, 10_000_000_000, true) ?? 0
  const cachedTokens = parseNumberInput(obj.cachedTokens ?? 0, `${fieldPrefix}.cachedTokens`, 0, 10_000_000_000, true) ?? 0
  const totalTokens = obj.totalTokens !== undefined
    ? (parseNumberInput(obj.totalTokens, `${fieldPrefix}.totalTokens`, 0, 20_000_000_000, true) ?? 0)
    : (inputTokens + outputTokens + cachedTokens)
  const estimatedCostUsd = obj.estimatedCostUsd !== undefined
    ? (parseNumberInput(obj.estimatedCostUsd, `${fieldPrefix}.estimatedCostUsd`, 0, 1_000_000, false) ?? undefined)
    : undefined
  const requestCount = parseNumberInput(obj.requestCount ?? 1, `${fieldPrefix}.requestCount`, 0, 10_000_000, true) ?? 1
  const sessionCount = parseNumberInput(obj.sessionCount ?? 1, `${fieldPrefix}.sessionCount`, 0, 1_000_000, true) ?? 1

  if (totalTokens <= 0 && inputTokens <= 0 && outputTokens <= 0 && cachedTokens <= 0)
    throw new InputValidationError(`${fieldPrefix} must include a positive token count`)

  return {
    bucketStart: bucketStartRaw,
    bucketEnd,
    windowKind,
    source,
    model,
    inputTokens: Math.round(inputTokens),
    outputTokens: Math.round(outputTokens),
    cachedTokens: Math.round(cachedTokens),
    totalTokens: Math.round(totalTokens),
    estimatedCostUsd,
    requestCount: Math.round(requestCount),
    sessionCount: Math.round(sessionCount),
  }
}

function withSyncCommandTemplate(account: AiAccountRecord, origin: string): AiAccountRecord & { syncCommandTemplate: string } {
  return {
    ...account,
    syncCommandTemplate: buildLocalSyncCommand({
      serverUrl: origin,
      accountId: account.id,
      provider: account.provider,
    }),
  }
}

/**
 * Shared Dashboard API & SSE router used by both the Stacks Web/API server
 * (`routes/api.ts`) and the embedded macOS Desktop Agent (`app/Desktop/Agent.ts`).
 */
export async function handleDashboardApiRequest(
  req: Request,
  dbInstance?: Database,
  options?: { adminToken?: string; collectorOptions?: LocalCollectorOptions },
): Promise<Response> {
  const db = dbInstance ?? openDashboardDb()
  seedDashboardDatabase(db)

  const url = new URL(req.url)
  const path = url.pathname.replace(/\/+$/, '') || '/'
  const method = req.method.toUpperCase()
  const configuredAdminToken = (options?.adminToken ?? process.env.DASHBOARD_API_TOKEN ?? '').trim()

  try {
    if (method === 'GET' && path === '/api/health') {
      return json({
        ok: true,
        app: 'Stacks Dashboard',
        version: '1.0.0',
        authRequired: Boolean(configuredAdminToken),
        timestamp: new Date().toISOString(),
      })
    }

    if (path === '/api/auth/session') {
      const isHttps = url.protocol === 'https:'
      const cookieBase = `HttpOnly; SameSite=Lax; Path=/${isHttps ? '; Secure' : ''}`
      if (method === 'GET') {
        const presented = extractAdminToken(req)
        const authenticated = !configuredAdminToken
          || (Boolean(presented) && verifyTokenHash(presented, sha256Hex(configuredAdminToken)))
        return json({ authRequired: Boolean(configuredAdminToken), authenticated })
      }
      if (method === 'POST') {
        if (!configuredAdminToken) {
          return json({ ok: true, authRequired: false, authenticated: true })
        }
        const body = await readJsonObject(req)
        const token = parseTextInput(body.token, 'token', true, 512)!
        if (!verifyTokenHash(token, sha256Hex(configuredAdminToken))) {
          return json({ error: 'Invalid DASHBOARD_API_TOKEN' }, 401)
        }
        return json(
          { ok: true, authRequired: true, authenticated: true },
          200,
          { 'Set-Cookie': `dashboard_api_token=${encodeURIComponent(token)}; ${cookieBase}; Max-Age=2592000` },
        )
      }
      if (method === 'DELETE') {
        return json(
          { ok: true, authRequired: Boolean(configuredAdminToken), authenticated: !configuredAdminToken },
          200,
          { 'Set-Cookie': `dashboard_api_token=; ${cookieBase}; Max-Age=0` },
        )
      }
    }

    if (configuredAdminToken && requiresAdminToken(method, path)) {
      const presented = extractAdminToken(req)
      if (!presented || !verifyTokenHash(presented, sha256Hex(configuredAdminToken))) {
        return json({ error: 'Unauthorized: valid DASHBOARD_API_TOKEN required' }, 401)
      }
    }

    if (method === 'GET' && path === '/api/tile-definitions') {
      return json({ definitions: listTileDefinitions() })
    }

    // ========================================================================
    // Team Members CRUD
    // ========================================================================
    if (method === 'GET' && path === '/api/team-members') {
      const members = listTeamMembers(db)
      const accounts = listAiAccounts(db)
      const byMember = new Map<number, AiAccountRecord[]>()
      for (const a of accounts) {
        const list = byMember.get(a.memberId) ?? []
        list.push(a)
        byMember.set(a.memberId, list)
      }
      return json({
        members: members.map(m => ({
          ...m,
          accounts: (byMember.get(m.id) ?? []).map(a => withSyncCommandTemplate(a, url.origin)),
        })),
      })
    }

    if (method === 'POST' && path === '/api/team-members') {
      const body = await readJsonObject(req)
      const name = parseTextInput(body.name, 'name', true, 80)!
      const slug = parseTextInput(body.slug, 'slug', false, 64) ?? undefined
      const githubHandle = parseTextInput(body.githubHandle, 'githubHandle', false, 64) ?? ''
      const avatarUrl = validateAvatarUrl(parseTextInput(body.avatarUrl, 'avatarUrl', false, 300))
      const role = parseTextInput(body.role, 'role', false, 80) ?? 'Engineer'
      const accentColor = validateAccentColor(parseTextInput(body.accentColor, 'accentColor', false, 16))
      const member = createTeamMember(db, { name, slug, githubHandle, avatarUrl, role, accentColor })
      syncAiLeaderboardTile(db)
      return json({ ok: true, member }, 201)
    }

    const memberMatch = /^\/api\/team-members\/(\d+)$/i.exec(path)
    if (memberMatch) {
      const memberId = parsePositiveId(memberMatch[1])
      if (method === 'PATCH') {
        const body = await readJsonObject(req)
        const patch: Parameters<typeof updateTeamMember>[2] = {}
        if (body.name !== undefined) patch.name = parseTextInput(body.name, 'name', true, 80)!
        if (body.githubHandle !== undefined) patch.githubHandle = parseTextInput(body.githubHandle, 'githubHandle', false, 64) ?? ''
        if (body.avatarUrl !== undefined) patch.avatarUrl = validateAvatarUrl(parseTextInput(body.avatarUrl, 'avatarUrl', false, 300))
        if (body.role !== undefined) patch.role = parseTextInput(body.role, 'role', false, 80) ?? 'Engineer'
        if (body.accentColor !== undefined) patch.accentColor = validateAccentColor(parseTextInput(body.accentColor, 'accentColor', false, 16))
        if (body.isActive !== undefined) patch.isActive = parseBooleanInput(body.isActive, 'isActive')
        const updated = updateTeamMember(db, memberId, patch)
        if (!updated) return json({ error: 'Team member not found' }, 404)
        syncAiLeaderboardTile(db)
        return json({ ok: true, member: updated })
      }
      if (method === 'DELETE') {
        const deleted = deleteTeamMember(db, memberId)
        if (!deleted) return json({ error: 'Team member not found' }, 404)
        syncAiLeaderboardTile(db)
        return json({ ok: true })
      }
    }

    // ========================================================================
    // AI Providers, Accounts & Authenticated Local CLI Usage Ingest
    // ========================================================================
    if (method === 'GET' && path === '/api/ai-providers') {
      return json({ providers: listAiProviders() })
    }

    if (method === 'GET' && path === '/api/ai-accounts/local-doctor') {
      const diagnostics = diagnoseLocalAiCollectors(options?.collectorOptions)
      return json({
        ok: true,
        checkedAt: new Date().toISOString(),
        providers: diagnostics.map(d => ({
          provider: d.provider,
          name: d.name,
          detected: d.existingPaths.length > 0,
          hasRecentUsage: d.tokens7d > 0,
          recentFileCount: d.recentFileCount,
          buckets24h: d.buckets24h,
          tokens24hRaw: d.tokens24h,
          tokens24h: formatCompactTokens(d.tokens24h),
          buckets7d: d.buckets7d,
          tokens7dRaw: d.tokens7d,
          tokens7d: formatCompactTokens(d.tokens7d),
          estimatedCost7dUsd: d.estimatedCost7dUsd,
          estimatedCost7d: formatUsd(d.estimatedCost7dUsd),
          modelsDetected: d.modelsDetected,
        })),
      })
    }

    if (method === 'GET' && path === '/api/ai-accounts') {
      const memberIdRaw = url.searchParams.get('memberId')
      const memberId = memberIdRaw ? parsePositiveId(memberIdRaw) : undefined
      const accounts = listAiAccounts(db, memberId).map(a => withSyncCommandTemplate(a, url.origin))
      return json({ accounts })
    }

    if (method === 'POST' && path === '/api/ai-accounts') {
      const body = await readJsonObject(req)
      const memberId = parsePositiveId(body.memberId)
      const rawProvider = parseTextInput(body.provider, 'provider', true, 48)!
      const provider = normalizeAiProvider(rawProvider)
      if (!provider) {
        throw new InputValidationError(
          `Unsupported AI provider "${rawProvider}". Supported: ${listAiProviders().map(p => p.id).join(', ')}.`,
        )
      }
      const connectionMode: AiConnectionMode = body.connectionMode !== undefined
        ? parseEnumInput(body.connectionMode, 'connectionMode', ['cloud_api', 'local_cli'] as const)
        : 'cloud_api'
      const label = parseTextInput(body.label, 'label', false, 100) ?? undefined
      const externalAccountId = parseTextInput(body.externalAccountId, 'externalAccountId', false, 160) ?? ''
      const secret = parseTextInput(body.secret, 'secret', false, 512) ?? undefined
      const enabled = body.enabled !== undefined ? parseBooleanInput(body.enabled, 'enabled') : true
      const config = validateAiAccountConfig(provider, body.config)

      if (connectionMode === 'cloud_api' && !secret) {
        throw new InputValidationError('An API key or OAuth token is required for Cloud API connections.')
      }

      const { account, ingestToken } = createAiAccount(db, {
        memberId,
        provider,
        connectionMode,
        label,
        externalAccountId,
        config,
        secret,
        enabled,
      })

      let finalAccount = account
      let initialInserted = 0
      if (connectionMode === 'local_cli' && config.localAgentCollect === true) {
        const initialSync = await syncSingleAiAccount(db, account.id, {
          allowLocalCollector: true,
          collectorOptions: options?.collectorOptions,
        }).catch(() => null)
        if (initialSync?.account) {
          finalAccount = initialSync.account
          initialInserted = initialSync.inserted
        }
      }

      syncAiLeaderboardTile(db)
      return json({
        ok: true,
        account: withSyncCommandTemplate(finalAccount, url.origin),
        initialInserted,
        ingestToken,
        syncCommand: buildLocalSyncCommand({
          serverUrl: url.origin,
          accountId: finalAccount.id,
          provider: finalAccount.provider,
          ingestToken,
        }),
      }, 201)
    }

    const aiAccountUsageMatch = /^\/api\/ai-accounts\/(\d+)\/usage$/i.exec(path)
    if (method === 'POST' && aiAccountUsageMatch) {
      const accountId = parsePositiveId(aiAccountUsageMatch[1])
      const account = getAiAccountById(db, accountId)
      if (!account) return json({ error: 'AI account not found' }, 404)

      const token = extractBearerToken(req)
      if (!token || !verifyAiAccountIngestToken(db, accountId, token)) {
        return json({ error: 'Unauthorized: valid AI account ingest bearer token required' }, 401)
      }

      const body = await readJsonObject(req)
      let snapshots: AiUsageSnapshotInput[]
      if (body.snapshots !== undefined) {
        const list = parseArrayInput(body.snapshots, 'snapshots', 1, 100)
        snapshots = list.map((item, idx) => parseUsageSnapshot(item, `snapshots[${idx}]`))
      }
      else {
        snapshots = [parseUsageSnapshot(body, 'usage')]
      }

      const { inserted, account: updatedAccount } = recordAiUsageSnapshots(db, accountId, snapshots)
      const { leaderboard } = syncAiLeaderboardTile(db)
      return json({
        ok: true,
        inserted,
        account: withSyncCommandTemplate(updatedAccount, url.origin),
        leaderboard,
      })
    }

    const aiAccountTestMatch = /^\/api\/ai-accounts\/(\d+)\/test$/i.exec(path)
    if (method === 'POST' && aiAccountTestMatch) {
      const accountId = parsePositiveId(aiAccountTestMatch[1])
      const result = await testAiAccount(db, accountId)
      if (!result.account) return json({ error: result.message }, 404)
      return json({
        ok: result.ok,
        status: result.status,
        message: result.message,
        latencyMs: result.latencyMs,
        account: withSyncCommandTemplate(result.account, url.origin),
      }, result.ok ? 200 : 400)
    }

    const aiAccountSyncMatch = /^\/api\/ai-accounts\/(\d+)\/sync$/i.exec(path)
    if (method === 'POST' && aiAccountSyncMatch) {
      const accountId = parsePositiveId(aiAccountSyncMatch[1])
      const res = await syncSingleAiAccount(db, accountId, {
        collectorOptions: options?.collectorOptions,
      })
      if (!res.account) return json({ error: res.error || 'AI account not found' }, 404)
      const leaderboard = buildAiLeaderboard(db, { window: '24h' })
      return json({
        ok: res.ok,
        inserted: res.inserted,
        error: res.error,
        account: withSyncCommandTemplate(res.account, url.origin),
        leaderboard,
      }, res.ok ? 200 : 502)
    }

    const aiAccountRotateMatch = /^\/api\/ai-accounts\/(\d+)\/rotate-token$/i.exec(path)
    if (method === 'POST' && aiAccountRotateMatch) {
      const accountId = parsePositiveId(aiAccountRotateMatch[1])
      const rotated = rotateAiAccountIngestToken(db, accountId)
      if (!rotated) return json({ error: 'AI account not found' }, 404)
      return json({
        ok: true,
        account: withSyncCommandTemplate(rotated.account, url.origin),
        ingestToken: rotated.ingestToken,
        syncCommand: buildLocalSyncCommand({
          serverUrl: url.origin,
          accountId: rotated.account.id,
          provider: rotated.account.provider,
          ingestToken: rotated.ingestToken,
        }),
      })
    }

    const aiAccountMatch = /^\/api\/ai-accounts\/(\d+)$/i.exec(path)
    if (aiAccountMatch) {
      const accountId = parsePositiveId(aiAccountMatch[1])
      if (method === 'PATCH') {
        const existing = getAiAccountById(db, accountId)
        if (!existing) return json({ error: 'AI account not found' }, 404)
        const body = await readJsonObject(req)
        const patch: Parameters<typeof updateAiAccount>[2] = {}
        if (body.label !== undefined) patch.label = parseTextInput(body.label, 'label', false, 100) ?? ''
        if (body.connectionMode !== undefined) patch.connectionMode = parseEnumInput(body.connectionMode, 'connectionMode', ['cloud_api', 'local_cli'] as const)
        if (body.externalAccountId !== undefined) patch.externalAccountId = parseTextInput(body.externalAccountId, 'externalAccountId', false, 160) ?? ''
        if (body.config !== undefined) patch.config = validateAiAccountConfig(existing.provider, body.config)
        if (body.secret !== undefined) patch.secret = parseTextInput(body.secret, 'secret', false, 512) ?? ''
        if (body.enabled !== undefined) patch.enabled = parseBooleanInput(body.enabled, 'enabled')
        const updated = updateAiAccount(db, accountId, patch)
        if (!updated) return json({ error: 'AI account not found' }, 404)
        syncAiLeaderboardTile(db)
        return json({ ok: true, account: withSyncCommandTemplate(updated, url.origin) })
      }
      if (method === 'DELETE') {
        const deleted = deleteAiAccount(db, accountId)
        if (!deleted) return json({ error: 'AI account not found' }, 404)
        syncAiLeaderboardTile(db)
        return json({ ok: true })
      }
    }

    if (method === 'GET' && path === '/api/ai-leaderboard') {
      const rawWin = url.searchParams.get('window') ?? '24h'
      const window = parseEnumInput(rawWin, 'window', ['24h', '7d', '30d'] as const)
      return json(buildAiLeaderboard(db, { window }))
    }

    if (method === 'GET' && path === '/api/ai-leaderboard/export') {
      const rawWin = url.searchParams.get('window') ?? '7d'
      const window = parseEnumInput(rawWin, 'window', ['24h', '7d', '30d'] as const)
      const rawFmt = (url.searchParams.get('format') || 'csv').toLowerCase()
      const board = buildAiLeaderboard(db, { window })
      if (rawFmt === 'json') {
        return json(board, 200, {
          'Content-Disposition': `attachment; filename="ai-leaderboard-${window}.json"`,
        })
      }
      const csv = formatLeaderboardCsv(board)
      return new Response(csv, {
        status: 200,
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'Cache-Control': 'private, no-store',
          'Content-Disposition': `attachment; filename="ai-leaderboard-${window}.csv"`,
        },
      })
    }

    const memberDetailMatch = /^\/api\/ai-leaderboard\/members\/(\d+)$/i.exec(path)
    if (method === 'GET' && memberDetailMatch) {
      const memberId = parsePositiveId(memberDetailMatch[1])
      const rawWin = url.searchParams.get('window') ?? '7d'
      const window = parseEnumInput(rawWin, 'window', ['24h', '7d', '30d'] as const)
      const detail = getTeamMemberAiDetail(db, memberId, { window })
      return detail ? json(detail) : json({ error: 'Team member not found' }, 404)
    }

    if (method === 'POST' && path === '/api/ai-leaderboard/digest') {
      const body = await readJsonObject(req).catch(() => ({} as Record<string, unknown>))
      const window = body.window !== undefined
        ? parseEnumInput(body.window, 'window', ['24h', '7d', '30d'] as const)
        : '7d'
      const webhookUrl = parseTextInput(body.webhookUrl, 'webhookUrl', false, 512) ?? undefined
      const target = body.target !== undefined
        ? parseEnumInput(body.target, 'target', ['slack', 'discord', 'generic'] as const) as DigestTarget
        : undefined
      const result = await sendLeaderboardDigest(db, { window, webhookUrl, target })
      return json(result, result.ok ? 200 : 400)
    }

    if (method === 'POST' && path === '/api/ai-leaderboard/sync') {
      const cloud = await syncAllCloudAiAccounts(db)
      const local = await collectOptInLocalAiAccounts(db, {
        collectorOptions: options?.collectorOptions,
      })
      const { leaderboard } = syncAiLeaderboardTile(db)
      return json({
        ok: true,
        synced: cloud.synced + local.collected,
        cloudSynced: cloud.synced,
        localCollected: local.collected,
        failed: cloud.failed,
        inserted: cloud.inserted + local.inserted,
        leaderboard,
      })
    }

    // ========================================================================
    // Boards, Tiles, SSE Stream, Integrations & Apple TV Pairing
    // ========================================================================
    if (method === 'GET' && path === '/api/boards') {
      const boards = listBoards(db).map((b) => {
        const theme = resolveBoardTheme(b.theme, b.autoThemeLat, b.autoThemeLng)
        return { ...b, resolvedTheme: theme.resolvedTheme, solar: theme.solar }
      })
      return json({ boards })
    }

    const streamMatch = /^\/api\/boards\/([a-z0-9-]+)\/stream$/i.exec(path)
    if (method === 'GET' && streamMatch) {
      const slug = streamMatch[1]!
      const encoder = new TextEncoder()
      let unsubscribe: (() => void) | null = null
      let heartbeat: ReturnType<typeof setInterval> | null = null

      const stream = new ReadableStream({
        start(controller) {
          const send = (event: string, data: unknown, id?: number) => {
            const lines = [
              id !== undefined ? `id: ${id}` : '',
              `event: ${event}`,
              `data: ${JSON.stringify(data)}`,
              '',
              '',
            ].filter(Boolean).join('\n')
            controller.enqueue(encoder.encode(lines))
          }

          const board = getBoardBySlug(db, slug)
          if (board) send('board.snapshot', board)

          unsubscribe = tileBus.subscribe(slug, (ev) => {
            send(ev.type, ev.payload, ev.revision)
          })
          heartbeat = setInterval(() => {
            try { controller.enqueue(encoder.encode(': heartbeat\n\n')) }
            catch {}
          }, 15_000)
        },
        cancel() {
          unsubscribe?.()
          if (heartbeat) clearInterval(heartbeat)
        },
      })

      return new Response(stream, {
        status: 200,
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'private, no-store',
          'Connection': 'keep-alive',
        },
      })
    }

    const refreshBoardMatch = /^\/api\/boards\/([a-z0-9-]+)\/refresh$/i.exec(path)
    if (method === 'POST' && refreshBoardMatch) {
      const tiles = await refreshBoardTiles(db, refreshBoardMatch[1]!)
      return json({ ok: true, refreshed: tiles.length, tiles })
    }

    const boardMatch = /^\/api\/boards\/([a-z0-9-]+)$/i.exec(path)
    if (method === 'GET' && boardMatch) {
      const board = getBoardBySlug(db, boardMatch[1]!)
      if (!board) return json({ error: 'Board not found' }, 404)
      const theme = resolveBoardTheme(board.theme, board.autoThemeLat, board.autoThemeLng)
      return json({ ...board, resolvedTheme: theme.resolvedTheme, solar: theme.solar })
    }

    if (method === 'PATCH' && boardMatch) {
      const slug = boardMatch[1]!
      const body = await readJsonObject(req)
      if (body.theme !== undefined) {
        const themeVal = parseEnumInput(body.theme, 'theme', ['light', 'dark', 'device', 'auto'] as const)
        db.query('UPDATE boards SET theme = ?, updated_at = datetime(\'now\') WHERE slug = ?').run(themeVal, slug)
        const board = getBoardBySlug(db, slug)
        if (board) {
          const theme = resolveBoardTheme(board.theme, board.autoThemeLat, board.autoThemeLng)
          tileBus.publish({ type: 'theme.changed', boardSlug: slug, revision: Date.now(), payload: theme, timestamp: new Date().toISOString() })
        }
      }
      if (body.rotationSeconds !== undefined) {
        const rot = parseNumberInput(body.rotationSeconds, 'rotationSeconds', 0, 86400, false) ?? 0
        db.query('UPDATE boards SET rotation_seconds = ?, updated_at = datetime(\'now\') WHERE slug = ?').run(Math.round(rot), slug)
      }
      const updated = getBoardBySlug(db, slug)
      return updated ? json(updated) : json({ error: 'Board not found' }, 404)
    }

    if (method === 'DELETE' && boardMatch) {
      const slug = boardMatch[1]!
      const res = deleteBoard(db, slug)
      if (!res.removed) {
        return json({ error: res.error || 'Could not delete board' }, res.error === 'Board not found.' ? 404 : 400)
      }
      return json({ ok: true, slug })
    }

    if (method === 'POST' && path === '/api/boards/import') {
      const body = await readJsonObject(req)
      const boardObj = parseObjectInput(body.board, 'board')
      const name = parseTextInput(boardObj.name, 'board.name', true, 120)!
      const slug = parseTextInput(boardObj.slug, 'board.slug', false, 64) ?? undefined
      const description = parseTextInput(boardObj.description, 'board.description', false, 240) ?? ''
      const columns = parseNumberInput(boardObj.columns, 'board.columns', 1, 12, true) ?? 5
      const rows = parseNumberInput(boardObj.rows, 'board.rows', 1, 12, true) ?? 4
      const theme = boardObj.theme !== undefined
        ? parseEnumInput(boardObj.theme, 'board.theme', ['light', 'dark', 'device', 'auto'] as const)
        : 'dark'
      const rotationSeconds = parseNumberInput(boardObj.rotationSeconds, 'board.rotationSeconds', 0, 86_400, true) ?? 0
      const autoThemeLat = boardObj.autoThemeLat !== undefined ? (parseNumberInput(boardObj.autoThemeLat, 'board.autoThemeLat', -90, 90, false) ?? 34.0522) : 34.0522
      const autoThemeLng = boardObj.autoThemeLng !== undefined ? (parseNumberInput(boardObj.autoThemeLng, 'board.autoThemeLng', -180, 180, false) ?? -118.2437) : -118.2437
      const rawTiles = parseArrayInput(body.tiles ?? [], 'tiles', 0, 64)
      const knownTypes = new Set(listTileDefinitions().map(d => d.type))
      const tiles = rawTiles.map((raw, idx) => {
        const obj = parseObjectInput(raw, `tiles[${idx}]`)
        const type = parseTextInput(obj.type, `tiles[${idx}].type`, true, 64)!
        if (!knownTypes.has(type))
          throw new InputValidationError(`Unknown tile type "${type}"`)
        const title = parseTextInput(obj.title, `tiles[${idx}].title`, true, 120)!
        const position = parseTextInput(obj.position, `tiles[${idx}].position`, true, 16)!
        const tileKey = parseTextInput(obj.tileKey, `tiles[${idx}].tileKey`, false, 64) ?? undefined
        const settings = obj.settings !== undefined ? validateTileSettings(obj.settings) : {}
        const refreshIntervalSeconds = parseNumberInput(obj.refreshIntervalSeconds, `tiles[${idx}].refreshIntervalSeconds`, 15, 86_400, true) ?? 60
        return { tileKey, type, title, position, settings, refreshIntervalSeconds }
      })
      const slugOverride = parseTextInput(body.slugOverride, 'slugOverride', false, 64) ?? undefined
      const result = importBoardBundle(
        db,
        { board: { slug, name, description, columns, rows, theme, autoThemeLat, autoThemeLng, rotationSeconds }, tiles },
        { slugOverride },
      )
      if (result.collisions)
        return json({ error: 'Imported board contains colliding tile positions', collisions: result.collisions }, 409)
      return json({ ok: true, board: result.board, tileCount: result.tileCount }, 201)
    }

    const boardExportMatch = /^\/api\/boards\/([a-z0-9-]+)\/export$/i.exec(path)
    if (method === 'GET' && boardExportMatch) {
      const bundle = exportBoardBundle(db, boardExportMatch[1]!)
      if (!bundle) return json({ error: 'Board not found' }, 404)
      return json(bundle, 200, {
        'Content-Disposition': `attachment; filename="${bundle.board.slug}-board.json"`,
      })
    }

    if (method === 'POST' && path === '/api/boards') {
      const body = await readJsonObject(req)
      const name = parseTextInput(body.name, 'name', true, 120)!
      const slug = parseTextInput(body.slug, 'slug', false, 64) ?? name
      const description = parseTextInput(body.description, 'description', false, 240) ?? ''
      const columns = parseNumberInput(body.columns, 'columns', 1, 12, true) ?? 5
      const rows = parseNumberInput(body.rows, 'rows', 1, 12, true) ?? 4
      const theme = body.theme !== undefined
        ? parseEnumInput(body.theme, 'theme', ['light', 'dark', 'device', 'auto'] as const)
        : 'dark'
      const rotationSeconds = parseNumberInput(body.rotationSeconds, 'rotationSeconds', 0, 86_400, true) ?? 0
      const created = createBoard(db, { slug, name, description, columns, rows, theme, rotationSeconds })
      return json({ ok: true, board: created }, 201)
    }

    const boardTilesMatch = /^\/api\/boards\/([a-z0-9-]+)\/tiles$/i.exec(path)
    if (method === 'POST' && boardTilesMatch) {
      const slug = boardTilesMatch[1]!
      const body = await readJsonObject(req)
      const type = parseTextInput(body.type, 'type', true, 64)!
      const knownTypes = new Set(listTileDefinitions().map(d => d.type))
      if (!knownTypes.has(type))
        throw new InputValidationError(`Unknown tile type "${type}"`)
      const title = parseTextInput(body.title, 'title', true, 120)!
      const position = parseTextInput(body.position, 'position', true, 16)!
      const tileKey = parseTextInput(body.tileKey, 'tileKey', false, 64) ?? undefined
      const data = body.data !== undefined ? parseObjectInput(body.data, 'data') : {}
      const settings = body.settings !== undefined ? validateTileSettings(body.settings) : {}
      const refreshIntervalSeconds = parseNumberInput(body.refreshIntervalSeconds, 'refreshIntervalSeconds', 15, 86_400, true) ?? 60
      const result = addTileToBoard(db, slug, { type, title, position, tileKey, data, settings, refreshIntervalSeconds })
      if (result.collisions)
        return json({ error: 'Tile position collides with an existing tile', collisions: result.collisions }, 409)
      return json({ ok: true, tile: result.tile }, 201)
    }

    const tilePosMatch = /^\/api\/tiles\/(\d+)\/position$/i.exec(path)
    if (method === 'PATCH' && tilePosMatch) {
      const tileId = parsePositiveId(tilePosMatch[1])
      const body = await readJsonObject(req)
      const position = parseTextInput(body.position, 'position', true, 16)!
      const result = updateTilePosition(db, tileId, position)
      if (result.collisions) return json({ error: 'Tile position collides with an existing tile', collisions: result.collisions }, 409)
      return json({ ok: true, tile: result.tile })
    }

    const tileIdMatch = /^\/api\/tiles\/(\d+)$/i.exec(path)
    if (method === 'PATCH' && tileIdMatch) {
      const tileId = parsePositiveId(tileIdMatch[1])
      const body = await readJsonObject(req)
      const patch: {
        title?: string
        position?: string
        refreshIntervalSeconds?: number
        settings?: Record<string, unknown>
      } = {}
      if (body.title !== undefined) patch.title = parseTextInput(body.title, 'title', true, 120)!
      if (body.position !== undefined) patch.position = parseTextInput(body.position, 'position', true, 16)!
      if (body.refreshIntervalSeconds !== undefined) {
        const iv = parseNumberInput(body.refreshIntervalSeconds, 'refreshIntervalSeconds', 15, 86_400, true)
        if (iv !== null) patch.refreshIntervalSeconds = iv
      }
      if (body.settings !== undefined) patch.settings = validateTileSettings(body.settings)
      const result = updateTile(db, tileId, patch)
      if (result.collisions) return json({ error: 'Tile position collides with an existing tile', collisions: result.collisions }, 409)
      return json({ ok: true, tile: result.tile })
    }

    if (method === 'DELETE' && tileIdMatch) {
      const tileId = parsePositiveId(tileIdMatch[1])
      const res = removeTileFromBoard(db, tileId)
      return res.removed ? json({ ok: true, boardSlug: res.boardSlug }) : json({ error: 'Tile not found' }, 404)
    }

    const tileRefreshMatch = /^\/api\/boards\/([a-z0-9-]+)\/tiles\/([a-z0-9-]+)\/refresh$/i.exec(path)
    if (method === 'POST' && tileRefreshMatch) {
      const tile = await refreshTileByKey(db, tileRefreshMatch[1]!, tileRefreshMatch[2]!)
      return tile ? json({ ok: true, tile }) : json({ error: 'Tile not found' }, 404)
    }

    // Webhook Ingest: POST /api/tiles/:key/push
    const webhookMatch = /^\/api\/tiles\/([a-z0-9-]+)\/push$/i.exec(path)
    if (method === 'POST' && webhookMatch) {
      const configuredWebhookSecret = getIntegrationSecret(db, 'webhook')
      const expectedPushToken = configuredWebhookSecret || configuredAdminToken
      if (expectedPushToken) {
        const presented = extractBearerToken(req) || extractAdminToken(req)
        if (!presented || !verifyTokenHash(presented, sha256Hex(expectedPushToken))) {
          return json({ error: 'Invalid or missing webhook bearer token' }, 401)
        }
      }
      const tileKey = webhookMatch[1]!
      const body = await readJsonObject(req)
      const boardSlug = parseTextInput(body.board, 'board', false, 64) ?? 'studio'
      const data = body.data !== undefined ? parseObjectInput(body.data, 'data') : {}
      const tile = putTileData(db, boardSlug, tileKey, data, 'ok', null)
      if (!tile) return json({ error: `Tile "${tileKey}" not found on board "${boardSlug}"` }, 404)
      if (body.metric !== undefined) {
        const metric = parseObjectInput(body.metric, 'metric')
        const metricKey = parseTextInput(metric.key, 'metric.key', true, 80)!
        const metricVal = parseNumberInput(metric.value, 'metric.value', -1e15, 1e15, false)
        if (metricVal === null) throw new InputValidationError('metric.value is required')
        recordTileSnapshot(db, tile.id, metricKey, metricVal)
      }
      return json({ ok: true, tile })
    }

    if (method === 'GET' && path === '/api/integrations') {
      return json({ integrations: listIntegrations(db) })
    }

    if (method === 'POST' && path === '/api/integrations') {
      const body = await readJsonObject(req)
      const provider = parseTextInput(body.provider, 'provider', true, 64)!.toLowerCase()
      const label = parseTextInput(body.label, 'label', true, 120)!
      const config = body.config !== undefined ? parseObjectInput(body.config, 'config') : {}
      if (typeof config.url === 'string' && config.url.trim())
        assertSafeUrl(config.url.trim(), false)
      const secret = parseTextInput(body.secret, 'secret', false, 512) ?? undefined
      if (provider === 'calendar' && secret)
        assertSafeUrl(secret.trim(), false)
      if (provider === 'digest-webhook' && secret) {
        const parsed = assertSafeUrl(secret.trim(), false)
        if (parsed.protocol !== 'https:')
          throw new InputValidationError('Digest webhook URL must use https://')
      }
      if (provider === 'ai-budget') {
        const monthlyBudgetUsd = parseNumberInput(config.monthlyBudgetUsd, 'config.monthlyBudgetUsd', 1, 1_000_000, false)
        if (monthlyBudgetUsd === null)
          throw new InputValidationError('config.monthlyBudgetUsd must be between 1 and 1,000,000')
        const warnThresholdPct = config.warnThresholdPct !== undefined
          ? (parseNumberInput(config.warnThresholdPct, 'config.warnThresholdPct', 1, 100, true) ?? 80)
          : 80
        config.monthlyBudgetUsd = monthlyBudgetUsd
        config.warnThresholdPct = warnThresholdPct
      }
      const saved = saveIntegration(db, provider, label, config, secret)
      if (provider === 'ai-budget')
        syncAiLeaderboardTile(db)
      return json({ ok: true, integration: saved })
    }

    const integrationIdMatch = /^\/api\/integrations\/(\d+)$/i.exec(path)
    if (method === 'DELETE' && integrationIdMatch) {
      const integrationId = parsePositiveId(integrationIdMatch[1])
      const existing = getIntegrationById(db, integrationId)
      const removed = deleteIntegration(db, integrationId)
      if (removed && existing?.provider === 'ai-budget')
        syncAiLeaderboardTile(db)
      return removed ? json({ ok: true }) : json({ error: 'Integration not found' }, 404)
    }

    const integrationTestMatch = /^\/api\/integrations\/(\d+)\/test$/i.exec(path)
    if (method === 'POST' && integrationTestMatch) {
      const integrationId = parsePositiveId(integrationTestMatch[1])
      const existing = getIntegrationById(db, integrationId)
      if (!existing) return json({ error: 'Integration not found' }, 404)
      const secret = getIntegrationSecret(db, existing.provider)

      if (existing.provider === 'digest-webhook') {
        const result = await sendLeaderboardDigest(db, { window: '24h' })
        return json(result)
      }

      if (existing.provider === 'webhook') {
        if (!secret) {
          recordIntegrationSyncStatus(db, integrationId, 'No webhook bearer token configured.')
          return json({ ok: false, message: 'No webhook bearer token configured.' })
        }
        recordIntegrationSyncStatus(db, integrationId, null)
        return json({ ok: true, message: 'Inbound webhook bearer protection is active on POST /api/tiles/:key/push.' })
      }

      if (existing.provider === 'github') {
        if (!secret) {
          recordIntegrationSyncStatus(db, integrationId, 'Missing GitHub API token.')
          return json({ ok: false, message: 'Missing GitHub API token.' })
        }
        try {
          const res = await safeFetchText('https://api.github.com/rate_limit', {
            headers: {
              'Accept': 'application/vnd.github+json',
              'User-Agent': 'stacks-dashboard',
              'Authorization': `Bearer ${secret}`,
            },
            timeoutMs: 6000,
          })
          if (!res.ok) {
            const msg = `GitHub API returned HTTP ${res.status}`
            recordIntegrationSyncStatus(db, integrationId, msg)
            return json({ ok: false, message: msg })
          }
          const parsed = JSON.parse(res.body) as { rate?: { remaining?: number; limit?: number } }
          recordIntegrationSyncStatus(db, integrationId, null)
          return json({
            ok: true,
            message: `GitHub token verified (${parsed.rate?.remaining ?? '?'}/${parsed.rate?.limit ?? '?'} rate limit remaining).`,
          })
        }
        catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          recordIntegrationSyncStatus(db, integrationId, msg)
          return json({ ok: false, message: msg })
        }
      }

      if (existing.provider === 'calendar') {
        const icsUrl = (secret || (typeof existing.config.url === 'string' ? existing.config.url : '')).trim()
        if (!icsUrl) {
          recordIntegrationSyncStatus(db, integrationId, 'Missing ICS / CalDAV URL.')
          return json({ ok: false, message: 'Missing ICS / CalDAV URL.' })
        }
        try {
          const res = await safeFetchText(icsUrl, { headers: { Accept: 'text/calendar, text/plain' }, timeoutMs: 6000 })
          if (!res.ok) {
            const msg = `Calendar feed returned HTTP ${res.status}`
            recordIntegrationSyncStatus(db, integrationId, msg)
            return json({ ok: false, message: msg })
          }
          const events = extractUpcomingCalendarEvents(res.body, new Date(), 10)
          recordIntegrationSyncStatus(db, integrationId, null)
          return json({ ok: true, eventCount: events.length, message: `ICS feed verified (${events.length} upcoming event(s)).` })
        }
        catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          recordIntegrationSyncStatus(db, integrationId, msg)
          return json({ ok: false, message: msg })
        }
      }

      if (typeof existing.config.url === 'string' && existing.config.url.trim()) {
        try {
          const res = await safeFetchText(existing.config.url.trim(), {
            headers: {
              Accept: 'application/json',
              ...(secret ? { Authorization: `Bearer ${secret}` } : {}),
            },
            timeoutMs: 6000,
          })
          if (!res.ok) {
            const msg = `Endpoint returned HTTP ${res.status}`
            recordIntegrationSyncStatus(db, integrationId, msg)
            return json({ ok: false, message: msg })
          }
          recordIntegrationSyncStatus(db, integrationId, null)
          return json({ ok: true, message: `Endpoint verified (${res.durationMs}ms).` })
        }
        catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          recordIntegrationSyncStatus(db, integrationId, msg)
          return json({ ok: false, message: msg })
        }
      }

      recordIntegrationSyncStatus(db, integrationId, null)
      return json({ ok: true, message: existing.hasSecret ? 'Encrypted secret is stored cleanly.' : 'Integration configuration saved.' })
    }

    // Apple TV / Mobile Zero-Typing 6-Digit Pairing
    if (method === 'POST' && path === '/api/tv/pair/start') {
      const body = await readJsonObject(req).catch(() => ({} as Record<string, unknown>))
      const deviceName = parseTextInput(body.deviceName, 'deviceName', false, 80) ?? 'Apple TV'
      const platform = body.platform !== undefined
        ? parseEnumInput(body.platform, 'platform', ['tvos', 'macos', 'ios'] as const)
        : 'tvos'
      return json(startDevicePairing(db, deviceName, platform))
    }

    const pairStatusMatch = /^\/api\/tv\/pair\/([A-Za-z0-9-]+)\/status$/i.exec(path)
    if (method === 'GET' && pairStatusMatch) {
      return json(pollDevicePairing(db, pairStatusMatch[1]!))
    }

    const pairConfirmMatch = /^\/api\/tv\/pair\/([A-Za-z0-9-]+)\/confirm$/i.exec(path)
    if (method === 'POST' && pairConfirmMatch) {
      const body = await readJsonObject(req).catch(() => ({} as Record<string, unknown>))
      const boardSlug = parseTextInput(body.boardSlug, 'boardSlug', false, 64) ?? 'studio'
      const res = confirmDevicePairing(db, pairConfirmMatch[1]!, boardSlug)
      return json(res, res.ok ? 200 : 400)
    }

    return json({ error: 'Not found' }, 404)
  }
  catch (err) {
    if (err instanceof InputValidationError) {
      return json({ error: err.message }, 422)
    }
    const message = err instanceof Error ? err.message : String(err)
    if (message.includes('Blocked ') || message.includes('Unsupported URL protocol') || message.includes('must use https://') || message.includes('Invalid tile position') || message.includes('Invalid grid cell')) {
      return json({ error: message }, 422)
    }
    if (message.includes('already exists')) {
      return json({ error: message }, 409)
    }
    if (message.includes('not found')) {
      return json({ error: message }, 404)
    }
    return json({ error: message }, 400)
  }
}
