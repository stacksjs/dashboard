import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import {
  buildDigestPayload,
  detectDigestTarget,
  formatLeaderboardCsv,
  sendLeaderboardDigest,
} from '../../app/Dashboard/AiDigest'
import { handleDashboardApiRequest } from '../../app/Dashboard/ApiHandler'
import {
  buildAiLeaderboard,
  createAiAccount,
  createTeamMember,
  getTeamMemberAiDetail,
  openDashboardDb,
  recordAiUsageSnapshots,
  saveIntegration,
  seedDashboardDatabase,
} from '../../app/Dashboard/Database'

const tmpDir = mkdtempSync(join(os.tmpdir(), 'stacks-digest-export-test-'))
const dbPath = join(tmpDir, 'dashboard.sqlite')

afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true })
})

describe('AI Leaderboard Export, Member Drill-Down & Slack/Discord Digest', () => {
  test('exports safe CSV (escaping formula-like strings) and JSON via API', async () => {
    const db = openDashboardDb(dbPath)
    seedDashboardDatabase(db)

    const risky = createTeamMember(db, { name: '=HYPERLINK("bad")', githubHandle: 'riskydev', role: 'QA' })
    const { account } = createAiAccount(db, {
      memberId: risky.id,
      provider: 'claude',
      connectionMode: 'local_cli',
      label: 'Risky Claude',
    })
    recordAiUsageSnapshots(db, account.id, [
      { bucketStart: new Date().toISOString(), model: 'claude-sonnet-4-6', inputTokens: 80_000, outputTokens: 20_000, totalTokens: 100_000, estimatedCostUsd: 0.54, requestCount: 12 },
    ])

    const board = buildAiLeaderboard(db, { window: '7d' })
    const csv = formatLeaderboardCsv(board)
    expect(csv).toContain('rank,name,github_handle,role')
    expect(csv).toContain('"\'=HYPERLINK(""bad"")"')
    expect(csv).toContain('100000')

    const csvRes = await handleDashboardApiRequest(new Request('http://localhost/api/ai-leaderboard/export?format=csv&window=7d'), db)
    expect(csvRes.status).toBe(200)
    expect(csvRes.headers.get('content-type')).toContain('text/csv')
    expect(csvRes.headers.get('content-disposition')).toContain('ai-leaderboard-7d.csv')
    expect(await csvRes.text()).toContain('claude-sonnet-4-6')

    const jsonRes = await handleDashboardApiRequest(new Request('http://localhost/api/ai-leaderboard/export?format=json&window=30d'), db)
    expect(jsonRes.status).toBe(200)
    expect(jsonRes.headers.get('content-disposition')).toContain('ai-leaderboard-30d.json')
    const jsonBoard = await jsonRes.json() as { activeWindow: string; members: unknown[] }
    expect(jsonBoard.activeWindow).toBe('30d')
    expect(jsonBoard.members.length).toBeGreaterThanOrEqual(3)
  })

  test('returns per-member drill-down with 14-day daily trend, model breakdown, and masked accounts', async () => {
    const db = openDashboardDb(dbPath)
    seedDashboardDatabase(db)

    const memberRes = await handleDashboardApiRequest(new Request('http://localhost/api/ai-leaderboard/members/3?window=7d'), db)
    expect(memberRes.status).toBe(200)
    const detail = await memberRes.json() as NonNullable<ReturnType<typeof getTeamMemberAiDetail>>
    expect(detail.window).toBe('7d')
    expect(detail.dailyTrend.length).toBe(14)
    expect(detail.modelBreakdown[0]?.model).toBe('claude-sonnet-4-6')
    expect(detail.modelBreakdown[0]?.requestCount).toBe(12)
    expect(detail.accounts.length).toBe(1)
    expect('secretCiphertext' in detail.accounts[0]!).toBe(false)

    const missing = await handleDashboardApiRequest(new Request('http://localhost/api/ai-leaderboard/members/99999'), db)
    expect(missing.status).toBe(404)
  })

  test('builds Slack/Discord digest payloads, blocks SSRF/non-HTTPS webhooks, and delivers via encrypted integration', async () => {
    const db = openDashboardDb(dbPath)
    seedDashboardDatabase(db)

    expect(detectDigestTarget('https://hooks.slack.com/services/T0/B0/XXX')).toBe('slack')
    expect(detectDigestTarget('https://discord.com/api/webhooks/123/abc')).toBe('discord')
    expect(detectDigestTarget('https://example.com/hook')).toBe('generic')

    const board = buildAiLeaderboard(db, { window: '7d' })
    const slackPayload = buildDigestPayload(board, 'slack')
    expect(Array.isArray(slackPayload.blocks)).toBe(true)
    const discordPayload = buildDigestPayload(board, 'discord')
    expect(Array.isArray(discordPayload.embeds)).toBe(true)

    // Non-HTTPS or SSRF metadata URL rejected on integration save
    const badSave = await handleDashboardApiRequest(new Request('http://localhost/api/integrations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'digest-webhook', label: 'Bad', secret: 'http://169.254.169.254/latest' }),
    }), db)
    expect(badSave.status).toBe(422)

    // Calling POST /api/ai-leaderboard/digest before configuring a webhook returns 400 cleanly
    const noHookRes = await handleDashboardApiRequest(new Request('http://localhost/api/ai-leaderboard/digest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ window: '24h' }),
    }), db)
    expect(noHookRes.status).toBe(400)
    const noHookBody = await noHookRes.json() as { ok: boolean; error?: string }
    expect(noHookBody.ok).toBe(false)

    // Deliver digest using encrypted stored Slack webhook URL
    saveIntegration(db, 'digest-webhook', 'Team Slack Digest', {}, 'https://hooks.slack.com/services/T000/B000/SECRET')
    const delivered: Array<{ url: string; body: string }> = []
    const res = await sendLeaderboardDigest(db, {
      window: '7d',
      fetcher: async (url, opts) => {
        delivered.push({ url, body: String(opts?.body ?? '') })
        return { status: 200, ok: true, durationMs: 22, body: 'ok' }
      },
    })

    expect(res.ok).toBe(true)
    expect(res.target).toBe('slack')
    expect(delivered.length).toBe(1)
    expect(delivered[0]?.url).toBe('https://hooks.slack.com/services/T000/B000/SECRET')
    expect(delivered[0]?.body).toContain('Team AI Leaderboard (7d)')
  })

  test('tracks monthly AI spend budget status (ok -> warning -> exceeded) and flags alerts in Slack/Discord digests', async () => {
    const db = openDashboardDb(dbPath)
    seedDashboardDatabase(db)

    // Add realistic monthly spend so total 30d spend is $90.00 ($0.54 + $89.46)
    const spender = createTeamMember(db, { name: 'Budget Tester', githubHandle: 'budgetdev', role: 'Lead' })
    const { account: spendAccount } = createAiAccount(db, {
      memberId: spender.id,
      provider: 'codex',
      connectionMode: 'local_cli',
      label: 'Budget Codex',
    })
    recordAiUsageSnapshots(db, spendAccount.id, [
      { bucketStart: new Date().toISOString(), model: 'gpt-5.3-codex', inputTokens: 1_500_000, outputTokens: 500_000, totalTokens: 2_000_000, estimatedCostUsd: 89.46, requestCount: 40 },
    ])

    // Invalid budget rejected (422)
    const badBudget = await handleDashboardApiRequest(new Request('http://localhost/api/integrations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'ai-budget', label: 'Bad Budget', config: { monthlyBudgetUsd: 0 } }),
    }), db)
    expect(badBudget.status).toBe(422)

    // Healthy ok budget ($200 -> 45% used)
    const okSave = await handleDashboardApiRequest(new Request('http://localhost/api/integrations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: 'ai-budget',
        label: 'Monthly AI Budget',
        config: { monthlyBudgetUsd: 200, warnThresholdPct: 80 },
      }),
    }), db)
    expect(okSave.status).toBe(200)
    const okBoard = buildAiLeaderboard(db, { window: '30d' })
    expect(okBoard.budget?.status).toBe('ok')
    expect(okBoard.budget?.usedPct).toBe(45)

    // Warning budget ($100 -> 90% used => warning at 80% threshold)
    const warnSave = await handleDashboardApiRequest(new Request('http://localhost/api/integrations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: 'ai-budget',
        label: 'Monthly AI Budget',
        config: { monthlyBudgetUsd: 100, warnThresholdPct: 80 },
      }),
    }), db)
    expect(warnSave.status).toBe(200)

    const warnBoard = buildAiLeaderboard(db, { window: '30d' })
    expect(warnBoard.budget?.status).toBe('warning')
    expect(warnBoard.budget?.usedPct).toBe(90)
    const warnSlack = buildDigestPayload(warnBoard, 'slack')
    expect(String(warnSlack.text)).toContain('[BUDGET WARNING]')

    // Exceeded budget ($80 < $90 -> exceeded)
    const exceedSave = await handleDashboardApiRequest(new Request('http://localhost/api/integrations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: 'ai-budget',
        label: 'Monthly AI Budget',
        config: { monthlyBudgetUsd: 80, warnThresholdPct: 80 },
      }),
    }), db)
    expect(exceedSave.status).toBe(200)
    const exceededBoard = buildAiLeaderboard(db, { window: '30d' })
    expect(exceededBoard.budget?.status).toBe('exceeded')
    const exceededDiscord = buildDigestPayload(exceededBoard, 'discord')
    expect(String(exceededDiscord.content)).toContain('[BUDGET EXCEEDED]')
    expect((exceededDiscord.embeds as Array<{ color: number }>)[0]?.color).toBe(0xFF453A)
  })
})
