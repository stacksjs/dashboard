import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { type AiUsageBucket, estimateAiCostUsd, normalizeAiProvider } from './AiProviders'

export interface LocalCollectorOptions {
  homeDir?: string
  lookbackHours?: number
  maxFiles?: number
  overrideDir?: string
}

export interface LocalCollectorDiagnostic {
  provider: 'claude' | 'codex' | 'gemini' | 'cursor'
  name: string
  pathsChecked: string[]
  existingPaths: string[]
  recentFileCount: number
  buckets24h: number
  tokens24h: number
  buckets7d: number
  tokens7d: number
  estimatedCost7dUsd: number
  modelsDetected: string[]
}

interface BucketAccumulator {
  bucketStart: string
  bucketEnd: string
  model: string
  inputTokens: number
  outputTokens: number
  cachedTokens: number
  totalTokens: number
  requestCount: number
  sessions: Set<string>
}

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'cache',
  'bin',
  'media_cas',
  'crashes',
  'plugin_data',
  'builtin',
  'conversations',
  'annotations',
  'chapter_titles',
  'presence',
  'sidecar_data',
  'browser_evidence',
  'persistent_terminals',
  'plugin_cli_shims',
  'daemon',
  'lib',
  'log',
  'scratch',
])

function toUtcHourBucket(tsMs: number): { bucketStart: string; bucketEnd: string } {
  const start = new Date(tsMs)
  start.setUTCMinutes(0, 0, 0)
  const end = new Date(start.getTime() + 3_600_000)
  return { bucketStart: start.toISOString(), bucketEnd: end.toISOString() }
}

function walkRecentFiles(
  rootDir: string,
  extensions: string[],
  cutoffMs: number,
  maxFiles: number,
  fileFilter?: (fullPath: string, fileName: string) => boolean,
): string[] {
  if (!existsSync(rootDir)) return []
  const found: Array<{ path: string; mtimeMs: number }> = []
  const stack = [rootDir]

  while (stack.length > 0 && found.length < maxFiles * 4) {
    const dir = stack.pop()!
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    }
    catch {
      continue
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        stack.push(full)
      }
      else if (entry.isFile() && extensions.some(ext => entry.name.endsWith(ext))) {
        if (fileFilter && !fileFilter(full, entry.name)) continue
        try {
          const st = statSync(full)
          if (st.mtimeMs >= cutoffMs && st.size > 0 && st.size <= 50 * 1024 * 1024)
            found.push({ path: full, mtimeMs: st.mtimeMs })
        }
        catch {}
      }
    }
  }

  return found
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, maxFiles)
    .map(f => f.path)
}

function isAllowedAntigravityFile(fullPath: string, fileName: string): boolean {
  const base = fileName.toLowerCase()
  if (base === 'transcript_full.jsonl') return false
  if (base === 'transcript.jsonl') return true
  const lower = fullPath.toLowerCase()
  return lower.includes('usage') || lower.includes('telemetry') || lower.includes('chat') || lower.includes('session')
}

function isAllowedCursorFile(fullPath: string): boolean {
  const lower = fullPath.toLowerCase()
  return lower.includes('usage') || lower.includes('telemetry') || lower.includes('session')
}

function collectAntigravityFiles(
  home: string,
  cutoffMs: number,
  maxFiles: number,
  overrideDir?: string,
): string[] {
  if (overrideDir) {
    return walkRecentFiles(
      overrideDir,
      ['.jsonl', '.json'],
      cutoffMs,
      maxFiles,
      (_full, name) => name.toLowerCase() !== 'transcript_full.jsonl',
    )
  }

  const found: Array<{ path: string; mtimeMs: number }> = []
  const seen = new Set<string>()
  const pushIfRecent = (fullPath: string): void => {
    if (seen.has(fullPath)) return
    try {
      const st = statSync(fullPath)
      if (st.isFile() && st.mtimeMs >= cutoffMs && st.size > 0 && st.size <= 50 * 1024 * 1024) {
        seen.add(fullPath)
        found.push({ path: fullPath, mtimeMs: st.mtimeMs })
      }
    }
    catch {}
  }

  // Fast-path 1: check each conversation's compact transcript directly without crawling unrelated artifacts/metadata
  const agRoot = join(home, '.gemini', 'antigravity')
  const brainDir = join(agRoot, 'brain')
  if (existsSync(brainDir)) {
    try {
      for (const entry of readdirSync(brainDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        const transcriptPath = join(brainDir, entry.name, '.system_generated', 'logs', 'transcript.jsonl')
        pushIfRecent(transcriptPath)
      }
    }
    catch {}
  }

  // Fast-path 2: check top-level usage/telemetry files directly inside ~/.gemini/antigravity (non-recursive)
  if (existsSync(agRoot)) {
    try {
      for (const entry of readdirSync(agRoot, { withFileTypes: true })) {
        if (!entry.isFile()) continue
        if (!entry.name.endsWith('.jsonl') && !entry.name.endsWith('.json')) continue
        const full = join(agRoot, entry.name)
        if (isAllowedAntigravityFile(full, entry.name)) pushIfRecent(full)
      }
    }
    catch {}
  }

  // Also scan ~/.gemini/tmp for Gemini CLI / session telemetry files
  const tmpDir = join(home, '.gemini', 'tmp')
  for (const file of walkRecentFiles(tmpDir, ['.jsonl', '.json'], cutoffMs, maxFiles, isAllowedAntigravityFile)) {
    pushIfRecent(file)
  }

  return found
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, maxFiles)
    .map(f => f.path)
}

function parseTimestampMs(raw: unknown, fallbackMs: number): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000
  }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed)) return parsed
  }
  return fallbackMs
}

function addSample(
  map: Map<string, BucketAccumulator>,
  tsMs: number,
  model: string,
  inputTokens: number,
  outputTokens: number,
  cachedTokens: number,
  sessionKey: string,
  explicitTotal?: number,
): void {
  const inTok = Math.max(0, Math.round(Number.isFinite(inputTokens) ? inputTokens : 0))
  const outTok = Math.max(0, Math.round(Number.isFinite(outputTokens) ? outputTokens : 0))
  const cacheTok = Math.max(0, Math.round(Number.isFinite(cachedTokens) ? cachedTokens : 0))
  const explicit = Math.max(0, Math.round(Number.isFinite(explicitTotal ?? 0) ? (explicitTotal ?? 0) : 0))

  // When a provider reports explicit total_tokens === input_tokens + output_tokens
  // (e.g. OpenAI Codex where input_tokens already includes cached_input_tokens),
  // separate non-cached input cleanly so cached tokens are never double-counted.
  let effectiveInput = inTok
  if (explicit > 0 && cacheTok > 0 && inTok + outTok === explicit && cacheTok <= inTok) {
    effectiveInput = inTok - cacheTok
  }

  const computedSum = effectiveInput + outTok + cacheTok
  const totalTok = explicit > 0 ? Math.max(explicit, computedSum) : computedSum
  if (totalTok <= 0) return

  const cleanModel = (model || 'unknown').slice(0, 96)
  const { bucketStart, bucketEnd } = toUtcHourBucket(tsMs)
  const key = `${bucketStart}|${cleanModel}`
  let acc = map.get(key)
  if (!acc) {
    acc = {
      bucketStart,
      bucketEnd,
      model: cleanModel,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      totalTokens: 0,
      requestCount: 0,
      sessions: new Set(),
    }
    map.set(key, acc)
  }
  acc.inputTokens += effectiveInput
  acc.outputTokens += outTok
  acc.cachedTokens += cacheTok
  acc.totalTokens += totalTok
  acc.requestCount += 1
  if (sessionKey) acc.sessions.add(sessionKey)
}

function finalizeBuckets(providerId: string, map: Map<string, BucketAccumulator>): AiUsageBucket[] {
  return [...map.values()]
    .sort((a, b) => a.bucketStart.localeCompare(b.bucketStart))
    .map(acc => ({
      bucketStart: acc.bucketStart,
      bucketEnd: acc.bucketEnd,
      windowKind: 'hourly' as const,
      source: 'local_cli' as const,
      model: acc.model,
      inputTokens: acc.inputTokens,
      outputTokens: acc.outputTokens,
      cachedTokens: acc.cachedTokens,
      totalTokens: acc.totalTokens,
      estimatedCostUsd: estimateAiCostUsd(providerId, acc.inputTokens, acc.outputTokens, acc.cachedTokens, acc.model),
      requestCount: acc.requestCount,
      sessionCount: Math.max(1, acc.sessions.size),
    }))
}

/**
 * Privacy-first Claude Code local usage collector.
 * Reads ONLY numeric usage counters, timestamps, request/session IDs, and model names from
 * `~/.claude/projects/**\/*.jsonl`. Deduplicates streaming chunks by `requestId`/`message.id`
 * so multi-chunk responses are never overcounted. NEVER reads or retains prompt/message contents.
 */
export function collectLocalClaudeUsage(options: LocalCollectorOptions = {}): AiUsageBucket[] {
  const home = options.homeDir ?? homedir()
  const lookbackHours = Math.max(1, options.lookbackHours ?? 24 * 30)
  const cutoffMs = Date.now() - lookbackHours * 3_600_000
  const rootDir = options.overrideDir ?? join(home, '.claude', 'projects')
  const files = walkRecentFiles(rootDir, ['.jsonl'], cutoffMs, options.maxFiles ?? 250)
  const buckets = new Map<string, BucketAccumulator>()

  for (const file of files) {
    let text = ''
    let fallbackMs = Date.now()
    try {
      fallbackMs = statSync(file).mtimeMs
      text = readFileSync(file, 'utf8')
    }
    catch { continue }

    interface ClaudeSample {
      tsMs: number
      model: string
      inputTokens: number
      outputTokens: number
      cachedTokens: number
      sessionKey: string
    }
    const dedupedByRequest = new Map<string, ClaudeSample>()
    const anonymousSamples: ClaudeSample[] = []

    for (const line of text.split('\n')) {
      if (!line || !line.includes('usage')) continue
      let row: any
      try { row = JSON.parse(line) }
      catch { continue }
      const usage = row?.message?.usage ?? row?.usage
      if (!usage || typeof usage !== 'object') continue
      const tsMs = parseTimestampMs(row?.timestamp ?? row?.created_at, fallbackMs)
      if (tsMs < cutoffMs) continue
      const model = String(row?.message?.model ?? row?.model ?? 'claude-code')
      const sessionKey = String(row?.sessionId ?? row?.session_id ?? file)
      const inputTokens = Number(usage.input_tokens ?? 0)
      const outputTokens = Number(usage.output_tokens ?? 0)
      const cachedTokens = Number(usage.cache_read_input_tokens ?? 0) + Number(usage.cache_creation_input_tokens ?? 0)
      const sample: ClaudeSample = { tsMs, model, inputTokens, outputTokens, cachedTokens, sessionKey }

      const reqKey = typeof row?.requestId === 'string' && row.requestId
        ? row.requestId
        : (typeof row?.message?.id === 'string' && row.message.id ? row.message.id : '')

      if (reqKey) {
        const prev = dedupedByRequest.get(reqKey)
        if (!prev || sample.outputTokens >= prev.outputTokens) {
          dedupedByRequest.set(reqKey, sample)
        }
      }
      else {
        anonymousSamples.push(sample)
      }
    }

    for (const sample of dedupedByRequest.values()) {
      addSample(buckets, sample.tsMs, sample.model, sample.inputTokens, sample.outputTokens, sample.cachedTokens, sample.sessionKey)
    }
    for (const sample of anonymousSamples) {
      addSample(buckets, sample.tsMs, sample.model, sample.inputTokens, sample.outputTokens, sample.cachedTokens, sample.sessionKey)
    }
  }

  return finalizeBuckets('claude', buckets)
}

/**
 * Privacy-first OpenAI Codex CLI local usage collector.
 * Reads ONLY numeric token_count / usage telemetry from `~/.codex/sessions/**\/*.jsonl`.
 * Deduplicates consecutive repeated `total_token_usage` snapshots and avoids double-counting
 * cached tokens already included inside `input_tokens`. NEVER reads or retains prompt contents.
 */
export function collectLocalCodexUsage(options: LocalCollectorOptions = {}): AiUsageBucket[] {
  const home = options.homeDir ?? homedir()
  const lookbackHours = Math.max(1, options.lookbackHours ?? 24 * 30)
  const cutoffMs = Date.now() - lookbackHours * 3_600_000
  const rootDir = options.overrideDir ?? join(home, '.codex', 'sessions')
  const files = walkRecentFiles(rootDir, ['.jsonl'], cutoffMs, options.maxFiles ?? 250)
  const buckets = new Map<string, BucketAccumulator>()

  for (const file of files) {
    let text = ''
    let fallbackMs = Date.now()
    try {
      fallbackMs = statSync(file).mtimeMs
      text = readFileSync(file, 'utf8')
    }
    catch { continue }

    let currentModel = 'codex'
    let lastCumulativeTotal = -1
    for (const line of text.split('\n')) {
      if (!line) continue
      if (!line.includes('token') && !line.includes('usage') && !line.includes('model')) continue
      let row: any
      try { row = JSON.parse(line) }
      catch { continue }

      if (typeof row?.payload?.model === 'string') currentModel = row.payload.model
      else if (typeof row?.model === 'string') currentModel = row.model

      // Deduplicate consecutive Codex `token_count` events that re-emit identical cumulative totals
      const cumulativeTotal = Number(row?.payload?.info?.total_token_usage?.total_tokens ?? -1)
      if (cumulativeTotal > 0 && cumulativeTotal === lastCumulativeTotal) continue
      if (cumulativeTotal > 0) lastCumulativeTotal = cumulativeTotal

      const usage = row?.payload?.info?.last_token_usage
        ?? row?.payload?.last_token_usage
        ?? row?.payload?.usage
        ?? row?.usage
      if (!usage || typeof usage !== 'object') continue

      const tsMs = parseTimestampMs(row?.timestamp ?? row?.created_at, fallbackMs)
      if (tsMs < cutoffMs) continue
      const sessionKey = String(row?.session_id ?? row?.payload?.id ?? file)
      const inputTokens = Number(usage.input_tokens ?? usage.prompt_tokens ?? 0)
      const outputTokens = Number(usage.output_tokens ?? usage.completion_tokens ?? 0)
      const cachedTokens = Number(usage.cached_input_tokens ?? usage.cached_tokens ?? 0)
      const totalTokens = Number(usage.total_tokens ?? 0)
      addSample(buckets, tsMs, currentModel, inputTokens, outputTokens, cachedTokens, sessionKey, totalTokens)
    }
  }

  return finalizeBuckets('codex', buckets)
}

/**
 * Privacy-first Antigravity / Gemini CLI local usage collector.
 * Reads ONLY numeric token counters, timestamps, and model names from:
 * - `~/.gemini/antigravity/brain/**\/.system_generated/logs/transcript.jsonl`
 *   (top-level `input_tokens`, `output_tokens`, `cache_read_tokens`, `created_at`, `model`)
 * - `~/.gemini/tmp/**\/*.{json,jsonl}` (`usageMetadata` / `tokenUsage` / `usage`)
 * Skips `transcript_full.jsonl` to prevent double-counting. NEVER reads or retains prompt text.
 */
export function collectLocalAntigravityUsage(options: LocalCollectorOptions = {}): AiUsageBucket[] {
  const home = options.homeDir ?? homedir()
  const lookbackHours = Math.max(1, options.lookbackHours ?? 24 * 30)
  const cutoffMs = Date.now() - lookbackHours * 3_600_000
  const buckets = new Map<string, BucketAccumulator>()

  const inspectRecord = (obj: any, fallbackMs: number, sessionKey: string): void => {
    if (!obj || typeof obj !== 'object') return

    // Format A: Antigravity compact `transcript.jsonl` step records carry top-level numeric fields
    const hasTopLevelTokens = typeof obj.input_tokens === 'number'
      || typeof obj.output_tokens === 'number'
      || typeof obj.cache_read_tokens === 'number'

    if (hasTopLevelTokens) {
      const tsMs = parseTimestampMs(obj.created_at ?? obj.timestamp ?? obj.recordedAt ?? obj.createdAt, fallbackMs)
      if (tsMs < cutoffMs) return
      const model = String(obj.model ?? obj.modelName ?? 'antigravity-gemini')
      const inputTokens = Number(obj.input_tokens ?? 0)
      const outputTokens = Number(obj.output_tokens ?? 0)
      const cachedTokens = Number(obj.cache_read_tokens ?? 0) + Number(obj.cache_creation_tokens ?? obj.cache_write_tokens ?? 0)
      const totalTokens = Number(obj.total_tokens ?? 0)
      addSample(buckets, tsMs, model, inputTokens, outputTokens, cachedTokens, sessionKey, totalTokens)
      return
    }

    // Format B: Gemini CLI / telemetry records with nested `usageMetadata`, `tokenUsage`, or `usage`
    const usage = obj.usageMetadata ?? obj.tokenUsage ?? obj.usage
    if (usage && typeof usage === 'object') {
      const tsMs = parseTimestampMs(obj.created_at ?? obj.timestamp ?? obj.recordedAt ?? obj.createdAt, fallbackMs)
      if (tsMs < cutoffMs) return
      const model = String(obj.model ?? obj.modelName ?? usage.model ?? 'antigravity-gemini')
      const inputTokens = Number(usage.promptTokenCount ?? usage.inputTokens ?? usage.input_tokens ?? 0)
      const outputTokens = Number(usage.candidatesTokenCount ?? usage.outputTokens ?? usage.output_tokens ?? 0)
      const cachedTokens = Number(usage.cachedContentTokenCount ?? usage.cachedTokens ?? usage.cached_tokens ?? usage.cache_read_tokens ?? 0)
      const totalTokens = Number(usage.totalTokenCount ?? usage.totalTokens ?? usage.total_tokens ?? 0)
      addSample(buckets, tsMs, model, inputTokens, outputTokens, cachedTokens, sessionKey, totalTokens)
    }
  }

  const files = collectAntigravityFiles(home, cutoffMs, options.maxFiles ?? 250, options.overrideDir)
  for (const file of files) {
    const fileBase = basename(file).toLowerCase()
    // Never read transcript_full.jsonl (duplicates compact transcript.jsonl and carries full payloads)
    if (fileBase === 'transcript_full.jsonl') continue

    let text = ''
    let fallbackMs = Date.now()
    try {
      fallbackMs = statSync(file).mtimeMs
      text = readFileSync(file, 'utf8')
    }
    catch { continue }

    if (!text.includes('Token') && !text.includes('token') && !text.includes('usage')) continue

    if (file.endsWith('.jsonl')) {
      for (const line of text.split('\n')) {
        if (!line || (!line.includes('Token') && !line.includes('token') && !line.includes('usage'))) continue
        try { inspectRecord(JSON.parse(line), fallbackMs, file) }
        catch {}
      }
    }
    else {
      try {
        const parsed = JSON.parse(text)
        if (Array.isArray(parsed)) {
          for (const item of parsed) inspectRecord(item, fallbackMs, file)
        }
        else if (parsed && typeof parsed === 'object') {
          inspectRecord(parsed, fallbackMs, file)
          if (Array.isArray(parsed.sessions)) {
            for (const s of parsed.sessions) inspectRecord(s, fallbackMs, String(s?.id ?? file))
          }
          if (Array.isArray(parsed.messages)) {
            for (const m of parsed.messages) inspectRecord(m, fallbackMs, String(m?.sessionId ?? file))
          }
        }
      }
      catch {}
    }
  }

  return finalizeBuckets('gemini', buckets)
}

/**
 * Privacy-first Cursor IDE local usage collector.
 * Reads ONLY numeric token counters, timestamps, and model names from `~/.cursor`
 * usage/telemetry JSON/JSONL files. NEVER reads or retains prompt/message contents.
 */
export function collectLocalCursorUsage(options: LocalCollectorOptions = {}): AiUsageBucket[] {
  const home = options.homeDir ?? homedir()
  const lookbackHours = Math.max(1, options.lookbackHours ?? 24 * 30)
  const cutoffMs = Date.now() - lookbackHours * 3_600_000
  const candidateDirs = options.overrideDir
    ? [options.overrideDir]
    : [join(home, '.cursor')]
  const buckets = new Map<string, BucketAccumulator>()

  const inspectRecord = (obj: any, fallbackMs: number, sessionKey: string): void => {
    if (!obj || typeof obj !== 'object') return
    const usage = obj.tokenUsage ?? obj.usage ?? (typeof obj.input_tokens === 'number' || typeof obj.inputTokens === 'number' ? obj : null)
    if (!usage || typeof usage !== 'object') return
    const tsMs = parseTimestampMs(obj.timestamp ?? obj.created_at ?? obj.createdAt, fallbackMs)
    if (tsMs < cutoffMs) return
    const model = String(obj.model ?? obj.modelName ?? usage.model ?? 'cursor')
    const inputTokens = Number(usage.inputTokens ?? usage.input_tokens ?? usage.prompt_tokens ?? 0)
    const outputTokens = Number(usage.outputTokens ?? usage.output_tokens ?? usage.completion_tokens ?? 0)
    const cachedTokens = Number(usage.cachedTokens ?? usage.cached_tokens ?? usage.cache_read_tokens ?? 0)
    const totalTokens = Number(usage.totalTokens ?? usage.total_tokens ?? 0)
    addSample(buckets, tsMs, model, inputTokens, outputTokens, cachedTokens, sessionKey, totalTokens)
  }

  for (const dir of candidateDirs) {
    const files = walkRecentFiles(
      dir,
      ['.jsonl', '.json'],
      cutoffMs,
      options.maxFiles ?? 150,
      options.overrideDir ? undefined : full => isAllowedCursorFile(full),
    )
    for (const file of files) {
      let text = ''
      let fallbackMs = Date.now()
      try {
        fallbackMs = statSync(file).mtimeMs
        text = readFileSync(file, 'utf8')
      }
      catch { continue }
      if (!text.includes('token') && !text.includes('Token') && !text.includes('usage')) continue
      if (file.endsWith('.jsonl')) {
        for (const line of text.split('\n')) {
          if (!line || (!line.includes('token') && !line.includes('Token') && !line.includes('usage'))) continue
          try { inspectRecord(JSON.parse(line), fallbackMs, file) }
          catch {}
        }
      }
      else {
        try {
          const parsed = JSON.parse(text)
          if (Array.isArray(parsed)) {
            for (const item of parsed) inspectRecord(item, fallbackMs, file)
          }
          else if (parsed && typeof parsed === 'object') {
            inspectRecord(parsed, fallbackMs, file)
            if (Array.isArray(parsed.events)) {
              for (const ev of parsed.events) inspectRecord(ev, fallbackMs, file)
            }
          }
        }
        catch {}
      }
    }
  }

  return finalizeBuckets('cursor', buckets)
}

export function collectLocalAiUsage(provider: string, options: LocalCollectorOptions = {}): AiUsageBucket[] {
  const canonical = normalizeAiProvider(provider)
  if (canonical === 'claude') return collectLocalClaudeUsage(options)
  if (canonical === 'codex') return collectLocalCodexUsage(options)
  if (canonical === 'gemini') return collectLocalAntigravityUsage(options)
  if (canonical === 'cursor') return collectLocalCursorUsage(options)
  return []
}

/**
 * Privacy-first diagnostic probe across all local AI CLI providers.
 * Inspects directory presence and aggregate numeric token totals only - never reads prompts.
 */
export function diagnoseLocalAiCollectors(options: LocalCollectorOptions = {}): LocalCollectorDiagnostic[] {
  const home = options.homeDir ?? homedir()
  const cutoff7dMs = Date.now() - 168 * 3_600_000
  const cutoff24hIso = new Date(Date.now() - 24 * 3_600_000).toISOString()

  const specs: Array<{
    provider: 'claude' | 'codex' | 'gemini' | 'cursor'
    name: string
    paths: string[]
    countRecentFiles: () => number
    collect: () => AiUsageBucket[]
  }> = [
    {
      provider: 'claude',
      name: 'Claude Code',
      paths: [join(home, '.claude', 'projects')],
      countRecentFiles: () => walkRecentFiles(join(home, '.claude', 'projects'), ['.jsonl'], cutoff7dMs, options.maxFiles ?? 250).length,
      collect: () => collectLocalClaudeUsage({ ...options, homeDir: home, lookbackHours: 168 }),
    },
    {
      provider: 'codex',
      name: 'OpenAI Codex CLI',
      paths: [join(home, '.codex', 'sessions')],
      countRecentFiles: () => walkRecentFiles(join(home, '.codex', 'sessions'), ['.jsonl'], cutoff7dMs, options.maxFiles ?? 250).length,
      collect: () => collectLocalCodexUsage({ ...options, homeDir: home, lookbackHours: 168 }),
    },
    {
      provider: 'gemini',
      name: 'Antigravity / Gemini',
      paths: [join(home, '.gemini', 'antigravity'), join(home, '.gemini', 'tmp')],
      countRecentFiles: () => collectAntigravityFiles(home, cutoff7dMs, options.maxFiles ?? 250).length,
      collect: () => collectLocalAntigravityUsage({ ...options, homeDir: home, lookbackHours: 168 }),
    },
    {
      provider: 'cursor',
      name: 'Cursor IDE',
      paths: [join(home, '.cursor')],
      countRecentFiles: () => walkRecentFiles(join(home, '.cursor'), ['.jsonl', '.json'], cutoff7dMs, options.maxFiles ?? 150, full => isAllowedCursorFile(full)).length,
      collect: () => collectLocalCursorUsage({ ...options, homeDir: home, lookbackHours: 168 }),
    },
  ]

  return specs.map((spec) => {
    const existingPaths = spec.paths.filter(p => existsSync(p))
    const recentFileCount = existingPaths.length > 0 ? spec.countRecentFiles() : 0
    const buckets7d = spec.collect()
    const buckets24h = buckets7d.filter(b => b.bucketStart >= cutoff24hIso)
    const tokens7d = buckets7d.reduce((sum, b) => sum + b.totalTokens, 0)
    const tokens24h = buckets24h.reduce((sum, b) => sum + b.totalTokens, 0)
    const estimatedCost7dUsd = Math.round(buckets7d.reduce((sum, b) => sum + b.estimatedCostUsd, 0) * 100) / 100
    const modelsDetected = [...new Set(buckets7d.map(b => b.model))].slice(0, 6)

    return {
      provider: spec.provider,
      name: spec.name,
      pathsChecked: spec.paths,
      existingPaths,
      recentFileCount,
      buckets24h: buckets24h.length,
      tokens24h,
      buckets7d: buckets7d.length,
      tokens7d,
      estimatedCost7dUsd,
      modelsDetected,
    }
  })
}
