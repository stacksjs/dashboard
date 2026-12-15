import type { MobileConfig } from '@stacksjs/types'
import process from 'node:process'

const env = typeof Bun !== 'undefined' ? Bun.env : process.env

export default {
  tvos: {
    appName: 'Stacks Dashboard',
    bundleId: 'com.stacksjs.dashboard.tv',
    teamId: env.APPLE_TEAM_ID || '',
    version: env.TVOS_APP_VERSION || '0.1.0',
    buildNumber: env.APPLE_BUILD_NUMBER || '1',
    deploymentTarget: '17.0',
    url: env.DASHBOARD_TV_URL || 'http://127.0.0.1:3280',
    appearance: 'dark',
    backgroundColor: '#F3F5F8',
    backgroundColorDark: '#07090F',
    tintColor: '#6366F1',
    keepAwake: true,
    appGroup: 'group.com.stacksjs.dashboard',
    bonjour: {
      serviceType: '_stacks-dash._tcp',
      localNetworkUsageDescription: 'Stacks Dashboard discovers dashboard servers on your local network so your Apple TV pairs without typing URLs.',
    },
    topShelf: {
      enabled: true,
      style: 'sectioned',
    },
    nativeScreens: {
      TV: 'TV',
      TVPairing: 'TVPairing',
    },
    nativeScreensDir: 'resources/native/tv',
    initialScreen: 'TV',
  },
} satisfies MobileConfig
