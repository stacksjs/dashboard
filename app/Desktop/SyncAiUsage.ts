#!/usr/bin/env bun
import process from 'node:process'
import { normalizeAiProvider } from '../Dashboard/AiProviders'
import { collectLocalAiUsage } from '../Dashboard/LocalAiCollectors'
import { assertSafeUrl } from '../Dashboard/SafeFetch'

interface SyncCliArgs {
  server: string
  accountId: number
  provider: string
  token: string
  lookbackHours: number
  dryRun: boolean
}

function parseArgs(argv: string[]): SyncCliArgs {
  const get = (flag: string): string | undefined => {
    const idx = argv.indexOf(flag)
    return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : undefined
  }
  const server = get('--server') || process.env.DASHBOARD_URL || 'http://127.0.0.1:3280'
  const accountRaw = get('--account') || process.env.STACKS_AI_ACCOUNT_ID || ''
  const providerRaw = get('--provider') || process.env.STACKS_AI_PROVIDER || ''
  const token = get('--token') || process.env.STACKS_AI_INGEST_TOKEN || ''
  const lookbackRaw = get('--hours') || '168'
  const dryRun = argv.includes('--dry-run')

  const accountId = Number.parseInt(accountRaw, 10)
  const provider = normalizeAiProvider(providerRaw) || ''
  const lookbackHours = Math.max(1, Math.min(24 * 30, Number.parseInt(lookbackRaw, 10) || 168))

  if (!Number.isSafeInteger(accountId) || accountId <= 0 || !provider || (!token && !dryRun)) {
    console.error('Usage: bun run ai:sync -- --server http://127.0.0.1:3280 --account <id> --provider <claude|codex|gemini> --token <sd_ai_...> [--hours 168] [--dry-run]')
    process.exit(1)
  }

  return { server: server.replace(/\/+$/, ''), accountId, provider, token, lookbackHours, dryRun }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const parsedUrl = assertSafeUrl(args.server, true)
  const buckets = collectLocalAiUsage(args.provider, { lookbackHours: args.lookbackHours })

  if (args.dryRun) {
    const totalTokens = buckets.reduce((sum, b) => sum + b.totalTokens, 0)
    console.log(JSON.stringify({ provider: args.provider, buckets: buckets.length, totalTokens, sample: buckets.slice(-3) }, null, 2))
    return
  }

  if (buckets.length === 0) {
    console.log(`No local ${args.provider} token usage metadata found in the last ${args.lookbackHours}h.`)
    return
  }

  let pushed = 0
  for (let i = 0; i < buckets.length; i += 50) {
    const chunk = buckets.slice(i, i + 50)
    const target = `${parsedUrl.origin}/api/ai-accounts/${args.accountId}/usage`
    const res = await fetch(target, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${args.token}`,
      },
      body: JSON.stringify({ snapshots: chunk }),
    })
    if (!res.ok) {
      const body = await res.text()
      console.error(`Failed pushing batch (${res.status}): ${body}`)
      process.exit(1)
    }
    pushed += chunk.length
  }

  const totalTokens = buckets.reduce((sum, b) => sum + b.totalTokens, 0)
  console.log(`Synced ${pushed} hourly ${args.provider} usage bucket(s) (${totalTokens.toLocaleString()} tokens) to ${parsedUrl.origin}.`)
}

if (import.meta.main) {
  await main()
}
