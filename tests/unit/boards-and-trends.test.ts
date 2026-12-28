import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { handleDashboardApiRequest } from '../../app/Dashboard/ApiHandler'
import {
  buildAiLeaderboard,
  createAiAccount,
  listTeamMembers,
  openDashboardDb,
  recordAiUsageSnapshots,
  seedDashboardDatabase,
} from '../../app/Dashboard/Database'

const tmpDir = mkdtempSync(join(os.tmpdir(), 'stacks-boards-trends-test-'))
const dbPath = join(tmpDir, 'dashboard.sqlite')

afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true })
})

describe('Multi-Board & Tile CRUD + Leaderboard Daily Trends, Streaks & Model Breakdown', () => {
  test('creates boards, enforces tile grid collision & type validation, and deletes tiles cleanly', async () => {
    const db = openDashboardDb(dbPath)
    seedDashboardDatabase(db)

    // Create new board
    const createRes = await handleDashboardApiRequest(new Request('http://localhost/api/boards', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slug: 'mobile-team',
        name: 'Mobile Team',
        columns: 4,
        rows: 3,
        theme: 'dark',
        rotationSeconds: 45,
      }),
    }), db)
    expect(createRes.status).toBe(201)
    const created = await createRes.json() as { board: { slug: string; columns: number; rotationSeconds: number } }
    expect(created.board.slug).toBe('mobile-team')
    expect(created.board.columns).toBe(4)
    expect(created.board.rotationSeconds).toBe(45)

    // Duplicate slug -> 409
    const dupRes = await handleDashboardApiRequest(new Request('http://localhost/api/boards', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug: 'mobile-team', name: 'Duplicate' }),
    }), db)
    expect(dupRes.status).toBe(409)

    // Unknown tile type -> 422
    const badTypeRes = await handleDashboardApiRequest(new Request('http://localhost/api/boards/mobile-team/tiles', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'nonexistent-tile', title: 'Bad', position: 'a1:a1' }),
    }), db)
    expect(badTypeRes.status).toBe(422)

    // Add valid tile
    const addRes = await handleDashboardApiRequest(new Request('http://localhost/api/boards/mobile-team/tiles', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'world-clocks',
        title: 'Studio Clocks',
        position: 'a1:b1',
      }),
    }), db)
    expect(addRes.status).toBe(201)
    const added = await addRes.json() as { tile: { id: number; tileKey: string; position: string } }
    expect(added.tile.position).toBe('a1:b1')

    // Colliding tile -> 409
    const collideRes = await handleDashboardApiRequest(new Request('http://localhost/api/boards/mobile-team/tiles', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'metrics-sparkline',
        title: 'Overlaps B1',
        position: 'b1:c1',
      }),
    }), db)
    expect(collideRes.status).toBe(409)

    // Delete tile -> 200, second delete -> 404
    const delRes = await handleDashboardApiRequest(new Request(`http://localhost/api/tiles/${added.tile.id}`, {
      method: 'DELETE',
    }), db)
    expect(delRes.status).toBe(200)

    const delAgain = await handleDashboardApiRequest(new Request(`http://localhost/api/tiles/${added.tile.id}`, {
      method: 'DELETE',
    }), db)
    expect(delAgain.status).toBe(404)
  })

  test('computes dailyTrend, modelBreakdown, streakDays, and topModel on AI leaderboard', () => {
    const db = openDashboardDb(dbPath)
    seedDashboardDatabase(db)

    const members = listTeamMembers(db)
    const chris = members[0]!
    const { account: claudeAcct } = createAiAccount(db, {
      memberId: chris.id,
      provider: 'claude',
      connectionMode: 'local_cli',
      label: 'Chris Claude',
    })
    const { account: codexAcct } = createAiAccount(db, {
      memberId: chris.id,
      provider: 'codex',
      connectionMode: 'local_cli',
      label: 'Chris Codex',
    })

    const now = new Date('2026-12-28T14:00:00Z')
    const dayIso = (daysAgo: number) => new Date(now.getTime() - daysAgo * 86_400_000).toISOString()

    // 3 consecutive days (today, yesterday, 2 days ago)
    recordAiUsageSnapshots(db, claudeAcct.id, [
      { bucketStart: dayIso(0), model: 'claude-opus-4-6', inputTokens: 300_000, outputTokens: 100_000, totalTokens: 400_000, estimatedCostUsd: 12.0 },
      { bucketStart: dayIso(1), model: 'claude-sonnet-4-6', inputTokens: 150_000, outputTokens: 50_000, totalTokens: 200_000, estimatedCostUsd: 1.2 },
      { bucketStart: dayIso(2), model: 'claude-sonnet-4-6', inputTokens: 100_000, outputTokens: 20_000, totalTokens: 120_000, estimatedCostUsd: 0.6 },
    ])
    recordAiUsageSnapshots(db, codexAcct.id, [
      { bucketStart: dayIso(0), model: 'gpt-5-codex', inputTokens: 150_000, outputTokens: 50_000, totalTokens: 200_000, estimatedCostUsd: 0.9 },
    ])

    const lb7 = buildAiLeaderboard(db, { window: '7d', now })
    expect(lb7.dailyTrend.length).toBe(7)
    expect(lb7.dailyTrend[6]?.tokensRaw).toBe(600_000)
    expect(lb7.dailyTrend[6]?.pct).toBe(100)
    expect(lb7.dailyTrend[5]?.tokensRaw).toBe(200_000)
    expect(lb7.dailyTrend[4]?.tokensRaw).toBe(120_000)

    expect(lb7.modelBreakdown.length).toBe(3)
    expect(lb7.modelBreakdown[0]?.model).toBe('claude-opus-4-6')
    expect(lb7.modelBreakdown[0]?.tokensRaw).toBe(400_000)
    expect(lb7.modelBreakdown[1]?.model).toBe('claude-sonnet-4-6')
    expect(lb7.modelBreakdown[1]?.tokensRaw).toBe(320_000)
    expect(lb7.modelBreakdown[2]?.model).toBe('gpt-5-codex')

    const rankedChris = lb7.members.find(m => m.id === chris.id)!
    expect(rankedChris.streakDays).toBe(3)
    expect(rankedChris.topModel).toBe('claude-opus-4-6')

    const lb30 = buildAiLeaderboard(db, { window: '30d', now })
    expect(lb30.dailyTrend.length).toBe(14)
  })
})
