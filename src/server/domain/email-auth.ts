import { createHmac, randomInt } from 'node:crypto'
import nodemailer from 'nodemailer'
import type { EmailAuthPurpose } from '../../shared/contracts'
import { AliceError } from '../../shared/errors'
import { generateSecret, safeEqual, sha256 } from '../auth/crypto'
import type { AppContext } from '../context'

const TTL_MS = 10 * 60_000
const RESEND_MS = 30_000
const MAX_ATTEMPTS = 5
const LOCAL_TEST_HOSTS = new Set(['localhost', '127.0.0.1'])
export const EMAIL_AUTH_COOKIE = 'alice_email_auth'
export const EMAIL_AUTH_TTL_SECONDS = TTL_MS / 1_000

interface EmailChallenge {
  token_hash: string
  email: string
  email_key: string
  purpose: EmailAuthPurpose
  binding: string | null
  code_hash: string | null
  attempts: number
  verified_at: number | null
}

export function emailAuthAvailable(ctx: AppContext): boolean {
  const { publicUrl, emailAuth, env } = ctx.config
  return !!emailAuth && (publicUrl.protocol === 'https:' || (env !== 'production' && LOCAL_TEST_HOSTS.has(publicUrl.hostname)))
}

function digest(secret: string, value: string): string {
  return createHmac('sha256', secret).update(value).digest('hex')
}

function unavailable(): AliceError {
  return new AliceError('EMAIL_AUTH_UNAVAILABLE', 'Email verification is unavailable. Try again later or contact the server administrator.')
}

function invalidCode(): AliceError {
  return new AliceError('UNAUTHENTICATED', 'The code is invalid or expired. Check the code or request a new one.')
}

export function verifiedEmailKey(email: string): string {
  const separator = email.lastIndexOf('@')
  return email.slice(0, separator + 1) + email.slice(separator + 1).toLowerCase()
}

function getChallenge(ctx: AppContext, token: string | undefined): EmailChallenge | undefined {
  if (!token?.startsWith('alice_email_')) return
  return ctx.db.prepare(
    'SELECT token_hash, email, email_key, purpose, binding, code_hash, attempts, verified_at FROM email_auth_challenges WHERE workspace_id = ? AND token_hash = ? AND expires_at > ? AND consumed_at IS NULL',
  ).get(ctx.workspaceId, sha256(token), Date.now()) as EmailChallenge | undefined
}

export async function startEmailAuth(ctx: AppContext, email: string, purpose: EmailAuthPurpose, ip: string, binding: string | null = null): Promise<string> {
  const config = ctx.config.emailAuth
  if (!config || !emailAuthAvailable(ctx)) throw unavailable()

  const now = Date.now()
  const token = generateSecret('alice_email_')
  const tokenHash = sha256(token)
  const code = String(randomInt(100_000_000)).padStart(8, '0')
  const emailKey = email.toLowerCase()
  const ipHash = digest(config.secret, 'ip:' + ip)
  ctx.db.transaction(() => {
    ctx.db.prepare('DELETE FROM email_auth_challenges WHERE expires_at <= ?').run(now)
    const recent = ctx.db.prepare(
      'SELECT count(*) AS count, max(issued_at) AS last FROM email_auth_challenges WHERE workspace_id = ? AND email_key = ? AND issued_at > ?',
    ).get(ctx.workspaceId, emailKey, now - TTL_MS) as { count: number; last: number | null }
    const address = ctx.db.prepare(
      'SELECT count(*) AS count FROM email_auth_challenges WHERE workspace_id = ? AND ip_hash = ? AND issued_at > ?',
    ).get(ctx.workspaceId, ipHash, now - 60_000) as { count: number }
    if (recent.count >= 5 || (recent.last !== null && now - recent.last < RESEND_MS) || address.count >= ctx.config.authRateLimitPerMinute) {
      throw new AliceError('RATE_LIMITED', 'Too many code requests. Wait before requesting another code.')
    }
    ctx.db.prepare(
      'INSERT INTO email_auth_challenges (token_hash, workspace_id, email, email_key, ip_hash, purpose, binding, code_hash, issued_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(tokenHash, ctx.workspaceId, email, emailKey, ipHash, purpose, binding, digest(config.secret, tokenHash + ':' + code), now, now + TTL_MS)
  })()

  const { smtpUrl } = config
  const secure = smtpUrl.protocol === 'smtps:'
  const plaintextTest = ctx.config.env === 'test' && LOCAL_TEST_HOSTS.has(smtpUrl.hostname)
  try {
    const mailer = nodemailer.createTransport({
      host: smtpUrl.hostname,
      port: smtpUrl.port ? Number(smtpUrl.port) : secure ? 465 : 587,
      secure,
      requireTLS: !secure && !plaintextTest,
      ...(smtpUrl.username ? { auth: { user: decodeURIComponent(smtpUrl.username), pass: decodeURIComponent(smtpUrl.password) } } : {}),
      connectionTimeout: 5_000,
      greetingTimeout: 5_000,
      socketTimeout: 5_000,
      dnsTimeout: 5_000,
    })
    await mailer.sendMail({
      from: config.from,
      to: email,
      subject: 'Your Alice verification code',
      text: `Your Alice verification code for ${ctx.config.publicUrl.origin} is ${code}. It expires in 10 minutes.`,
    })
  } catch {
    ctx.db.prepare('UPDATE email_auth_challenges SET code_hash = NULL WHERE token_hash = ?').run(tokenHash)
    ctx.log?.warn('alice.email_verification.delivery_failed')
    throw unavailable()
  }
  ctx.log?.info('alice.email_verification.sent')
  return token
}

export function verifyEmailAuth(ctx: AppContext, token: string | undefined, code: string): void {
  const config = ctx.config.emailAuth
  if (!config || !emailAuthAvailable(ctx)) throw unavailable()
  const valid = ctx.db.transaction(() => {
    const row = getChallenge(ctx, token)
    if (!row?.code_hash || row.attempts >= MAX_ATTEMPTS || row.verified_at !== null) return false
    const matches = safeEqual(row.code_hash, digest(config.secret, row.token_hash + ':' + code))
    if (matches) {
      ctx.db.prepare('UPDATE email_auth_challenges SET code_hash = NULL, verified_at = ? WHERE token_hash = ?').run(Date.now(), row.token_hash)
    } else {
      ctx.db.prepare('UPDATE email_auth_challenges SET attempts = attempts + 1 WHERE token_hash = ?').run(row.token_hash)
    }
    return matches
  })()
  if (!valid) throw invalidCode()
}

export function verifiedEmail(ctx: AppContext, token: string | undefined, purpose: EmailAuthPurpose, binding: string | null = null): { email: string; emailKey: string; proofId: string } {
  const row = getChallenge(ctx, token)
  if (!row || row.verified_at === null || row.purpose !== purpose || row.binding !== binding) throw invalidCode()
  return { email: row.email, emailKey: verifiedEmailKey(row.email), proofId: row.token_hash }
}

export function consumeEmailProof(ctx: AppContext, proofId: string): void {
  const now = Date.now()
  const { changes } = ctx.db.prepare(
    'UPDATE email_auth_challenges SET consumed_at = ? WHERE workspace_id = ? AND token_hash = ? AND verified_at IS NOT NULL AND consumed_at IS NULL AND expires_at > ?',
  ).run(now, ctx.workspaceId, proofId, now)
  if (!changes) throw invalidCode()
}
