import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { getAiProvider, normalizeAiProvider } from '../../app/Dashboard/AiProviders'
import { syncSingleAiAccount, testAiAccount } from '../../app/Dashboard/AiSyncService'
import { handleDashboardApiRequest } from '../../app/Dashboard/ApiHandler'
import {
  buildAiLeaderboard,
  createAiAccount,
  listTeamMembers,
  openDashboardDb,
  seedDashboardDatabase,
} from '../../app/Dashboard/Database'
import { collectLocalAiUsage, collectLocalCursorUsage } from '../../app/Dashboard/LocalAiCollectors'

const tmpDir = mkdtempSync(join(os.tmpdir(), 'stacks-extra-providers-test-'))
const dbPath = join(tmpDir, 'dashboard.sqlite')

afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true })
})

describe('OpenRouter & Cursor Extensible AI Providers', () => {
  test('verifies OpenRouter API key and polls /api/v1/activity into live leaderboard', async () => {
    expect(normalizeAiProvider('or')).toBe('openrouter')
    expect(normalizeAiProvider('cursor-ide')).toBe('cursor')
    expect(getAiProvider('openrouter')?.shortName).toBe('OpenRouter')
    expect(getAiProvider('cursor')?.shortName).toBe('Cursor')

    const db = openDashboardDb(dbPath)
    seedDashboardDatabase(db)
    const chris = listTeamMembers(db)[0]!

    const { account } = createAiAccount(db, {
      memberId: chris.id,
      provider: 'openrouter',
      connectionMode: 'cloud_api',
      label: 'Chris · OpenRouter',
      secret: 'sk-or-v1-test-secret-1234',
    })

    const today = new Date().toISOString().slice(0, 10)
    const mockFetcher = async (url: string) => {
      if (url.endsWith('/api/v1/auth/key')) {
        return {
          status: 200,
          ok: true,
          durationMs: 18,
          body: JSON.stringify({ data: { label: 'Studio Key', usage: 14.5 } }),
        }
      }
      if (url.endsWith('/api/v1/activity')) {
        return {
          status: 200,
          ok: true,
          durationMs: 24,
          body: JSON.stringify({
            data: [
              { date: today, model: 'anthropic/claude-sonnet-4.6', prompt_tokens: 150_000, completion_tokens: 40_000, reasoning_tokens: 10_000, usage: 1.05, requests: 18 },
            ],
          }),
        }
      }
      return { status: 404, ok: false, durationMs: 5, body: '{}' }
    }

    const testRes = await testAiAccount(db, account.id, { fetcher: mockFetcher })
    expect(testRes.ok).toBe(true)
    expect(testRes.message).toContain('Studio Key')

    const syncRes = await syncSingleAiAccount(db, account.id, { fetcher: mockFetcher })
    expect(syncRes.ok).toBe(true)
    expect(syncRes.inserted).toBe(1)

    const lb = buildAiLeaderboard(db, { window: '7d' })
    const orSummary = lb.providers.find(p => p.provider === 'openrouter')
    expect(orSummary?.connectedCount).toBe(1)
    expect(orSummary?.tokensRaw).toBe(200_000)
    expect(orSummary?.costUsd).toBe(1.05)
    expect(lb.modelBreakdown.some(m => m.model === 'anthropic/claude-sonnet-4.6')).toBe(true)
  })

  test('collects local Cursor IDE aggregate usage without reading prompts and ingests via bearer token', async () => {
    const fakeHome = join(tmpDir, 'cursor-home')
    const cursorDir = join(fakeHome, '.cursor')
    mkdirSync(cursorDir, { recursive: true })
    writeFileSync(join(cursorDir, 'usage-telemetry.jsonl'), `${JSON.stringify({
      timestamp: new Date().toISOString(),
      model: 'cursor-composer-2',
      prompt: 'SECRET_PROMPT_MUST_NEVER_BE_STORED',
      usage: { input_tokens: 45_000, output_tokens: 15_000, cached_tokens: 5_000 },
    })}\n`)

    const buckets = collectLocalCursorUsage({ homeDir: fakeHome, lookbackHours: 24 })
    expect(buckets.length).toBe(1)
    expect(buckets[0]?.totalTokens).toBe(65_000)
    expect(JSON.stringify(buckets)).not.toContain('SECRET_PROMPT_MUST_NEVER_BE_STORED')
    expect(collectLocalAiUsage('cursor-ide', { homeDir: fakeHome, lookbackHours: 24 }).length).toBe(1)

    const db = openDashboardDb(dbPath)
    seedDashboardDatabase(db)
    const glenn = listTeamMembers(db)[1]!
    const { account, ingestToken } = createAiAccount(db, {
      memberId: glenn.id,
      provider: 'cursor',
      connectionMode: 'local_cli',
      label: 'Glenn · Cursor',
    })

    const pushRes = await handleDashboardApiRequest(new Request(`http://localhost/api/ai-accounts/${account.id}/usage`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${ingestToken}`,
      },
      body: JSON.stringify({ snapshots: buckets }),
    }), db)
    expect(pushRes.status).toBe(200)

    const lb = buildAiLeaderboard(db, { window: '24h' })
    const cursorSummary = lb.providers.find(p => p.provider === 'cursor')
    expect(cursorSummary?.tokensRaw).toBe(65_000)
  })
})
