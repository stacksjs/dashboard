import type { AppConfig } from '@stacksjs/types'
import { env } from '@stacksjs/env'

export default {
  name: env.APP_NAME || 'Stacks Dashboard',
  description: 'Real-time wallboard and Team AI Leaderboard for Web, macOS, iOS, and Apple TV.',
} satisfies AppConfig
