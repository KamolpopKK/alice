import { AliceError } from '../../shared/errors'
import { generateSecret, sha256 } from '../auth/crypto'
import type { AppContext } from '../context'

// ขั้นที่ 2 ของ Owner sign-in: เก็บผล passkey ที่ผ่านแล้วไว้ 10 นาที รอรหัสอีเมล (ใช้ได้ครั้งเดียว)
export const OWNER_STEP_COOKIE = 'alice_owner_step'
export const OWNER_STEP_TTL_SECONDS = 600
const STEP_PREFIX = 'alice_step_'
const FLOW = 'owner-step'

export function stepExpired(): AliceError {
  return new AliceError('UNAUTHENTICATED', 'Your sign-in step expired. Sign in with your passkey again.')
}

/** Holds a verified Owner passkey proof server-side; returns the step token for the cookie. */
export function startOwnerStep(ctx: AppContext, actorId: string): string {
  const now = Date.now()
  const token = generateSecret(STEP_PREFIX)
  ctx.db.prepare('DELETE FROM webauthn_challenges WHERE expires_at <= ?').run(now)
  ctx.db.prepare('INSERT INTO webauthn_challenges VALUES (?, ?, ?, NULL, ?, NULL, ?, ?)')
    .run(sha256(token), ctx.workspaceId, FLOW, actorId, '', now + OWNER_STEP_TTL_SECONDS * 1_000)
  return token
}

/** The pending step for this browser, or a 401 asking for the passkey again. */
export function ownerStep(ctx: AppContext, token: string | undefined): { stepId: string; actorId: string } {
  if (!token?.startsWith(STEP_PREFIX)) throw stepExpired()
  const row = ctx.db.prepare('SELECT token_hash, actor_id FROM webauthn_challenges WHERE token_hash = ? AND workspace_id = ? AND flow = ? AND expires_at > ?')
    .get(sha256(token), ctx.workspaceId, FLOW, Date.now()) as { token_hash: string; actor_id: string } | undefined
  if (!row) throw stepExpired()
  return { stepId: row.token_hash, actorId: row.actor_id }
}

export function consumeOwnerStep(ctx: AppContext, stepId: string): void {
  const { changes } = ctx.db.prepare('DELETE FROM webauthn_challenges WHERE token_hash = ? AND workspace_id = ? AND flow = ? AND expires_at > ?')
    .run(stepId, ctx.workspaceId, FLOW, Date.now())
  if (!changes) throw stepExpired()
}

/** "o•••@example.test": enough to recognise the address without revealing it. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@')
  return email.slice(0, Math.min(1, at)) + '•••' + email.slice(at)
}
