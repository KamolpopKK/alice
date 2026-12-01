import { AliceError } from '../../shared/errors'
import { verifyPassword } from '../auth/crypto'
import type { AppContext } from '../context'
import { mutate } from './activity'
import { findActorRow, getPublicActor, type Actor } from './actors'
import { consumeEmailProof, emailAuthAvailable, startEmailAuth, verifiedEmail } from './email-auth'
import { createSession, hasVerifiedOwner, issueOwnerSession, revokeHumanSessions } from './identity'
import { clearOwnerTrust, type BrowserContext } from './trusted-browsers'
import { finishRegistration, passkeysAvailable, storePasskey } from './passkeys'

function requireLegacyAccount(ctx: AppContext, actor: Actor): { password_hash: string } {
  if (!emailAuthAvailable(ctx) || ctx.config.pauseAccountEnrollment || (actor.isOwner && !passkeysAvailable(ctx))) {
    throw new AliceError('INVALID_STATE', 'Account migration is unavailable. Contact the server administrator.')
  }
  if (ctx.config.requireVerifiedBootstrap && !actor.isOwner && !hasVerifiedOwner(ctx)) {
    throw new AliceError('INVALID_STATE', 'The Owner must migrate their account first.')
  }
  const current = findActorRow(ctx.db, actor.id)
  if (!current || current.deactivated_at || current.kind !== 'human' || current.workspace_id !== ctx.workspaceId || current.email_verified_at) {
    throw new AliceError('INVALID_STATE', 'This account is not eligible for migration.')
  }
  const row = ctx.db.prepare('SELECT password_hash FROM human_credentials WHERE actor_id = ?').get(actor.id) as { password_hash: string } | undefined
  if (!row) throw new AliceError('INVALID_STATE', 'This account is not eligible for migration.')
  return row
}

export async function startAccountMigration(ctx: AppContext, actor: Actor, sessionId: string, input: { email: string; password: string; ip: string }) {
  const credentials = requireLegacyAccount(ctx, actor)
  if (!await verifyPassword(input.password, credentials.password_hash)) throw new AliceError('UNAUTHENTICATED', 'The existing password is incorrect.')
  return startEmailAuth(ctx, input.email, 'migrate', input.ip, sessionId)
}

export function accountMigrationEmail(ctx: AppContext, actor: Actor, sessionId: string, emailToken: string | undefined) {
  requireLegacyAccount(ctx, actor)
  return verifiedEmail(ctx, emailToken, 'migrate', sessionId)
}

export function finishAccountMigration(ctx: AppContext, actor: Actor, sessionId: string, emailToken: string | undefined, registration?: Awaited<ReturnType<typeof finishRegistration>>, browser: BrowserContext = {}) {
  return mutate(ctx, actor, (m) => {
    const proof = accountMigrationEmail(ctx, actor, sessionId, emailToken)
    if (actor.isOwner && registration?.actorId !== actor.id) throw new AliceError('FORBIDDEN', 'The Owner must create a passkey before migrating.')
    if (m.db.prepare('SELECT 1 FROM human_credentials WHERE email_key = ? AND actor_id != ?').get(proof.emailKey, actor.id)) {
      throw new AliceError('CONFLICT', 'That email is already linked to another account.')
    }
    const previous = m.db.prepare('SELECT email_key FROM human_credentials WHERE actor_id = ?').get(actor.id) as { email_key: string | null } | undefined
    m.db.prepare(`UPDATE human_credentials SET email = ?, email_key = ?, email_verified_at = ?, password_hash = '', updated_at = ?
      WHERE actor_id = ?`).run(proof.email, proof.emailKey, m.now, m.now, actor.id)
    // อีเมลของ Owner เปลี่ยน: ล้าง trusted browser ทั้งหมดก่อนออก trust ใหม่ให้ browser นี้
    if (actor.isOwner && previous?.email_key !== proof.emailKey) clearOwnerTrust(m, actor.id, 'email_changed')
    if (registration) storePasskey(m, actor.id, 'Primary passkey', registration)
    consumeEmailProof(ctx, proof.proofId)
    revokeHumanSessions(m, actor.id, 'account_migrated')
    m.record({ verb: 'account.migrated', resource: { type: 'actor', id: actor.id } })
    return { actor: getPublicActor(ctx.db, actor.id), session: actor.isOwner ? issueOwnerSession(ctx, m, actor.id, browser) : createSession(ctx, actor.id, 'email') }
  }).value
}
