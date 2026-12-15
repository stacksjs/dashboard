#!/usr/bin/env bun
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import process from 'node:process'

const rawName = process.argv[2]
if (!rawName) {
  console.error('Usage: bun run make:tile <TileName> (e.g., bun run make:tile StripeRevenue)')
  process.exit(1)
}

const pascal = rawName.replace(/(^\w|[-_\s]\w)/g, m => m.replace(/[-_\s]/, '').toUpperCase()).replace(/Tile$/, '')
const slug = pascal.replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase()
const root = process.cwd()

const tileFile = resolve(root, `resources/components/Dashboard/Tiles/${pascal}Tile.stx`)
if (existsSync(tileFile)) {
  console.error(`Tile already exists: ${tileFile}`)
  process.exit(1)
}

mkdirSync(join(root, 'resources/components/Dashboard/Tiles'), { recursive: true })
writeFileSync(tileFile, `{{-- ${pascal}Tile: Universal tile rendering identically on Web, macOS AppKit, and Apple TV tvOS. --}}
<script server>
const title = $props.title ?? '${pascal}'
const data = $props.data ?? {}
const value = data.value ?? '—'
const subtitle = data.subtitle ?? 'Live tile ready'
</script>
<View class="flex-1 flex-col justify-between gap-2">
  <Text class="text-xs font-semibold uppercase tracking-wider text-slate-400 tvos:text-lg">{{ title }}</Text>
  <StatValue value="{{ value }}" label="{{ subtitle }}" />
</View>
`)

console.log(`Created universal tile component: ${tileFile}`)
console.log(`Register '${slug}' in app/Dashboard/TileRegistry.ts with defineTile({ type: '${slug}', ... }).`)
