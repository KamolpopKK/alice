import { generateSecret, sha256 } from '../auth/crypto'
import type { DB } from '../db/database'
import { newId } from '../ids'
import type { AppContext } from '../context'
import { mutate, type Mutation } from './activity'
import type { Actor } from './actors'
import type { TrustedBrowserInfo } from '../../shared/contracts'
import { AliceError } from '../../shared/errors'

// browser ที่ Owner ผ่านอีเมล + passkey ครบแล้ว (SPEC: Owner trusted browsers)
// token อยู่ใน cookie HttpOnly ของ browser; server เก็บแค่ hash และถอนได้ทันที

export const TRUST_COOKIE = 'alice_trusted_browser'
/** Browsers cap cookie lifetime at 400 days; the cookie is re-set on every use. */
export const TRUST_MAX_AGE_SECONDS = 400 * 24 * 60 * 60
const TRUST_PREFIX = 'alice_tb_'

export type TrustRevokeReason = 'forgotten' | 'revoked' | 'owner_recovered' | 'email_changed'

/** What a request tells us about the browser it came from. */
export interface BrowserContext {
  trustToken?: string
  userAgent?: string
}

export interface TrustRow {
  id: string
  actor_id: string
  label: string
  created_at: string
  last_used_at: string
}

/** "<Browser> on <OS>" from a User-Agent; the raw header is never stored. */
export function browserLabel(userAgent: string | undefined): string {
  const ua = userAgent ?? ''
  const browser = /Edg\//.test(ua) ? 'Edge'
    : /OPR\//.test(ua) ? 'Opera'
      : /Firefox\//.test(ua) ? 'Firefox'
        : /Chrome\/|CriOS\//.test(ua) ? 'Chrome'
          : /Safari\//.test(ua) ? 'Safari'
            : 'Browser'
  const os = /iPhone|iPad|iPod/.test(ua) ? 'iOS'
    : /Android/.test(ua) ? 'Android'
      : /Mac OS X|Macintosh/.test(ua) ? 'macOS'
        : /Windows/.test(ua) ? 'Windows'
          : /CrOS/.test(ua) ? 'ChromeOS'
            : /Linux/.test(ua) ? 'Linux'
              : 'an unknown system'
  return `${browser} on ${os}`
}

/** The active trust of this browser for this Owner, or undefined. */
export function findTrust(db: DB, workspaceId: string, actorId: string, token: string | undefined): TrustRow | undefined {
  if (!token || !token.startsWith(TRUST_PREFIX)) return undefined
  return db.prepare(`SELECT id, actor_id, label, created_at, last_used_at FROM owner_trusted_browsers
    WHERE token_hash = ? AND workspace_id = ? AND actor_id = ? AND revoked_at IS NULL`).get(sha256(token), workspaceId, actorId) as TrustRow | undefined
}

export function isTrustActive(db: DB, id: string, actorId: string): boolean {
  return !!db.prepare('SELECT 1 FROM owner_trusted_browsers WHERE id = ? AND actor_id = ? AND revoked_at IS NULL').get(id, actorId)
}

export function touchTrust(db: DB, id: string, now: string): void {
  db.prepare('UPDATE owner_trusted_browsers SET last_used_at = ? WHERE id = ?').run(now, id)
}

/**
 * Reuses this browser's trust for the Owner or creates it. Returns the token the cookie must hold
 * (the existing one is re-set so the cookie lifetime restarts).
 */
export function trustOwnerBrowser(m: Mutation, actorId: string, browser: BrowserContext): { id: string; token: string } {
  const existing = findTrust(m.db, m.workspaceId, actorId, browser.trustToken)
  if (existing && browser.trustToken) {
    touchTrust(m.db, existing.id, m.now)
    return { id: existing.id, token: browser.trustToken }
  }
  const id = newId('tbr')
  const token = generateSecret(TRUST_PREFIX, 43)
  m.db.prepare(`INSERT INTO owner_trusted_browsers (id, workspace_id, actor_id, token_hash, label, created_at, last_used_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, m.workspaceId, actorId, sha256(token), browserLabel(browser.userAgent), m.now, m.now)
  m.record({ verb: 'owner.browser_trusted', resource: { type: 'actor', id: actorId }, data: { trustedBrowserId: id } })
  return { id, token }
}

/** Revokes one trusted browser and ends every web session bound to it, in the caller's transaction. */
export function revokeTrust(m: Mutation, actorId: string, id: string, reason: TrustRevokeReason): boolean {
  const { changes } = m.db.prepare(`UPDATE owner_trusted_browsers SET revoked_at = ?, revoke_reason = ?
    WHERE id = ? AND actor_id = ? AND workspace_id = ? AND revoked_at IS NULL`).run(m.now, reason, id, actorId, m.workspaceId)
  if (!changes) return false
  m.db.prepare('UPDATE sessions SET revoked_at = ? WHERE trusted_browser_id = ? AND revoked_at IS NULL').run(m.now, id)
  m.record({ verb: 'owner.browser_forgotten', resource: { type: 'actor', id: actorId }, data: { trustedBrowserId: id, reason } })
  return true
}

/** Revokes every trusted browser of the Owner (recovery, email change). */
export function clearOwnerTrust(m: Mutation, actorId: string, reason: TrustRevokeReason): number {
  const ids = (m.db.prepare('SELECT id FROM owner_trusted_browsers WHERE actor_id = ? AND workspace_id = ? AND revoked_at IS NULL')
    .all(actorId, m.workspaceId) as { id: string }[]).map((r) => r.id)
  for (const id of ids) revokeTrust(m, actorId, id, reason)
  return ids.length
}

/** "Sign out and forget this browser": revokes the trust this browser holds for the Owner, if any. */
export function forgetBrowser(ctx: AppContext, actor: Actor, token: string | undefined): boolean {
  const trust = findTrust(ctx.db, ctx.workspaceId, actor.id, token)
  if (!trust) return false
  return mutate(ctx, actor, (m) => revokeTrust(m, actor.id, trust.id, 'forgotten')).value
}

function requireOwner(actor: Actor): void {
  if (!actor.isOwner) throw new AliceError('FORBIDDEN', 'Only the Owner has trusted browsers.')
}

/** The Owner's trusted browsers, newest use first. */
export function listTrust(ctx: AppContext, actor: Actor, token: string | undefined): TrustedBrowserInfo[] {
  requireOwner(actor)
  const current = findTrust(ctx.db, ctx.workspaceId, actor.id, token)?.id
  const rows = ctx.db.prepare(`SELECT id, label, created_at AS createdAt, last_used_at AS lastUsedAt FROM owner_trusted_browsers
    WHERE actor_id = ? AND workspace_id = ? AND revoked_at IS NULL ORDER BY last_used_at DESC, id`).all(actor.id, ctx.workspaceId) as Omit<TrustedBrowserInfo, 'current'>[]
  return rows.map((row) => ({ ...row, current: row.id === current }))
}

/** Removes one trusted browser (idempotent for the Owner's own rows); its sessions end at once. */
export function removeTrust(ctx: AppContext, actor: Actor, id: string): void {
  requireOwner(actor)
  const row = ctx.db.prepare('SELECT revoked_at FROM owner_trusted_browsers WHERE id = ? AND actor_id = ? AND workspace_id = ?')
    .get(id, actor.id, ctx.workspaceId) as { revoked_at: string | null } | undefined
  if (!row) throw new AliceError('NOT_FOUND', 'That trusted browser was not found.')
  if (row.revoked_at) return
  mutate(ctx, actor, (m) => revokeTrust(m, actor.id, id, 'revoked'))
}
