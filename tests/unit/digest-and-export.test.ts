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
})
