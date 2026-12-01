import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { AuthenticationResponseJSON } from '@simplewebauthn/server'
import * as z from 'zod'
import { deviceAuthorizeInput, deviceTokenInput, idSchema, passkeyResponseInput, refreshInput, userCodeInput } from '../../shared/contracts'
import { AliceError } from '../../shared/errors'
import type { AppContext } from '../context'
import {
  approveDeviceRequest,
  denyDeviceRequest,
  exchangeDeviceCode,
  isClientSessionActive,
  listClientSessions,
  lookupDeviceRequest,
  normalizeUserCode,
  refreshClientSession,
  resolveAccessToken,
  revokeByRefreshToken,
  revokeClientSession,
  startDeviceAuthorization,
} from '../domain/client-sessions'
import { EMAIL_AUTH_COOKIE } from '../domain/email-auth'
import { resolveSession, verifiedOwnerEmail } from '../domain/identity'
import { PASSKEY_COOKIE, PASSKEY_TTL_SECONDS, authenticationOptions, finishAuthentication } from '../domain/passkeys'
import { requireAuth, SESSION_COOKIE, setClientBearerResolver } from './auth'
import { parse } from './validate'

/** Approving a device must happen in the browser with the normal web session, never from another client. */
function requireWebSession(req: FastifyRequest) {
  const actor = requireAuth(req)
  if (req.auth?.via !== 'session') throw new AliceError('FORBIDDEN', 'Approve sign-in requests from the Alice web dashboard')
  return actor
}

/** Device authorization and client-session routes; mounted only under the Client API prefix. */
export function registerDeviceRoutes(app: FastifyInstance, ctx: AppContext): void {
  setClientBearerResolver((c, token) => {
    const resolved = resolveAccessToken(c, token)
    if (!resolved) return null
    return {
      actor: resolved.actor,
      via: 'client',
      clientSessionId: resolved.sessionId,
      revalidate: () => isClientSessionActive(c, resolved.sessionId),
    }
  })
  const deviceLimit = { config: { rateLimit: { max: ctx.config.deviceRateLimitPerMinute, timeWindow: '1 minute' } } }

  app.post('/device/authorize', deviceLimit, async (req, reply) => reply.status(201).send(startDeviceAuthorization(ctx, parse(deviceAuthorizeInput, req.body))))
  app.post('/device/token', deviceLimit, async (req) => exchangeDeviceCode(ctx, parse(deviceTokenInput, req.body).deviceCode))
  app.post('/device/lookup', deviceLimit, async (req) => ({ request: lookupDeviceRequest(ctx, requireWebSession(req), parse(userCodeInput, req.body).userCode) }))
  app.post('/device/approve', deviceLimit, async (req) => ({ session: approveDeviceRequest(ctx, requireWebSession(req), parse(userCodeInput, req.body).userCode) }))
  app.post('/device/owner-passkey/options', deviceLimit, async (req, reply) => {
    const webActor = requireWebSession(req)
    const { userCode } = parse(userCodeInput, req.body)
    const { proof, actor } = verifiedOwnerEmail(ctx, req.cookies[EMAIL_AUTH_COOKIE], 'device')
    if (webActor.id !== actor.id) throw new AliceError('FORBIDDEN', 'Use your verified Owner email to approve this device.')
    lookupDeviceRequest(ctx, actor, userCode)
    const binding = proof.proofId + ':' + normalizeUserCode(userCode) + ':' + req.auth?.sessionId
    const { options, token } = await authenticationOptions(ctx, 'owner-device', binding, actor.id)
    reply.setCookie(PASSKEY_COOKIE, token, { path: '/', httpOnly: true, sameSite: 'strict', secure: ctx.config.cookieSecure, maxAge: PASSKEY_TTL_SECONDS })
    return options
  })
  app.post('/device/owner-passkey/approve', deviceLimit, async (req, reply) => {
    const webActor = requireWebSession(req)
    const { userCode, credential } = parse(userCodeInput.and(passkeyResponseInput), req.body)
    const { proof, actor } = verifiedOwnerEmail(ctx, req.cookies[EMAIL_AUTH_COOKIE], 'device')
    if (webActor.id !== actor.id) throw new AliceError('FORBIDDEN', 'Use your verified Owner email to approve this device.')
    const binding = proof.proofId + ':' + normalizeUserCode(userCode) + ':' + req.auth?.sessionId
    const assertion = await finishAuthentication(ctx, req.cookies[PASSKEY_COOKIE], credential as unknown as AuthenticationResponseJSON, 'owner-device', binding)
    if (!resolveSession(ctx, req.cookies[SESSION_COOKIE] ?? '')) throw new AliceError('UNAUTHENTICATED', 'Sign in again to approve this device.')
    const session = approveDeviceRequest(ctx, actor, userCode, { emailProofId: proof.proofId, assertion })
    reply.clearCookie(EMAIL_AUTH_COOKIE, { path: '/' })
    reply.clearCookie(PASSKEY_COOKIE, { path: '/' })
    return { session }
  })
  app.post('/device/deny', deviceLimit, async (req) => denyDeviceRequest(ctx, requireWebSession(req), parse(userCodeInput, req.body).userCode))

  app.post('/auth/refresh', deviceLimit, async (req) => refreshClientSession(ctx, parse(refreshInput, req.body).refreshToken))
  app.post('/auth/revoke', deviceLimit, async (req) => {
    revokeByRefreshToken(ctx, parse(refreshInput, req.body).refreshToken)
    return { ok: true }
  })

  app.get('/client-sessions', async (req) => {
    const actor = requireAuth(req)
    const { include } = parse(z.object({ include: z.enum(['active', 'all']).default('active') }), req.query)
    return { items: listClientSessions(ctx, actor, req.auth?.clientSessionId ?? null, include === 'all') }
  })
  app.post('/client-sessions/:id/revoke', async (req) => {
    const { id } = parse(z.object({ id: idSchema }), req.params)
    return { session: revokeClientSession(ctx, requireAuth(req), id) }
  })
}
