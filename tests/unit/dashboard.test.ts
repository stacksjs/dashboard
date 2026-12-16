import { describe, expect, test } from 'bun:test'
import { handleDashboardApiRequest } from '../../app/Dashboard/ApiHandler'
import { openDashboardDb, seedDashboardDatabase } from '../../app/Dashboard/Database'
import { detectGridCollisions, parseGridPosition } from '../../app/Dashboard/GridPosition'
import { assertSafeUrl } from '../../app/Dashboard/SafeFetch'
import { decryptSecret, encryptSecret, generatePairingCode } from '../../app/Dashboard/SecretCipher'
import { resolveBoardTheme, resolveSolarTheme } from '../../app/Dashboard/SolarTheme'
import { tileBus } from '../../app/Dashboard/TileBus'

describe('Stacks Dashboard Core & API', () => {
  test('parseGridPosition & detectGridCollisions enforce valid Spatie layouts', () => {
    const pos = parseGridPosition('a1:b2')
    expect(pos.css).toEqual({ gridColumn: '1 / 3', gridRow: '1 / 3' })
    expect(pos.colSpan).toBe(2)
    expect(pos.rowSpan).toBe(2)

    const collisions = detectGridCollisions([
      { id: 't1', position: 'a1:b2' },
      { id: 't2', position: 'b2:c3' },
    ], 5, 4)
    expect(collisions.length).toBe(1)
    expect(collisions[0]?.cell).toBe('b2')
  })

  test('SolarTheme resolves daytime light and nighttime dark accurately', () => {
    // San Francisco noon UTC-8 -> 20:00 UTC (sun well above horizon)
    const noon = resolveSolarTheme(37.7749, -122.4194, new Date('2026-06-15T20:00:00Z'))
    expect(noon.resolvedTheme).toBe('light')
    expect(noon.sunElevationDeg).toBeGreaterThan(20)

    // San Francisco midnight -> 08:00 UTC (sun well below horizon)
    const midnight = resolveSolarTheme(37.7749, -122.4194, new Date('2026-06-15T08:00:00Z'))
    expect(midnight.resolvedTheme).toBe('dark')
    expect(midnight.sunElevationDeg).toBeLessThan(-10)

    expect(resolveBoardTheme('dark').resolvedTheme).toBe('dark')
    expect(resolveBoardTheme('light').resolvedTheme).toBe('light')
  })

  test('SecretCipher encrypts/decrypts AES-256-GCM secrets and generates readable TV codes', () => {
    const secret = 'ghp_super_secret_token_12345'
    const enc = encryptSecret(secret, 'unit-test-key')
    expect(enc).not.toContain(secret)
    expect(decryptSecret(enc, 'unit-test-key')).toBe(secret)

    const code = generatePairingCode()
    expect(code).toMatch(/^[ABCDEFGHJKMNPQRSTVWXYZ23456789]{6}$/)
  })

  test('SafeFetch blocks SSRF metadata and local hosts by default', () => {
    expect(() => assertSafeUrl('http://169.254.169.254/latest/meta-data')).toThrow()
    expect(() => assertSafeUrl('http://127.0.0.1:3280/api/health')).toThrow()
    expect(assertSafeUrl('https://api.open-meteo.com/v1/forecast').hostname).toBe('api.open-meteo.com')
  })

  test('API serves seeded boards, handles webhook push with live TileBus broadcast, and completes Apple TV pairing', async () => {
    const db = openDashboardDb(':memory:')
    seedDashboardDatabase(db)

    // 1. Boards list & studio board
    const boardsRes = await handleDashboardApiRequest(new Request('http://localhost/api/boards'), db)
    expect(boardsRes.status).toBe(200)
    const boardsJson = await boardsRes.json() as { boards: Array<{ slug: string }> }
    expect(boardsJson.boards.map(b => b.slug)).toEqual(['studio', 'ops'])

    const studioRes = await handleDashboardApiRequest(new Request('http://localhost/api/boards/studio'), db)
    const studio = await studioRes.json() as { tiles: Array<{ tileKey: string; position: string }> }
    expect(studio.tiles.length).toBe(10)
    expect(studio.tiles.map(t => t.tileKey)).toEqual([
      'time-weather', 'chris-work', 'glenn-work', 'ai-tokens', 'analytics-hq', 'uptime', 'tickets', 'log-hq', 'downloads', 'now-playing',
    ])

    // 2. Webhook push broadcasts live SSE event on TileBus
    let receivedEvent: string | null = null
    const unsub = tileBus.subscribe('studio', (ev) => { receivedEvent = `${ev.type}:${ev.tileKey}` })
    const pushRes = await handleDashboardApiRequest(new Request('http://localhost/api/tiles/ai-tokens/push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        board: 'studio',
        data: { totalTokens: '15.2M', totalCost: '$44.10', delta: '+21.4%', series: [8.2, 9.5, 11.1, 15.2] },
        metric: { key: 'ai_tokens_m', value: 15.2 },
      }),
    }), db)
    unsub()
    expect(pushRes.status).toBe(200)
    expect(receivedEvent).toBe('tile.updated:ai-tokens')

    // 3. Apple TV 6-digit pairing lifecycle
    const startRes = await handleDashboardApiRequest(new Request('http://localhost/api/tv/pair/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceName: 'Living Room Apple TV 4K', platform: 'tvos' }),
    }), db)
    const { code } = await startRes.json() as { code: string }
    expect(code.length).toBe(6)

    const confirmRes = await handleDashboardApiRequest(new Request(`http://localhost/api/tv/pair/${code}/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ boardSlug: 'ops' }),
    }), db)
    expect(confirmRes.status).toBe(200)

    const pollRes = await handleDashboardApiRequest(new Request(`http://localhost/api/tv/pair/${code}/status`), db)
    const paired = await pollRes.json() as { status: string; boardSlug: string; token?: string }
    expect(paired.status).toBe('paired')
    expect(paired.boardSlug).toBe('ops')
    expect(paired.token?.startsWith('sd_tv_')).toBe(true)

    // Second poll never re-leaks plaintext token
    const pollAgain = await handleDashboardApiRequest(new Request(`http://localhost/api/tv/pair/${code}/status`), db)
    const againJson = await pollAgain.json() as { status: string; token?: string }
    expect(againJson.status).toBe('paired')
    expect(againJson.token).toBeUndefined()
  })
})
