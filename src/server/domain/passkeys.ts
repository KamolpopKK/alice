import { randomBytes } from 'node:crypto'
import { isIP } from 'node:net'
import {
  generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type RegistrationResponseJSON,
} from '@simplewebauthn/server'
import type { PasskeyInfo } from '../../shared/contracts'
import { AliceError } from '../../shared/errors'
import { generateSecret, sha256 } from '../auth/crypto'
import type { AppContext } from '../context'
import { mutate, type Mutation } from './activity'
import { findActorRow, toActor, type Actor } from './actors'

export const PASSKEY_COOKIE = 'alice_webauthn'
export const PASSKEY_TTL_SECONDS = 180

interface Challenge {
  actor_id: string | null
  user_handle: string | null
  challenge: string
}
interface StoredPasskey extends PasskeyInfo {
  actor_id: string
  user_handle: string
  public_key: Buffer
  counter: number
  transports: string
}

const PASSKEY_SELECT = `SELECT id, actor_id, user_handle, public_key, counter, transports, name, created_at AS createdAt, last_used_at AS lastUsedAt
  FROM human_passkeys WHERE revoked_at IS NULL`

export function passkeysAvailable(ctx: AppContext): boolean {
  const { publicUrl, env } = ctx.config
  const hostname = publicUrl.hostname.replace(/^\[|\]$/g, '')
  return !isIP(hostname) && (publicUrl.protocol === 'https:' || (env !== 'production' && hostname === 'localhost'))
}

function rp(ctx: AppContext) {
  if (!passkeysAvailable(ctx)) throw new AliceError('INVALID_STATE', 'Passkeys require the configured HTTPS server address.')
  return { id: ctx.config.publicUrl.hostname, origin: ctx.config.publicUrl.origin }
}

function invalidPasskey(): AliceError {
  return new AliceError('UNAUTHENTICATED', 'This passkey could not be verified. Try again or use another sign-in method.')
}

function saveChallenge(ctx: AppContext, flow: string, binding: string | null, challenge: string, actorId: string | null = null, handle: string | null = null): string {
  const now = Date.now()
  const token = generateSecret('alice_web_')
  ctx.db.prepare('DELETE FROM webauthn_challenges WHERE expires_at <= ?').run(now)
  ctx.db.prepare('INSERT INTO webauthn_challenges VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(sha256(token), ctx.workspaceId, flow, binding, actorId, handle, challenge, now + PASSKEY_TTL_SECONDS * 1_000)
  return token
}

function takeChallenge(ctx: AppContext, token: string | undefined, flow: string, binding: string | null): Challenge {
  if (!token?.startsWith('alice_web_')) throw invalidPasskey()
  const challenge = ctx.db.prepare(`DELETE FROM webauthn_challenges
    WHERE token_hash = ? AND workspace_id = ? AND flow = ? AND binding IS ? AND expires_at > ?
    RETURNING actor_id, user_handle, challenge`).get(sha256(token), ctx.workspaceId, flow, binding, Date.now()) as Challenge | undefined
  if (!challenge) throw invalidPasskey()
  return challenge
}

function storedPasskeys(ctx: AppContext, actorId: string): StoredPasskey[] {
  return ctx.db.prepare(PASSKEY_SELECT + ' AND actor_id = ? ORDER BY created_at, id').all(actorId) as StoredPasskey[]
}

export async function registrationOptions(ctx: AppContext, input: { actorId: string | null; name: string; flow: string; binding: string }) {
  const { id } = rp(ctx)
  const existing = input.actorId ? storedPasskeys(ctx, input.actorId) : []
  const handle = existing[0]?.user_handle ?? randomBytes(32).toString('base64url')
  const options = await generateRegistrationOptions({
    rpName: 'Alice',
    rpID: id,
    userID: Buffer.from(handle, 'base64url'),
    userName: input.name,
    attestationType: 'none',
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    excludeCredentials: existing.map((key) => ({ id: key.id })),
  })
  return { options, token: saveChallenge(ctx, input.flow, input.binding, options.challenge, input.actorId, handle) }
}

export async function finishRegistration(ctx: AppContext, token: string | undefined, credential: RegistrationResponseJSON, flow: string, binding: string) {
  const { id, origin } = rp(ctx)
  const challenge = takeChallenge(ctx, token, flow, binding)
  try {
    const result = await verifyRegistrationResponse({
      response: credential,
      expectedChallenge: challenge.challenge,
      expectedOrigin: origin,
      expectedRPID: id,
      requireUserVerification: true,
    })
    if (!result.verified || !challenge.user_handle) throw invalidPasskey()
    return { actorId: challenge.actor_id, handle: challenge.user_handle, credential: result.registrationInfo.credential }
  } catch {
    throw invalidPasskey()
  }
}

export function storePasskey(m: Mutation, actorId: string, name: string, registration: Awaited<ReturnType<typeof finishRegistration>>): PasskeyInfo {
  const { credential, handle } = registration
  if (m.db.prepare('SELECT 1 FROM human_passkeys WHERE id = ?').get(credential.id)) throw new AliceError('CONFLICT', 'This passkey is already registered.')
  m.db.prepare('INSERT INTO human_passkeys (id, actor_id, user_handle, public_key, counter, transports, name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(credential.id, actorId, handle, Buffer.from(credential.publicKey), credential.counter, JSON.stringify(credential.transports ?? []), name, m.now)
  m.record({ verb: 'passkey.added', resource: { type: 'actor', id: actorId } }, actorId)
  return { id: credential.id, name, createdAt: m.now, lastUsedAt: null }
}

export async function authenticationOptions(ctx: AppContext, flow = 'sign-in', binding: string | null = null, actorId: string | null = null) {
  const { id } = rp(ctx)
  const options = await generateAuthenticationOptions({
    rpID: id,
    userVerification: 'required',
    ...(actorId ? { allowCredentials: storedPasskeys(ctx, actorId).map((key) => ({ id: key.id })) } : {}),
  })
  return { options, token: saveChallenge(ctx, flow, binding, options.challenge, actorId) }
}

export async function finishAuthentication(ctx: AppContext, token: string | undefined, credential: AuthenticationResponseJSON, flow = 'sign-in', binding: string | null = null) {
  const { id, origin } = rp(ctx)
  const challenge = takeChallenge(ctx, token, flow, binding)
  const key = ctx.db.prepare(PASSKEY_SELECT + ' AND id = ?').get(credential.id) as StoredPasskey | undefined
  if (!key || (challenge.actor_id && key.actor_id !== challenge.actor_id) ||
      (credential.response.userHandle && credential.response.userHandle !== key.user_handle)) throw invalidPasskey()
  const actor = findActorRow(ctx.db, key.actor_id)
  if (!actor || actor.deactivated_at || actor.workspace_id !== ctx.workspaceId) throw invalidPasskey()
  try {
    const result = await verifyAuthenticationResponse({
      response: credential,
      expectedChallenge: challenge.challenge,
      expectedOrigin: origin,
      expectedRPID: id,
      requireUserVerification: true,
      credential: { id: key.id, counter: key.counter, publicKey: Uint8Array.from(key.public_key) },
    })
    if (!result.verified) throw invalidPasskey()
    return { actor: toActor(actor), key, counter: result.authenticationInfo.newCounter }
  } catch {
    throw invalidPasskey()
  }
}

export function recordPasskeyUse(ctx: AppContext, proof: Awaited<ReturnType<typeof finishAuthentication>>): Actor {
  const actor = findActorRow(ctx.db, proof.actor.id)
  if (!actor || actor.deactivated_at || actor.workspace_id !== ctx.workspaceId) throw invalidPasskey()
  const update = ctx.db.prepare('UPDATE human_passkeys SET counter = ?, last_used_at = ? WHERE id = ? AND counter = ? AND revoked_at IS NULL')
    .run(proof.counter, new Date().toISOString(), proof.key.id, proof.key.counter)
  if (!update.changes) throw invalidPasskey()
  return toActor(actor)
}

export function requireVerifiedPasskeyAccount(ctx: AppContext, actor: Actor): void {
  if (actor.kind !== 'human' || !ctx.db.prepare('SELECT 1 FROM human_credentials WHERE actor_id = ? AND email_verified_at IS NOT NULL').get(actor.id)) {
    throw new AliceError('FORBIDDEN', 'A verified member account is required to manage passkeys.')
  }
}

export function listPasskeys(ctx: AppContext, actor: Actor): PasskeyInfo[] {
  requireVerifiedPasskeyAccount(ctx, actor)
  return storedPasskeys(ctx, actor.id).map(({ id, name, createdAt, lastUsedAt }) => ({ id, name, createdAt, lastUsedAt }))
}

export function revokePasskey(ctx: AppContext, actor: Actor, id: string): void {
  requireVerifiedPasskeyAccount(ctx, actor)
  mutate(ctx, actor, (m) => {
    if (actor.isOwner && storedPasskeys(ctx, actor.id).length <= 1) {
      throw new AliceError('INVALID_STATE', 'Add a backup passkey before removing the remaining passkey.')
    }
    const { changes } = m.db.prepare('UPDATE human_passkeys SET revoked_at = ? WHERE id = ? AND actor_id = ? AND revoked_at IS NULL')
      .run(m.now, id, actor.id)
    if (!changes) throw new AliceError('NOT_FOUND', 'Passkey not found.')
    m.record({ verb: 'passkey.revoked', resource: { type: 'actor', id: actor.id } })
  })
}
