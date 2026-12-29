import type { Database } from 'bun:sqlite'
import {
  type AiCredentialTestResult,
  getAiProvider,
} from './AiProviders'
import {
  type AiAccountRecord,
  type AiLeaderboardPayload,
  getAiAccountById,
  getAiAccountSecret,
  listAiAccounts,
  markAiAccountSyncStatus,
  recordAiUsageSnapshots,
  syncAiLeaderboardTile,
} from './Database'
import { collectLocalAiUsage, type LocalCollectorOptions } from './LocalAiCollectors'
import type { SafeFetchOptions } from './SafeFetch'

export type SafeFetcherFn = (url: string, opts?: SafeFetchOptions) => Promise<{ status: number; ok: boolean; durationMs: number; body: string }>

export async function testAiAccount(
  db: Database,
  accountId: number,
  options: { appKey?: string; fetcher?: SafeFetcherFn } = {},
): Promise<AiCredentialTestResult & { account: AiAccountRecord | null }> {
  const account = getAiAccountById(db, accountId)
  if (!account) {
    return { ok: false, status: 'error', message: `AI account ${accountId} not found.`, account: null }
  }
  const provider = getAiProvider(account.provider)
  if (!provider) {
    return { ok: false, status: 'error', message: `Unknown provider "${account.provider}".`, account }
  }

  try {
    const secret = getAiAccountSecret(db, accountId, options.appKey)
    const now = new Date()
    const result = await provider.testCredentials({
      accountId: account.id,
      provider: account.provider,
      connectionMode: account.connectionMode,
      externalAccountId: account.externalAccountId,
      config: account.config,
      secret,
      since: new Date(now.getTime() - 24 * 3_600_000),
      until: now,
      fetcher: options.fetcher,
    })
    const updated = markAiAccountSyncStatus(db, account.id, result.ok ? 'ok' : 'error', result.ok ? null : result.message)
    return { ...result, account: updated }
  }
  catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    const updated = markAiAccountSyncStatus(db, account.id, 'error', message)
    return { ok: false, status: 'error', message, account: updated }
  }
}

export async function syncSingleAiAccount(
  db: Database,
  accountId: number,
  options: {
    appKey?: string
    fetcher?: SafeFetcherFn
    lookbackHours?: number
    allowLocalCollector?: boolean
    collectorOptions?: LocalCollectorOptions
  } = {},
): Promise<{ ok: boolean; inserted: number; account: AiAccountRecord | null; error?: string }> {
  const account = getAiAccountById(db, accountId)
  if (!account) return { ok: false, inserted: 0, account: null, error: 'AI account not found.' }
  if (!account.enabled) return { ok: true, inserted: 0, account }

  const provider = getAiProvider(account.provider)
  if (!provider) return { ok: false, inserted: 0, account, error: `Unknown provider "${account.provider}".` }

  try {
    if (account.connectionMode === 'local_cli') {
      const optedIn = options.allowLocalCollector === true
        || account.config.localAgentCollect === true
        || process.env.STACKS_AI_LOCAL_SYNC === '1'
      if (!optedIn) {
        return {
          ok: true,
          inserted: 0,
          account,
          error: 'Local CLI accounts receive pushes from your workstation sync command or opt-in Desktop Agent.',
        }
      }
      const buckets = collectLocalAiUsage(account.provider, {
        lookbackHours: options.lookbackHours ?? 48,
        ...options.collectorOptions,
      })
      if (buckets.length === 0) {
        const updated = markAiAccountSyncStatus(db, account.id, 'ok', null)
        syncAiLeaderboardTile(db)
        return { ok: true, inserted: 0, account: updated }
      }
      const { inserted, account: updated } = recordAiUsageSnapshots(db, account.id, buckets)
      syncAiLeaderboardTile(db)
      return { ok: true, inserted, account: updated }
    }

    const secret = getAiAccountSecret(db, account.id, options.appKey)
    if (!secret) {
      const msg = 'No encrypted API key stored for this Cloud API account.'
      const updated = markAiAccountSyncStatus(db, account.id, 'error', msg)
      return { ok: false, inserted: 0, account: updated, error: msg }
    }

    const now = new Date()
    const lookbackHours = Math.max(1, options.lookbackHours ?? 48)
    const since = new Date(now.getTime() - lookbackHours * 3_600_000)
    const buckets = await provider.pollUsage({
      accountId: account.id,
      provider: account.provider,
      connectionMode: account.connectionMode,
      externalAccountId: account.externalAccountId,
      config: account.config,
      secret,
      since,
      until: now,
      fetcher: options.fetcher,
    })

    if (buckets.length > 0) {
      const { inserted, account: updated } = recordAiUsageSnapshots(db, account.id, buckets)
      syncAiLeaderboardTile(db)
      return { ok: true, inserted, account: updated }
    }

    const updated = markAiAccountSyncStatus(db, account.id, 'ok', null)
    syncAiLeaderboardTile(db)
    return { ok: true, inserted: 0, account: updated }
  }
  catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    const updated = markAiAccountSyncStatus(db, account.id, 'error', message)
    return { ok: false, inserted: 0, account: updated, error: message }
  }
}

export async function syncAllCloudAiAccounts(
  db: Database,
  options: { appKey?: string; fetcher?: SafeFetcherFn; lookbackHours?: number; minIntervalMs?: number } = {},
): Promise<{ synced: number; failed: number; inserted: number; leaderboard: AiLeaderboardPayload }> {
  const accounts = listAiAccounts(db).filter(a => a.enabled && a.connectionMode === 'cloud_api' && a.hasSecret)
  const minIntervalMs = options.minIntervalMs ?? 0
  const nowMs = Date.now()
  let synced = 0
  let failed = 0
  let inserted = 0

  for (const account of accounts) {
    if (minIntervalMs > 0 && account.lastSyncedAt) {
      const age = nowMs - Date.parse(account.lastSyncedAt)
      if (Number.isFinite(age) && age < minIntervalMs) continue
    }
    const res = await syncSingleAiAccount(db, account.id, {
      appKey: options.appKey,
      fetcher: options.fetcher,
      lookbackHours: options.lookbackHours ?? 48,
    })
    if (res.ok) {
      synced++
      inserted += res.inserted
    }
    else {
      failed++
    }
  }

  const { leaderboard } = syncAiLeaderboardTile(db)
  return { synced, failed, inserted, leaderboard }
}

/**
 * Opt-in local collector runner for the embedded macOS Desktop Agent.
 * Only runs for `local_cli` accounts that explicitly opted in (`config.localAgentCollect === true`
 * or when `STACKS_AI_LOCAL_SYNC=1` is set in the environment).
 */
export async function collectOptInLocalAiAccounts(
  db: Database,
  options: { forceAllLocal?: boolean; collectorOptions?: LocalCollectorOptions } = {},
): Promise<{ collected: number; inserted: number }> {
  const envEnabled = process.env.STACKS_AI_LOCAL_SYNC === '1' || options.forceAllLocal === true
  const localAccounts = listAiAccounts(db).filter(a =>
    a.enabled
    && a.connectionMode === 'local_cli'
    && (envEnabled || a.config.localAgentCollect === true),
  )

  let collected = 0
  let inserted = 0
  for (const account of localAccounts) {
    const res = await syncSingleAiAccount(db, account.id, {
      allowLocalCollector: true,
      lookbackHours: 48,
      collectorOptions: options.collectorOptions,
    })
    if (res.ok) {
      collected++
      inserted += res.inserted
    }
  }

  return { collected, inserted }
}
