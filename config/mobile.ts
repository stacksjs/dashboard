import type { MobileConfig } from '@stacksjs/types'
import process from 'node:process'

const env = typeof Bun !== 'undefined' ? Bun.env : process.env

export default {
  appName: 'Stacks Dashboard',
  bundleId: 'com.stacksjs.dashboard',
  version: '1.0.0',
  url: env.MOBILE_URL || env.DASHBOARD_URL || 'http://127.0.0.1:3280',
  backgroundColor: '#F3F5F8',
  backgroundColorDark: '#07090F',
  tintColor: '#0A84FF',
  urlSchemes: ['stacksdash'],
  nativeScreens: {
    '/': 'Main',
    '/leaderboard': 'Leaderboard',
    '/settings': 'Settings',
  },
  tabs: [
    { id: '/', title: 'Wallboard', symbol: 'rectangle.grid.2x2' },
    { id: '/leaderboard', title: 'AI Ranks', symbol: 'trophy' },
    { id: '/settings', title: 'Settings', symbol: 'gearshape' },
  ],
  capabilities: {
    haptics: true,
    keepAwake: true,
    localNetwork: true,
    secureStorage: true,
  },
  ios: {
    bundleId: 'com.stacksjs.dashboard.ios',
    deploymentTarget: '17.0',
    orientations: ['portrait', 'landscape-left', 'landscape-right'],
    deviceFamilies: ['iphone', 'ipad'],
    capabilities: {
      clipboard: true,
    },
  },
  android: {
    url: env.ANDROID_MOBILE_URL || env.MOBILE_URL || 'http://10.0.2.2:3280',
    nativeIcons: {
      collection: 'lucide',
      symbols: {
        'rectangle.grid.2x2': 'layout-grid',
        'rectangle.grid.2x2.fill': 'layout-grid',
        'trophy': 'trophy',
        'trophy.fill': 'trophy',
        'gearshape': 'settings',
        'gearshape.fill': 'settings',
        'questionmark.square.dashed': 'help-circle',
      },
    },
  },
  tvos: {
    appName: 'Stacks Dashboard',
    bundleId: 'com.stacksjs.dashboard.tv',
    url: env.DASHBOARD_TV_URL || 'http://127.0.0.1:3280',
    appearance: 'dark',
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
  },
} satisfies MobileConfig
