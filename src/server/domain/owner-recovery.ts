import fs from 'node:fs'
import path from 'node:path'
import { AliceError } from '../../shared/errors'
import { generateSecret, sha256 } from '../auth/crypto'
import type { AppContext } from '../context'
import { mutate } from './activity'
import { consumeEmailProof, emailAuthAvailable, startEmailAuth, verifiedEmail, verifiedEmailKey } from './email-auth'
import { revokeHumanSessions } from './identity'
import { clearOwnerTrust } from './trusted-browsers'
import { finishRegistration, passkeysAvailable, storePasskey } from './passkeys'

const RECOVERY_FILE = 'owner-recovery-token'
const RECOVERY_TTL = 30 * 60_000

function removeRecoveryFile(ctx: AppContext): void {
  try {
    fs.rmSync(path.join(ctx.config.dataDir, RECOVERY_FILE), { force: true })
  } catch {
    ctx.log?.warn('alice.owner_recovery.file_cleanup_failed')
  }
}

export function prepareOwnerRecovery(ctx: AppContext, cancel: boolean): string | null {
  if (cancel) {
    ctx.db.prepare('DELETE FROM owner_recovery WHERE workspace_id = ?').run(ctx.workspaceId)
    removeRecoveryFile(ctx)
    return null
  }
  if (!emailAuthAvailable(ctx) || !passkeysAvailable(ctx)) {
    throw new AliceError('INVALID_STATE', 'Configure HTTPS and email delivery before starting Owner recovery.')
  }
  const owner = ctx.db.prepare(`SELECT a.id FROM actors a JOIN human_credentials c ON a.id = c.actor_id
    WHERE a.workspace_id = ? AND a.is_owner = 1 AND a.deactivated_at IS NULL AND c.email_verified_at IS NOT NULL`).get(ctx.workspaceId) as { id: string } | undefined
  if (!owner) throw new AliceError('INVALID_STATE', 'Owner recovery requires an Owner with a verified email.')
  const token = generateSecret('alice_rec_')
  const target = path.join(ctx.config.dataDir, RECOVERY_FILE)
  const temporary = target + '.' + process.pid
  fs.writeFileSync(temporary, token + '\n', { flag: 'wx', mode: 0o600 })
  try {
    ctx.db.transaction(() => {
      ctx.db.prepare(`INSERT INTO owner_recovery (workspace_id, actor_id, token_hash, expires_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(workspace_id) DO UPDATE SET actor_id = excluded.actor_id, token_hash = excluded.token_hash, expires_at = excluded.expires_at, used_at = NULL`)
        .run(ctx.workspaceId, owner.id, sha256(token), Date.now() + RECOVERY_TTL)
      fs.renameSync(temporary, target)
    }).immediate()
  } finally {
    fs.rmSync(temporary, { force: true })
  }
  return target
}

function getRecovery(ctx: AppContext, token: string) {
  const row = ctx.db.prepare(`SELECT r.actor_id, r.token_hash, c.email FROM owner_recovery r
    JOIN actors a ON a.id = r.actor_id JOIN human_credentials c ON c.actor_id = a.id
    WHERE r.workspace_id = ? AND r.token_hash = ? AND r.expires_at > ? AND r.used_at IS NULL
      AND a.workspace_id = r.workspace_id AND a.is_owner = 1 AND a.deactivated_at IS NULL AND c.email_verified_at IS NOT NULL`)
    .get(ctx.workspaceId, sha256(token), Date.now()) as { actor_id: string; token_hash: string; email: string } | undefined
  if (!row) throw new AliceError('UNAUTHENTICATED', 'The Owner recovery token is invalid or expired.')
  return row
}

export function startOwnerRecoveryEmail(ctx: AppContext, token: string, ip: string): Promise<string> {
  const recovery = getRecovery(ctx, token)
  return startEmailAuth(ctx, recovery.email, 'recovery', ip, recovery.token_hash)
}

export function proveOwnerRecoveryEmail(ctx: AppContext, token: string, emailToken: string | undefined) {
  const recovery = getRecovery(ctx, token)
  const proof = verifiedEmail(ctx, emailToken, 'recovery', recovery.token_hash)
  if (verifiedEmailKey(recovery.email) !== proof.emailKey) throw new AliceError('FORBIDDEN', 'Recovery requires the verified Owner email.')
  return { recovery, proof }
}

export function finishOwnerRecovery(ctx: AppContext, token: string, emailToken: string | undefined, registration: Awaited<ReturnType<typeof finishRegistration>>): void {
  mutate(ctx, null, (m) => {
    const { recovery, proof } = proveOwnerRecoveryEmail(ctx, token, emailToken)
    if (registration.actorId !== recovery.actor_id) throw new AliceError('FORBIDDEN', 'Recovery did not verify the Owner account.')
    m.db.prepare('UPDATE human_passkeys SET revoked_at = ? WHERE actor_id = ? AND revoked_at IS NULL').run(m.now, recovery.actor_id)
    storePasskey(m, recovery.actor_id, 'Recovered passkey', registration)
    revokeHumanSessions(m, recovery.actor_id, 'owner_recovered')
    // กู้คืนสำเร็จ = เปลี่ยนผู้ควบคุมบัญชี: ทุก browser ที่เคย trusted ต้องผ่านอีเมล + passkey ใหม่
    clearOwnerTrust(m, recovery.actor_id, 'owner_recovered')
    consumeEmailProof(ctx, proof.proofId)
    m.db.prepare('UPDATE owner_recovery SET used_at = ? WHERE workspace_id = ?').run(m.now, m.workspaceId)
    m.record({ verb: 'owner.recovered', resource: { type: 'actor', id: recovery.actor_id } }, recovery.actor_id)
  })
  removeRecoveryFile(ctx)
}
