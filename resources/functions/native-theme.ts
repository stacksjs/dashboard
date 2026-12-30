import {
  APPEARANCE_MODE_OPTIONS,
  createDesktopAppearance,
  type DesktopAppearance,
  type DesktopAppearanceMode,
  type DesktopScheme,
  type DesktopSurfaceTheme,
  washDesktopTheme,
} from '@stacksjs/stx/native/desktop'

export type { DesktopAppearance, DesktopAppearanceMode, DesktopScheme, DesktopSurfaceTheme }
export { APPEARANCE_MODE_OPTIONS }

const STORAGE_PREFIX = 'stacks.dashboard'
const memoryStore = new Map<string, string>()

function getCraftHost(): Record<string, any> | null {
  const c = (globalThis as any).craft
  return c && typeof c === 'object' ? c : null
}

function readSyncKey(key: string): string | null {
  if (memoryStore.has(key)) return memoryStore.get(key) ?? null
  try {
    if (typeof localStorage !== 'undefined') return localStorage.getItem(key)
  }
  catch {}
  return null
}

function writeSyncKey(key: string, value: string): void {
  memoryStore.set(key, value)
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(key, value)
  }
  catch {}
  try {
    const c = getCraftHost()
    void c?.storage?.set?.(key, value)
  }
  catch {}
}

export function createDashboardAppearance(): DesktopAppearance {
  const craft = getCraftHost()
  return createDesktopAppearance({
    storagePrefix: STORAGE_PREFIX,
    surfaces: 'wash',
    defaults: {
      light: 'coastal-linen',
      dark: 'cobalt-foundry',
    },
    brand: {
      badge: {
        light: { top: '#0A47B0', middle: '#002D72', bottom: '#001B4A', edge: '#6B9BF2' },
        dark: { top: '#1E64D8', middle: '#002D72', bottom: '#001840', edge: '#64D2FF' },
      },
      colors: {
        light: {
          accent: '#0A84FF',
          accentSolid: '#002D72',
          accentOnSolid: '#FFFFFF',
          accentContainer: 'rgba(10, 132, 255, 0.12)',
          accentBorder: 'rgba(10, 132, 255, 0.35)',
        },
        dark: {
          accent: '#64D2FF',
          accentSolid: '#0A84FF',
          accentOnSolid: '#FFFFFF',
          accentContainer: 'rgba(10, 132, 255, 0.18)',
          accentBorder: 'rgba(100, 210, 255, 0.36)',
        },
      },
    },
    hostAppearance: {
      set: (mode: DesktopAppearanceMode) => {
        const host = getCraftHost() ?? craft
        void host?.desktop?.appearance?.set?.(mode)
        void host?.app?.setAppearance?.(mode)
        void host?.window?.setAppearance?.(mode)
      },
    },
    readStorage: readSyncKey,
    writeStorage: writeSyncKey,
  })
}

export async function hydrateDashboardAppearance(appearance: DesktopAppearance): Promise<{
  mode: DesktopAppearanceMode
  lightTheme: string
  darkTheme: string
}> {
  const craft = getCraftHost()
  const keys = [
    `${STORAGE_PREFIX}.appearanceMode`,
    appearance.storageKey('light'),
    appearance.storageKey('dark'),
  ]
  if (craft?.storage?.get) {
    for (const key of keys) {
      try {
        const raw = await craft.storage.get(key)
        const str = typeof raw === 'string'
          ? raw.trim()
          : (raw && typeof raw === 'object' && typeof (raw as Record<string, unknown>).value === 'string'
              ? String((raw as Record<string, unknown>).value).trim()
              : '')
        if (str) memoryStore.set(key, str)
      }
      catch {}
    }
  }
  return {
    mode: appearance.selectedAppearanceMode(),
    lightTheme: appearance.selectedTheme('light'),
    darkTheme: appearance.selectedTheme('dark'),
  }
}

export function resolveDashboardScheme(
  mode: DesktopAppearanceMode,
  systemScheme: DesktopScheme = 'dark',
): DesktopScheme {
  if (mode === 'light') return 'light'
  if (mode === 'dark') return 'dark'
  return systemScheme
}

export function getDashboardRexTheme(
  appearance: DesktopAppearance,
  scheme: DesktopScheme,
  paletteId?: string,
): DesktopSurfaceTheme {
  const id = paletteId || appearance.selectedTheme(scheme)
  const raw = appearance.desktopTheme(scheme, id)
  return washDesktopTheme(raw, scheme)
}

export const DASHBOARD_LAUNCH_GLYPHS = [
  { char: 'D', base: [244, 245, 247] as const, muted: [120, 165, 240] as const, x: 0, cx: 14 },
  { char: 'a', base: [244, 245, 247] as const, muted: [120, 165, 240] as const, x: 28, cx: 38 },
  { char: 's', base: [244, 245, 247] as const, muted: [120, 165, 240] as const, x: 50, cx: 59 },
  { char: 'h', base: [244, 245, 247] as const, muted: [120, 165, 240] as const, x: 70, cx: 81 },
  { char: 'b', base: [244, 245, 247] as const, muted: [120, 165, 240] as const, x: 94, cx: 105 },
  { char: 'o', base: [244, 245, 247] as const, muted: [120, 165, 240] as const, x: 118, cx: 129 },
  { char: 'a', base: [244, 245, 247] as const, muted: [120, 165, 240] as const, x: 142, cx: 152 },
  { char: 'r', base: [244, 245, 247] as const, muted: [120, 165, 240] as const, x: 164, cx: 171 },
  { char: 'd', base: [244, 245, 247] as const, muted: [120, 165, 240] as const, x: 178, cx: 189 },
] as const
