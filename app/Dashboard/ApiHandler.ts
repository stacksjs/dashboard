import type { Database } from 'bun:sqlite'
import {
  confirmDevicePairing,
  getBoardBySlug,
  listBoards,
  openDashboardDb,
  pollDevicePairing,
  putTileData,
  recordTileSnapshot,
  saveIntegration,
  seedDashboardDatabase,
  startDevicePairing,
  updateTilePosition,
} from './Database'
import { resolveBoardTheme } from './SolarTheme'
import { tileBus } from './TileBus'
import { listTileDefinitions, refreshBoardTiles, refreshTileByKey } from './TileRegistry'

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'private, no-store',
    },
  })
}

/**
 * Shared Dashboard API & SSE router used by both the Stacks Web/API server
 * (`routes/api.ts`) and the embedded macOS Desktop Agent (`app/Desktop/Agent.ts`).
 */
export async function handleDashboardApiRequest(req: Request, dbInstance?: Database): Promise<Response> {
  const db = dbInstance ?? openDashboardDb()
  seedDashboardDatabase(db)

  const url = new URL(req.url)
  const path = url.pathname.replace(/\/+$/, '') || '/'
  const method = req.method.toUpperCase()

  if (method === 'GET' && path === '/api/health') {
    return json({ ok: true, app: 'Stacks Dashboard', version: '0.1.0', timestamp: new Date().toISOString() })
  }

  if (method === 'GET' && path === '/api/tile-definitions') {
    return json({ definitions: listTileDefinitions() })
  }

  if (method === 'GET' && path === '/api/boards') {
    const boards = listBoards(db).map((b) => {
      const theme = resolveBoardTheme(b.theme, b.autoThemeLat, b.autoThemeLng)
      return { ...b, resolvedTheme: theme.resolvedTheme, solar: theme.solar }
    })
    return json({ boards })
  }

  const streamMatch = /^\/api\/boards\/([a-z0-9-]+)\/stream$/i.exec(path)
  if (method === 'GET' && streamMatch) {
    const slug = streamMatch[1]!
    const encoder = new TextEncoder()
    let unsubscribe: (() => void) | null = null
    let heartbeat: ReturnType<typeof setInterval> | null = null

    const stream = new ReadableStream({
      start(controller) {
        const send = (event: string, data: unknown, id?: number) => {
          const lines = [
            id !== undefined ? `id: ${id}` : '',
            `event: ${event}`,
            `data: ${JSON.stringify(data)}`,
            '',
            '',
          ].filter(Boolean).join('\n')
          controller.enqueue(encoder.encode(lines))
        }

        const board = getBoardBySlug(db, slug)
        if (board) send('board.snapshot', board)

        unsubscribe = tileBus.subscribe(slug, (ev) => {
          send(ev.type, ev.payload, ev.revision)
        })
        heartbeat = setInterval(() => {
          try { controller.enqueue(encoder.encode(': heartbeat\n\n')) }
          catch {}
        }, 15_000)
      },
      cancel() {
        unsubscribe?.()
        if (heartbeat) clearInterval(heartbeat)
      },
    })

    return new Response(stream, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'private, no-store',
        'Connection': 'keep-alive',
      },
    })
  }

  const refreshBoardMatch = /^\/api\/boards\/([a-z0-9-]+)\/refresh$/i.exec(path)
  if (method === 'POST' && refreshBoardMatch) {
    const tiles = await refreshBoardTiles(db, refreshBoardMatch[1]!)
    return json({ ok: true, refreshed: tiles.length, tiles })
  }

  const boardMatch = /^\/api\/boards\/([a-z0-9-]+)$/i.exec(path)
  if (method === 'GET' && boardMatch) {
    const board = getBoardBySlug(db, boardMatch[1]!)
    if (!board) return json({ error: 'Board not found' }, 404)
    const theme = resolveBoardTheme(board.theme, board.autoThemeLat, board.autoThemeLng)
    return json({ ...board, resolvedTheme: theme.resolvedTheme, solar: theme.solar })
  }

  if (method === 'PATCH' && boardMatch) {
    const slug = boardMatch[1]!
    const body = await req.json() as Partial<{ theme: string; rotationSeconds: number; autoThemeLat: number; autoThemeLng: number }>
    if (body.theme && ['light', 'dark', 'device', 'auto'].includes(body.theme)) {
      db.query('UPDATE boards SET theme = ?, updated_at = datetime(\'now\') WHERE slug = ?').run(body.theme, slug)
      const board = getBoardBySlug(db, slug)
      if (board) {
        const theme = resolveBoardTheme(board.theme, board.autoThemeLat, board.autoThemeLng)
        tileBus.publish({ type: 'theme.changed', boardSlug: slug, revision: Date.now(), payload: theme, timestamp: new Date().toISOString() })
      }
    }
    if (typeof body.rotationSeconds === 'number')
      db.query('UPDATE boards SET rotation_seconds = ?, updated_at = datetime(\'now\') WHERE slug = ?').run(Math.max(0, body.rotationSeconds), slug)
    const updated = getBoardBySlug(db, slug)
    return updated ? json(updated) : json({ error: 'Board not found' }, 404)
  }

  const tilePosMatch = /^\/api\/tiles\/(\d+)\/position$/i.exec(path)
  if (method === 'PATCH' && tilePosMatch) {
    const body = await req.json() as { position: string }
    const result = updateTilePosition(db, Number(tilePosMatch[1]), body.position)
    if (result.collisions) return json({ error: 'Tile position collides with an existing tile', collisions: result.collisions }, 409)
    return json({ ok: true, tile: result.tile })
  }

  const tileRefreshMatch = /^\/api\/boards\/([a-z0-9-]+)\/tiles\/([a-z0-9-]+)\/refresh$/i.exec(path)
  if (method === 'POST' && tileRefreshMatch) {
    const tile = await refreshTileByKey(db, tileRefreshMatch[1]!, tileRefreshMatch[2]!)
    return tile ? json({ ok: true, tile }) : json({ error: 'Tile not found' }, 404)
  }

  // Webhook Ingest: POST /api/tiles/:key/push
  const webhookMatch = /^\/api\/tiles\/([a-z0-9-]+)\/push$/i.exec(path)
  if (method === 'POST' && webhookMatch) {
    const tileKey = webhookMatch[1]!
    const body = await req.json() as { board?: string; data: Record<string, unknown>; metric?: { key: string; value: number } }
    const boardSlug = body.board || 'studio'
    const tile = putTileData(db, boardSlug, tileKey, body.data ?? {}, 'ok', null)
    if (!tile) return json({ error: `Tile "${tileKey}" not found on board "${boardSlug}"` }, 404)
    if (body.metric) recordTileSnapshot(db, tile.id, body.metric.key, body.metric.value)
    return json({ ok: true, tile })
  }

  if (method === 'POST' && path === '/api/integrations') {
    const body = await req.json() as { provider: string; label: string; config?: Record<string, unknown>; secret?: string }
    const saved = saveIntegration(db, body.provider, body.label, body.config ?? {}, body.secret)
    return json({ ok: true, integration: saved })
  }

  // Apple TV Zero-Typing 6-Digit Pairing
  if (method === 'POST' && path === '/api/tv/pair/start') {
    const body = await req.json().catch(() => ({})) as { deviceName?: string; platform?: 'tvos' | 'macos' }
    return json(startDevicePairing(db, body.deviceName ?? 'Apple TV', body.platform ?? 'tvos'))
  }

  const pairStatusMatch = /^\/api\/tv\/pair\/([A-Za-z0-9-]+)\/status$/i.exec(path)
  if (method === 'GET' && pairStatusMatch) {
    return json(pollDevicePairing(db, pairStatusMatch[1]!))
  }

  const pairConfirmMatch = /^\/api\/tv\/pair\/([A-Za-z0-9-]+)\/confirm$/i.exec(path)
  if (method === 'POST' && pairConfirmMatch) {
    const body = await req.json().catch(() => ({})) as { boardSlug?: string }
    const res = confirmDevicePairing(db, pairConfirmMatch[1]!, body.boardSlug ?? 'studio')
    return json(res, res.ok ? 200 : 400)
  }

  return json({ error: 'Not found' }, 404)
}
