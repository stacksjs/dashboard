import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import { join, resolve } from 'node:path'
import { handleDashboardApiRequest } from '../../app/Dashboard/ApiHandler'
import {
  createAiAccount,
  listTeamMembers,
  openDashboardDb,
  seedDashboardDatabase,
} from '../../app/Dashboard/Database'

const tmpDir = mkdtempSync(join(os.tmpdir(), 'stacks-security-parity-test-'))
const dbPath = join(tmpDir, 'dashboard.sqlite')

afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true })
})

function extractRegisteredRoutes(filePath: string, stripApiPrefix: boolean): string[] {
  const src = readFileSync(filePath, 'utf8')
  const matches = [...src.matchAll(/route\.(get|post|patch|put|delete)\(\s*'([^']+)'/g)]
  return matches
    .map((m) => {
      const method = m[1]!.toUpperCase()
      let path = m[2]!
      if (stripApiPrefix && path.startsWith('/api/')) path = path.slice(4)
      return `${method} ${path}`
    })
    .sort()
}

describe('Desktop Agent Route Parity & Optional DASHBOARD_API_TOKEN Auth', () => {
  test('keeps app/Desktop/Agent.ts and routes/api.ts in exact 1-to-1 route parity', () => {
    const webRoutes = extractRegisteredRoutes(resolve(process.cwd(), 'routes/api.ts'), false)
    const agentRoutes = extractRegisteredRoutes(resolve(process.cwd(), 'app/Desktop/Agent.ts'), true)

    expect(webRoutes.length).toBeGreaterThan(25)
    expect(agentRoutes).toEqual(webRoutes)
  })

  test('enforces DASHBOARD_API_TOKEN on admin/write routes while preserving wallboard reads, TV pairing start, and per-account AI ingest', async () => {
    const db = openDashboardDb(dbPath)
    seedDashboardDatabase(db)

    const adminToken = 'sd_admin_lan_secret_778899'
    const opts = { adminToken }

    // Health reports authRequired: true without leaking the token
    const healthRes = await handleDashboardApiRequest(new Request('http://localhost/api/health'), db, opts)
    expect(healthRes.status).toBe(200)
    const healthText = await healthRes.text()
    expect(healthText).not.toContain(adminToken)
    expect((JSON.parse(healthText) as { authRequired: boolean }).authRequired).toBe(true)

    // Public wallboard read & Apple TV pairing start stay open for displays
    expect((await handleDashboardApiRequest(new Request('http://localhost/api/boards/studio'), db, opts)).status).toBe(200)
    expect((await handleDashboardApiRequest(new Request('http://localhost/api/ai-leaderboard'), db, opts)).status).toBe(200)
    expect((await handleDashboardApiRequest(new Request('http://localhost/api/tv/pair/start', { method: 'POST' }), db, opts)).status).toBe(200)

    // Protected inventory & mutating routes reject unauthenticated / wrong tokens with 401
    expect((await handleDashboardApiRequest(new Request('http://localhost/api/integrations'), db, opts)).status).toBe(401)
    expect((await handleDashboardApiRequest(new Request('http://localhost/api/ai-accounts'), db, opts)).status).toBe(401)
    expect((await handleDashboardApiRequest(new Request('http://localhost/api/boards', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer wrong' },
      body: JSON.stringify({ slug: 'blocked', name: 'Blocked' }),
    }), db, opts)).status).toBe(401)
    expect((await handleDashboardApiRequest(new Request('http://localhost/api/tiles/analytics-hq/push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ board: 'studio', data: { views24h: '1k' } }),
    }), db, opts)).status).toBe(401)

    // Valid Authorization: Bearer, X-Dashboard-Token, and dashboard_api_token cookie all unlock admin routes
    expect((await handleDashboardApiRequest(new Request('http://localhost/api/integrations', {
      headers: { Authorization: `Bearer ${adminToken}` },
    }), db, opts)).status).toBe(200)

    expect((await handleDashboardApiRequest(new Request('http://localhost/api/ai-accounts', {
      headers: { 'X-Dashboard-Token': adminToken },
    }), db, opts)).status).toBe(200)

    expect((await handleDashboardApiRequest(new Request('http://localhost/api/team-members', {
      headers: { Cookie: `dashboard_api_token=${encodeURIComponent(adminToken)}` },
    }), db, opts)).status).toBe(200)

    // Per-account local CLI ingest token still works independently when DASHBOARD_API_TOKEN is set
    const member = listTeamMembers(db)[0]!
    const { account, ingestToken } = createAiAccount(db, {
      memberId: member.id,
      provider: 'claude',
      connectionMode: 'local_cli',
      label: 'Protected CLI',
    })
    const ingestRes = await handleDashboardApiRequest(new Request(`http://localhost/api/ai-accounts/${account.id}/usage`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${ingestToken}`,
      },
      body: JSON.stringify({
        snapshots: [{
          bucketStart: new Date().toISOString(),
          model: 'claude-sonnet-4-6',
          inputTokens: 10_000,
          outputTokens: 5_000,
        }],
      }),
    }), db, opts)
    expect(ingestRes.status).toBe(200)
  })
})
