import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import process from 'node:process'

function deriveKey(appKey?: string): Buffer {
  const secret = appKey || process.env.APP_KEY || 'stacks-dashboard-dev-key-change-in-production'
  return createHash('sha256').update(secret).digest()
}

/** Encrypt integration credentials at rest with AES-256-GCM. */
export function encryptSecret(plaintext: string, appKey?: string): string {
  const key = deriveKey(appKey)
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `${iv.toString('base64')}.${tag.toString('base64')}.${encrypted.toString('base64')}`
}

/** Decrypt an AES-256-GCM ciphertext produced by `encryptSecret`. */
export function decryptSecret(ciphertext: string, appKey?: string): string {
  const parts = ciphertext.split('.')
  if (parts.length !== 3) throw new Error('Invalid encrypted secret format.')
  const key = deriveKey(appKey)
  const iv = Buffer.from(parts[0]!, 'base64')
  const tag = Buffer.from(parts[1]!, 'base64')
  const data = Buffer.from(parts[2]!, 'base64')
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8')
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

export function verifyTokenHash(token: string, expectedHash: string): boolean {
  if (!token || !expectedHash) return false
  const actual = Buffer.from(sha256Hex(token), 'hex')
  const expected = Buffer.from(expectedHash, 'hex')
  if (actual.length !== expected.length) return false
  return timingSafeEqual(actual, expected)
}

/** Generate a high-entropy bearer token for local CLI / agent AI usage pushes. */
export function generateIngestToken(): string {
  return `sd_ai_${randomBytes(24).toString('base64url')}`
}

/** Return a non-sensitive masked display hint for an API key or token. */
export function maskSecret(secret: string): string {
  const trimmed = secret.trim()
  if (!trimmed) return ''
  if (trimmed.length <= 8) return '••••'
  return `${trimmed.slice(0, 4)}•••${trimmed.slice(-4)}`
}

const CROCKFORD = 'ABCDEFGHJKMNPQRSTVWXYZ23456789'

/** Generate a human-readable 6-character Apple TV pairing code (`ABCD-12` -> `ABCD12`). */
export function generatePairingCode(): string {
  const bytes = randomBytes(6)
  let code = ''
  for (let i = 0; i < 6; i++) code += CROCKFORD[bytes[i]! % CROCKFORD.length]
  return code
}
