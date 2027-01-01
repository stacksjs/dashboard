import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { compileNativeBundle } from '@stacksjs/stx/native'
import { mountNativeScreen, unmountAllNativeScreens } from '@stacksjs/stx/native/testing'
import { buildTvosBundle } from '../../app/Commands/BuildTvosCommand'
import { handleDashboardApiRequest } from '../../app/Dashboard/ApiHandler'
import { openDashboardDb, seedDashboardDatabase } from '../../app/Dashboard/Database'

const ROOT = resolve(import.meta.dir, '../..')

function createMockApi(
  db: ReturnType<typeof openDashboardDb>,
  opts?: { adminToken?: string; collectorOptions?: { homeDir?: string } },
) {
  return async (path: string, init: { method?: string; body?: any; headers?: Record<string, string> }) => {
    const req = new Request(`http://127.0.0.1:3280${path}`, {
      method: init.method ?? 'GET',
      headers: init.headers,
      body: init.body !== undefined ? (typeof init.body === 'string' ? init.body : JSON.stringify(init.body)) : undefined,
    })
    const res = await handleDashboardApiRequest(req, db, opts)
    const text = await res.text()
    try { return JSON.parse(text) }
    catch { return text }
  }
}

describe('Native Screens Compilation & Parity (macOS Desktop, iOS Mobile, Apple TV tvOS)', () => {
  test('compiles all macOS Desktop, iOS Mobile, and Apple TV tvOS screens cleanly with zero errors', async () => {
    const desktopResult = await compileNativeBundle({
      screens: {
        Main: resolve(ROOT, 'resources/native/desktop/Main.stx'),
        Settings: resolve(ROOT, 'resources/native/desktop/Settings.stx'),
      },
      initialScreen: 'Main',
      minify: true,
      root: ROOT,
    })
    const desktopProblems = (desktopResult.diagnostics ?? []).filter(d => d.message !== 'dropped-subtree: script')
    expect(desktopProblems).toEqual([])
    expect(desktopResult.code && desktopResult.code.length > 500).toBe(true)

    const mobileResult = await compileNativeBundle({
      screens: {
        Main: resolve(ROOT, 'resources/native/mobile/Main.stx'),
        Leaderboard: resolve(ROOT, 'resources/native/mobile/Leaderboard.stx'),
        Settings: resolve(ROOT, 'resources/native/mobile/Settings.stx'),
      },
      initialScreen: 'Main',
      minify: true,
      root: ROOT,
    })
    const mobileProblems = (mobileResult.diagnostics ?? []).filter(d => d.message !== 'dropped-subtree: script')
    expect(mobileProblems).toEqual([])
    expect(mobileResult.code && mobileResult.code.length > 500).toBe(true)

    const tvResult = await compileNativeBundle({
      screens: {
        TV: resolve(ROOT, 'resources/native/tv/TV.stx'),
        TVPairing: resolve(ROOT, 'resources/native/tv/TVPairing.stx'),
      },
      initialScreen: 'TV',
      minify: true,
      root: ROOT,
    })
    const tvProblems = (tvResult.diagnostics ?? []).filter(d => d.message !== 'dropped-subtree: script')
    expect(tvProblems).toEqual([])
    expect(tvResult.code && tvResult.code.length > 500).toBe(true)
  }, 20_000)

  test('renders and hydrates iOS Mobile Main, Leaderboard, and Settings screens with live AI leaderboard data', async () => {
    const db = openDashboardDb(':memory:')
    seedDashboardDatabase(db)

    // Seed a real connected Claude account + usage snapshot so leaderboard renders live rankings
    const created = await (await handleDashboardApiRequest(new Request('http://127.0.0.1:3280/api/ai-accounts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ memberId: 1, provider: 'claude', connectionMode: 'local_cli', label: 'Chris · Claude Max' }),
    }), db)).json() as { account: { id: number }; ingestToken: string }

    await handleDashboardApiRequest(new Request(`http://127.0.0.1:3280/api/ai-accounts/${created.account.id}/usage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${created.ingestToken}` },
      body: JSON.stringify({ model: 'claude-sonnet-4', inputTokens: 1_200_000, outputTokens: 300_000 }),
    }), db)

    // Configure a monthly AI budget and a 3rd custom board to verify dynamic board + budget parity on native screens
    await handleDashboardApiRequest(new Request('http://127.0.0.1:3280/api/integrations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'ai-budget', label: 'Team Budget', config: { monthlyBudgetUsd: 500, warnThresholdPct: 80 } }),
    }), db)
    const createdBoard = await (await handleDashboardApiRequest(new Request('http://127.0.0.1:3280/api/boards', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Growth HQ', columns: 4, rows: 3 }),
    }), db)).json() as { board: { slug: string } }
    await handleDashboardApiRequest(new Request(`http://127.0.0.1:3280/api/boards/${createdBoard.board.slug}/tiles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'metrics-sparkline', title: 'Signups Today', position: 'a1:b1', data: { label: 'Signups', value: '412', delta: '+19%' } }),
    }), db)

    const bundle = await compileNativeBundle({
      screens: {
        Main: resolve(ROOT, 'resources/native/mobile/Main.stx'),
        Leaderboard: resolve(ROOT, 'resources/native/mobile/Leaderboard.stx'),
        Settings: resolve(ROOT, 'resources/native/mobile/Settings.stx'),
      },
      initialScreen: 'Main',
      minify: false,
      root: ROOT,
    })

    try {
      const mainScreen = mountNativeScreen(bundle.code!, 'Main', {
        platform: 'ios',
        colorScheme: 'dark',
        api: createMockApi(db),
      })
      await mainScreen.waitFor(() => mainScreen.texts().some(t => t.includes('1.50M')), 'mobile main hydrates live AI tokens')
      await mainScreen.waitFor(() => mainScreen.texts().some(t => t.includes('Growth HQ')), 'mobile main hydrates dynamic custom boards')
      expect(mainScreen.texts().some(t => t.includes('$500'))).toBe(true)
      // Switch to custom Growth HQ board -> renders dynamic custom tile cleanly
      const growthBtn = mainScreen.find(n =>
        n.type === 'Pressable' && JSON.stringify(n.children ?? []).includes('Growth HQ'),
      )
      expect(growthBtn).toBeDefined()
      mainScreen.press(growthBtn!)
      await mainScreen.waitFor(() => Boolean(mainScreen.byTestID('mobile-custom-tiles')), 'mobile main renders custom board tiles')
      expect(mainScreen.texts().some(t => t.includes('Signups Today'))).toBe(true)
      expect(mainScreen.mutationErrors).toEqual([])
      expect(mainScreen.byTestID('mobile-dashboard')).toBeDefined()

      // Switch appearance to light mode and verify zero mutation errors
      mainScreen.appearance('light')
      await mainScreen.settle(20)
      expect(mainScreen.mutationErrors).toEqual([])

      // Tap Ranks nav button -> opens /leaderboard
      const ranksBtn = mainScreen.byTestID('mobile-nav-leaderboard')
      expect(ranksBtn).toBeDefined()
      mainScreen.press(ranksBtn!)
      expect(mainScreen.opened).toContain('/leaderboard')

      const lbScreen = mountNativeScreen(bundle.code!, 'Leaderboard', {
        platform: 'ios',
        colorScheme: 'dark',
        api: createMockApi(db),
      })
      await lbScreen.waitFor(() => lbScreen.texts().some(t => t.includes('1.50M')), 'mobile leaderboard hydrates totals')
      expect(lbScreen.texts().some(t => t.includes('Chris'))).toBe(true)
      expect(lbScreen.byTestID('mobile-lb-budget')).toBeDefined()
      expect(lbScreen.texts().some(t => t.includes('$500.00'))).toBe(true)
      const memberRow = lbScreen.byTestID('mobile-lb-member')
      expect(memberRow).toBeDefined()
      lbScreen.press(memberRow!)
      await lbScreen.waitFor(() => Boolean(lbScreen.byTestID('mobile-member-detail')), 'mobile leaderboard opens 14-day member drill-down')
      expect(lbScreen.texts().some(t => t.includes('claude-sonnet-4'))).toBe(true)
      expect(lbScreen.mutationErrors).toEqual([])

      const settingsScreen = mountNativeScreen(bundle.code!, 'Settings', {
        platform: 'ios',
        colorScheme: 'dark',
        api: createMockApi(db),
      })
      await settingsScreen.waitFor(() => settingsScreen.texts().some(t => t.includes('Chris · Claude Max')), 'mobile settings loads connected AI account')
      // Non-active panes remain unmounted on initial open for instant Settings launch
      expect(settingsScreen.byTestID('mobile-pane-ai')).toBeDefined()
      expect(settingsScreen.byTestID('mobile-integrations-card')).toBeUndefined()
      expect(settingsScreen.byTestID('mobile-boards-card')).toBeUndefined()
      expect(settingsScreen.byTestID('mobile-server-card')).toBeUndefined()

      // Lazily mount Integrations, Boards, and Server & TV panes on demand
      settingsScreen.press(settingsScreen.byTestID('mobile-settings-tab-integrations')!)
      await settingsScreen.waitFor(() => Boolean(settingsScreen.byTestID('mobile-integrations-card')), 'mobile settings lazily mounts integrations pane')
      settingsScreen.press(settingsScreen.byTestID('mobile-settings-tab-boards')!)
      await settingsScreen.waitFor(() => Boolean(settingsScreen.byTestID('mobile-boards-card')) && settingsScreen.texts().some(t => t.includes('Growth HQ')), 'mobile settings lazily mounts boards pane with Growth HQ')
      settingsScreen.press(settingsScreen.byTestID('mobile-settings-tab-server')!)
      await settingsScreen.waitFor(() => Boolean(settingsScreen.byTestID('mobile-server-card')), 'mobile settings lazily mounts server & TV pane')
      expect(settingsScreen.mutationErrors).toEqual([])
    }
    finally {
      unmountAllNativeScreens()
    }
  }, 15_000)

  test('renders macOS Desktop Main & Apple TV TV.stx with live AI leaderboard parity', async () => {
    const db = openDashboardDb(':memory:')
    seedDashboardDatabase(db)

    await handleDashboardApiRequest(new Request('http://127.0.0.1:3280/api/integrations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'ai-budget', label: 'Team Budget', config: { monthlyBudgetUsd: 500, warnThresholdPct: 80 } }),
    }), db)

    const desktopBundle = await compileNativeBundle({
      screens: {
        Main: resolve(ROOT, 'resources/native/desktop/Main.stx'),
        Settings: resolve(ROOT, 'resources/native/desktop/Settings.stx'),
      },
      initialScreen: 'Main',
      minify: false,
      root: ROOT,
    })

    const tvBundle = await compileNativeBundle({
      screens: {
        TV: resolve(ROOT, 'resources/native/tv/TV.stx'),
      },
      initialScreen: 'TV',
      minify: false,
      root: ROOT,
    })

    try {
      const desktopMain = mountNativeScreen(desktopBundle.code!, 'Main', {
        platform: 'macos',
        colorScheme: 'dark',
        api: createMockApi(db),
      })
      await desktopMain.waitFor(() => desktopMain.texts().some(t => t.includes('Connect Claude, Codex, Antigravity')), 'desktop shows graceful unlinked fallback')
      expect(desktopMain.texts().some(t => t.includes('$500'))).toBe(true)
      const opsBtn = desktopMain.find(n => n.type === 'Button' && String(n.props?.title ?? '').includes('Engineering Ops'))
      expect(opsBtn).toBeDefined()
      desktopMain.press(opsBtn!)
      await desktopMain.waitFor(() => Boolean(desktopMain.byTestID('desktop-ops-grid')), 'desktop switches cleanly to Engineering Ops grid')
      expect(desktopMain.texts().some(t => t.includes('Production Deploys'))).toBe(true)
      expect(desktopMain.mutationErrors).toEqual([])

      const desktopSettings = mountNativeScreen(desktopBundle.code!, 'Settings', {
        platform: 'macos',
        colorScheme: 'dark',
        apiBase: 'https://dash.stacksjs.com',
        storage: { 'dashboard.serverUrl': 'https://dash.stacksjs.com' },
        secureStorage: { 'dashboard.apiToken': 'studio-token-77' },
        api: createMockApi(db, { adminToken: 'studio-token-77', collectorOptions: { homeDir: '/nonexistent-test-home' } }),
      })
      await desktopSettings.waitFor(() => Boolean(desktopSettings.byTestID('desktop-local-doctor')), 'desktop settings mounts active AI pane with local-doctor summary')
      // Non-active <SettingsWindow> panes stay unmounted on initial open for zero launch lag
      expect(desktopSettings.byTestID('desktop-pane-ai-accounts')).toBeDefined()
      expect(desktopSettings.byTestID('desktop-pane-appearance')).toBeUndefined()
      expect(desktopSettings.byTestID('desktop-integrations-card')).toBeUndefined()
      expect(desktopSettings.byTestID('desktop-boards-card')).toBeUndefined()
      expect(desktopSettings.byTestID('desktop-server-card')).toBeUndefined()

      // Switch sidebar panes lazily and verify Rex Appearance, Integrations, Boards, and Keychain Server panes mount cleanly
      desktopSettings.press(desktopSettings.byTestID('settings-item-appearance')!)
      await desktopSettings.waitFor(() => Boolean(desktopSettings.byTestID('desktop-pane-appearance')), 'desktop settings lazily mounts Rex Appearance pane')
      desktopSettings.press(desktopSettings.byTestID('settings-item-integrations')!)
      await desktopSettings.waitFor(() => Boolean(desktopSettings.byTestID('desktop-integrations-card')), 'desktop settings lazily mounts Integrations pane')
      desktopSettings.press(desktopSettings.byTestID('settings-item-boards')!)
      await desktopSettings.waitFor(() => Boolean(desktopSettings.byTestID('desktop-boards-card')) && desktopSettings.texts().some(t => t.includes('Stacks HQ')), 'desktop settings lazily mounts Boards pane with Stacks HQ')
      desktopSettings.press(desktopSettings.byTestID('settings-item-connection')!)
      await desktopSettings.waitFor(() => Boolean(desktopSettings.byTestID('desktop-server-card')), 'desktop settings lazily mounts Server & TV pane')
      expect(desktopSettings.texts().some(t => t.includes('Token Stored in Keychain'))).toBe(true)
      expect(desktopSettings.mutationErrors).toEqual([])

      const tvScreen = mountNativeScreen(tvBundle.code!, 'TV', {
        platform: 'ios',
        colorScheme: 'dark',
        api: createMockApi(db),
      })
      await tvScreen.waitFor(() => tvScreen.texts().some(t => t.includes('Connect Claude, Codex, Antigravity')), 'tvOS shows graceful unlinked fallback')
      expect(tvScreen.texts().some(t => t.includes('$500'))).toBe(true)
      const aiTile = tvScreen.byTestID('tvos-ai-leaderboard-tile')
      expect(aiTile).toBeDefined()
      tvScreen.press(aiTile!)
      await tvScreen.waitFor(() => Boolean(tvScreen.byTestID('tvos-spotlight-modal')), 'tvOS opens AI leaderboard spotlight modal')

      // Trigger live Apple TV pairing modal, confirm code for 'ops', and verify TV switches automatically
      const pairBtn = tvScreen.byTestID('tvos-pair-button')
      expect(pairBtn).toBeDefined()
      tvScreen.press(pairBtn!)
      await tvScreen.waitFor(() => {
        const node = tvScreen.byTestID('tvos-pair-code')
        const code = (node?.children ?? []).filter(c => typeof c === 'string').join('')
        return /^[A-Z0-9]{6}$/.test(code)
      }, 'tvOS pairing modal generates 6-char pairing code')
      const pairCode = (tvScreen.byTestID('tvos-pair-code')?.children ?? []).filter(c => typeof c === 'string').join('')
      const confirmRes = await handleDashboardApiRequest(new Request(`http://127.0.0.1:3280/api/tv/pair/${pairCode}/confirm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ boardSlug: 'ops' }),
      }), db)
      expect(confirmRes.status).toBe(200)
      await tvScreen.waitFor(() => Boolean(tvScreen.byTestID('tvos-ops-grid')), 'tvOS automatically switches to paired Engineering Ops board')
      expect(tvScreen.byTestID('tvos-pairing-modal')).toBeUndefined()
      expect(tvScreen.mutationErrors).toEqual([])
    }
    finally {
      unmountAllNativeScreens()
    }
  }, 15_000)

  test('config/mobile.ts and config/desktop.ts resolve ios, android, macos, and tvos cleanly via Stacks defaults', async () => {
    const [{ default: cfg }, { resolveIosMobileConfig, resolveAndroidMobileConfig }, { loadMacosDesktop }] = await Promise.all([
      import('../../config/mobile'),
      import('@stacksjs/mobile'),
      import('@stacksjs/desktop-build'),
    ])

    const inferredMobile = {
      appName: 'Dashboard',
      slug: 'dashboard',
      version: '1.0.0',
      appIcon: 'resources/assets/images/app-icon.png',
      nativeScreensDir: 'resources/native/mobile',
    }
    const ios = resolveIosMobileConfig(cfg, { inferred: inferredMobile })
    const android = resolveAndroidMobileConfig(cfg, { inferred: inferredMobile })
    const macos = await loadMacosDesktop(ROOT, '1.0.0')

    expect(ios.appName).toBe('Stacks Dashboard')
    expect(ios.bundleId).toBe('com.stacksjs.dashboard.ios')
    expect(ios.renderer).toBe('native')
    expect(ios.appearance).toBe('system')
    expect(ios.appIcon).toBe('resources/assets/images/app-icon.png')
    expect(ios.nativeScreensDir).toBe('resources/native/mobile')
    expect(ios.nativeScreens).toEqual({ '/': 'Main', '/leaderboard': 'Leaderboard', '/settings': 'Settings' })
    expect(ios.tabs?.map(t => t.id)).toEqual(['/', '/leaderboard', '/settings'])
    expect(ios.capabilities?.clipboard).toBe(true)
    expect(ios.capabilities?.haptics).toBe(true)

    expect(android.appName).toBe('Stacks Dashboard')
    expect(android.packageName).toBe('com.stacksjs.dashboard')
    expect(android.renderer).toBe('native')
    expect(android.minSdk).toBe(26)
    expect(android.targetSdk).toBe(35)
    expect(android.nativeScreensDir).toBe('resources/native/mobile')
    expect(android.nativeScreens).toEqual({ '/': 'Main', '/leaderboard': 'Leaderboard', '/settings': 'Settings' })
    expect(android.tabs?.map(t => t.id)).toEqual(['/', '/leaderboard', '/settings'])

    expect(macos?.appName).toBe('Stacks Dashboard')
    expect(macos?.bundleId).toBe('com.stacksjs.dashboard')
    expect(macos?.minimumSystemVersion).toBe('13.0')
    expect(macos?.icon).toBe('resources/assets/images/app-icon.png')
    expect(macos?.nativeScreensDir).toBe('resources/native/desktop')
    expect(macos?.nativeScreens).toEqual(['Main', 'Settings'])
    expect(macos?.initialScreen).toBe('Main')
    expect(macos?.window?.titlebarStyle).toBe('transparent')

    expect(cfg.tvos?.nativeScreensDir).toBe('resources/native/tv')
    expect(cfg.tvos?.nativeScreens).toEqual({ TV: 'TV', TVPairing: 'TVPairing' })

    // Verify Craft 0.0.625+ is installed for iOS Find My-style Liquid Glass tab bar drag-to-switch & Rex desktop parity
    const craftPkg = JSON.parse(readFileSync(resolve(ROOT, 'node_modules/craft-native/package.json'), 'utf8')) as { version: string }
    const [major = 0, minor = 0, patch = 0] = craftPkg.version.split('.').map(n => Number.parseInt(n, 10))
    expect(major > 0 || minor > 0 || patch >= 625).toBe(true)

    const pkg = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8'))
    expect(pkg.scripts['dev:mobile']).toBeDefined()
    expect(pkg.scripts['build:mobile']).toBeDefined()
    expect(pkg.scripts['dev:android']).toBeDefined()
    expect(pkg.scripts['build:android']).toBeDefined()
    expect(pkg.scripts['build:tvos']).toBe('bun app/Commands/BuildTvosCommand.ts')
    expect(pkg.scripts['dev:tvos']).toBe('bun app/Commands/BuildTvosCommand.ts --watch')

    const tvBuilt = await buildTvosBundle(ROOT)
    expect(tvBuilt.diagnostics).toEqual([])
    expect(tvBuilt.screens).toEqual(['TV', 'TVPairing'])
    expect(tvBuilt.bytes).toBeGreaterThan(50_000)
    expect(existsSync(tvBuilt.bundlePath)).toBe(true)
    expect(existsSync(tvBuilt.manifestPath)).toBe(true)
  })
})
