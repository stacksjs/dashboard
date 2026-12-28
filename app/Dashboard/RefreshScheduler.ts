import type { Database } from 'bun:sqlite'
import { collectOptInLocalAiAccounts } from './AiSyncService'
import { getBoardBySlug, listBoards } from './Database'
import { refreshTileByKey } from './TileRegistry'

let loopTimer: ReturnType<typeof setInterval> | null = null
let localAiTimer: ReturnType<typeof setInterval> | null = null
let tickInFlight = false
let localAiTickInFlight = false

/**
 * Background auto-refresh loop that honors each tile's `refreshIntervalSeconds`
 * (including Cloud Admin API AI usage polling via `ai-token-usage`) and broadcasts
 * fresh payloads over SSE (`tileBus`) to all Web, macOS, iOS, and Apple TV clients.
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
            // refreshTileByKey persists via putTileData, which publishes tile.updated on tileBus.
            await refreshTileByKey(db, board.slug, tile.tileKey)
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

/**
 * Opt-in background loop for the macOS Desktop Agent to collect local aggregate
 * Claude Code / Codex CLI / Antigravity token counts (NEVER prompt contents).
 */
export function startLocalAiCollectorLoop(db: Database, everyMs = 120_000): () => void {
  if (localAiTimer) return () => stopLocalAiCollectorLoop()

  const tick = async () => {
    if (localAiTickInFlight) return
    localAiTickInFlight = true
    try {
      await collectOptInLocalAiAccounts(db)
    }
    catch {}
    finally {
      localAiTickInFlight = false
    }
  }

  localAiTimer = setInterval(() => { void tick() }, everyMs)
  if (typeof (localAiTimer as any).unref === 'function') (localAiTimer as any).unref()
  return () => stopLocalAiCollectorLoop()
}

export function stopLocalAiCollectorLoop(): void {
  if (localAiTimer) {
    clearInterval(localAiTimer)
    localAiTimer = null
  }
}
