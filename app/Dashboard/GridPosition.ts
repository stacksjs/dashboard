export interface ParsedGridPosition {
  colStart: number
  colEnd: number
  rowStart: number
  rowEnd: number
  colSpan: number
  rowSpan: number
  css: { gridColumn: string; gridRow: string }
}

const CELL_RE = /^([a-z]+)(\d+)$/i

function colToNum(letters: string): number {
  const up = letters.toUpperCase()
  let n = 0
  for (let i = 0; i < up.length; i++) n = n * 26 + (up.charCodeAt(i) - 64)
  return n
}

export function numToCol(index: number): string {
  let rem = index
  let out = ''
  while (rem > 0) {
    const mod = (rem - 1) % 26
    out = String.fromCharCode(97 + mod) + out
    rem = Math.floor((rem - 1) / 26)
  }
  return out
}

export function parseGridPosition(position: string): ParsedGridPosition {
  const parts = position.trim().split(':')
  if (!parts[0] || parts.length > 2)
    throw new Error(`Invalid tile position "${position}". Expected "a1" or "a1:b2".`)
  const parseOne = (cell: string) => {
    const m = CELL_RE.exec(cell.trim())
    if (!m || !m[1] || !m[2]) throw new Error(`Invalid grid cell "${cell}" in "${position}".`)
    const row = Number.parseInt(m[2], 10)
    if (row < 1 || row > 99) throw new Error(`Grid row out of range in "${cell}".`)
    return { col: colToNum(m[1]), row }
  }
  const a = parseOne(parts[0])
  const b = parts[1] ? parseOne(parts[1]) : a
  const colStart = Math.min(a.col, b.col)
  const colEnd = Math.max(a.col, b.col) + 1
  const rowStart = Math.min(a.row, b.row)
  const rowEnd = Math.max(a.row, b.row) + 1
  return {
    colStart,
    colEnd,
    rowStart,
    rowEnd,
    colSpan: colEnd - colStart,
    rowSpan: rowEnd - rowStart,
    css: { gridColumn: `${colStart} / ${colEnd}`, gridRow: `${rowStart} / ${rowEnd}` },
  }
}

export function detectGridCollisions(
  tiles: ReadonlyArray<{ id: string | number; position: string }>,
  columns: number,
  rows: number,
): Array<{ a: string; b: string; cell: string }> {
  const occupied = new Map<string, string>()
  const out: Array<{ a: string; b: string; cell: string }> = []
  for (const tile of tiles) {
    const p = parseGridPosition(tile.position)
    const id = String(tile.id)
    for (let c = p.colStart; c <= Math.min(p.colEnd - 1, columns); c++) {
      for (let r = p.rowStart; r <= Math.min(p.rowEnd - 1, rows); r++) {
        const cell = `${numToCol(c)}${r}`
        const prev = occupied.get(cell)
        if (prev && prev !== id) out.push({ a: prev, b: id, cell })
        else occupied.set(cell, id)
      }
    }
  }
  return out
}
