import type { AccessRequest } from '../../shared/contracts'
import { AliceError } from '../../shared/errors'
import type { AppContext } from '../context'
import { newId } from '../ids'
import { mutate } from './activity'
import { type Actor, getPublicActor, requireOwner } from './actors'
import { consumeEmailProof, verifiedEmail, verifiedEmailKey } from './email-auth'
import { addVerifiedHuman, createSession, findVerifiedHuman, requireOpenAdmission } from './identity'

const SELECT_REQUEST = `
  SELECT id, email, display_name AS displayName, status, created_at AS createdAt,
         decided_by AS decidedBy, decided_at AS decidedAt
  FROM access_requests WHERE workspace_id = ?
`

function latestRequest(ctx: AppContext, emailKey: string): AccessRequest | null {
  return (ctx.db.prepare(SELECT_REQUEST + ' AND email_key = ? ORDER BY created_at DESC, id DESC LIMIT 1')
    .get(ctx.workspaceId, emailKey) as AccessRequest | undefined) ?? null
}

export function getOwnRequest(ctx: AppContext, token: string | undefined): AccessRequest | null {
  return latestRequest(ctx, verifiedEmail(ctx, token, 'join').emailKey)
}

export function submitAccessRequest(ctx: AppContext, token: string | undefined, displayName: string): AccessRequest {
  requireOpenAdmission(ctx)
  return mutate(ctx, null, (m) => {
    const proof = verifiedEmail(ctx, token, 'join')
    const existing = latestRequest(ctx, proof.emailKey)
    if (existing) return existing
    if (m.db.prepare('SELECT 1 FROM human_credentials WHERE email_key = ?').get(proof.emailKey)) {
      throw new AliceError('CONFLICT', 'This email is already linked to an account. Sign in or contact the server administrator.')
    }
    const id = newId('acr')
    m.db.prepare("INSERT INTO access_requests (id, workspace_id, email, email_key, display_name, status, created_at) VALUES (?, ?, ?, ?, ?, 'pending', ?)")
      .run(id, ctx.workspaceId, proof.email, proof.emailKey, displayName, m.now)
    return { id, email: proof.email, displayName, status: 'pending' as const, createdAt: m.now, decidedAt: null, decidedBy: null }
  }).value
}

export function listAccessRequests(ctx: AppContext, actor: Actor): AccessRequest[] {
  requireOwner(actor)
  return ctx.db.prepare(SELECT_REQUEST + ' ORDER BY status = \'pending\' DESC, created_at DESC, id DESC')
    .all(ctx.workspaceId) as AccessRequest[]
}

export function decideAccessRequest(ctx: AppContext, actor: Actor, id: string, decision: 'approved' | 'rejected'): AccessRequest {
  requireOwner(actor)
  return mutate(ctx, actor, (m) => {
    const request = m.db.prepare(SELECT_REQUEST + ' AND id = ?').get(ctx.workspaceId, id) as AccessRequest | undefined
    if (!request) throw new AliceError('NOT_FOUND', 'Access request not found.')
    if (request.status === decision) return request
    if (request.status !== 'pending') throw new AliceError('INVALID_STATE', 'This request already has a decision.')
    if (decision === 'approved') {
      requireOpenAdmission(ctx)
      const emailKey = verifiedEmailKey(request.email)
      const member = findVerifiedHuman(ctx, emailKey)
      const memberId = member?.id ?? addVerifiedHuman(m, { email: request.email, emailKey, displayName: request.displayName })
      m.record({ verb: 'access_request.approved', resource: { type: 'actor', id: memberId }, data: { displayName: request.displayName } })
    }
    m.db.prepare('UPDATE access_requests SET status = ?, decided_by = ?, decided_at = ? WHERE id = ?').run(decision, actor.id, m.now, id)
    return { ...request, status: decision, decidedBy: actor.id, decidedAt: m.now }
  }).value
}

export function finishAccessRequest(ctx: AppContext, token: string | undefined) {
  return ctx.db.transaction(() => {
    const proof = verifiedEmail(ctx, token, 'join')
    const request = latestRequest(ctx, proof.emailKey)
    const actor = request?.status === 'approved' ? findVerifiedHuman(ctx, proof.emailKey) : null
    if (!actor || actor.isOwner) throw new AliceError('FORBIDDEN', 'This access request does not grant membership.')
    consumeEmailProof(ctx, proof.proofId)
    return { actor: getPublicActor(ctx.db, actor.id), session: createSession(ctx, actor.id, 'email') }
  })()
}
