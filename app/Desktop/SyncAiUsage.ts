#!/usr/bin/env bun
import { existsSync } from 'node:fs'
import process from 'node:process'
import { type AiUsageBucket, formatCompactTokens, formatUsd, normalizeAiProvider } from '../Dashboard/AiProviders'
import { collectLocalAiUsage, diagnoseLocalAiCollectors, type LocalCollectorDiagnostic } from '../Dashboard/LocalAiCollectors'
import { assertSafeUrl } from '../Dashboard/SafeFetch'
import {
  installLaunchAgent,
  loadSyncConfig,
  maskIngestToken,
  removeSyncAccount,
  resolveLaunchAgentPath,
  resolveSyncConfigPath,
  type SavedSyncAccount,
  uninstallLaunchAgent,
  upsertSyncAccount,
} from './SyncConfig'

export interface SyncCliArgs {
  mode: 'single' | 'all' | 'bootstrap' | 'status' | 'doctor' | 'remove' | 'install-agent' | 'uninstall-agent' | 'help'
  server: string
  accountId?: number
  provider?: string
  token?: string
  label?: string
  member?: string
  githubHandle?: string
  role?: string
  adminToken?: string
  providers?: string[]
  installAgent: boolean
  lookbackHours: number
  intervalSeconds: number
  dryRun: boolean
  save: boolean
  watch: boolean
  configPath?: string
  removeAccountId?: number
}

export interface SyncAccountResult {
  accountId: number
  provider: string
  pushed: number
  totalTokens: number
  ok: boolean
  message: string
}

export interface SyncCliDeps {
  collect?: (provider: string, opts: { lookbackHours: number }) => AiUsageBucket[]
  diagnose?: () => LocalCollectorDiagnostic[]
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>
  plistPath?: string
  skipLaunchctl?: boolean
  log?: (line: string) => void
  error?: (line: string) => void
}

const USAGE_TEXT = [
  'Stacks Dashboard - Local AI Usage Sync (aggregate token counts only, never prompt text)',
  '',
  'Usage:',
  '  bun run ai:sync:bootstrap -- --member "Glenn" [--github handle] [--server http://127.0.0.1:3280] [--admin-token <token>] [--providers claude,gemini] [--install-agent] [--dry-run]',
  '  bun run ai:sync -- --server http://127.0.0.1:3280 --account <id> --provider <claude|codex|gemini|openrouter|cursor> --token <sd_ai_...> [--save] [--hours 168] [--dry-run]',
  '  bun run ai:sync -- --all [--watch [seconds]] [--hours 168] [--dry-run]',
  '  bun run ai:sync -- --doctor',
  '  bun run ai:sync -- --status',
  '  bun run ai:sync -- --remove <accountId>',
  '  bun run ai:sync -- --install-agent [--interval 300] [--hours 168]',
  '  bun run ai:sync -- --uninstall-agent',
].join('\n')

const LOCAL_BOOTSTRAP_PROVIDERS = new Set(['claude', 'codex', 'gemini', 'cursor'])

const PROVIDER_DISPLAY_NAMES: Record<string, string> = {
  claude: 'Claude Code',
  codex: 'Codex CLI',
  gemini: 'Antigravity / Gemini',
  cursor: 'Cursor IDE',
}

function readFlagValue(argv: string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag)
  if (idx < 0 || idx + 1 >= argv.length) return undefined
  const val = argv[idx + 1]
  return val && !val.startsWith('-') ? val : undefined
}

export function parseSyncCliArgs(argv: string[]): SyncCliArgs {
  const configPath = readFlagValue(argv, '--config') || process.env.STACKS_AI_SYNC_CONFIG || undefined
  const saved = loadSyncConfig(configPath)

  const server = (readFlagValue(argv, '--server') || process.env.DASHBOARD_URL || saved?.serverUrl || 'http://127.0.0.1:3280').replace(/\/+$/, '')
  const lookbackRaw = readFlagValue(argv, '--hours')
  const lookbackHours = Math.max(1, Math.min(24 * 30, Number.parseInt(lookbackRaw || '', 10) || saved?.lookbackHours || 168))

  const watch = argv.includes('--watch')
  const watchVal = readFlagValue(argv, '--watch')
  const intervalRaw = readFlagValue(argv, '--interval') || watchVal
  const intervalSeconds = Math.max(30, Math.min(86_400, Number.parseInt(intervalRaw || '', 10) || saved?.intervalSeconds || 300))

  const dryRun = argv.includes('--dry-run')
  const save = argv.includes('--save')
  const label = readFlagValue(argv, '--label')
  const installAgent = argv.includes('--install-agent')
  const member = readFlagValue(argv, '--member') || process.env.STACKS_AI_MEMBER || undefined
  const githubHandle = readFlagValue(argv, '--github') || process.env.STACKS_AI_GITHUB || undefined
  const role = readFlagValue(argv, '--role') || undefined
  const adminToken = readFlagValue(argv, '--admin-token') || process.env.DASHBOARD_API_TOKEN || undefined
  const providersRaw = readFlagValue(argv, '--providers')
  const providers = providersRaw
    ? providersRaw.split(',').map(p => p.trim()).filter(Boolean)
    : undefined

  if (argv.includes('--help') || argv.includes('-h')) {
    return { mode: 'help', server, installAgent, lookbackHours, intervalSeconds, dryRun, save, watch, configPath }
  }
  if (argv.includes('--bootstrap')) {
    return {
      mode: 'bootstrap',
      server,
      member,
      githubHandle,
      role,
      adminToken,
      providers,
      installAgent,
      lookbackHours,
      intervalSeconds,
      dryRun,
      save,
      watch,
      configPath,
    }
  }
  if (argv.includes('--status')) {
    return { mode: 'status', server, installAgent, lookbackHours, intervalSeconds, dryRun, save, watch, configPath }
  }
  if (argv.includes('--doctor') || argv.includes('--probe')) {
    return { mode: 'doctor', server, installAgent, lookbackHours, intervalSeconds, dryRun, save, watch, configPath }
  }
  if (installAgent) {
    return { mode: 'install-agent', server, installAgent, lookbackHours, intervalSeconds, dryRun, save, watch, configPath }
  }
  if (argv.includes('--uninstall-agent')) {
    return { mode: 'uninstall-agent', server, installAgent, lookbackHours, intervalSeconds, dryRun, save, watch, configPath }
  }
  if (argv.includes('--remove')) {
    const removeRaw = readFlagValue(argv, '--remove') || ''
    const removeAccountId = Number.parseInt(removeRaw, 10)
    return {
      mode: 'remove',
      server,
      installAgent,
      lookbackHours,
      intervalSeconds,
      dryRun,
      save,
      watch,
      configPath,
      removeAccountId: Number.isSafeInteger(removeAccountId) && removeAccountId > 0 ? removeAccountId : undefined,
    }
  }
  if (argv.includes('--all')) {
    return { mode: 'all', server, installAgent, lookbackHours, intervalSeconds, dryRun, save, watch, configPath }
  }

  const accountRaw = readFlagValue(argv, '--account') || process.env.STACKS_AI_ACCOUNT_ID || ''
  const providerRaw = readFlagValue(argv, '--provider') || process.env.STACKS_AI_PROVIDER || ''
  const token = readFlagValue(argv, '--token') || process.env.STACKS_AI_INGEST_TOKEN || ''
  const accountId = Number.parseInt(accountRaw, 10)
  const provider = normalizeAiProvider(providerRaw) || undefined

  return {
    mode: 'single',
    server,
    accountId: Number.isSafeInteger(accountId) && accountId > 0 ? accountId : undefined,
    provider,
    token: token || undefined,
    label,
    installAgent,
    lookbackHours,
    intervalSeconds,
    dryRun,
    save,
    watch,
    configPath,
  }
}

export async function syncSingleAccount(
  target: { serverUrl: string; accountId: number; provider: string; ingestToken?: string; lookbackHours: number; dryRun: boolean },
  deps: SyncCliDeps = {},
): Promise<SyncAccountResult> {
  const parsedUrl = assertSafeUrl(target.serverUrl, true)
  const collect = deps.collect ?? collectLocalAiUsage
  const fetchImpl = deps.fetchImpl ?? ((url: string, init: RequestInit) => fetch(url, init))
  const buckets = collect(target.provider, { lookbackHours: target.lookbackHours })
  const totalTokens = buckets.reduce((sum, b) => sum + b.totalTokens, 0)

  if (target.dryRun) {
    return {
      accountId: target.accountId,
      provider: target.provider,
      pushed: buckets.length,
      totalTokens,
      ok: true,
      message: JSON.stringify({ accountId: target.accountId, provider: target.provider, buckets: buckets.length, totalTokens, sample: buckets.slice(-3) }, null, 2),
    }
  }

  if (!target.ingestToken) {
    return {
      accountId: target.accountId,
      provider: target.provider,
      pushed: 0,
      totalTokens,
      ok: false,
      message: `Missing ingest token for ${target.provider} account #${target.accountId}.`,
    }
  }

  if (buckets.length === 0) {
    return {
      accountId: target.accountId,
      provider: target.provider,
      pushed: 0,
      totalTokens: 0,
      ok: true,
      message: `No local ${target.provider} token usage metadata found in the last ${target.lookbackHours}h.`,
    }
  }

  let pushed = 0
  for (let i = 0; i < buckets.length; i += 50) {
    const chunk = buckets.slice(i, i + 50)
    const url = `${parsedUrl.origin}/api/ai-accounts/${target.accountId}/usage`
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${target.ingestToken}`,
      },
      body: JSON.stringify({ snapshots: chunk }),
    })
    if (!res.ok) {
      const body = await res.text()
      return {
        accountId: target.accountId,
        provider: target.provider,
        pushed,
        totalTokens,
        ok: false,
        message: `Failed pushing ${target.provider} account #${target.accountId} (${res.status}): ${body}`,
      }
    }
    pushed += chunk.length
  }

  return {
    accountId: target.accountId,
    provider: target.provider,
    pushed,
    totalTokens,
    ok: true,
    message: `Synced ${pushed} hourly ${target.provider} usage bucket(s) (${totalTokens.toLocaleString()} tokens) for account #${target.accountId} to ${parsedUrl.origin}.`,
  }
}

async function syncAccountList(
  serverUrl: string,
  accounts: SavedSyncAccount[],
  lookbackHours: number,
  dryRun: boolean,
  deps: SyncCliDeps,
): Promise<{ ok: boolean; results: SyncAccountResult[] }> {
  const log = deps.log ?? console.log
  const error = deps.error ?? console.error
  const results: SyncAccountResult[] = []
  let allOk = true

  for (const acct of accounts) {
    if (!acct.enabled) continue
    const res = await syncSingleAccount(
      {
        serverUrl,
        accountId: acct.accountId,
        provider: acct.provider,
        ingestToken: acct.ingestToken,
        lookbackHours,
        dryRun,
      },
      deps,
    )
    results.push(res)
    if (res.ok) log(res.message)
    else {
      allOk = false
      error(res.message)
    }
  }

  return { ok: allOk, results }
}

interface RemoteMemberRecord {
  id: number
  slug: string
  name: string
  githubHandle: string
  role: string
  accounts?: Array<{
    id: number
    provider: string
    connectionMode: string
    label: string
  }>
}

async function runBootstrapOnboarding(
  args: SyncCliArgs,
  deps: SyncCliDeps,
): Promise<{ exitCode: number; results?: SyncAccountResult[] }> {
  const log = deps.log ?? console.log
  const error = deps.error ?? console.error
  const fetchImpl = deps.fetchImpl ?? ((url: string, init: RequestInit) => fetch(url, init))
  const parsedUrl = assertSafeUrl(args.server, true)

  const diagnostics = (deps.diagnose ?? (() => diagnoseLocalAiCollectors()))()
  const diagByProvider = new Map(diagnostics.map(d => [d.provider, d]))

  let targetProviders: string[] = []
  if (args.providers && args.providers.length > 0) {
    for (const raw of args.providers) {
      const normalized = normalizeAiProvider(raw)
      if (!normalized || !LOCAL_BOOTSTRAP_PROVIDERS.has(normalized)) {
        error(`Unsupported local bootstrap provider "${raw}". Supported: claude, codex, gemini, cursor.`)
        return { exitCode: 1 }
      }
      if (!targetProviders.includes(normalized)) targetProviders.push(normalized)
    }
  }
  else {
    const withUsage = diagnostics.filter(d => d.tokens7d > 0).map(d => d.provider)
    const withPaths = diagnostics.filter(d => d.existingPaths.length > 0).map(d => d.provider)
    targetProviders = withUsage.length > 0 ? withUsage : withPaths
  }

  if (targetProviders.length === 0) {
    log('No local Claude, Codex, Antigravity, or Cursor usage detected on this machine yet.')
    log('Use Settings -> Connect AI Account for Cloud API keys, or pass --providers claude,gemini to register local sync ahead of time.')
    return { exitCode: 0, results: [] }
  }

  const memberName = (args.member || '').trim()
  if (!memberName) {
    error('Provide your team member name or ID: bun run ai:sync:bootstrap -- --member "Glenn" [--github handle]')
    return { exitCode: 1 }
  }

  if (args.dryRun) {
    log(`Bootstrap dry run for "${memberName}" -> ${parsedUrl.origin}`)
    for (const prov of targetProviders) {
      const diag = diagByProvider.get(prov as LocalCollectorDiagnostic['provider'])
      const summary = diag
        ? `24h: ${formatCompactTokens(diag.tokens24h)} · 7d: ${formatCompactTokens(diag.tokens7d)}`
        : 'ready'
      log(`  - ${PROVIDER_DISPLAY_NAMES[prov] ?? prov} (${prov}) · ${summary}`)
    }
    return { exitCode: 0, results: [] }
  }

  const adminHeaders: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(args.adminToken ? { 'X-Dashboard-Token': args.adminToken } : {}),
  }

  // 1. Resolve existing team member (by id, slug, name, or githubHandle) or create one
  const membersRes = await fetchImpl(`${parsedUrl.origin}/api/team-members`, {
    method: 'GET',
    headers: adminHeaders,
  })
  if (membersRes.status === 401) {
    error('Server requires DASHBOARD_API_TOKEN. Pass --admin-token <token> or export DASHBOARD_API_TOKEN.')
    return { exitCode: 1 }
  }
  if (!membersRes.ok) {
    error(`Could not list team members (${membersRes.status}): ${await membersRes.text()}`)
    return { exitCode: 1 }
  }
  const membersPayload = await membersRes.json() as { members?: RemoteMemberRecord[] }
  const existingMembers = membersPayload.members ?? []
  const needle = memberName.toLowerCase()
  const githubNeedle = (args.githubHandle || '').trim().replace(/^@/, '').toLowerCase()

  let member = existingMembers.find(m =>
    String(m.id) === needle
    || m.slug.toLowerCase() === needle
    || m.name.toLowerCase() === needle
    || (m.githubHandle && m.githubHandle.toLowerCase() === needle)
    || (githubNeedle && m.githubHandle && m.githubHandle.toLowerCase() === githubNeedle),
  )

  if (!member) {
    const createRes = await fetchImpl(`${parsedUrl.origin}/api/team-members`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        name: memberName,
        githubHandle: args.githubHandle?.trim() || '',
        role: args.role?.trim() || 'Engineer',
      }),
    })
    if (!createRes.ok) {
      error(`Could not create team member "${memberName}" (${createRes.status}): ${await createRes.text()}`)
      return { exitCode: 1 }
    }
    const created = await createRes.json() as { member?: RemoteMemberRecord }
    if (!created.member) {
      error('Server did not return created team member record.')
      return { exitCode: 1 }
    }
    member = created.member
    log(`Created team member #${member.id} ${member.name}.`)
  }
  else {
    log(`Matched team member #${member.id} ${member.name}.`)
  }

  // 2. Link or reuse local_cli accounts per target provider and save credentials (0600)
  const existingConfig = loadSyncConfig(args.configPath)
  const savedByProvider = new Map<string, SavedSyncAccount>()
  if (existingConfig) {
    for (const acct of existingConfig.accounts) {
      savedByProvider.set(acct.provider, acct)
    }
  }
  const remoteLocalAccounts = (member.accounts ?? []).filter(a => a.connectionMode === 'local_cli')
  const accountsToSync: SavedSyncAccount[] = []

  for (const prov of targetProviders) {
    const remoteMatch = remoteLocalAccounts.find(a => a.provider === prov)
    const localSaved = savedByProvider.get(prov)

    if (remoteMatch && localSaved && localSaved.accountId === remoteMatch.id && localSaved.ingestToken) {
      const saved = upsertSyncAccount(
        {
          serverUrl: parsedUrl.origin,
          accountId: remoteMatch.id,
          provider: prov,
          ingestToken: localSaved.ingestToken,
          label: remoteMatch.label || localSaved.label,
          lookbackHours: args.lookbackHours,
          intervalSeconds: args.intervalSeconds,
        },
        args.configPath,
      )
      const acct = saved.config.accounts.find(a => a.accountId === remoteMatch.id)!
      accountsToSync.push(acct)
      log(`Reusing ${prov} account #${remoteMatch.id} (token ${maskIngestToken(acct.ingestToken)}).`)
      continue
    }

    if (remoteMatch) {
      const rotRes = await fetchImpl(`${parsedUrl.origin}/api/ai-accounts/${remoteMatch.id}/rotate-token`, {
        method: 'POST',
        headers: adminHeaders,
      })
      if (!rotRes.ok) {
        error(`Could not issue local ingest token for ${prov} account #${remoteMatch.id} (${rotRes.status}).`)
        return { exitCode: 1 }
      }
      const rotBody = await rotRes.json() as { ingestToken?: string }
      if (!rotBody.ingestToken) {
        error(`Server did not return ingest token for ${prov} account #${remoteMatch.id}.`)
        return { exitCode: 1 }
      }
      const saved = upsertSyncAccount(
        {
          serverUrl: parsedUrl.origin,
          accountId: remoteMatch.id,
          provider: prov,
          ingestToken: rotBody.ingestToken,
          label: remoteMatch.label,
          lookbackHours: args.lookbackHours,
          intervalSeconds: args.intervalSeconds,
        },
        args.configPath,
      )
      const acct = saved.config.accounts.find(a => a.accountId === remoteMatch.id)!
      accountsToSync.push(acct)
      log(`Linked existing ${prov} account #${remoteMatch.id} (token ${maskIngestToken(acct.ingestToken)} saved mode 0600).`)
      continue
    }

    const label = `${member.name} · ${PROVIDER_DISPLAY_NAMES[prov] ?? prov}`
    const linkRes = await fetchImpl(`${parsedUrl.origin}/api/ai-accounts`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        memberId: member.id,
        provider: prov,
        connectionMode: 'local_cli',
        label,
        config: { localAgentCollect: false },
      }),
    })
    if (!linkRes.ok) {
      error(`Could not connect ${prov} account (${linkRes.status}): ${await linkRes.text()}`)
      return { exitCode: 1 }
    }
    const linkBody = await linkRes.json() as { account?: { id: number; label?: string }; ingestToken?: string }
    if (!linkBody.account?.id || !linkBody.ingestToken) {
      error(`Server did not return account ID and ingest token for ${prov}.`)
      return { exitCode: 1 }
    }
    const saved = upsertSyncAccount(
      {
        serverUrl: parsedUrl.origin,
        accountId: linkBody.account.id,
        provider: prov,
        ingestToken: linkBody.ingestToken,
        label: linkBody.account.label || label,
        lookbackHours: args.lookbackHours,
        intervalSeconds: args.intervalSeconds,
      },
      args.configPath,
    )
    const acct = saved.config.accounts.find(a => a.accountId === linkBody.account!.id)!
    accountsToSync.push(acct)
    log(`Connected ${prov} account #${acct.accountId} (token ${maskIngestToken(acct.ingestToken)} saved mode 0600).`)
  }

  // 3. Push aggregate local counts immediately
  const synced = await syncAccountList(parsedUrl.origin, accountsToSync, args.lookbackHours, false, deps)

  // 4. Optionally install macOS LaunchAgent for automatic background sync
  if (args.installAgent && synced.ok) {
    const installed = installLaunchAgent({
      configPath: args.configPath,
      intervalSeconds: args.intervalSeconds,
      lookbackHours: args.lookbackHours,
      plistPath: deps.plistPath,
      skipLaunchctl: deps.skipLaunchctl,
    })
    log(`${installed.note} (${installed.plistPath})`)
  }

  return { exitCode: synced.ok ? 0 : 1, results: synced.results }
}

export async function runSyncCli(argv: string[], deps: SyncCliDeps = {}): Promise<{ exitCode: number; results?: SyncAccountResult[] }> {
  const log = deps.log ?? console.log
  const error = deps.error ?? console.error
  const args = parseSyncCliArgs(argv)

  if (args.mode === 'help') {
    log(USAGE_TEXT)
    return { exitCode: 0 }
  }

  if (args.mode === 'bootstrap') {
    return runBootstrapOnboarding(args, deps)
  }

  if (args.mode === 'doctor') {
    const diagnostics = (deps.diagnose ?? (() => diagnoseLocalAiCollectors()))()
    log('Local AI Collector Doctor (aggregate token counts only, never reads prompts):')
    for (const d of diagnostics) {
      const statusTag = d.tokens7d > 0 ? 'OK' : d.existingPaths.length > 0 ? 'FOUND (0 recent tokens)' : 'NOT FOUND'
      log(`  [${statusTag}] ${d.name} (${d.provider})`)
      log(`       Paths: ${d.existingPaths.length > 0 ? d.existingPaths.join(', ') : `${d.pathsChecked.join(', ')} (missing)`}`)
      log(`       24h: ${formatCompactTokens(d.tokens24h)} (${d.buckets24h} buckets) · 7d: ${formatCompactTokens(d.tokens7d)} (~${formatUsd(d.estimatedCost7dUsd)}) · files: ${d.recentFileCount}`)
      if (d.modelsDetected.length > 0) log(`       Models: ${d.modelsDetected.join(', ')}`)
    }
    return { exitCode: 0 }
  }

  if (args.mode === 'status') {
    const configPath = resolveSyncConfigPath(args.configPath)
    const plistPath = resolveLaunchAgentPath(deps.plistPath)
    const config = loadSyncConfig(configPath)
    if (!config || config.accounts.length === 0) {
      log(`No saved AI sync accounts in ${configPath}.`)
      log(`LaunchAgent (${plistPath}): ${existsSync(plistPath) ? 'installed' : 'not installed'}`)
      return { exitCode: 0 }
    }
    log(`Config: ${configPath}`)
    log(`Server: ${config.serverUrl}`)
    log(`Interval: ${config.intervalSeconds}s · Lookback: ${config.lookbackHours}h`)
    log(`LaunchAgent: ${existsSync(plistPath) ? `installed (${plistPath})` : 'not installed'}`)
    log('Saved accounts:')
    for (const acct of config.accounts) {
      const labelPart = acct.label ? ` (${acct.label})` : ''
      log(`  - #${acct.accountId} ${acct.provider}${labelPart} · token ${maskIngestToken(acct.ingestToken)} · ${acct.enabled ? 'enabled' : 'disabled'}`)
    }
    return { exitCode: 0 }
  }

  if (args.mode === 'remove') {
    if (!args.removeAccountId) {
      error('Provide a valid account ID: bun run ai:sync -- --remove <accountId>')
      return { exitCode: 1 }
    }
    const { removed } = removeSyncAccount(args.removeAccountId, args.configPath)
    if (!removed) {
      error(`Account #${args.removeAccountId} was not found in saved sync config.`)
      return { exitCode: 1 }
    }
    log(`Removed account #${args.removeAccountId} from ${resolveSyncConfigPath(args.configPath)}.`)
    return { exitCode: 0 }
  }

  if (args.mode === 'install-agent') {
    const config = loadSyncConfig(args.configPath)
    if (!config || config.accounts.length === 0) {
      error('No saved AI sync accounts found. Run your sync command with --save first, then run --install-agent.')
      return { exitCode: 1 }
    }
    const installed = installLaunchAgent({
      configPath: args.configPath,
      intervalSeconds: args.intervalSeconds,
      lookbackHours: args.lookbackHours,
      plistPath: deps.plistPath,
      skipLaunchctl: deps.skipLaunchctl,
    })
    log(`${installed.note} (${installed.plistPath})`)
    return { exitCode: 0 }
  }

  if (args.mode === 'uninstall-agent') {
    const res = uninstallLaunchAgent({ plistPath: deps.plistPath, skipLaunchctl: deps.skipLaunchctl })
    log(res.removed ? `Removed LaunchAgent ${res.plistPath}.` : `No LaunchAgent found at ${res.plistPath}.`)
    return { exitCode: 0 }
  }

  if (args.mode === 'all') {
    const config = loadSyncConfig(args.configPath)
    if (!config || config.accounts.length === 0) {
      error(`No saved accounts found in ${resolveSyncConfigPath(args.configPath)}. Run a sync command with --save first.`)
      return { exitCode: 1 }
    }

    const runOnce = () => syncAccountList(args.server || config.serverUrl, config.accounts, args.lookbackHours, args.dryRun, deps)
    const first = await runOnce()

    if (!args.watch) {
      return { exitCode: first.ok ? 0 : 1, results: first.results }
    }

    log(`Watching ${config.accounts.length} AI account(s) every ${args.intervalSeconds}s (Ctrl+C to stop)...`)
    await new Promise<void>((resolvePromise) => {
      const timer = setInterval(() => {
        void runOnce()
      }, args.intervalSeconds * 1000)
      const shutdown = () => {
        clearInterval(timer)
        log('Stopped local AI usage watch loop.')
        resolvePromise()
      }
      process.once('SIGINT', shutdown)
      process.once('SIGTERM', shutdown)
    })
    return { exitCode: 0, results: first.results }
  }

  // Single account mode
  if (!args.accountId || !args.provider || (!args.token && !args.dryRun)) {
    error(USAGE_TEXT)
    return { exitCode: 1 }
  }

  if (args.save && args.token) {
    const saved = upsertSyncAccount(
      {
        serverUrl: args.server,
        accountId: args.accountId,
        provider: args.provider,
        ingestToken: args.token,
        label: args.label,
        lookbackHours: args.lookbackHours,
        intervalSeconds: args.intervalSeconds,
      },
      args.configPath,
    )
    log(`Saved ${args.provider} account #${args.accountId} to ${saved.path} (mode 0600).`)
  }

  const runSingle = () => syncSingleAccount(
    {
      serverUrl: args.server,
      accountId: args.accountId!,
      provider: args.provider!,
      ingestToken: args.token,
      lookbackHours: args.lookbackHours,
      dryRun: args.dryRun,
    },
    deps,
  )

  const res = await runSingle()
  if (res.ok) log(res.message)
  else error(res.message)

  if (!args.watch) {
    return { exitCode: res.ok ? 0 : 1, results: [res] }
  }

  log(`Watching ${args.provider} account #${args.accountId} every ${args.intervalSeconds}s (Ctrl+C to stop)...`)
  await new Promise<void>((resolvePromise) => {
    const timer = setInterval(() => {
      void runSingle().then(r => (r.ok ? log(r.message) : error(r.message)))
    }, args.intervalSeconds * 1000)
    const shutdown = () => {
      clearInterval(timer)
      log('Stopped local AI usage watch loop.')
      resolvePromise()
    }
    process.once('SIGINT', shutdown)
    process.once('SIGTERM', shutdown)
  })
  return { exitCode: res.ok ? 0 : 1, results: [res] }
}

if (import.meta.main) {
  const { exitCode } = await runSyncCli(process.argv.slice(2))
  if (exitCode !== 0) process.exit(exitCode)
}
