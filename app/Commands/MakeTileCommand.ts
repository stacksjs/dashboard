#!/usr/bin/env bun
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import process from 'node:process'

export function scaffoldDashboardTile(rawName: string, root = process.cwd()): { tileFile: string; slug: string; pascal: string } {
  const pascal = rawName.replace(/(^\w|[-_\s]\w)/g, m => m.replace(/[-_\s]/, '').toUpperCase()).replace(/Tile$/, '')
  const slug = pascal.replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase()
  const tileFile = resolve(root, `resources/components/Dashboard/Tiles/${pascal}Tile.stx`)

  if (existsSync(tileFile))
    throw new Error(`Tile already exists: ${tileFile}`)

  mkdirSync(join(root, 'resources/components/Dashboard/Tiles'), { recursive: true })
  writeFileSync(tileFile, `{{-- ${pascal}Tile: Universal tile rendering identically on Web, macOS AppKit, iOS, and Apple TV tvOS. --}}
<script server>
const title = $props.title ?? '${pascal}'
const data = $props.data ?? {}
const value = data.value ?? '—'
const subtitle = data.subtitle ?? 'Live tile ready'
</script>
<View class="flex-1 flex-col gap-2 justify-between">
  <Text class="font-semibold text-slate-400 text-xs tracking-wider uppercase tvos:text-lg">{{ title }}</Text>
  <StatValue value="{{ value }}" label="{{ subtitle }}" />
</View>
`)

  return { tileFile, slug, pascal }
}

/** Buddy custom command registration hook. */
export default function registerMakeTileCommand(buddy?: { command?: (...args: any[]) => any }): void {
  if (!buddy || typeof buddy.command !== 'function') return
  buddy
    .command('make:tile <name>', 'Scaffold a new universal dashboard tile component')
    .action((name: string) => {
      const { tileFile, slug } = scaffoldDashboardTile(name)
      console.log(`Created universal tile component: ${tileFile}`)
      console.log(`Register '${slug}' in app/Dashboard/TileRegistry.ts with defineTile({ type: '${slug}', ... }).`)
    })
}

if (import.meta.main) {
  const rawName = process.argv[2]
  if (!rawName) {
    console.error('Usage: bun run make:tile <TileName> (e.g., bun run make:tile StripeRevenue)')
    process.exit(1)
  }
  try {
    const { tileFile, slug } = scaffoldDashboardTile(rawName)
    console.log(`Created universal tile component: ${tileFile}`)
    console.log(`Register '${slug}' in app/Dashboard/TileRegistry.ts with defineTile({ type: '${slug}', ... }).`)
  }
  catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  }
}
