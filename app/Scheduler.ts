import process from 'node:process'
import { schedule } from '@stacksjs/scheduler'

/**
 * **Scheduler**
 *
 * Scheduled tasks for Stacks Dashboard. Runs the daily Slack/Discord Team AI
 * Leaderboard digest at 09:00 UTC (no-op unless `digest-webhook` is configured
 * in `/settings`).
 *
 * @see https://docs.stacksjs.com/scheduling
 */
export default function (): void {
  schedule.command('bun app/Dashboard/AiDigest.ts --window 24h').dailyAt('09:00')
}

process.on('SIGINT', () => {
  schedule.gracefulShutdown().then(() => process.exit(0))
})
