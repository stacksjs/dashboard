import { assertSafeUrl, safeFetchText, type SafeFetchOptions } from './SafeFetch'

export type BuiltinAiProviderId = 'claude' | 'codex' | 'gemini' | 'openrouter' | 'cursor'
export type AiConnectionMode = 'cloud_api' | 'local_cli'

export interface AiUsageBucket {
  bucketStart: string
  bucketEnd: string
  windowKind: 'hourly' | 'daily' | 'session'
  source: AiConnectionMode
  model: string
  inputTokens: number
  outputTokens: number
  cachedTokens: number
  totalTokens: number
  estimatedCostUsd: number
  requestCount: number
  sessionCount: number
}

export interface AiAccountPollContext {
  accountId: number
  provider: string
  connectionMode: AiConnectionMode
  externalAccountId: string
  config: Record<string, unknown>
  secret: string | null
  since: Date
  until: Date
  fetcher?: (url: string, opts?: SafeFetchOptions) => Promise<{ status: number; ok: boolean; durationMs: number; body: string }>
}

export interface AiCredentialTestResult {
  ok: boolean
  status: 'ok' | 'error'
  message: string
  latencyMs?: number
  details?: Record<string, unknown>
}

export interface AiProviderDefinition {
  id: string
  aliases: string[]
  name: string
  shortName: string
  color: string
  description: string
  modes: AiConnectionMode[]
  secretLabel: string
  secretPlaceholder: string
  docsHint: string
  defaultBaseUrl: string
  pricingPerMillion: { input: number; output: number; cached: number }
  testCredentials: (ctx: AiAccountPollContext) => Promise<AiCredentialTestResult>
  pollUsage: (ctx: AiAccountPollContext) => Promise<AiUsageBucket[]>
}

const providerRegistry = new Map<string, AiProviderDefinition>()
const aliasMap = new Map<string, string>()

export function registerAiProvider(def: AiProviderDefinition): AiProviderDefinition {
  const id = def.id.trim().toLowerCase()
  const normalized: AiProviderDefinition = { ...def, id }
  providerRegistry.set(id, normalized)
  aliasMap.set(id, id)
  for (const alias of def.aliases) {
    aliasMap.set(alias.trim().toLowerCase(), id)
  }
  return normalized
}

export function normalizeAiProvider(input: string): string | null {
  const key = input.trim().toLowerCase()
  return aliasMap.get(key) ?? null
}

export function getAiProvider(input: string): AiProviderDefinition | null {
  const id = normalizeAiProvider(input)
  if (!id) return null
  return providerRegistry.get(id) ?? null
}

export function listAiProviders(): Array<Omit<AiProviderDefinition, 'testCredentials' | 'pollUsage'>> {
  return [...providerRegistry.values()].map(def => ({
    id: def.id,
    aliases: def.aliases,
    name: def.name,
    shortName: def.shortName,
    color: def.color,
    description: def.description,
    modes: def.modes,
    secretLabel: def.secretLabel,
    secretPlaceholder: def.secretPlaceholder,
    docsHint: def.docsHint,
    defaultBaseUrl: def.defaultBaseUrl,
    pricingPerMillion: def.pricingPerMillion,
  }))
}

export function formatCompactTokens(tokens: number): string {
  const n = Math.max(0, Math.round(Number.isFinite(tokens) ? tokens : 0))
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 100_000_000 ? 1 : 2).replace(/\.00$/, '')}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 100_000 ? 0 : 1).replace(/\.0$/, '')}k`
  return String(n)
}

export function formatUsd(amount: number): string {
  const n = Math.max(0, Number.isFinite(amount) ? amount : 0)
  return `$${n.toFixed(2)}`
}

export function estimateAiCostUsd(
  providerId: string,
  inputTokens: number,
  outputTokens: number,
  cachedTokens = 0,
  model = '',
): number {
  const def = getAiProvider(providerId)
  const lower = model.toLowerCase()
  let rates = def?.pricingPerMillion ?? { input: 2.5, output: 10.0, cached: 0.3 }

  if (lower.includes('opus')) rates = { input: 15.0, output: 75.0, cached: 1.5 }
  else if (lower.includes('haiku') || lower.includes('flash') || lower.includes('mini') || lower.includes('nano'))
    rates = { input: 0.4, output: 1.6, cached: 0.05 }
  else if (lower.includes('sonnet')) rates = { input: 3.0, output: 15.0, cached: 0.3 }
  else if (lower.includes('o3') || lower.includes('codex') || lower.includes('gpt-5'))
    rates = { input: 2.5, output: 10.0, cached: 0.625 }
  else if (lower.includes('gemini-2.5-pro') || lower.includes('gemini-3') || lower.includes('antigravity'))
    rates = { input: 1.25, output: 10.0, cached: 0.31 }

  const raw = (Math.max(0, inputTokens) * rates.input
    + Math.max(0, outputTokens) * rates.output
    + Math.max(0, cachedTokens) * rates.cached) / 1_000_000
  return Math.round(raw * 10_000) / 10_000
}

export function resolveProviderBaseUrl(config: Record<string, unknown>, fallback: string): string {
  const custom = typeof config.baseUrl === 'string' ? config.baseUrl.trim() : ''
  const target = custom || fallback
  const parsed = assertSafeUrl(target, false)
  if (parsed.protocol !== 'https:')
    throw new Error('Provider API base URL must use https://')
  return parsed.toString().replace(/\/+$/, '')
}

export function buildLocalSyncCommand(options: {
  serverUrl: string
  accountId: number
  provider: string
  ingestToken?: string
}): string {
  const cleanServer = options.serverUrl.replace(/\/+$/, '')
  const tokenArg = options.ingestToken ? options.ingestToken : '<YOUR_INGEST_TOKEN>'
  return `bun run ai:sync -- --server ${cleanServer} --account ${options.accountId} --provider ${options.provider} --token ${tokenArg} --save`
}

function getFetcher(ctx: AiAccountPollContext) {
  return ctx.fetcher ?? safeFetchText
}

function parseJsonSafe(raw: string): any {
  try { return JSON.parse(raw) }
  catch { return null }
}

function toIsoHour(date: Date): string {
  const d = new Date(date)
  d.setUTCMinutes(0, 0, 0)
  return d.toISOString()
}

function addHoursIso(iso: string, hours: number): string {
  return new Date(Date.parse(iso) + hours * 3_600_000).toISOString()
}

// ============================================================================
// First-Class Provider 1: Anthropic / Claude
// ============================================================================

registerAiProvider({
  id: 'claude',
  aliases: ['anthropic', 'claude-code', 'claude-max'],
  name: 'Anthropic / Claude',
  shortName: 'Claude',
  color: '#0A84FF',
  description: 'Anthropic Admin Usage API (sk-ant-admin...) or local Claude Code / Claude Max session usage push.',
  modes: ['cloud_api', 'local_cli'],
  secretLabel: 'Anthropic Admin API Key',
  secretPlaceholder: 'sk-ant-admin01-...',
  docsHint: 'Requires an Anthropic Organization Admin key for Cloud API polling, or use Local CLI Sync for Claude Max / Claude Code.',
  defaultBaseUrl: 'https://api.anthropic.com',
  pricingPerMillion: { input: 3.0, output: 15.0, cached: 0.3 },

  async testCredentials(ctx) {
    if (ctx.connectionMode === 'local_cli') {
      return {
        ok: true,
        status: 'ok',
        message: 'Local Claude Code / Claude Max push endpoint is ready. Run the one-line sync command on your workstation.',
      }
    }
    if (!ctx.secret) {
      return { ok: false, status: 'error', message: 'Missing Anthropic Admin API key.' }
    }
    const base = resolveProviderBaseUrl(ctx.config, 'https://api.anthropic.com')
    const start = new Date(Date.now() - 24 * 3_600_000).toISOString()
    const end = new Date().toISOString()
    const url = `${base}/v1/organizations/usage_report/messages?starting_at=${encodeURIComponent(start)}&ending_at=${encodeURIComponent(end)}&bucket_width=1d&limit=1`
    const res = await getFetcher(ctx)(url, {
      headers: {
        'x-api-key': ctx.secret,
        'anthropic-version': '2023-06-01',
        'Accept': 'application/json',
      },
      timeoutMs: 8000,
    })
    if (res.ok) {
      return { ok: true, status: 'ok', message: 'Connected to Anthropic Admin Usage API.', latencyMs: res.durationMs }
    }
    const parsed = parseJsonSafe(res.body)
    const errMsg = parsed?.error?.message || `Anthropic API returned HTTP ${res.status}`
    return { ok: false, status: 'error', message: String(errMsg), latencyMs: res.durationMs }
  },

  async pollUsage(ctx) {
    if (ctx.connectionMode !== 'cloud_api' || !ctx.secret) return []
    const base = resolveProviderBaseUrl(ctx.config, 'https://api.anthropic.com')
    const params = new URLSearchParams({
      starting_at: ctx.since.toISOString(),
      ending_at: ctx.until.toISOString(),
      bucket_width: '1h',
      limit: '168',
    })
    const workspaceId = typeof ctx.config.workspaceId === 'string' ? ctx.config.workspaceId.trim() : ''
    const apiKeyId = typeof ctx.config.apiKeyId === 'string' ? ctx.config.apiKeyId.trim() : ctx.externalAccountId.trim()
    if (workspaceId) params.append('workspace_ids[]', workspaceId)
    if (apiKeyId) params.append('api_key_ids[]', apiKeyId)

    const url = `${base}/v1/organizations/usage_report/messages?${params.toString()}`
    const res = await getFetcher(ctx)(url, {
      headers: {
        'x-api-key': ctx.secret,
        'anthropic-version': '2023-06-01',
        'Accept': 'application/json',
      },
      timeoutMs: 10_000,
    })
    if (!res.ok) {
      const parsed = parseJsonSafe(res.body)
      throw new Error(parsed?.error?.message || `Anthropic usage poll failed (HTTP ${res.status})`)
    }
    const json = parseJsonSafe(res.body) as { data?: Array<Record<string, any>> } | null
    const buckets: AiUsageBucket[] = []
    for (const bucket of json?.data ?? []) {
      const bucketStart = String(bucket.starting_at || toIsoHour(ctx.until))
      const bucketEnd = String(bucket.ending_at || addHoursIso(bucketStart, 1))
      const results = Array.isArray(bucket.results) ? bucket.results : [bucket]
      for (const r of results) {
        const inputTokens = Math.max(0, Math.round(Number(r.uncached_input_tokens ?? r.input_tokens ?? 0)))
        const cacheRead = Math.max(0, Math.round(Number(r.cache_read_input_tokens ?? 0)))
        const cacheCreate = Math.max(0, Math.round(Number(r.cache_creation?.ephemeral_5m_input_tokens ?? r.cache_creation_input_tokens ?? 0)))
        const cachedTokens = cacheRead + cacheCreate
        const outputTokens = Math.max(0, Math.round(Number(r.output_tokens ?? 0)))
        const totalTokens = inputTokens + outputTokens + cachedTokens
        if (totalTokens === 0) continue
        const model = String(r.model || 'claude')
        const estimatedCostUsd = typeof r.cost_usd === 'number'
          ? Math.max(0, r.cost_usd)
          : estimateAiCostUsd('claude', inputTokens, outputTokens, cachedTokens, model)
        buckets.push({
          bucketStart,
          bucketEnd,
          windowKind: 'hourly',
          source: 'cloud_api',
          model,
          inputTokens,
          outputTokens,
          cachedTokens,
          totalTokens,
          estimatedCostUsd,
          requestCount: Math.max(1, Math.round(Number(r.request_count ?? r.requests ?? 1))),
          sessionCount: 1,
        })
      }
    }
    return buckets
  },
})

// ============================================================================
// First-Class Provider 2: OpenAI / Codex / ChatGPT
// ============================================================================

registerAiProvider({
  id: 'codex',
  aliases: ['openai', 'chatgpt', 'codex-cli'],
  name: 'OpenAI / Codex / ChatGPT',
  shortName: 'Codex',
  color: '#FF9F0A',
  description: 'OpenAI Organization Usage API (ADMIN_API_KEY) or local Codex CLI / ChatGPT subscription session push.',
  modes: ['cloud_api', 'local_cli'],
  secretLabel: 'OpenAI Admin API Key',
  secretPlaceholder: 'sk-admin-...',
  docsHint: 'Requires an OpenAI Organization Admin key for Cloud API polling, or use Local CLI Sync for Codex CLI / ChatGPT Pro/Plus.',
  defaultBaseUrl: 'https://api.openai.com',
  pricingPerMillion: { input: 2.5, output: 10.0, cached: 0.625 },

  async testCredentials(ctx) {
    if (ctx.connectionMode === 'local_cli') {
      return {
        ok: true,
        status: 'ok',
        message: 'Local Codex CLI / ChatGPT push endpoint is ready. Run the one-line sync command on your workstation.',
      }
    }
    if (!ctx.secret) {
      return { ok: false, status: 'error', message: 'Missing OpenAI Admin API key.' }
    }
    const base = resolveProviderBaseUrl(ctx.config, 'https://api.openai.com')
    const startSec = Math.floor((Date.now() - 24 * 3_600_000) / 1000)
    const url = `${base}/v1/organization/usage/completions?start_time=${startSec}&bucket_width=1d&limit=1`
    const res = await getFetcher(ctx)(url, {
      headers: {
        'Authorization': `Bearer ${ctx.secret}`,
        'Accept': 'application/json',
      },
      timeoutMs: 8000,
    })
    if (res.ok) {
      return { ok: true, status: 'ok', message: 'Connected to OpenAI Organization Usage API.', latencyMs: res.durationMs }
    }
    const parsed = parseJsonSafe(res.body)
    const errMsg = parsed?.error?.message || `OpenAI API returned HTTP ${res.status}`
    return { ok: false, status: 'error', message: String(errMsg), latencyMs: res.durationMs }
  },

  async pollUsage(ctx) {
    if (ctx.connectionMode !== 'cloud_api' || !ctx.secret) return []
    const base = resolveProviderBaseUrl(ctx.config, 'https://api.openai.com')
    const startSec = Math.floor(ctx.since.getTime() / 1000)
    const endSec = Math.floor(ctx.until.getTime() / 1000)
    const params = new URLSearchParams({
      start_time: String(startSec),
      end_time: String(endSec),
      bucket_width: '1h',
      limit: '168',
    })
    const projectId = typeof ctx.config.projectId === 'string' ? ctx.config.projectId.trim() : ''
    const userId = typeof ctx.config.userId === 'string' ? ctx.config.userId.trim() : ctx.externalAccountId.trim()
    if (projectId) params.append('project_ids', projectId)
    if (userId) params.append('user_ids', userId)

    const url = `${base}/v1/organization/usage/completions?${params.toString()}`
    const res = await getFetcher(ctx)(url, {
      headers: {
        'Authorization': `Bearer ${ctx.secret}`,
        'Accept': 'application/json',
      },
      timeoutMs: 10_000,
    })
    if (!res.ok) {
      const parsed = parseJsonSafe(res.body)
      throw new Error(parsed?.error?.message || `OpenAI usage poll failed (HTTP ${res.status})`)
    }
    const json = parseJsonSafe(res.body) as { data?: Array<Record<string, any>> } | null
    const buckets: AiUsageBucket[] = []
    for (const bucket of json?.data ?? []) {
      const startTs = Number(bucket.start_time ?? startSec) * 1000
      const endTs = Number(bucket.end_time ?? (startTs / 1000 + 3600)) * 1000
      const bucketStart = new Date(startTs).toISOString()
      const bucketEnd = new Date(endTs).toISOString()
      const results = Array.isArray(bucket.results) ? bucket.results : [bucket]
      for (const r of results) {
        const inputTokens = Math.max(0, Math.round(Number(r.input_tokens ?? 0)))
        const outputTokens = Math.max(0, Math.round(Number(r.output_tokens ?? 0)))
        const cachedTokens = Math.max(0, Math.round(Number(r.input_cached_tokens ?? 0)))
        const totalTokens = inputTokens + outputTokens + cachedTokens
        if (totalTokens === 0) continue
        const model = String(r.model || 'codex')
        const estimatedCostUsd = typeof r.cost_usd === 'number'
          ? Math.max(0, r.cost_usd)
          : estimateAiCostUsd('codex', inputTokens, outputTokens, cachedTokens, model)
        buckets.push({
          bucketStart,
          bucketEnd,
          windowKind: 'hourly',
          source: 'cloud_api',
          model,
          inputTokens,
          outputTokens,
          cachedTokens,
          totalTokens,
          estimatedCostUsd,
          requestCount: Math.max(1, Math.round(Number(r.num_model_requests ?? r.requests ?? 1))),
          sessionCount: 1,
        })
      }
    }
    return buckets
  },
})

// ============================================================================
// First-Class Provider 3: Google / Antigravity / Gemini
// ============================================================================

registerAiProvider({
  id: 'gemini',
  aliases: ['antigravity', 'google', 'google-ai', 'gemini-cli'],
  name: 'Google / Antigravity / Gemini',
  shortName: 'Gemini',
  color: '#30D158',
  description: 'Google Gemini API / Cloud usage endpoint or local Antigravity / Gemini CLI session usage push.',
  modes: ['cloud_api', 'local_cli'],
  secretLabel: 'Gemini API Key / OAuth Token',
  secretPlaceholder: 'AIzaSy... or ya29....',
  docsHint: 'Verifies Gemini API key or Cloud Monitoring OAuth token, or use Local CLI Sync for Antigravity IDE sessions.',
  defaultBaseUrl: 'https://generativelanguage.googleapis.com',
  pricingPerMillion: { input: 1.25, output: 10.0, cached: 0.31 },

  async testCredentials(ctx) {
    if (ctx.connectionMode === 'local_cli') {
      return {
        ok: true,
        status: 'ok',
        message: 'Local Antigravity / Gemini push endpoint is ready. Run the one-line sync command on your workstation.',
      }
    }
    if (!ctx.secret) {
      return { ok: false, status: 'error', message: 'Missing Gemini API key or Google OAuth access token.' }
    }
    const base = resolveProviderBaseUrl(ctx.config, 'https://generativelanguage.googleapis.com')
    const isBearer = ctx.secret.startsWith('ya29.') || Boolean(ctx.config.useBearer)
    const url = isBearer
      ? `${base}/v1beta/models?pageSize=1`
      : `${base}/v1beta/models?pageSize=1&key=${encodeURIComponent(ctx.secret)}`
    const res = await getFetcher(ctx)(url, {
      headers: {
        'Accept': 'application/json',
        ...(isBearer ? { Authorization: `Bearer ${ctx.secret}` } : {}),
      },
      timeoutMs: 8000,
    })
    if (res.ok) {
      return { ok: true, status: 'ok', message: 'Connected to Google Gemini API.', latencyMs: res.durationMs }
    }
    const parsed = parseJsonSafe(res.body)
    const errMsg = parsed?.error?.message || `Google API returned HTTP ${res.status}`
    return { ok: false, status: 'error', message: String(errMsg), latencyMs: res.durationMs }
  },

  async pollUsage(ctx) {
    if (ctx.connectionMode !== 'cloud_api' || !ctx.secret) return []
    const usageUrlRaw = typeof ctx.config.usageEndpointUrl === 'string' ? ctx.config.usageEndpointUrl.trim() : ''
    if (!usageUrlRaw) {
      // Standard Gemini API keys do not expose an unbilled usage summary endpoint without
      // a Google Cloud Monitoring project or custom proxy URL; return empty buckets while
      // keeping cloud_api verified and accepting local Antigravity pushes if also configured.
      return []
    }
    const safeUsageUrl = assertSafeUrl(usageUrlRaw, false)
    if (safeUsageUrl.protocol !== 'https:')
      throw new Error('Google usageEndpointUrl must use https://')

    const isBearer = ctx.secret.startsWith('ya29.') || Boolean(ctx.config.useBearer)
    const res = await getFetcher(ctx)(safeUsageUrl.toString(), {
      headers: {
        'Accept': 'application/json',
        ...(isBearer ? { Authorization: `Bearer ${ctx.secret}` } : { 'x-goog-api-key': ctx.secret }),
      },
      timeoutMs: 10_000,
    })
    if (!res.ok) {
      const parsed = parseJsonSafe(res.body)
      throw new Error(parsed?.error?.message || `Google/Gemini usage poll failed (HTTP ${res.status})`)
    }
    const json = parseJsonSafe(res.body) as { data?: Array<Record<string, any>>; buckets?: Array<Record<string, any>> } | null
    const entries = json?.data ?? json?.buckets ?? []
    const buckets: AiUsageBucket[] = []
    for (const item of entries) {
      const inputTokens = Math.max(0, Math.round(Number(item.inputTokens ?? item.promptTokenCount ?? item.input_tokens ?? 0)))
      const outputTokens = Math.max(0, Math.round(Number(item.outputTokens ?? item.candidatesTokenCount ?? item.output_tokens ?? 0)))
      const cachedTokens = Math.max(0, Math.round(Number(item.cachedTokens ?? item.cachedContentTokenCount ?? item.cached_tokens ?? 0)))
      const totalTokens = Math.max(inputTokens + outputTokens + cachedTokens, Math.round(Number(item.totalTokens ?? item.totalTokenCount ?? 0)))
      if (totalTokens === 0) continue
      const bucketStart = String(item.bucketStart || item.startTime || toIsoHour(ctx.until))
      const bucketEnd = String(item.bucketEnd || item.endTime || addHoursIso(bucketStart, 1))
      const model = String(item.model || 'gemini')
      const estimatedCostUsd = typeof item.estimatedCostUsd === 'number'
        ? Math.max(0, item.estimatedCostUsd)
        : estimateAiCostUsd('gemini', inputTokens, outputTokens, cachedTokens, model)
      buckets.push({
        bucketStart,
        bucketEnd,
        windowKind: 'hourly',
        source: 'cloud_api',
        model,
        inputTokens,
        outputTokens,
        cachedTokens,
        totalTokens,
        estimatedCostUsd,
        requestCount: Math.max(1, Math.round(Number(item.requestCount ?? item.requests ?? 1))),
        sessionCount: Math.max(1, Math.round(Number(item.sessionCount ?? 1))),
      })
    }
    return buckets
  },
})

// ============================================================================
// First-Class Provider 4: OpenRouter
// ============================================================================

registerAiProvider({
  id: 'openrouter',
  aliases: ['or', 'open-router'],
  name: 'OpenRouter',
  shortName: 'OpenRouter',
  color: '#BF5AF2',
  description: 'OpenRouter API key verification & daily activity polling (/api/v1/activity) or local push.',
  modes: ['cloud_api', 'local_cli'],
  secretLabel: 'OpenRouter API / Provisioning Key',
  secretPlaceholder: 'sk-or-v1-... (OpenRouter Key)',
  docsHint: 'Verifies key via /api/v1/auth/key and polls /api/v1/activity for model token & spend totals.',
  defaultBaseUrl: 'https://openrouter.ai',
  pricingPerMillion: { input: 2.0, output: 8.0, cached: 0.25 },

  async testCredentials(ctx) {
    if (ctx.connectionMode === 'local_cli') {
      return {
        ok: true,
        status: 'ok',
        message: 'OpenRouter local push endpoint is ready.',
      }
    }
    if (!ctx.secret) {
      return { ok: false, status: 'error', message: 'Missing OpenRouter API key.' }
    }
    const base = resolveProviderBaseUrl(ctx.config, 'https://openrouter.ai')
    const res = await getFetcher(ctx)(`${base}/api/v1/auth/key`, {
      headers: {
        'Accept': 'application/json',
        'Authorization': `Bearer ${ctx.secret}`,
      },
      timeoutMs: 8000,
    })
    if (res.ok) {
      const parsed = parseJsonSafe(res.body) as { data?: { label?: string; usage?: number } } | null
      const label = parsed?.data?.label ? ` (${parsed.data.label})` : ''
      return {
        ok: true,
        status: 'ok',
        message: `Connected to OpenRouter API${label}.`,
        latencyMs: res.durationMs,
      }
    }
    const parsed = parseJsonSafe(res.body)
    return {
      ok: false,
      status: 'error',
      message: String(parsed?.error?.message || `OpenRouter API returned HTTP ${res.status}`),
      latencyMs: res.durationMs,
    }
  },

  async pollUsage(ctx) {
    if (ctx.connectionMode !== 'cloud_api' || !ctx.secret) return []
    const base = resolveProviderBaseUrl(ctx.config, 'https://openrouter.ai')
    const res = await getFetcher(ctx)(`${base}/api/v1/activity`, {
      headers: {
        'Accept': 'application/json',
        'Authorization': `Bearer ${ctx.secret}`,
      },
      timeoutMs: 10_000,
    })
    if (!res.ok) {
      if (res.status === 403 || res.status === 404) return []
      const parsed = parseJsonSafe(res.body)
      throw new Error(parsed?.error?.message || `OpenRouter activity poll failed (HTTP ${res.status})`)
    }
    const json = parseJsonSafe(res.body) as { data?: Array<Record<string, any>> } | null
    const buckets: AiUsageBucket[] = []
    for (const row of json?.data ?? []) {
      const inputTokens = Math.max(0, Math.round(Number(row.prompt_tokens ?? row.input_tokens ?? 0)))
      const outputTokens = Math.max(0, Math.round(Number(row.completion_tokens ?? row.output_tokens ?? 0)) + Math.max(0, Math.round(Number(row.reasoning_tokens ?? 0))))
      const cachedTokens = Math.max(0, Math.round(Number(row.cached_tokens ?? 0)))
      const totalTokens = inputTokens + outputTokens + cachedTokens
      if (totalTokens <= 0) continue
      const dateStr = typeof row.date === 'string' && /^\d{4}-\d{2}-\d{2}/.test(row.date)
        ? row.date.slice(0, 10)
        : ctx.until.toISOString().slice(0, 10)
      const bucketStart = `${dateStr}T00:00:00.000Z`
      const bucketEnd = addHoursIso(bucketStart, 24)
      const model = String(row.model || 'openrouter')
      const estimatedCostUsd = typeof row.usage === 'number' && Number.isFinite(row.usage)
        ? Math.max(0, Math.round(row.usage * 10_000) / 10_000)
        : estimateAiCostUsd('openrouter', inputTokens, outputTokens, cachedTokens, model)
      buckets.push({
        bucketStart,
        bucketEnd,
        windowKind: 'daily',
        source: 'cloud_api',
        model,
        inputTokens,
        outputTokens,
        cachedTokens,
        totalTokens,
        estimatedCostUsd,
        requestCount: Math.max(1, Math.round(Number(row.requests ?? 1))),
        sessionCount: 1,
      })
    }
    return buckets
  },
})

// ============================================================================
// First-Class Provider 5: Cursor IDE
// ============================================================================

registerAiProvider({
  id: 'cursor',
  aliases: ['cursor-ide'],
  name: 'Cursor IDE',
  shortName: 'Cursor',
  color: '#64D2FF',
  description: 'Local Cursor IDE aggregate usage push (prompts never read) or optional Cursor Admin usage endpoint.',
  modes: ['local_cli', 'cloud_api'],
  secretLabel: 'Cursor Admin API Key',
  secretPlaceholder: 'key_... (Cursor Admin API Key or custom proxy token)',
  docsHint: 'Use Local CLI Sync for Cursor Pro/Ultra workstations, or configure usageEndpointUrl for Cursor Team Admin API.',
  defaultBaseUrl: 'https://api.cursor.com',
  pricingPerMillion: { input: 3.0, output: 15.0, cached: 0.3 },

  async testCredentials(ctx) {
    if (ctx.connectionMode === 'local_cli') {
      return {
        ok: true,
        status: 'ok',
        message: 'Local Cursor push endpoint is ready. Run the one-line sync command on your workstation.',
      }
    }
    if (!ctx.secret) {
      return { ok: false, status: 'error', message: 'Missing Cursor API key.' }
    }
    const usageUrlRaw = typeof ctx.config.usageEndpointUrl === 'string' ? ctx.config.usageEndpointUrl.trim() : ''
    if (!usageUrlRaw) {
      return {
        ok: true,
        status: 'ok',
        message: 'Cursor API key saved (configure config.usageEndpointUrl to enable cloud polling).',
      }
    }
    const safeUrl = assertSafeUrl(usageUrlRaw, false)
    if (safeUrl.protocol !== 'https:')
      throw new Error('Cursor usageEndpointUrl must use https://')
    const res = await getFetcher(ctx)(safeUrl.toString(), {
      headers: { Accept: 'application/json', Authorization: `Bearer ${ctx.secret}` },
      timeoutMs: 8000,
    })
    return res.ok
      ? { ok: true, status: 'ok', message: 'Connected to Cursor usage endpoint.', latencyMs: res.durationMs }
      : { ok: false, status: 'error', message: `Cursor endpoint returned HTTP ${res.status}`, latencyMs: res.durationMs }
  },

  async pollUsage(ctx) {
    if (ctx.connectionMode !== 'cloud_api' || !ctx.secret) return []
    const usageUrlRaw = typeof ctx.config.usageEndpointUrl === 'string' ? ctx.config.usageEndpointUrl.trim() : ''
    if (!usageUrlRaw) return []
    const safeUrl = assertSafeUrl(usageUrlRaw, false)
    if (safeUrl.protocol !== 'https:')
      throw new Error('Cursor usageEndpointUrl must use https://')
    const res = await getFetcher(ctx)(safeUrl.toString(), {
      headers: { Accept: 'application/json', Authorization: `Bearer ${ctx.secret}` },
      timeoutMs: 10_000,
    })
    if (!res.ok) throw new Error(`Cursor usage poll failed (HTTP ${res.status})`)
    const json = parseJsonSafe(res.body) as { data?: Array<Record<string, any>>; buckets?: Array<Record<string, any>> } | null
    const entries = json?.data ?? json?.buckets ?? []
    const buckets: AiUsageBucket[] = []
    for (const item of entries) {
      const inputTokens = Math.max(0, Math.round(Number(item.inputTokens ?? item.input_tokens ?? 0)))
      const outputTokens = Math.max(0, Math.round(Number(item.outputTokens ?? item.output_tokens ?? 0)))
      const cachedTokens = Math.max(0, Math.round(Number(item.cachedTokens ?? item.cached_tokens ?? 0)))
      const totalTokens = Math.max(inputTokens + outputTokens + cachedTokens, Math.round(Number(item.totalTokens ?? item.total_tokens ?? 0)))
      if (totalTokens <= 0) continue
      const bucketStart = String(item.bucketStart || item.date || toIsoHour(ctx.until))
      const bucketEnd = String(item.bucketEnd || addHoursIso(bucketStart, 1))
      const model = String(item.model || 'cursor')
      const estimatedCostUsd = typeof item.estimatedCostUsd === 'number'
        ? Math.max(0, item.estimatedCostUsd)
        : estimateAiCostUsd('cursor', inputTokens, outputTokens, cachedTokens, model)
      buckets.push({
        bucketStart,
        bucketEnd,
        windowKind: 'hourly',
        source: 'cloud_api',
        model,
        inputTokens,
        outputTokens,
        cachedTokens,
        totalTokens,
        estimatedCostUsd,
        requestCount: Math.max(1, Math.round(Number(item.requestCount ?? item.requests ?? 1))),
        sessionCount: 1,
      })
    }
    return buckets
  },
})
