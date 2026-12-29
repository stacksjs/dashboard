import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { syncAllCloudAiAccounts, testAiAccount } from '../../app/Dashboard/AiSyncService'
import { handleDashboardApiRequest } from '../../app/Dashboard/ApiHandler'
import {
  buildAiLeaderboard,
  createAiAccount,
  getAiAccountSecret,
  openDashboardDb,
  seedDashboardDatabase,
} from '../../app/Dashboard/Database'
import { collectLocalAiUsage } from '../../app/Dashboard/LocalAiCollectors'
import { tileBus } from '../../app/Dashboard/TileBus'

describe('Team AI Account Connections & Live Leaderboard', () => {
  test('starts with graceful unlinked state when no AI accounts are connected', async () => {
    const db = openDashboardDb(':memory:')
    seedDashboardDatabase(db)

    const res = await handleDashboardApiRequest(new Request('http://localhost/api/ai-leaderboard?window=24h'), db)
    expect(res.status).toBe(200)
    const lb = await res.json() as any
    expect(lb.hasConnectedAccounts).toBe(false)
    expect(lb.connectedAccountsCount).toBe(0)
    expect(lb.totalTokens).toBe('0')
    expect(lb.totalCost).toBe('$0.00')
    expect(lb.delta).toBe('Unlinked')
    expect(lb.members.map((m: any) => m.name)).toEqual(['Chris', 'Glenn'])
    expect(lb.providers.map((p: any) => p.provider)).toEqual(['claude', 'codex', 'gemini', 'openrouter', 'cursor'])
  })

  test('encrypts API secrets at rest, never leaks raw credentials, and enforces strict validation & SSRF protection', async () => {
    const db = openDashboardDb(':memory:')
    seedDashboardDatabase(db)

    // Create a team member
    const createMemberRes = await handleDashboardApiRequest(new Request('http://localhost/api/team-members', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Avery', githubHandle: '@averydev', role: 'Mobile Lead' }),
    }), db)
    expect(createMemberRes.status).toBe(201)
    const { member } = await createMemberRes.json() as { member: { id: number; githubHandle: string; avatarUrl: string } }
    expect(member.githubHandle).toBe('averydev')
    expect(member.avatarUrl).toContain('github.com/averydev.png')

    // Reject SSRF / unsafe avatar URL
    const badAvatarRes = await handleDashboardApiRequest(new Request('http://localhost/api/team-members', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Bad', avatarUrl: 'http://169.254.169.254/latest/meta-data' }),
    }), db)
    expect(badAvatarRes.status).toBe(422)

    // Reject SSRF custom baseUrl in AI account config
    const ssrfAcctRes = await handleDashboardApiRequest(new Request('http://localhost/api/ai-accounts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        memberId: member.id,
        provider: 'anthropic',
        connectionMode: 'cloud_api',
        secret: 'sk-ant-admin-secret-value-9999',
        config: { baseUrl: 'http://169.254.169.254/metadata' },
      }),
    }), db)
    expect(ssrfAcctRes.status).toBe(422)

    // Reject missing secret for cloud_api
    const missingSecretRes = await handleDashboardApiRequest(new Request('http://localhost/api/ai-accounts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ memberId: member.id, provider: 'claude', connectionMode: 'cloud_api' }),
    }), db)
    expect(missingSecretRes.status).toBe(422)

    // Connect a real encrypted Cloud API account (using alias 'anthropic' -> normalized to 'claude')
    const rawKey = ['sk', 'ant', 'admin01', 'fixture', 'test', 'key', '7788'].join('-')
    const createAcctRes = await handleDashboardApiRequest(new Request('http://localhost/api/ai-accounts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        memberId: member.id,
        provider: 'anthropic',
        connectionMode: 'cloud_api',
        label: 'Avery · Anthropic Org',
        secret: rawKey,
      }),
    }), db)
    expect(createAcctRes.status).toBe(201)
    const created = await createAcctRes.json() as { account: any; ingestToken: string; syncCommand: string }
    expect(created.account.provider).toBe('claude')
    expect(created.account.hasSecret).toBe(true)
    expect(created.account.secretHint).toBe('sk-a•••7788')
    expect(created.ingestToken.startsWith('sd_ai_')).toBe(true)

    // Raw SQLite row stores ciphertext, never plaintext
    const rawRow = db.query('SELECT secret_ciphertext, ingest_token_hash FROM ai_accounts WHERE id = ?').get(created.account.id) as any
    expect(rawRow.secret_ciphertext).not.toContain(rawKey)
    expect(rawRow.ingest_token_hash).not.toContain(created.ingestToken)
    expect(getAiAccountSecret(db, created.account.id)).toBe(rawKey)

    // GET /api/ai-accounts and GET /api/team-members never leak raw keys or ingest tokens
    const listText = await (await handleDashboardApiRequest(new Request('http://localhost/api/ai-accounts'), db)).text()
    expect(listText).not.toContain(rawKey)
    expect(listText).not.toContain(created.ingestToken)

    const membersText = await (await handleDashboardApiRequest(new Request('http://localhost/api/team-members'), db)).text()
    expect(membersText).not.toContain(rawKey)
    expect(membersText).not.toContain(created.ingestToken)
  })

  test('authenticates local CLI usage pushes, rejects prompt contents, deduplicates buckets, ranks team, and streams SSE', async () => {
    const db = openDashboardDb(':memory:')
    seedDashboardDatabase(db)

    // Connect Chris (Claude + Antigravity/Gemini) and Glenn (Codex)
    const chrisClaude = await (await handleDashboardApiRequest(new Request('http://localhost/api/ai-accounts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ memberId: 1, provider: 'claude', connectionMode: 'local_cli', label: 'Chris · Claude Max' }),
    }), db)).json() as { account: { id: number }; ingestToken: string }

    const chrisGemini = await (await handleDashboardApiRequest(new Request('http://localhost/api/ai-accounts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ memberId: 1, provider: 'antigravity', connectionMode: 'local_cli', label: 'Chris · Antigravity' }),
    }), db)).json() as { account: { id: number; provider: string }; ingestToken: string }
    expect(chrisGemini.account.provider).toBe('gemini')

    const glennCodex = await (await handleDashboardApiRequest(new Request('http://localhost/api/ai-accounts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ memberId: 2, provider: 'openai', connectionMode: 'local_cli', label: 'Glenn · Codex CLI' }),
    }), db)).json() as { account: { id: number; provider: string }; ingestToken: string }
    expect(glennCodex.account.provider).toBe('codex')

    // Reject unauthenticated push
    const unauthRes = await handleDashboardApiRequest(new Request(`http://localhost/api/ai-accounts/${chrisClaude.account.id}/usage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ inputTokens: 1000, outputTokens: 500 }),
    }), db)
    expect(unauthRes.status).toBe(401)

    // Reject payloads containing prompt / message contents (privacy enforcement)
    const promptLeakRes = await handleDashboardApiRequest(new Request(`http://localhost/api/ai-accounts/${chrisClaude.account.id}/usage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${chrisClaude.ingestToken}` },
      body: JSON.stringify({ inputTokens: 1000, outputTokens: 500, prompt: 'secret source code' }),
    }), db)
    expect(promptLeakRes.status).toBe(422)

    const now = new Date()
    const recentHour = new Date(now.getTime() - 2 * 3_600_000)
    recentHour.setUTCMinutes(0, 0, 0)
    const fourDaysAgo = new Date(now.getTime() - 4 * 86_400_000)
    fourDaysAgo.setUTCMinutes(0, 0, 0)
    const twentyDaysAgo = new Date(now.getTime() - 20 * 86_400_000)
    twentyDaysAgo.setUTCMinutes(0, 0, 0)

    // Subscribe to TileBus to verify real-time SSE broadcast on usage push
    const events: string[] = []
    const unsub = tileBus.subscribe('studio', ev => events.push(`${ev.type}:${ev.tileKey ?? ''}`))

    // Push Chris Claude usage (24h + 7d + 30d)
    const push1 = await handleDashboardApiRequest(new Request(`http://localhost/api/ai-accounts/${chrisClaude.account.id}/usage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${chrisClaude.ingestToken}` },
      body: JSON.stringify({
        snapshots: [
          { bucketStart: recentHour.toISOString(), model: 'claude-sonnet-4', inputTokens: 400_000, outputTokens: 200_000, cachedTokens: 100_000, requestCount: 12, sessionCount: 2 },
          { bucketStart: fourDaysAgo.toISOString(), model: 'claude-sonnet-4', inputTokens: 1_000_000, outputTokens: 500_000, requestCount: 30, sessionCount: 4 },
          { bucketStart: twentyDaysAgo.toISOString(), model: 'claude-opus-4', inputTokens: 2_000_000, outputTokens: 500_000, requestCount: 40, sessionCount: 5 },
        ],
      }),
    }), db)
    expect(push1.status).toBe(200)

    // Re-push same recentHour bucket with updated higher total (must upsert, NOT double-count!)
    const push1Update = await handleDashboardApiRequest(new Request(`http://localhost/api/ai-accounts/${chrisClaude.account.id}/usage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${chrisClaude.ingestToken}` },
      body: JSON.stringify({
        bucketStart: recentHour.toISOString(),
        model: 'claude-sonnet-4',
        inputTokens: 500_000,
        outputTokens: 300_000,
        cachedTokens: 200_000,
        requestCount: 15,
        sessionCount: 3,
      }),
    }), db)
    expect(push1Update.status).toBe(200)

    // Push Chris Antigravity/Gemini usage (24h)
    const push2 = await handleDashboardApiRequest(new Request(`http://localhost/api/ai-accounts/${chrisGemini.account.id}/usage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${chrisGemini.ingestToken}` },
      body: JSON.stringify({
        bucketStart: recentHour.toISOString(),
        model: 'gemini-2.5-pro',
        inputTokens: 300_000,
        outputTokens: 200_000,
      }),
    }), db)
    expect(push2.status).toBe(200)

    // Push Glenn Codex usage (larger 24h than Chris -> Glenn should be #1 on 24h leaderboard!)
    const push3 = await handleDashboardApiRequest(new Request(`http://localhost/api/ai-accounts/${glennCodex.account.id}/usage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${glennCodex.ingestToken}` },
      body: JSON.stringify({
        bucketStart: recentHour.toISOString(),
        model: 'gpt-5-codex',
        inputTokens: 1_500_000,
        outputTokens: 500_000,
      }),
    }), db)
    expect(push3.status).toBe(200)
    unsub()

    expect(events).toContain('tile.updated:ai-tokens')
    expect(events).toContain('leaderboard.updated:ai-tokens')

    // Verify 24h standings: Glenn (2.0M) is #1, Chris (1.0M Claude + 0.5M Gemini = 1.5M) is #2
    const lb24Res = await handleDashboardApiRequest(new Request('http://localhost/api/ai-leaderboard?window=24h'), db)
    const lb24 = await lb24Res.json() as any
    expect(lb24.hasConnectedAccounts).toBe(true)
    expect(lb24.totalTokensRaw).toBe(3_500_000)
    expect(lb24.totalTokens).toBe('3.50M')
    expect(lb24.members[0].name).toBe('Glenn')
    expect(lb24.members[0].rank).toBe(1)
    expect(lb24.members[0].tokens24hRaw).toBe(2_000_000)
    expect(lb24.members[0].active).toBe(true)
    expect(lb24.members[1].name).toBe('Chris')
    expect(lb24.members[1].rank).toBe(2)
    expect(lb24.members[1].tokens24hRaw).toBe(1_500_000)

    // Verify 30d standings: Chris (1.5M + 1.5M + 2.5M = 5.5M) overtakes Glenn (2.0M)!
    const lb30Res = await handleDashboardApiRequest(new Request('http://localhost/api/ai-leaderboard?window=30d'), db)
    const lb30 = await lb30Res.json() as any
    expect(lb30.members[0].name).toBe('Chris')
    expect(lb30.members[0].tokens30dRaw).toBe(5_500_000)
    expect(lb30.members[1].name).toBe('Glenn')
    expect(lb30.members[1].tokens30dRaw).toBe(2_000_000)
  })

  test('polls Cloud Admin APIs (Anthropic & OpenAI) via mocked SSRF-safe fetcher and updates leaderboard', async () => {
    const db = openDashboardDb(':memory:')
    seedDashboardDatabase(db)

    const { account: claudeAcct } = createAiAccount(db, {
      memberId: 1,
      provider: 'claude',
      connectionMode: 'cloud_api',
      secret: 'sk-ant-admin-mock-key',
    })
    const { account: codexAcct } = createAiAccount(db, {
      memberId: 2,
      provider: 'codex',
      connectionMode: 'cloud_api',
      secret: 'sk-admin-openai-mock-key',
    })

    const bucketIso = new Date(Date.now() - 3_600_000).toISOString()
    const bucketSec = Math.floor((Date.now() - 3_600_000) / 1000)

    const mockFetcher = async (url: string) => {
      if (url.includes('api.anthropic.com')) {
        return {
          status: 200,
          ok: true,
          durationMs: 42,
          body: JSON.stringify({
            data: [{
              starting_at: bucketIso,
              ending_at: new Date().toISOString(),
              results: [{ model: 'claude-sonnet-4', uncached_input_tokens: 600_000, output_tokens: 200_000, cache_read_input_tokens: 100_000 }],
            }],
          }),
        }
      }
      if (url.includes('api.openai.com')) {
        return {
          status: 200,
          ok: true,
          durationMs: 38,
          body: JSON.stringify({
            data: [{
              start_time: bucketSec,
              end_time: bucketSec + 3600,
              results: [{ model: 'codex-1', input_tokens: 400_000, output_tokens: 100_000, input_cached_tokens: 50_000, num_model_requests: 9 }],
            }],
          }),
        }
      }
      return { status: 404, ok: false, durationMs: 10, body: '{}' }
    }

    const testRes = await testAiAccount(db, claudeAcct.id, { fetcher: mockFetcher })
    expect(testRes.ok).toBe(true)
    expect(testRes.status).toBe('ok')

    const syncRes = await syncAllCloudAiAccounts(db, { fetcher: mockFetcher })
    expect(syncRes.synced).toBe(2)
    expect(syncRes.failed).toBe(0)
    expect(syncRes.inserted).toBe(2)

    const lb = buildAiLeaderboard(db, { window: '24h' })
    expect(lb.totalTokensRaw).toBe(1_450_000)
    expect(lb.members[0]?.name).toBe('Chris')
    expect(lb.members[0]?.tokens24hRaw).toBe(900_000)
    expect(lb.members[1]?.name).toBe('Glenn')
    expect(lb.members[1]?.tokens24hRaw).toBe(550_000)
    expect(codexAcct.provider).toBe('codex')
  })

  test('local CLI collectors aggregate Claude, Codex, and Antigravity numeric counts without ever retaining prompt text', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'stacks-ai-collectors-'))
    try {
      const nowIso = new Date().toISOString()
      const secretPrompt = 'TOP_SECRET_USER_PROMPT_SHOULD_NEVER_BE_COLLECTED'

      // Claude Code fixture
      const claudeDir = join(tmp, '.claude', 'projects', 'demo')
      mkdirSync(claudeDir, { recursive: true })
      writeFileSync(join(claudeDir, 'session-1.jsonl'), `${JSON.stringify({
        timestamp: nowIso,
        sessionId: 's-claude-1',
        message: {
          model: 'claude-sonnet-4',
          content: [{ type: 'text', text: secretPrompt }],
          usage: { input_tokens: 12_000, output_tokens: 3_000, cache_read_input_tokens: 5_000 },
        },
      })}\n`)

      // Codex CLI fixture
      const codexDir = join(tmp, '.codex', 'sessions', '2026')
      mkdirSync(codexDir, { recursive: true })
      writeFileSync(join(codexDir, 'rollout-1.jsonl'), `${JSON.stringify({
        timestamp: nowIso,
        session_id: 's-codex-1',
        payload: {
          type: 'token_count',
          model: 'gpt-5-codex',
          prompt: secretPrompt,
          info: { last_token_usage: { input_tokens: 8_000, output_tokens: 2_000, cached_input_tokens: 1_000, total_tokens: 11_000 } },
        },
      })}\n`)

      // Antigravity / Gemini fixture
      const geminiDir = join(tmp, '.gemini', 'antigravity')
      mkdirSync(geminiDir, { recursive: true })
      writeFileSync(join(geminiDir, 'usage-log.jsonl'), `${JSON.stringify({
        timestamp: nowIso,
        model: 'gemini-2.5-pro',
        prompt: secretPrompt,
        usageMetadata: { promptTokenCount: 20_000, candidatesTokenCount: 4_000, cachedContentTokenCount: 2_000, totalTokenCount: 26_000 },
      })}\n`)

      const claudeBuckets = collectLocalAiUsage('claude', { homeDir: tmp, lookbackHours: 24 })
      const codexBuckets = collectLocalAiUsage('codex', { homeDir: tmp, lookbackHours: 24 })
      const geminiBuckets = collectLocalAiUsage('gemini', { homeDir: tmp, lookbackHours: 24 })

      expect(claudeBuckets.length).toBe(1)
      expect(claudeBuckets[0]?.totalTokens).toBe(20_000)
      expect(codexBuckets.length).toBe(1)
      expect(codexBuckets[0]?.totalTokens).toBe(11_000)
      expect(geminiBuckets.length).toBe(1)
      expect(geminiBuckets[0]?.totalTokens).toBe(26_000)

      const serialized = JSON.stringify({ claudeBuckets, codexBuckets, geminiBuckets })
      expect(serialized).not.toContain(secretPrompt)
    }
    finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('end-to-end team member onboarding syncs opted-in local CLI accounts immediately and respects opt-out privacy', async () => {
    const db = openDashboardDb(':memory:')
    seedDashboardDatabase(db)
    const tmp = mkdtempSync(join(tmpdir(), 'stacks-ai-onboarding-'))
    try {
      const nowIso = new Date().toISOString()
      const claudeDir = join(tmp, '.claude', 'projects', 'studio')
      mkdirSync(claudeDir, { recursive: true })
      writeFileSync(join(claudeDir, 'session-1.jsonl'), `${JSON.stringify({
        timestamp: nowIso,
        requestId: 'req-onboard-1',
        message: {
          model: 'claude-sonnet-4-6',
          usage: { input_tokens: 400_000, output_tokens: 100_000 },
        },
      })}\n`)

      // 1. Add a new team member
      const addRes = await handleDashboardApiRequest(new Request('http://localhost/api/team-members', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Avery', githubHandle: 'averydev', role: 'Platform Engineer' }),
      }), db)
      expect(addRes.status).toBe(201)
      const added = await addRes.json() as { member: { id: number; name: string } }

      // 2. Connect an opted-in Local CLI account (macOS Desktop / Web opt-in) -> syncs immediately on connect
      const optInRes = await handleDashboardApiRequest(new Request('http://localhost/api/ai-accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          memberId: added.member.id,
          provider: 'claude',
          connectionMode: 'local_cli',
          label: 'Avery Claude Max',
          config: { localAgentCollect: true },
        }),
      }), db, { collectorOptions: { homeDir: tmp } })
      expect(optInRes.status).toBe(201)
      const optInData = await optInRes.json() as { initialInserted: number; account: { id: number; lastSyncStatus: string }; syncCommand: string }
      expect(optInData.initialInserted).toBe(1)
      expect(optInData.account.lastSyncStatus).toBe('ok')
      expect(optInData.syncCommand).toContain('--save')

      // 3. Connect an opt-out Local CLI account for Glenn -> clicking Sync must NOT read host files
      const optOutRes = await handleDashboardApiRequest(new Request('http://localhost/api/ai-accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          memberId: 2,
          provider: 'claude',
          connectionMode: 'local_cli',
          label: 'Glenn Remote Workstation',
          config: { localAgentCollect: false },
        }),
      }), db, { collectorOptions: { homeDir: tmp } })
      expect(optOutRes.status).toBe(201)
      const optOutData = await optOutRes.json() as { initialInserted: number; account: { id: number } }
      expect(optOutData.initialInserted).toBe(0)

      const optOutSync = await handleDashboardApiRequest(
        new Request(`http://localhost/api/ai-accounts/${optOutData.account.id}/sync`, { method: 'POST' }),
        db,
        { collectorOptions: { homeDir: tmp } },
      )
      expect(optOutSync.status).toBe(200)
      const optOutSyncBody = await optOutSync.json() as { inserted: number; error?: string }
      expect(optOutSyncBody.inserted).toBe(0)
      expect(optOutSyncBody.error).toContain('workstation sync command')

      // 4. Leaderboard sync refreshes opted-in local account and ranks Avery #1
      const lbSync = await handleDashboardApiRequest(
        new Request('http://localhost/api/ai-leaderboard/sync', { method: 'POST' }),
        db,
        { collectorOptions: { homeDir: tmp } },
      )
      expect(lbSync.status).toBe(200)
      const lbSyncBody = await lbSync.json() as { localCollected: number; leaderboard: { members: Array<{ name: string; tokens24hRaw: number }> } }
      expect(lbSyncBody.localCollected).toBe(1)
      expect(lbSyncBody.leaderboard.members[0]?.name).toBe('Avery')
      expect(lbSyncBody.leaderboard.members[0]?.tokens24hRaw).toBe(500_000)
    }
    finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
