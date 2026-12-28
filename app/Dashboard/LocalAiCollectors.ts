import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { type AiUsageBucket, estimateAiCostUsd, normalizeAiProvider } from './AiProviders'

export interface LocalCollectorOptions {
  homeDir?: string
  lookbackHours?: number
  maxFiles?: number
  overrideDir?: string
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

function toUtcHourBucket(tsMs: number): { bucketStart: string; bucketEnd: string } {
  const start = new Date(tsMs)
  start.setUTCMinutes(0, 0, 0)
  const end = new Date(start.getTime() + 3_600_000)
  return { bucketStart: start.toISOString(), bucketEnd: end.toISOString() }
}

function walkRecentFiles(rootDir: string, extensions: string[], cutoffMs: number, maxFiles: number): string[] {
  if (!existsSync(rootDir)) return []
  const found: Array<{ path: string; mtimeMs: number }> = []
  const stack = [rootDir]

  while (stack.length > 0 && found.length < maxFiles * 2) {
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
        if (entry.name === 'node_modules' || entry.name === '.git') continue
        stack.push(full)
      }
      else if (entry.isFile() && extensions.some(ext => entry.name.endsWith(ext))) {
        try {
          const st = statSync(full)
          if (st.mtimeMs >= cutoffMs && st.size > 0 && st.size <= 25 * 1024 * 1024)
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
  const totalTok = Math.max(inTok + outTok + cacheTok, Math.round(Number.isFinite(explicitTotal ?? 0) ? (explicitTotal ?? 0) : 0))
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
  acc.inputTokens += inTok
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
 * Reads ONLY numeric usage counters, timestamps, session IDs, and model names from
 * `~/.claude/projects/**\/*.jsonl`. NEVER reads or retains prompt/message contents.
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
      addSample(buckets, tsMs, model, inputTokens, outputTokens, cachedTokens, sessionKey)
    }
  }

  return finalizeBuckets('claude', buckets)
}

/**
 * Privacy-first OpenAI Codex CLI local usage collector.
 * Reads ONLY numeric token_count / usage telemetry from `~/.codex/sessions/**\/*.jsonl`.
 * NEVER reads or retains prompt/message contents.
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
    for (const line of text.split('\n')) {
      if (!line) continue
      if (!line.includes('token') && !line.includes('usage') && !line.includes('model')) continue
      let row: any
      try { row = JSON.parse(line) }
      catch { continue }

      if (typeof row?.payload?.model === 'string') currentModel = row.payload.model
      else if (typeof row?.model === 'string') currentModel = row.model

      // Codex CLI emits `event_msg` with `payload.type === 'token_count'` (`info.last_token_usage`)
      // or direct `usage` objects on turn summaries.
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
 * Reads ONLY numeric `usageMetadata` / `tokenUsage` counters from `~/.gemini/antigravity`
 * and `~/.gemini/tmp`. NEVER reads or retains prompt/message contents.
 */
export function collectLocalAntigravityUsage(options: LocalCollectorOptions = {}): AiUsageBucket[] {
  const home = options.homeDir ?? homedir()
  const lookbackHours = Math.max(1, options.lookbackHours ?? 24 * 30)
  const cutoffMs = Date.now() - lookbackHours * 3_600_000
  const candidateDirs = options.overrideDir
    ? [options.overrideDir]
    : [join(home, '.gemini', 'antigravity'), join(home, '.gemini', 'tmp')]
  const buckets = new Map<string, BucketAccumulator>()

  const inspectRecord = (obj: any, fallbackMs: number, sessionKey: string): void => {
    if (!obj || typeof obj !== 'object') return
    const usage = obj.usageMetadata ?? obj.tokenUsage ?? obj.usage
    if (usage && typeof usage === 'object') {
      const tsMs = parseTimestampMs(obj.timestamp ?? obj.recordedAt ?? obj.createdAt, fallbackMs)
      if (tsMs >= cutoffMs) {
        const model = String(obj.model ?? obj.modelName ?? usage.model ?? 'antigravity-gemini')
        const inputTokens = Number(usage.promptTokenCount ?? usage.inputTokens ?? usage.input_tokens ?? 0)
        const outputTokens = Number(usage.candidatesTokenCount ?? usage.outputTokens ?? usage.output_tokens ?? 0)
        const cachedTokens = Number(usage.cachedContentTokenCount ?? usage.cachedTokens ?? usage.cached_tokens ?? 0)
        const totalTokens = Number(usage.totalTokenCount ?? usage.totalTokens ?? usage.total_tokens ?? 0)
        addSample(buckets, tsMs, model, inputTokens, outputTokens, cachedTokens, sessionKey, totalTokens)
      }
    }
  }

  for (const dir of candidateDirs) {
    const files = walkRecentFiles(dir, ['.jsonl', '.json'], cutoffMs, options.maxFiles ?? 200)
    for (const file of files) {
      // Only scan usage/telemetry/transcript metadata files — skip unrelated large configs
      const lower = file.toLowerCase()
      if (!options.overrideDir && !lower.includes('usage') && !lower.includes('telemetry') && !lower.includes('chat') && !lower.includes('session'))
        continue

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
              for (const m of parsed.messages) inspectRecord(m, fallbackMs, String(parsed.sessionId ?? file))
            }
          }
        }
        catch {}
      }
    }
  }

  return finalizeBuckets('gemini', buckets)
}

export function collectLocalAiUsage(provider: string, options: LocalCollectorOptions = {}): AiUsageBucket[] {
  const canonical = normalizeAiProvider(provider)
  if (canonical === 'claude') return collectLocalClaudeUsage(options)
  if (canonical === 'codex') return collectLocalCodexUsage(options)
  if (canonical === 'gemini') return collectLocalAntigravityUsage(options)
  return []
}
