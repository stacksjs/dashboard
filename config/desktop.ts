import type { DesktopConfig } from '@stacksjs/types'

export default {
  appName: 'Stacks Dashboard',
  bundleId: 'com.stacksjs.dashboard',
  category: 'public.app-category.developer-tools',
  urlSchemes: ['stacksdash'],
  macos: {
    agent: {
      appRoutes: false,
      port: 47920,
    },
    window: {
      width: 1440,
      height: 900,
      minWidth: 960,
      minHeight: 620,
      trafficLights: [16, 16],
    },
    sandbox: false,
  },
} satisfies DesktopConfig
