import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import type { AiUsageBucket } from '../../app/Dashboard/AiProviders'
import { runSyncCli } from '../../app/Desktop/SyncAiUsage'
import {
  buildLaunchAgentPlist,
  installLaunchAgent,
  LAUNCH_AGENT_LABEL,
  loadSyncConfig,
  maskIngestToken,
  removeSyncAccount,
  uninstallLaunchAgent,
  upsertSyncAccount,
} from '../../app/Desktop/SyncConfig'

const tmpRoot = mkdtempSync(join(os.tmpdir(), 'stacks-ai-sync-test-'))

afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true })
})

function sampleBucket(provider: string, tokens: number): AiUsageBucket {
  return {
    bucketStart: '2026-12-28T06:00:00.000Z',
    bucketEnd: '2026-12-28T07:00:00.000Z',
    windowKind: 'hourly',
    source: 'local_cli',
    model: provider === 'claude' ? 'claude-sonnet-4-6' : provider === 'codex' ? 'gpt-5-codex' : 'gemini-3-pro',
    inputTokens: Math.round(tokens * 0.7),
    outputTokens: Math.round(tokens * 0.3),
    cachedTokens: 0,
    totalTokens: tokens,
    estimatedCostUsd: 0.42,
    requestCount: 5,
    sessionCount: 1,
  }
}

describe('Local AI Sync Config, Multi-Provider Sync & macOS LaunchAgent', () => {
  test('persists sync config with owner-only 0600 permissions and masks tokens in --status', async () => {
    const configPath = join(tmpRoot, 'secure-dir', 'sync.json')
    const rawToken = 'sd_ai_SUPER_SECRET_TOKEN_987654321'

    const { path } = upsertSyncAccount({
      serverUrl: 'http://127.0.0.1:3280/',
      accountId: 7,
      provider: 'claude',
      ingestToken: rawToken,
      label: 'Glenn · Claude Max',
    }, configPath)

    expect(path).toBe(configPath)
    const mode = statSync(configPath).mode & 0o777
    expect(mode).toBe(0o600)

    const loaded = loadSyncConfig(configPath)
    expect(loaded?.serverUrl).toBe('http://127.0.0.1:3280')
    expect(loaded?.accounts.length).toBe(1)
    expect(loaded?.accounts[0]?.provider).toBe('claude')
    expect(maskIngestToken(rawToken)).toBe('sd_ai_****4321')

    const lines: string[] = []
    const res = await runSyncCli(['--status', '--config', configPath], {
      plistPath: join(tmpRoot, 'nonexistent.plist'),
      log: line => lines.push(line),
      error: line => lines.push(line),
    })

    expect(res.exitCode).toBe(0)
    const output = lines.join('\n')
    expect(output).toContain('Glenn · Claude Max')
    expect(output).toContain('sd_ai_****4321')
    expect(output).not.toContain(rawToken)
  })

  test('saves with --save and syncs all providers in one pass with --all', async () => {
    const configPath = join(tmpRoot, 'multi', 'sync.json')
    const pushes: Array<{ url: string; auth: string; count: number }> = []
    const logs: string[] = []

    const mockFetch = async (url: string, init: RequestInit): Promise<Response> => {
      const headers = init.headers as Record<string, string>
      const body = JSON.parse(String(init.body || '{}')) as { snapshots?: unknown[] }
      pushes.push({
        url,
        auth: headers.Authorization || '',
        count: Array.isArray(body.snapshots) ? body.snapshots.length : 0,
      })
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }

    const mockCollect = (provider: string) => [sampleBucket(provider, provider === 'claude' ? 120_000 : 85_000)]

    const first = await runSyncCli([
      '--server', 'http://127.0.0.1:3280',
      '--account', '11',
      '--provider', 'claude',
      '--token', 'sd_ai_claude_token_1111',
      '--save',
      '--config', configPath,
    ], { collect: mockCollect, fetchImpl: mockFetch, log: l => logs.push(l), error: l => logs.push(l) })

    expect(first.exitCode).toBe(0)

    const second = await runSyncCli([
      '--server', 'http://127.0.0.1:3280',
      '--account', '12',
      '--provider', 'codex',
      '--token', 'sd_ai_codex_token_2222',
      '--save',
      '--config', configPath,
    ], { collect: mockCollect, fetchImpl: mockFetch, log: l => logs.push(l), error: l => logs.push(l) })

    expect(second.exitCode).toBe(0)
    expect(pushes.length).toBe(2)

    pushes.length = 0
    const allRes = await runSyncCli(['--all', '--config', configPath], {
      collect: mockCollect,
      fetchImpl: mockFetch,
      log: l => logs.push(l),
      error: l => logs.push(l),
    })

    expect(allRes.exitCode).toBe(0)
    expect(pushes.length).toBe(2)
    expect(pushes[0]?.url).toBe('http://127.0.0.1:3280/api/ai-accounts/11/usage')
    expect(pushes[0]?.auth).toBe('Bearer sd_ai_claude_token_1111')
    expect(pushes[1]?.url).toBe('http://127.0.0.1:3280/api/ai-accounts/12/usage')
    expect(pushes[1]?.auth).toBe('Bearer sd_ai_codex_token_2222')

    const removed = removeSyncAccount(11, configPath)
    expect(removed.removed).toBe(true)
    expect(loadSyncConfig(configPath)?.accounts.map(a => a.accountId)).toEqual([12])
  })

  test('generates, installs, and removes valid XML macOS LaunchAgent plist safely', async () => {
    const configPath = join(tmpRoot, 'agent', 'sync.json')
    const plistPath = join(tmpRoot, 'agent', `${LAUNCH_AGENT_LABEL}.plist`)
    upsertSyncAccount({
      serverUrl: 'http://127.0.0.1:3280',
      accountId: 21,
      provider: 'gemini',
      ingestToken: 'sd_ai_gemini_token_3333',
    }, configPath)

    const xml = buildLaunchAgentPlist({
      bunPath: '/opt/homebrew/bin/bun',
      workingDirectory: '/Users/dev/dashboard',
      configPath,
      intervalSeconds: 240,
      lookbackHours: 72,
    })

    expect(xml).toContain(`<string>${LAUNCH_AGENT_LABEL}</string>`)
    expect(xml).toContain('<string>--all</string>')
    expect(xml).toContain('<integer>240</integer>')
    expect(xml).toContain('<string>72</string>')

    const installed = installLaunchAgent({ configPath, plistPath, intervalSeconds: 240, skipLaunchctl: true })
    expect(existsSync(installed.plistPath)).toBe(true)
    expect(readFileSync(installed.plistPath, 'utf8')).toContain(LAUNCH_AGENT_LABEL)

    const uninstallRes = await runSyncCli(['--uninstall-agent', '--config', configPath], {
      plistPath,
      skipLaunchctl: true,
      log: () => {},
      error: () => {},
    })
    expect(uninstallRes.exitCode).toBe(0)
    expect(existsSync(plistPath)).toBe(false)

    // Repeat uninstall is idempotent
    expect(uninstallLaunchAgent({ plistPath, skipLaunchctl: true }).removed).toBe(false)
  })
})
