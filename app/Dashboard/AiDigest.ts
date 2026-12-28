import type { Database } from 'bun:sqlite'
import process from 'node:process'
import {
  type AiLeaderboardPayload,
  buildAiLeaderboard,
  getIntegrationByProvider,
  getIntegrationSecret,
  openDashboardDb,
  recordIntegrationSyncStatus,
  seedDashboardDatabase,
} from './Database'
import { assertSafeUrl, type SafeFetchOptions, safeFetchText } from './SafeFetch'

export type DigestTarget = 'slack' | 'discord' | 'generic'

function escapeCsvCell(value: unknown): string {
  let str = value === null || value === undefined ? '' : String(value)
  // Guard against spreadsheet formula injection on string cells
  if (/^[=+\-@\t\r]/.test(str) && typeof value === 'string') {
    str = `'${str}`
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replaceAll('"', '""')}"`
  }
  return str
}

export function formatLeaderboardCsv(leaderboard: AiLeaderboardPayload): string {
  const headers = [
    'rank',
    'name',
    'github_handle',
    'role',
    'active',
    'streak_days',
    'top_model',
    'window',
    'window_tokens',
    'window_cost_usd',
    'tokens_24h',
    'cost_24h_usd',
    'tokens_7d',
    'cost_7d_usd',
    'tokens_30d',
    'cost_30d_usd',
    'claude_tokens',
    'codex_tokens',
    'gemini_tokens',
    'openrouter_tokens',
    'cursor_tokens',
    'last_synced_at',
  ]

  const rows = leaderboard.members.map((m) => {
    const byProv = new Map(m.providerMix.map(p => [p.provider, p.tokensRaw]))
    return [
      m.rank,
      m.name,
      m.githubHandle,
      m.role,
      m.active ? 'true' : 'false',
      m.streakDays,
      m.topModel || '',
      leaderboard.activeWindow,
      m.tokensRaw,
      m.costUsd,
      m.tokens24hRaw,
      m.cost24hUsd,
      m.tokens7dRaw,
      m.cost7dUsd,
      m.tokens30dRaw,
      m.cost30dUsd,
      byProv.get('claude') ?? 0,
      byProv.get('codex') ?? 0,
      byProv.get('gemini') ?? 0,
      byProv.get('openrouter') ?? 0,
      byProv.get('cursor') ?? 0,
      m.lastSyncedAt ?? '',
    ].map(escapeCsvCell).join(',')
  })

  return `${[headers.join(','), ...rows].join('\n')}\n`
}

export function detectDigestTarget(url: string, explicit?: DigestTarget): DigestTarget {
  if (explicit) return explicit
  const lower = url.toLowerCase()
  if (lower.includes('hooks.slack.com')) return 'slack'
  if (lower.includes('discord.com/api/webhooks') || lower.includes('discordapp.com/api/webhooks')) return 'discord'
  return 'generic'
}

export function buildDigestPayload(leaderboard: AiLeaderboardPayload, target: DigestTarget): Record<string, unknown> {
  const windowLabel = leaderboard.activeWindow
  const headline = `Stacks Team AI Leaderboard (${windowLabel}) — ${leaderboard.totalTokens} tokens · ${leaderboard.totalCost}`
  const topLines = leaderboard.members.slice(0, 5).map((m) => {
    const streak = m.streakDays > 0 ? ` · ${m.streakDays}d streak` : ''
    const model = m.topModel ? ` · ${m.topModel}` : ''
    return `#${m.rank} ${m.name} — ${m.tokens} (${m.cost})${streak}${model}`
  })
  const providerLine = leaderboard.providers
    .map(p => `${p.name}: ${p.tokens} (${p.share}%)`)
    .join(' · ')
  const standingsText = topLines.length > 0 ? topLines.join('\n') : 'No connected team usage yet.'
  const budgetLine = leaderboard.budget
    ? `${leaderboard.budget.status === 'exceeded' ? '[BUDGET EXCEEDED] ' : leaderboard.budget.status === 'warning' ? '[BUDGET WARNING] ' : ''}$${leaderboard.budget.spend30dUsd.toFixed(2)} / $${leaderboard.budget.monthlyBudgetUsd.toFixed(2)} (${leaderboard.budget.usedPct}% of 30d budget)`
    : ''

  if (target === 'slack') {
    return {
      text: `${headline}${budgetLine ? `\n${budgetLine}` : ''}\n${standingsText}`,
      blocks: [
        {
          type: 'header',
          text: { type: 'plain_text', text: `Team AI Leaderboard (${windowLabel})`, emoji: true },
        },
        {
          type: 'section',
          text: {
            type: 'mrkdwn',
            text: `*Total:* ${leaderboard.totalTokens} tokens (${leaderboard.totalCost}) · *Delta:* ${leaderboard.delta}\n*Providers:* ${providerLine}${budgetLine ? `\n*Monthly Budget:* ${budgetLine}` : ''}`,
          },
        },
        {
          type: 'section',
          text: {
            type: 'mrkdwn',
            text: `*Standings*\n${standingsText}`,
          },
        },
      ],
    }
  }

  if (target === 'discord') {
    return {
      content: `${headline}${budgetLine ? ` · ${budgetLine}` : ''}`,
      embeds: [
        {
          title: `Stacks Team AI Leaderboard (${windowLabel})`,
          color: leaderboard.budget?.status === 'exceeded' ? 0xFF453A : leaderboard.budget?.status === 'warning' ? 0xFF9F0A : 0x0A84FF,
          description: standingsText,
          fields: [
            { name: 'Total Tokens', value: leaderboard.totalTokens, inline: true },
            { name: 'Estimated Spend', value: leaderboard.totalCost, inline: true },
            { name: 'Connected Accounts', value: String(leaderboard.connectedAccountsCount), inline: true },
            ...(budgetLine ? [{ name: 'Monthly Budget', value: budgetLine, inline: false }] : []),
            { name: 'Provider Mix', value: providerLine || '—', inline: false },
          ],
          timestamp: leaderboard.updatedAt,
        },
      ],
    }
  }

  return {
    event: 'ai_leaderboard.digest',
    headline,
    window: windowLabel,
    totalTokens: leaderboard.totalTokens,
    totalTokensRaw: leaderboard.totalTokensRaw,
    totalCost: leaderboard.totalCost,
    totalCostUsd: leaderboard.totalCostUsd,
    budget: leaderboard.budget,
    providers: leaderboard.providers,
    modelBreakdown: leaderboard.modelBreakdown,
    members: leaderboard.members.slice(0, 10).map(m => ({
      rank: m.rank,
      name: m.name,
      tokens: m.tokens,
      cost: m.cost,
      streakDays: m.streakDays,
      topModel: m.topModel,
    })),
    updatedAt: leaderboard.updatedAt,
  }
}

export async function sendLeaderboardDigest(
  db: Database,
  options: {
    window?: '24h' | '7d' | '30d'
    webhookUrl?: string
    target?: DigestTarget
    fetcher?: (url: string, opts?: SafeFetchOptions) => Promise<{ status: number; ok: boolean; durationMs: number; body: string }>
  } = {},
): Promise<{ ok: boolean; target: DigestTarget; status?: number; message: string; payload?: Record<string, unknown> }> {
  const window = options.window ?? '7d'
  const integration = getIntegrationByProvider(db, 'digest-webhook')
  const storedUrl = getIntegrationSecret(db, 'digest-webhook')
    || (typeof integration?.config?.url === 'string' ? integration.config.url : '')
  const rawUrl = (options.webhookUrl ?? storedUrl ?? '').trim()

  if (!rawUrl) {
    return { ok: false, target: options.target ?? 'generic', message: 'No digest webhook URL configured. Save a Slack / Discord Digest Webhook in Settings.' }
  }

  const parsed = assertSafeUrl(rawUrl, false)
  if (parsed.protocol !== 'https:') {
    throw new Error('Digest webhook URL must use https://')
  }

  const target = detectDigestTarget(parsed.toString(), options.target)
  const leaderboard = buildAiLeaderboard(db, { window })
  const payload = buildDigestPayload(leaderboard, target)
  const fetcher = options.fetcher ?? safeFetchText

  try {
    const res = await fetcher(parsed.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      timeoutMs: 8000,
    })
    if (!res.ok) {
      const msg = `Digest webhook returned HTTP ${res.status}`
      if (integration) recordIntegrationSyncStatus(db, 'digest-webhook', msg)
      return { ok: false, target, status: res.status, message: msg, payload }
    }
    if (integration) recordIntegrationSyncStatus(db, 'digest-webhook', null)
    return {
      ok: true,
      target,
      status: res.status,
      message: `Sent ${window} AI leaderboard digest to ${target} webhook (${res.durationMs}ms).`,
      payload,
    }
  }
  catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (integration) recordIntegrationSyncStatus(db, 'digest-webhook', msg)
    return { ok: false, target, message: msg, payload }
  }
}

if (import.meta.main) {
  const winIdx = process.argv.indexOf('--window')
  const rawWin = winIdx >= 0 ? process.argv[winIdx + 1] : '24h'
  const window = rawWin === '7d' || rawWin === '30d' ? rawWin : '24h'
  const db = openDashboardDb()
  seedDashboardDatabase(db)
  if (!getIntegrationByProvider(db, 'digest-webhook')) {
    console.log('No digest-webhook configured; skipping scheduled AI leaderboard digest.')
  }
  else {
    const res = await sendLeaderboardDigest(db, { window })
    if (res.ok) console.log(res.message)
    else {
      console.error(res.message)
      process.exit(1)
    }
  }
}
