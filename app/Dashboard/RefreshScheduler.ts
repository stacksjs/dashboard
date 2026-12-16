import type { Database } from 'bun:sqlite'
import { getBoardBySlug, listBoards } from './Database'
import { tileBus } from './TileBus'
import { refreshTileByKey } from './TileRegistry'

let loopTimer: ReturnType<typeof setInterval> | null = null
let tickInFlight = false

/**
 * Background auto-refresh loop that honors each tile's `refreshIntervalSeconds`
 * and broadcasts fresh payloads over SSE (`tileBus`) to all Web, macOS, and Apple TV clients.
 */
export function startTileRefreshLoop(db: Database, checkEveryMs = 30_000): () => void {
  if (loopTimer) return () => stopTileRefreshLoop()

  const tick = async () => {
    if (tickInFlight) return
    tickInFlight = true
    try {
      const now = Date.now()
      for (const summary of listBoards(db)) {
        const board = getBoardBySlug(db, summary.slug)
        if (!board) continue
        for (const tile of board.tiles) {
          const intervalMs = Math.max(15, tile.refreshIntervalSeconds) * 1000
          const lastMs = tile.lastFetchedAt ? Date.parse(tile.lastFetchedAt) : 0
          if (!lastMs || now - lastMs >= intervalMs) {
            const updated = await refreshTileByKey(db, board.slug, tile.tileKey)
            if (updated) {
              tileBus.publish({
                type: 'tile.updated',
                boardSlug: board.slug,
                tileKey: updated.tileKey,
                revision: updated.revision,
                payload: updated,
              })
            }
          }
        }
      }
    }
    catch {}
    finally {
      tickInFlight = false
    }
  }

  loopTimer = setInterval(() => { void tick() }, checkEveryMs)
  if (typeof (loopTimer as any).unref === 'function') (loopTimer as any).unref()
  return () => stopTileRefreshLoop()
}

export function stopTileRefreshLoop(): void {
  if (loopTimer) {
    clearInterval(loopTimer)
    loopTimer = null
  }
}
