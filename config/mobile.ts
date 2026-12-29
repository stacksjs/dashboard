import type { MobileConfig } from '@stacksjs/types'
import process from 'node:process'

const env = typeof Bun !== 'undefined' ? Bun.env : process.env

interface TvosMobileConfig {
  appName: string
  bundleId: string
  teamId?: string
  version?: string
  buildNumber?: string
  deploymentTarget?: string
  url?: string
  appearance?: 'light' | 'dark' | 'system'
  backgroundColor?: string
  backgroundColorDark?: string
  tintColor?: string
  keepAwake?: boolean
  appGroup?: string
  bonjour?: {
    serviceType: string
    localNetworkUsageDescription: string
  }
  topShelf?: {
    enabled: boolean
    style: string
  }
  nativeScreens: Record<string, string>
  nativeScreensDir: string
  initialScreen: string
}

type DashboardMobileConfig = MobileConfig & {
  tvos?: TvosMobileConfig
}

export default {
  ios: {
    appName: 'Stacks Dashboard',
    bundleId: 'com.stacksjs.dashboard.ios',
    teamId: env.APPLE_TEAM_ID || undefined,
    version: env.IOS_APP_VERSION || '1.0.0',
    buildNumber: env.APPLE_BUILD_NUMBER || '1',
    deploymentTarget: '17.0',
    renderer: 'native',
    url: env.MOBILE_URL || env.DASHBOARD_URL || 'http://127.0.0.1:3280',
    appearance: 'system',
    backgroundColor: '#F3F5F8',
    backgroundColorDark: '#07090F',
    tintColor: '#0A84FF',
    urlSchemes: ['stacksdash'],
    orientations: ['portrait', 'landscape-left', 'landscape-right'],
    deviceFamilies: ['iphone', 'ipad'],
    appIcon: 'resources/assets/images/app-icon.png',
    nativeScreensDir: 'resources/native/mobile',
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
      clipboard: true,
      secureStorage: true,
    },
  },
  android: {
    appName: 'Stacks Dashboard',
    packageName: 'com.stacksjs.dashboard',
    version: env.ANDROID_APP_VERSION || '1.0.0',
    versionCode: Number(env.ANDROID_VERSION_CODE || 1),
    minSdk: 26,
    targetSdk: 35,
    renderer: 'native',
    url: env.ANDROID_MOBILE_URL || env.MOBILE_URL || 'http://10.0.2.2:3280',
    appearance: 'system',
    backgroundColor: '#F3F5F8',
    backgroundColorDark: '#07090F',
    urlSchemes: ['stacksdash'],
    appIcon: 'resources/assets/images/app-icon.png',
    nativeScreensDir: 'resources/native/mobile',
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
    capabilities: {
      haptics: true,
      keepAwake: true,
      localNetwork: true,
      secureStorage: true,
    },
  },
  tvos: {
    appName: 'Stacks Dashboard',
    bundleId: 'com.stacksjs.dashboard.tv',
    teamId: env.APPLE_TEAM_ID || undefined,
    version: env.TVOS_APP_VERSION || '1.0.0',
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
} satisfies DashboardMobileConfig
