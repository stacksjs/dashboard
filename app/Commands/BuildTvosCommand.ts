#!/usr/bin/env bun
import type { TvosMobileConfig } from '@stacksjs/types'
import { mkdirSync, watch, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { compileNativeBundle } from '@stacksjs/stx/native'
import mobileConfig from '../../config/mobile'

export interface TvosBuildResult {
  outDir: string
  bundlePath: string
  manifestPath: string
  bytes: number
  screens: string[]
  diagnostics: Array<{ message: string }>
}

export async function buildTvosBundle(root = process.cwd()): Promise<TvosBuildResult> {
  const tvos: TvosMobileConfig | undefined = mobileConfig.tvos
  if (!tvos)
    throw new Error('config/mobile.ts does not declare a tvos configuration block.')

  const screensDir = resolve(root, tvos.nativeScreensDir || 'resources/native/tv')
  const screenEntries = Object.values(tvos.nativeScreens || { '/': 'TV', '/pair': 'TVPairing' })
  const screens: Record<string, string> = {}
  for (const name of new Set(screenEntries)) {
    screens[name] = join(screensDir, `${name}.stx`)
  }

  const compiled = await compileNativeBundle({
    screens,
    initialScreen: tvos.initialScreen || 'TV',
    minify: true,
    root,
  })

  const nonScriptDiagnostics = (compiled.diagnostics ?? [])
    .filter(d => d.message !== 'dropped-subtree: script')
    .map(d => ({ message: d.message }))

  if (nonScriptDiagnostics.length > 0) {
    throw new Error(
      `tvOS STX native compilation reported ${nonScriptDiagnostics.length} diagnostic(s): ${nonScriptDiagnostics.map(d => d.message).join('; ')}`,
    )
  }

  const code = compiled.code ?? ''
  if (code.length < 100) {
    throw new Error('tvOS STX native compilation produced an empty bundle.')
  }

  const outDir = resolve(root, 'storage/framework/mobile/tvos/native-screens')
  mkdirSync(outDir, { recursive: true })

  const bundlePath = join(outDir, 'tvos-bundle.js')
  const manifestPath = join(outDir, 'manifest.json')
  writeFileSync(bundlePath, code, 'utf8')

  const manifest = {
    appName: tvos.appName,
    bundleId: tvos.bundleId,
    version: tvos.version ?? '1.0.0',
    buildNumber: tvos.buildNumber ?? '1',
    deploymentTarget: tvos.deploymentTarget ?? '17.0',
    url: tvos.url ?? 'http://127.0.0.1:3280',
    initialScreen: tvos.initialScreen || 'TV',
    screens: Object.keys(screens),
    routes: tvos.nativeScreens,
    topShelf: tvos.topShelf ?? { enabled: true, style: 'sectioned' },
    bonjour: tvos.bonjour ?? null,
    builtAt: new Date().toISOString(),
  }
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')

  return {
    outDir,
    bundlePath,
    manifestPath,
    bytes: Buffer.byteLength(code, 'utf8'),
    screens: Object.keys(screens),
    diagnostics: nonScriptDiagnostics,
  }
}

/** Buddy custom command registration hook. */
export default function registerBuildTvosCommand(buddy?: { command?: (...args: any[]) => any }): void {
  if (!buddy || typeof buddy.command !== 'function') return
  buddy
    .command('build:tvos', 'Compile native Apple TV (tvOS) STX screen bundle and manifest')
    .action(async () => {
      const res = await buildTvosBundle()
      console.log(`Built tvOS bundle (${res.screens.join(', ')}) - ${(res.bytes / 1024).toFixed(1)} KB -> ${res.bundlePath}`)
    })
}

if (import.meta.main) {
  const watchMode = process.argv.includes('--watch')
  try {
    const res = await buildTvosBundle()
    console.log(`Built tvOS bundle (${res.screens.join(', ')}) - ${(res.bytes / 1024).toFixed(1)} KB -> ${res.bundlePath}`)

    if (watchMode) {
      const tvDir = resolve(process.cwd(), mobileConfig.tvos?.nativeScreensDir || 'resources/native/tv')
      console.log(`Watching ${tvDir} for Apple TV screen changes (Ctrl+C to stop)...`)
      let rebuilding = false
      watch(tvDir, (_event, filename) => {
        if (!filename || !String(filename).endsWith('.stx') || rebuilding) return
        rebuilding = true
        void buildTvosBundle()
          .then(next => console.log(`[tvOS] Rebuilt (${(next.bytes / 1024).toFixed(1)} KB) after ${filename}`))
          .catch(err => console.error(`[tvOS] Build failed: ${err instanceof Error ? err.message : String(err)}`))
          .finally(() => { rebuilding = false })
      })
    }
  }
  catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  }
}
