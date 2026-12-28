import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { handleDashboardApiRequest } from '../../app/Dashboard/ApiHandler'
import {
  getIntegrationSecret,
  openDashboardDb,
  saveIntegration,
  seedDashboardDatabase,
} from '../../app/Dashboard/Database'
import { extractUpcomingCalendarEvents, parseIcsEvents } from '../../app/Dashboard/IcsParser'
import {
  fetchCalendarTileData,
  fetchGitHubActivityData,
  resolveGithubToken,
} from '../../app/Dashboard/TileRegistry'

const tmpDir = mkdtempSync(join(os.tmpdir(), 'stacks-integrations-test-'))
const dbPath = join(tmpDir, 'dashboard.sqlite')

afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true })
})

describe('Encrypted Integrations, Live Tile Fetchers & ICS Parser', () => {
  test('parses folded ICS feeds, skips cancelled events, and formats upcoming countdowns', () => {
    const ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'SUMMARY:Stacks Core Sync\\, Weekly',
      '  Architecture Review',
      'LOCATION:LA Studio\\; Room 1',
      'DTSTART:20261228T100000Z',
      'DTEND:20261228T110000Z',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'SUMMARY:Cancelled Standup',
      'STATUS:CANCELLED',
      'DTSTART:20261228T120000Z',
      'DTEND:20261228T123000Z',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'SUMMARY:Apple TV Release Demo',
      'LOCATION:Zoom',
      'DTSTART:20261228T133000Z',
      'DTEND:20261228T143000Z',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'SUMMARY:Past Event',
      'DTSTART:20261227T080000Z',
      'DTEND:20261227T090000Z',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n')

    const parsed = parseIcsEvents(ics)
    expect(parsed.length).toBe(3)
    expect(parsed[1]?.title).toBe('Stacks Core Sync, Weekly Architecture Review')
    expect(parsed[1]?.location).toBe('LA Studio; Room 1')

    const now = new Date('2026-12-28T10:15:00Z')
    const upcoming = extractUpcomingCalendarEvents(ics, now, 4)
    expect(upcoming.length).toBe(2)
    expect(upcoming[0]?.title).toBe('Stacks Core Sync, Weekly Architecture Review')
    expect(upcoming[0]?.live).toBe(true)
    expect(upcoming[0]?.startsIn).toBe('Live')
    expect(upcoming[1]?.title).toBe('Apple TV Release Demo')
    expect(upcoming[1]?.live).toBe(false)
    expect(upcoming[1]?.startsIn).toBe('in 3h')
  })

  test('resolves encrypted GitHub token from SQLite and fetches live GitHub activity & Calendar feed', async () => {
    const db = openDashboardDb(dbPath)
    seedDashboardDatabase(db)

    saveIntegration(db, 'github', 'Stacks Org Token', {}, 'ghp_live_encrypted_token_4242')
    expect(getIntegrationSecret(db, 'github')).toBe('ghp_live_encrypted_token_4242')
    expect(resolveGithubToken(db)).toBe('ghp_live_encrypted_token_4242')

    const seenAuthHeaders: string[] = []
    const ghData = await fetchGitHubActivityData(
      'stacksjs/dashboard',
      resolveGithubToken(db),
      { repo: 'stacksjs/dashboard', stars: 10, openPrs: 0, prs: [] },
      async (url, opts) => {
        if (opts?.headers?.Authorization) seenAuthHeaders.push(opts.headers.Authorization)
        if (url.endsWith('/pulls?state=open&sort=updated&direction=desc&per_page=4')) {
          return {
            status: 200,
            ok: true,
            durationMs: 12,
            body: JSON.stringify([
              { number: 99, title: 'feat: live AI leaderboard', user: { login: 'chrisbbreuer' }, draft: false, updated_at: new Date().toISOString() },
            ]),
          }
        }
        if (url.endsWith('/releases/latest')) {
          return { status: 200, ok: true, durationMs: 10, body: JSON.stringify({ tag_name: 'v1.0.0-rc.2' }) }
        }
        return { status: 200, ok: true, durationMs: 10, body: JSON.stringify({ stargazers_count: 5120 }) }
      },
    )

    expect(seenAuthHeaders.every(h => h === 'Bearer ghp_live_encrypted_token_4242')).toBe(true)
    expect(ghData.stars).toBe(5120)
    expect(ghData.latestRelease).toBe('v1.0.0-rc.2')
    expect(ghData.openPrs).toBe(1)

    const calRes = await fetchCalendarTileData(
      'https://calendar.example.com/team.ics',
      { events: [] },
      async () => ({
        status: 200,
        ok: true,
        durationMs: 15,
        body: [
          'BEGIN:VCALENDAR',
          'BEGIN:VEVENT',
          'SUMMARY:Wallboard Launch',
          'LOCATION:HQ',
          'DTSTART:20261228T110000Z',
          'DTEND:20261228T120000Z',
          'END:VEVENT',
          'END:VCALENDAR',
        ].join('\r\n'),
      }),
      new Date('2026-12-28T10:30:00Z'),
    )

    expect(calRes.eventCount).toBe(1)
    expect((calRes.data.events as Array<{ title: string; startsIn: string }>)[0]?.title).toBe('Wallboard Launch')
    expect((calRes.data.events as Array<{ title: string; startsIn: string }>)[0]?.startsIn).toBe('in 30m')
  })

  test('exposes masked integration CRUD, blocks SSRF calendar URLs, and enforces webhook bearer token when configured', async () => {
    const db = openDashboardDb(dbPath)
    seedDashboardDatabase(db)

    // SSRF guard on calendar ICS URL
    const ssrfRes = await handleDashboardApiRequest(new Request('http://localhost/api/integrations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: 'calendar',
        label: 'Blocked Metadata',
        secret: 'http://169.254.169.254/latest/meta-data/',
      }),
    }), db)
    expect(ssrfRes.status).toBe(422)

    // Save webhook bearer token
    const rawWebhookToken = 'whsec_stacks_live_token_998877'
    const saveRes = await handleDashboardApiRequest(new Request('http://localhost/api/integrations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: 'webhook',
        label: 'Production Webhook Secret',
        secret: rawWebhookToken,
      }),
    }), db)
    expect(saveRes.status).toBe(200)
    const savedBody = await saveRes.json() as { integration: { id: number; secretHint: string } }
    expect(savedBody.integration.secretHint).not.toContain(rawWebhookToken)

    // GET /api/integrations never leaks raw secrets
    const listRes = await handleDashboardApiRequest(new Request('http://localhost/api/integrations'), db)
    expect(listRes.status).toBe(200)
    const listText = await listRes.text()
    expect(listText).not.toContain(rawWebhookToken)
    expect(listText).not.toContain('ghp_live_encrypted_token_4242')

    // Webhook push without token -> 401
    const unauthPush = await handleDashboardApiRequest(new Request('http://localhost/api/tiles/analytics-hq/push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ board: 'studio', data: { views24h: '300k' } }),
    }), db)
    expect(unauthPush.status).toBe(401)

    // Webhook push with wrong token -> 401
    const wrongPush = await handleDashboardApiRequest(new Request('http://localhost/api/tiles/analytics-hq/push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer wrong-token' },
      body: JSON.stringify({ board: 'studio', data: { views24h: '300k' } }),
    }), db)
    expect(wrongPush.status).toBe(401)

    // Webhook push with valid bearer token -> 200
    const okPush = await handleDashboardApiRequest(new Request('http://localhost/api/tiles/analytics-hq/push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${rawWebhookToken}` },
      body: JSON.stringify({ board: 'studio', data: { views24h: '300k' } }),
    }), db)
    expect(okPush.status).toBe(200)

    // Test endpoint confirms active webhook integration
    const testRes = await handleDashboardApiRequest(new Request(`http://localhost/api/integrations/${savedBody.integration.id}/test`, {
      method: 'POST',
    }), db)
    expect(testRes.status).toBe(200)
    const testJson = await testRes.json() as { ok: boolean }
    expect(testJson.ok).toBe(true)

    // Delete webhook integration -> push works without bearer again
    const delRes = await handleDashboardApiRequest(new Request(`http://localhost/api/integrations/${savedBody.integration.id}`, {
      method: 'DELETE',
    }), db)
    expect(delRes.status).toBe(200)

    const openPush = await handleDashboardApiRequest(new Request('http://localhost/api/tiles/analytics-hq/push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ board: 'studio', data: { views24h: '310k' } }),
    }), db)
    expect(openPush.status).toBe(200)
  })
})
