export interface TileBusEvent {
  type: 'tile.updated' | 'board.updated' | 'theme.changed' | 'tile.error' | 'leaderboard.updated'
  boardSlug: string
  tileKey?: string
  revision: number
  payload: unknown
  timestamp: string
}

type Listener = (event: TileBusEvent) => void

class TileEventBus {
  private listeners = new Map<string, Set<Listener>>()
  private globalListeners = new Set<Listener>()

  subscribe(boardSlug: string, listener: Listener): () => void {
    let set = this.listeners.get(boardSlug)
    if (!set) {
      set = new Set()
      this.listeners.set(boardSlug, set)
    }
    set.add(listener)
    return () => {
      set?.delete(listener)
      if (set?.size === 0) this.listeners.delete(boardSlug)
    }
  }

  subscribeAll(listener: Listener): () => void {
    this.globalListeners.add(listener)
    return () => { this.globalListeners.delete(listener) }
  }

  publish(event: TileBusEvent): void {
    const boardSet = this.listeners.get(event.boardSlug)
    if (boardSet) {
      for (const fn of boardSet) {
        try { fn(event) }
        catch {}
      }
    }
    for (const fn of this.globalListeners) {
      try { fn(event) }
      catch {}
    }
  }
}

export const tileBus = new TileEventBus()
