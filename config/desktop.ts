import type { DesktopConfig } from '@stacksjs/types'
import process from 'node:process'

const env = typeof Bun !== 'undefined' ? Bun.env : process.env

export default {
  macos: {
    appName: 'Stacks Dashboard',
    bundleId: 'com.stacksjs.dashboard',
    teamId: env.APPLE_TEAM_ID || undefined,
    version: env.MACOS_APP_VERSION || '1.0.0',
    buildNumber: env.APPLE_BUILD_NUMBER || '1',
    minimumSystemVersion: '13.0',
    category: 'public.app-category.developer-tools',
    url: env.DASHBOARD_URL || 'http://127.0.0.1:3280',
    agent: {
      entry: 'app/Desktop/Agent.ts',
      appRoutes: false,
      port: 47920,
    },
    nativeScreens: ['Main', 'Settings'],
    nativeScreensDir: 'resources/native/desktop',
    initialScreen: 'Main',
    icon: 'resources/assets/images/app-icon.png',
    urlSchemes: ['stacksdash'],
    window: {
      width: 1440,
      height: 900,
      minWidth: 960,
      minHeight: 620,
      titlebarStyle: 'transparent',
      trafficLights: [16, 16],
    },
    sandbox: false,
  },
} satisfies DesktopConfig
