import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { type AiUsageBucket, estimateAiCostUsd } from '../../app/Dashboard/AiProviders'
import { handleDashboardApiRequest } from '../../app/Dashboard/ApiHandler'
import { openDashboardDb, seedDashboardDatabase } from '../../app/Dashboard/Database'
import {
  collectLocalAntigravityUsage,
  collectLocalClaudeUsage,
  collectLocalCodexUsage,
  diagnoseLocalAiCollectors,
} from '../../app/Dashboard/LocalAiCollectors'
import { runSyncCli } from '../../app/Desktop/SyncAiUsage'
import {
  buildLaunchAgentPlist,
  installLaunchAgent,
  LAUNCH_AGENT_LABEL,
  loadSyncConfig,
  maskIngestToken,
  removeSyncAccount,
  uninstallLaunchAgent,
  upsertSyncAccount,
} from '../../app/Desktop/SyncConfig'

const tmpRoot = mkdtempSync(join(os.tmpdir(), 'stacks-ai-sync-test-'))

afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true })
})

function sampleBucket(provider: string, tokens: number): AiUsageBucket {
  return {
    bucketStart: '2026-12-28T06:00:00.000Z',
    bucketEnd: '2026-12-28T07:00:00.000Z',
    windowKind: 'hourly',
    source: 'local_cli',
    model: provider === 'claude' ? 'claude-sonnet-4-6' : provider === 'codex' ? 'gpt-5-codex' : 'gemini-3-pro',
    inputTokens: Math.round(tokens * 0.7),
    outputTokens: Math.round(tokens * 0.3),
    cachedTokens: 0,
    totalTokens: tokens,
    estimatedCostUsd: 0.42,
    requestCount: 5,
    sessionCount: 1,
  }
}

describe('Local AI Sync Config, Multi-Provider Sync & macOS LaunchAgent', () => {
  test('persists sync config with owner-only 0600 permissions and masks tokens in --status', async () => {
    const configPath = join(tmpRoot, 'secure-dir', 'sync.json')
    const rawToken = 'sd_ai_SUPER_SECRET_TOKEN_987654321'

    const { path } = upsertSyncAccount({
      serverUrl: 'http://127.0.0.1:3280/',
      accountId: 7,
      provider: 'claude',
      ingestToken: rawToken,
      label: 'Glenn · Claude Max',
    }, configPath)

    expect(path).toBe(configPath)
    const mode = statSync(configPath).mode & 0o777
    expect(mode).toBe(0o600)

    const loaded = loadSyncConfig(configPath)
    expect(loaded?.serverUrl).toBe('http://127.0.0.1:3280')
    expect(loaded?.accounts.length).toBe(1)
    expect(loaded?.accounts[0]?.provider).toBe('claude')
    expect(maskIngestToken(rawToken)).toBe('sd_ai_****4321')

    const lines: string[] = []
    const res = await runSyncCli(['--status', '--config', configPath], {
      plistPath: join(tmpRoot, 'nonexistent.plist'),
      log: line => lines.push(line),
      error: line => lines.push(line),
    })

    expect(res.exitCode).toBe(0)
    const output = lines.join('\n')
    expect(output).toContain('Glenn · Claude Max')
    expect(output).toContain('sd_ai_****4321')
    expect(output).not.toContain(rawToken)
  })

  test('saves with --save and syncs all providers in one pass with --all', async () => {
    const configPath = join(tmpRoot, 'multi', 'sync.json')
    const pushes: Array<{ url: string; auth: string; count: number }> = []
    const logs: string[] = []

    const mockFetch = async (url: string, init: RequestInit): Promise<Response> => {
      const headers = init.headers as Record<string, string>
      const body = JSON.parse(String(init.body || '{}')) as { snapshots?: unknown[] }
      pushes.push({
        url,
        auth: headers.Authorization || '',
        count: Array.isArray(body.snapshots) ? body.snapshots.length : 0,
      })
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }

    const mockCollect = (provider: string) => [sampleBucket(provider, provider === 'claude' ? 120_000 : 85_000)]

    const first = await runSyncCli([
      '--server', 'http://127.0.0.1:3280',
      '--account', '11',
      '--provider', 'claude',
      '--token', 'sd_ai_claude_token_1111',
      '--save',
      '--config', configPath,
    ], { collect: mockCollect, fetchImpl: mockFetch, log: l => logs.push(l), error: l => logs.push(l) })

    expect(first.exitCode).toBe(0)

    const second = await runSyncCli([
      '--server', 'http://127.0.0.1:3280',
      '--account', '12',
      '--provider', 'codex',
      '--token', 'sd_ai_codex_token_2222',
      '--save',
      '--config', configPath,
    ], { collect: mockCollect, fetchImpl: mockFetch, log: l => logs.push(l), error: l => logs.push(l) })

    expect(second.exitCode).toBe(0)
    expect(pushes.length).toBe(2)

    pushes.length = 0
    const allRes = await runSyncCli(['--all', '--config', configPath], {
      collect: mockCollect,
      fetchImpl: mockFetch,
      log: l => logs.push(l),
      error: l => logs.push(l),
    })

    expect(allRes.exitCode).toBe(0)
    expect(pushes.length).toBe(2)
    expect(pushes[0]?.url).toBe('http://127.0.0.1:3280/api/ai-accounts/11/usage')
    expect(pushes[0]?.auth).toBe('Bearer sd_ai_claude_token_1111')
    expect(pushes[1]?.url).toBe('http://127.0.0.1:3280/api/ai-accounts/12/usage')
    expect(pushes[1]?.auth).toBe('Bearer sd_ai_codex_token_2222')

    const removed = removeSyncAccount(11, configPath)
    expect(removed.removed).toBe(true)
    expect(loadSyncConfig(configPath)?.accounts.map(a => a.accountId)).toEqual([12])
  })

  test('generates, installs, and removes valid XML macOS LaunchAgent plist safely', async () => {
    const configPath = join(tmpRoot, 'agent', 'sync.json')
    const plistPath = join(tmpRoot, 'agent', `${LAUNCH_AGENT_LABEL}.plist`)
    upsertSyncAccount({
      serverUrl: 'http://127.0.0.1:3280',
      accountId: 21,
      provider: 'gemini',
      ingestToken: 'sd_ai_gemini_token_3333',
    }, configPath)

    const xml = buildLaunchAgentPlist({
      bunPath: '/opt/homebrew/bin/bun',
      workingDirectory: '/Users/dev/dashboard',
      configPath,
      intervalSeconds: 240,
      lookbackHours: 72,
    })

    expect(xml).toContain(`<string>${LAUNCH_AGENT_LABEL}</string>`)
    expect(xml).toContain('<string>--all</string>')
    expect(xml).toContain('<integer>240</integer>')
    expect(xml).toContain('<string>72</string>')

    const installed = installLaunchAgent({ configPath, plistPath, intervalSeconds: 240, skipLaunchctl: true })
    expect(existsSync(installed.plistPath)).toBe(true)
    expect(readFileSync(installed.plistPath, 'utf8')).toContain(LAUNCH_AGENT_LABEL)

    const uninstallRes = await runSyncCli(['--uninstall-agent', '--config', configPath], {
      plistPath,
      skipLaunchctl: true,
      log: () => {},
      error: () => {},
    })
    expect(uninstallRes.exitCode).toBe(0)
    expect(existsSync(plistPath)).toBe(false)

    // Repeat uninstall is idempotent
    expect(uninstallLaunchAgent({ plistPath, skipLaunchctl: true }).removed).toBe(false)
  })

  test('deduplicates Claude streaming rows, Codex cached/repeat totals, parses Antigravity transcript.jsonl, and runs --doctor', async () => {
    const fakeHome = join(tmpRoot, 'fake-home')
    const nowIso = new Date().toISOString()

    // 1. Claude streaming chunks with identical requestId -> counted ONCE with max output_tokens
    const claudeDir = join(fakeHome, '.claude', 'projects', 'demo')
    mkdirSync(claudeDir, { recursive: true })
    writeFileSync(join(claudeDir, 'session.jsonl'), [
      JSON.stringify({ requestId: 'req_1', timestamp: nowIso, message: { id: 'msg_1', model: 'claude-sonnet-4-6', usage: { input_tokens: 1000, output_tokens: 50, cache_read_input_tokens: 500 } } }),
      JSON.stringify({ requestId: 'req_1', timestamp: nowIso, message: { id: 'msg_1', model: 'claude-sonnet-4-6', usage: { input_tokens: 1000, output_tokens: 250, cache_read_input_tokens: 500 } } }),
    ].join('\n'))

    const claudeBuckets = collectLocalClaudeUsage({ homeDir: fakeHome, lookbackHours: 24 })
    expect(claudeBuckets.length).toBe(1)
    expect(claudeBuckets[0]?.inputTokens).toBe(1000)
    expect(claudeBuckets[0]?.outputTokens).toBe(250)
    expect(claudeBuckets[0]?.cachedTokens).toBe(500)
    expect(claudeBuckets[0]?.totalTokens).toBe(1750)

    // 2. Codex repeat cumulative total_token_usage & cached_input_tokens inside input_tokens
    const codexDir = join(fakeHome, '.codex', 'sessions', '2026')
    mkdirSync(codexDir, { recursive: true })
    writeFileSync(join(codexDir, 'rollout.jsonl'), [
      JSON.stringify({ timestamp: nowIso, payload: { model: 'gpt-5-codex', info: { total_token_usage: { total_tokens: 1000 }, last_token_usage: { input_tokens: 800, cached_input_tokens: 600, output_tokens: 200, total_tokens: 1000 } } } }),
      JSON.stringify({ timestamp: nowIso, payload: { model: 'gpt-5-codex', info: { total_token_usage: { total_tokens: 1000 }, last_token_usage: { input_tokens: 800, cached_input_tokens: 600, output_tokens: 200, total_tokens: 1000 } } } }),
    ].join('\n'))

    const codexBuckets = collectLocalCodexUsage({ homeDir: fakeHome, lookbackHours: 24 })
    expect(codexBuckets.length).toBe(1)
    expect(codexBuckets[0]?.totalTokens).toBe(1000)
    expect(codexBuckets[0]?.inputTokens).toBe(200)
    expect(codexBuckets[0]?.cachedTokens).toBe(600)
    expect(codexBuckets[0]?.outputTokens).toBe(200)

    // 3. Antigravity compact transcript.jsonl parsed; transcript_full.jsonl and unrelated metadata JSON ignored
    const agDir = join(fakeHome, '.gemini', 'antigravity', 'brain', 'conv-1', '.system_generated', 'logs')
    mkdirSync(agDir, { recursive: true })
    const agNoiseDir = join(fakeHome, '.gemini', 'antigravity', 'annotations')
    mkdirSync(agNoiseDir, { recursive: true })
    for (let i = 0; i < 15; i += 1) {
      writeFileSync(join(agNoiseDir, `meta-${i}.json`), JSON.stringify({ token: 'noise', note: i }))
    }
    const agLine = JSON.stringify({ created_at: nowIso, type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 4000, output_tokens: 500, cache_read_tokens: 1500 })
    writeFileSync(join(agDir, 'transcript.jsonl'), `${agLine}\n`)
    writeFileSync(join(agDir, 'transcript_full.jsonl'), `${agLine}\n`)

    const agBuckets = collectLocalAntigravityUsage({ homeDir: fakeHome, lookbackHours: 24, maxFiles: 5 })
    expect(agBuckets.length).toBe(1)
    expect(agBuckets[0]?.model).toBe('gemini-4-neon-high')
    expect(agBuckets[0]?.totalTokens).toBe(6000)

    // 4. Model pricing covers Gemini 4 / Antigravity, Claude Fable, and Flash tiers cleanly
    expect(estimateAiCostUsd('gemini', 1_000_000, 1_000_000, 0, 'gemini-4-neon-xhigh')).toBe(11.25)
    expect(estimateAiCostUsd('gemini', 1_000_000, 1_000_000, 0, 'gemini-3-flash')).toBe(2)
    expect(estimateAiCostUsd('claude', 1_000_000, 1_000_000, 0, 'claude-fable-5-2')).toBe(18)

    // 5. diagnoseLocalAiCollectors & --doctor CLI output (noise files do not inflate recentFileCount)
    const diags = diagnoseLocalAiCollectors({ homeDir: fakeHome, maxFiles: 5 })
    expect(diags.map(d => d.provider)).toEqual(['claude', 'codex', 'gemini', 'cursor'])
    expect(diags.slice(0, 3).every(d => d.tokens7d > 0)).toBe(true)
    const agDiag = diags.find(d => d.provider === 'gemini')
    expect(agDiag?.recentFileCount).toBe(1)

    // 6. GET /api/ai-accounts/local-doctor enforces DASHBOARD_API_TOKEN and omits filesystem paths
    const db = openDashboardDb(':memory:')
    seedDashboardDatabase(db)
    const unauthRes = await handleDashboardApiRequest(
      new Request('http://127.0.0.1:3280/api/ai-accounts/local-doctor'),
      db,
      { adminToken: 'team-secret-123', collectorOptions: { homeDir: fakeHome, maxFiles: 5 } },
    )
    expect(unauthRes.status).toBe(401)

    const authRes = await handleDashboardApiRequest(
      new Request('http://127.0.0.1:3280/api/ai-accounts/local-doctor', {
        headers: { 'X-Dashboard-Token': 'team-secret-123' },
      }),
      db,
      { adminToken: 'team-secret-123', collectorOptions: { homeDir: fakeHome, maxFiles: 5 } },
    )
    expect(authRes.status).toBe(200)
    const doctorBody = await authRes.json() as { ok: boolean; providers: Array<{ provider: string; hasRecentUsage: boolean; tokens7dRaw: number }> }
    expect(doctorBody.ok).toBe(true)
    expect(JSON.stringify(doctorBody)).not.toContain(fakeHome)
    expect(doctorBody.providers.find(p => p.provider === 'gemini')?.tokens7dRaw).toBe(6000)

    const doctorLines: string[] = []
    const docRes = await runSyncCli(['--doctor'], {
      diagnose: () => diags,
      log: l => doctorLines.push(l),
      error: l => doctorLines.push(l),
    })
    expect(docRes.exitCode).toBe(0)
    expect(doctorLines.join('\n')).toContain('[OK] Antigravity / Gemini (gemini)')
    expect(doctorLines.join('\n')).toContain('gemini-4-neon-high')
  })

  test('onboards a new team member end-to-end in one command with --bootstrap and stays idempotent on rerun', async () => {
    const db = openDashboardDb(':memory:')
    seedDashboardDatabase(db)
    const adminToken = 'bootstrap-admin-secret-999'
    const configPath = join(tmpRoot, 'bootstrap', 'sync.json')
    const plistPath = join(tmpRoot, 'bootstrap', `${LAUNCH_AGENT_LABEL}.plist`)

    const fakeDiags = [
      {
        provider: 'claude' as const,
        name: 'Claude Code',
        pathsChecked: ['/fake/.claude'],
        existingPaths: ['/fake/.claude'],
        recentFileCount: 2,
        buckets24h: 1,
        tokens24h: 150_000,
        buckets7d: 1,
        tokens7d: 150_000,
        estimatedCost7dUsd: 1.5,
        modelsDetected: ['claude-sonnet-4-6'],
      },
      {
        provider: 'codex' as const,
        name: 'OpenAI Codex CLI',
        pathsChecked: ['/fake/.codex'],
        existingPaths: [],
        recentFileCount: 0,
        buckets24h: 0,
        tokens24h: 0,
        buckets7d: 0,
        tokens7d: 0,
        estimatedCost7dUsd: 0,
        modelsDetected: [],
      },
      {
        provider: 'gemini' as const,
        name: 'Antigravity / Gemini',
        pathsChecked: ['/fake/.gemini/antigravity'],
        existingPaths: ['/fake/.gemini/antigravity'],
        recentFileCount: 1,
        buckets24h: 1,
        tokens24h: 220_000,
        buckets7d: 1,
        tokens7d: 220_000,
        estimatedCost7dUsd: 0.9,
        modelsDetected: ['gemini-4-neon-xhigh'],
      },
      {
        provider: 'cursor' as const,
        name: 'Cursor IDE',
        pathsChecked: ['/fake/.cursor'],
        existingPaths: [],
        recentFileCount: 0,
        buckets24h: 0,
        tokens24h: 0,
        buckets7d: 0,
        tokens7d: 0,
        estimatedCost7dUsd: 0,
        modelsDetected: [],
      },
    ]

    const apiFetch = (url: string, init: RequestInit) => handleDashboardApiRequest(
      new Request(url, init),
      db,
      { adminToken },
    )
    const mockCollect = (provider: string) => [
      sampleBucket(provider, provider === 'claude' ? 150_000 : 220_000),
    ]

    // 1. Dry-run previews detected providers without mutating config or server
    const dryLogs: string[] = []
    const dryRes = await runSyncCli([
      '--bootstrap',
      '--member', 'Avery',
      '--server', 'http://127.0.0.1:3280',
      '--dry-run',
      '--config', configPath,
    ], { diagnose: () => fakeDiags, log: l => dryLogs.push(l), error: l => dryLogs.push(l) })
    expect(dryRes.exitCode).toBe(0)
    expect(dryLogs.join('\n')).toContain('Bootstrap dry run for "Avery"')
    expect(dryLogs.join('\n')).toContain('Claude Code')
    expect(dryLogs.join('\n')).toContain('Antigravity / Gemini')
    expect(existsSync(configPath)).toBe(false)

    // 2. Fails cleanly with 401 guidance if server enforces DASHBOARD_API_TOKEN and token is omitted
    const unauthErrs: string[] = []
    const unauthRes = await runSyncCli([
      '--bootstrap',
      '--member', 'Avery',
      '--server', 'http://127.0.0.1:3280',
      '--config', configPath,
    ], { diagnose: () => fakeDiags, fetchImpl: apiFetch, log: () => {}, error: l => unauthErrs.push(l) })
    expect(unauthRes.exitCode).toBe(1)
    expect(unauthErrs.join('\n')).toContain('DASHBOARD_API_TOKEN')

    // 3. Full one-command bootstrap: creates member, links claude+gemini, saves 0600 config, syncs usage, installs agent
    const bootLogs: string[] = []
    const bootRes = await runSyncCli([
      '--bootstrap',
      '--member', 'Avery',
      '--github', 'averydev',
      '--role', 'Staff Engineer',
      '--server', 'http://127.0.0.1:3280',
      '--admin-token', adminToken,
      '--install-agent',
      '--config', configPath,
    ], {
      diagnose: () => fakeDiags,
      collect: mockCollect,
      fetchImpl: apiFetch,
      plistPath,
      skipLaunchctl: true,
      log: l => bootLogs.push(l),
      error: l => bootLogs.push(l),
    })
    expect(bootRes.exitCode).toBe(0)
    expect(bootRes.results?.length).toBe(2)
    expect(existsSync(configPath)).toBe(true)
    expect(statSync(configPath).mode & 0o777).toBe(0o600)
    expect(existsSync(plistPath)).toBe(true)

    const savedCfg = loadSyncConfig(configPath)!
    expect(savedCfg.accounts.map(a => a.provider).sort()).toEqual(['claude', 'gemini'])
    // Raw secrets must never leak to stdout/stderr
    const bootOut = bootLogs.join('\n')
    expect(bootOut).not.toContain(adminToken)
    for (const acct of savedCfg.accounts) {
      expect(bootOut).not.toContain(acct.ingestToken)
    }

    // Verify Avery's synced usage now appears on the live Team AI Leaderboard
    const lbRes = await handleDashboardApiRequest(
      new Request('http://127.0.0.1:3280/api/ai-leaderboard?window=30d'),
      db,
    )
    const lb = await lbRes.json() as { hasConnectedAccounts: boolean; members: Array<{ name: string; tokens30dRaw: number }> }
    expect(lb.hasConnectedAccounts).toBe(true)
    const avery = lb.members.find(m => m.name === 'Avery')
    expect(avery?.tokens30dRaw).toBe(370_000)

    // 4. Rerun is idempotent: matches existing member and reuses saved tokens without rotating or duplicating accounts
    const rerunLogs: string[] = []
    const rerunRes = await runSyncCli([
      '--bootstrap',
      '--member', 'Avery',
      '--server', 'http://127.0.0.1:3280',
      '--admin-token', adminToken,
      '--config', configPath,
    ], {
      diagnose: () => fakeDiags,
      collect: mockCollect,
      fetchImpl: apiFetch,
      log: l => rerunLogs.push(l),
      error: l => rerunLogs.push(l),
    })
    expect(rerunRes.exitCode).toBe(0)
    expect(rerunLogs.join('\n')).toContain('Matched team member')
    expect(rerunLogs.join('\n')).toContain('Reusing claude account')
    expect(rerunLogs.join('\n')).toContain('Reusing gemini account')
    const afterCfg = loadSyncConfig(configPath)!
    expect(afterCfg.accounts).toEqual(savedCfg.accounts)
  })
})
