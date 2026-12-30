import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { assertSafeUrl } from '../Dashboard/SafeFetch'

export interface SavedSyncAccount {
  accountId: number
  provider: string
  ingestToken: string
  label?: string
  enabled: boolean
  addedAt: string
}

export interface LocalSyncConfig {
  version: 1
  serverUrl: string
  intervalSeconds: number
  lookbackHours: number
  accounts: SavedSyncAccount[]
}

export const LAUNCH_AGENT_LABEL = 'com.stacksjs.dashboard.aisync'

export function resolveSyncConfigPath(override?: string): string {
  const raw = override?.trim() || process.env.STACKS_AI_SYNC_CONFIG?.trim()
  if (raw) return resolve(raw)
  return join(os.homedir(), '.config', 'stacks-dashboard', 'sync.json')
}

export function resolveLaunchAgentPath(override?: string): string {
  const raw = override?.trim()
  if (raw) return resolve(raw)
  return join(os.homedir(), 'Library', 'LaunchAgents', `${LAUNCH_AGENT_LABEL}.plist`)
}

export function maskIngestToken(token: string): string {
  const clean = token.trim()
  if (!clean) return ''
  if (clean.length <= 10) return '****'
  return `${clean.slice(0, 6)}****${clean.slice(-4)}`
}

export function loadSyncConfig(configPath?: string): LocalSyncConfig | null {
  const target = resolveSyncConfigPath(configPath)
  if (!existsSync(target)) return null
  try {
    const parsed = JSON.parse(readFileSync(target, 'utf8')) as Partial<LocalSyncConfig>
    if (!parsed || typeof parsed !== 'object') return null
    const serverUrl = typeof parsed.serverUrl === 'string' && parsed.serverUrl.trim()
      ? parsed.serverUrl.trim().replace(/\/+$/, '')
      : 'http://127.0.0.1:3280'
    const intervalSeconds = Math.max(30, Math.min(86_400, Number(parsed.intervalSeconds) || 300))
    const lookbackHours = Math.max(1, Math.min(24 * 30, Number(parsed.lookbackHours) || 168))
    const accounts: SavedSyncAccount[] = Array.isArray(parsed.accounts)
      ? parsed.accounts
          .filter(a => a && typeof a === 'object' && Number.isSafeInteger(Number(a.accountId)) && Number(a.accountId) > 0 && typeof a.provider === 'string' && typeof a.ingestToken === 'string')
          .map(a => ({
            accountId: Number(a.accountId),
            provider: String(a.provider).trim().toLowerCase(),
            ingestToken: String(a.ingestToken).trim(),
            label: typeof a.label === 'string' && a.label.trim() ? a.label.trim() : undefined,
            enabled: a.enabled !== false,
            addedAt: typeof a.addedAt === 'string' && a.addedAt ? a.addedAt : new Date().toISOString(),
          }))
      : []

    return {
      version: 1,
      serverUrl,
      intervalSeconds,
      lookbackHours,
      accounts,
    }
  }
  catch {
    return null
  }
}

export function saveSyncConfig(config: LocalSyncConfig, configPath?: string): string {
  const target = resolveSyncConfigPath(configPath)
  assertSafeUrl(config.serverUrl, true)
  const dir = dirname(target)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try { chmodSync(dir, 0o700) } catch {}

  const normalized: LocalSyncConfig = {
    version: 1,
    serverUrl: config.serverUrl.replace(/\/+$/, ''),
    intervalSeconds: Math.max(30, Math.min(86_400, Math.round(config.intervalSeconds || 300))),
    lookbackHours: Math.max(1, Math.min(24 * 30, Math.round(config.lookbackHours || 168))),
    accounts: config.accounts,
  }

  writeFileSync(target, `${JSON.stringify(normalized, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  try { chmodSync(target, 0o600) } catch {}
  return target
}

export function upsertSyncAccount(
  entry: {
    serverUrl: string
    accountId: number
    provider: string
    ingestToken: string
    label?: string
    lookbackHours?: number
    intervalSeconds?: number
  },
  configPath?: string,
): { config: LocalSyncConfig; path: string } {
  assertSafeUrl(entry.serverUrl, true)
  const existing = loadSyncConfig(configPath)
  const prev = existing?.accounts.find(a => a.accountId === entry.accountId)
  const now = new Date().toISOString()
  const accounts = (existing?.accounts ?? []).filter(a => a.accountId !== entry.accountId)
  accounts.push({
    accountId: entry.accountId,
    provider: entry.provider.trim().toLowerCase(),
    ingestToken: entry.ingestToken.trim(),
    label: entry.label?.trim() || prev?.label,
    enabled: true,
    addedAt: prev?.addedAt ?? now,
  })
  accounts.sort((a, b) => a.accountId - b.accountId)

  const next: LocalSyncConfig = {
    version: 1,
    serverUrl: entry.serverUrl.replace(/\/+$/, ''),
    intervalSeconds: entry.intervalSeconds ?? existing?.intervalSeconds ?? 300,
    lookbackHours: entry.lookbackHours ?? existing?.lookbackHours ?? 168,
    accounts,
  }
  const path = saveSyncConfig(next, configPath)
  return { config: next, path }
}

export function removeSyncAccount(accountId: number, configPath?: string): { removed: boolean; config: LocalSyncConfig | null } {
  const existing = loadSyncConfig(configPath)
  if (!existing) return { removed: false, config: null }
  const nextAccounts = existing.accounts.filter(a => a.accountId !== accountId)
  if (nextAccounts.length === existing.accounts.length) return { removed: false, config: existing }
  const next: LocalSyncConfig = { ...existing, accounts: nextAccounts }
  saveSyncConfig(next, configPath)
  return { removed: true, config: next }
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll('\'', '&apos;')
}

export interface LaunchAgentOptions {
  bunPath?: string
  scriptPath?: string
  workingDirectory?: string
  configPath?: string
  intervalSeconds?: number
  lookbackHours?: number
  logPath?: string
  plistPath?: string
  skipLaunchctl?: boolean
}

export function buildLaunchAgentPlist(options: LaunchAgentOptions = {}): string {
  const bunPath = options.bunPath || process.execPath || '/usr/local/bin/bun'
  const workingDirectory = resolve(options.workingDirectory || process.cwd())
  const scriptPath = resolve(options.scriptPath || join(workingDirectory, 'app', 'Desktop', 'SyncAiUsage.ts'))
  const configPath = resolveSyncConfigPath(options.configPath)
  const intervalSeconds = Math.max(60, Math.min(86_400, Math.round(options.intervalSeconds || 300)))
  const lookbackHours = Math.max(1, Math.min(24 * 30, Math.round(options.lookbackHours || 168)))
  const logPath = options.logPath || join(os.homedir(), 'Library', 'Logs', 'stacks-dashboard-aisync.log')

  const args = [bunPath, scriptPath, '--all', '--config', configPath, '--hours', String(lookbackHours)]
  const argsXml = args.map(arg => `    <string>${escapeXml(arg)}</string>`).join('\n')

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${escapeXml(LAUNCH_AGENT_LABEL)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    argsXml,
    '  </array>',
    '  <key>WorkingDirectory</key>',
    `  <string>${escapeXml(workingDirectory)}</string>`,
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>StartInterval</key>',
    `  <integer>${intervalSeconds}</integer>`,
    '  <key>StandardOutPath</key>',
    `  <string>${escapeXml(logPath)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${escapeXml(logPath)}</string>`,
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    '    <key>PATH</key>',
    '    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>',
    '  </dict>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n')
}

export function installLaunchAgent(options: LaunchAgentOptions = {}): { plistPath: string; loaded: boolean; note: string } {
  const plistPath = resolveLaunchAgentPath(options.plistPath)
  const plistXml = buildLaunchAgentPlist(options)
  mkdirSync(dirname(plistPath), { recursive: true })
  writeFileSync(plistPath, plistXml, { encoding: 'utf8', mode: 0o644 })

  if (options.skipLaunchctl || process.platform !== 'darwin') {
    return {
      plistPath,
      loaded: false,
      note: process.platform !== 'darwin' ? 'LaunchAgent plist written (launchctl only runs on macOS).' : 'LaunchAgent plist written.',
    }
  }

  const uid = typeof process.getuid === 'function' ? process.getuid() : 501
  const domain = `gui/${uid}`
  try {
    Bun.spawnSync(['launchctl', 'bootout', `${domain}/${LAUNCH_AGENT_LABEL}`], { stdout: 'ignore', stderr: 'ignore' })
  }
  catch {}
  const boot = Bun.spawnSync(['launchctl', 'bootstrap', domain, plistPath], { stdout: 'pipe', stderr: 'pipe' })
  if (boot.exitCode === 0) {
    return { plistPath, loaded: true, note: `LaunchAgent loaded into ${domain}.` }
  }
  const errText = new TextDecoder().decode(boot.stderr).trim()
  return {
    plistPath,
    loaded: false,
    note: `Plist written, but launchctl bootstrap returned ${boot.exitCode}${errText ? `: ${errText}` : ''}.`,
  }
}

export function uninstallLaunchAgent(options: { plistPath?: string; skipLaunchctl?: boolean } = {}): { plistPath: string; removed: boolean } {
  const plistPath = resolveLaunchAgentPath(options.plistPath)
  if (!options.skipLaunchctl && process.platform === 'darwin') {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 501
    try {
      Bun.spawnSync(['launchctl', 'bootout', `gui/${uid}/${LAUNCH_AGENT_LABEL}`], { stdout: 'ignore', stderr: 'ignore' })
    }
    catch {}
  }
  if (existsSync(plistPath)) {
    unlinkSync(plistPath)
    return { plistPath, removed: true }
  }
  return { plistPath, removed: false }
}
