import type { FastifyInstance } from 'fastify'
import * as z from 'zod'
import {
  acceptInviteInput,
  acceptVerifiedInviteInput,
  bootstrapInput,
  createAgentInput,
  createInviteInput,
  createAccessRequestInput,
  decideAccessRequestInput,
  issueTokenInput,
  loginInput,
  startEmailAuthInput,
  verifyEmailAuthInput,
} from '../../shared/contracts'
import type { AppContext } from '../context'
import { getPublicActor, listActors } from '../domain/actors'
import { revokeCurrentClientSession } from '../domain/client-sessions'
import { EMAIL_AUTH_COOKIE, EMAIL_AUTH_TTL_SECONDS, emailAuthAvailable, startEmailAuth, verifyEmailAuth } from '../domain/email-auth'
import { decideAccessRequest, finishAccessRequest, getOwnRequest, listAccessRequests, submitAccessRequest } from '../domain/access-requests'
import {
  acceptInvite,
  acceptVerifiedInvite,
  bootstrapOwner,
  checkInvite,
  createAgent,
  createInvite,
  createSession,
  deactivateAgent,
  isBootstrapped,
  issueAgentToken,
  listAgents,
  listInvites,
  login,
  signInVerifiedMember,
  usesVerifiedMembership,
  revokeAgentToken,
  revokeInvite,
  revokeSession,
  rotateAgentToken,
} from '../domain/identity'
import { authRateLimit, requireAuth, SESSION_COOKIE, setSessionCookie } from './auth'
import { parse } from './validate'

const idParam = z.object({ id: z.string().min(1).max(64) })

export function registerIdentityRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/auth/state', async () => ({
    bootstrapped: isBootstrapped(ctx),
    ...(emailAuthAvailable(ctx) ? { emailAuth: true } : {}),
    ...(usesVerifiedMembership(ctx) ? { verifiedMembership: true } : {}),
  }))

  app.post('/auth/email/start', { config: authRateLimit(ctx) }, async (req, reply) => {
    const { email, purpose } = parse(startEmailAuthInput, req.body)
    const token = await startEmailAuth(ctx, email, purpose, req.ip)
    reply.setCookie(EMAIL_AUTH_COOKIE, token, {
      path: '/',
      httpOnly: true,
      sameSite: 'strict',
      secure: ctx.config.cookieSecure,
      maxAge: EMAIL_AUTH_TTL_SECONDS,
    })
    return reply.status(202).send({ sent: true })
  })

  app.post('/auth/email/verify', { config: authRateLimit(ctx) }, async (req) => {
    const { code } = parse(verifyEmailAuthInput, req.body)
    verifyEmailAuth(ctx, req.cookies[EMAIL_AUTH_COOKIE], code)
    return { verified: true }
  })
  app.post('/auth/email/session', { config: authRateLimit(ctx) }, async (req, reply) => {
    const { actor, session } = signInVerifiedMember(ctx, req.cookies[EMAIL_AUTH_COOKIE])
    reply.clearCookie(EMAIL_AUTH_COOKIE, { path: '/' })
    setSessionCookie(ctx, reply, session)
    return { actor, csrfToken: session.csrfToken }
  })

  app.get('/auth/join/request', async (req) => ({ request: getOwnRequest(ctx, req.cookies[EMAIL_AUTH_COOKIE]) }))
  app.post('/auth/join/request', { config: authRateLimit(ctx) }, async (req) => {
    const { displayName } = parse(createAccessRequestInput, req.body)
    return { request: submitAccessRequest(ctx, req.cookies[EMAIL_AUTH_COOKIE], displayName) }
  })
  app.post('/auth/join/session', { config: authRateLimit(ctx) }, async (req, reply) => {
    const { actor, session } = finishAccessRequest(ctx, req.cookies[EMAIL_AUTH_COOKIE])
    reply.clearCookie(EMAIL_AUTH_COOKIE, { path: '/' })
    setSessionCookie(ctx, reply, session)
    return { actor, csrfToken: session.csrfToken }
  })
  app.get('/access-requests', async (req) => ({ items: listAccessRequests(ctx, requireAuth(req)) }))
  app.post('/access-requests/:id', async (req) => {
    const { id } = parse(idParam, req.params)
    const { decision } = parse(decideAccessRequestInput, req.body)
    return { request: decideAccessRequest(ctx, requireAuth(req), id, decision) }
  })

  app.post('/auth/bootstrap', { config: authRateLimit(ctx) }, async (req, reply) => {
    const input = parse(bootstrapInput, req.body)
    const actor = await bootstrapOwner(ctx, input)
    const session = createSession(ctx, actor.id)
    setSessionCookie(ctx, reply, session)
    return reply.status(201).send({ actor, csrfToken: session.csrfToken })
  })

  app.post('/auth/login', { config: authRateLimit(ctx) }, async (req, reply) => {
    const { actor, session } = await login(ctx, parse(loginInput, req.body))
    setSessionCookie(ctx, reply, session)
    return { actor, csrfToken: session.csrfToken }
  })

  app.post('/auth/logout', async (req, reply) => {
    if (req.auth?.sessionId) revokeSession(ctx, req.auth.sessionId)
    if (req.auth?.clientSessionId) revokeCurrentClientSession(ctx, req.auth.actor, req.auth.clientSessionId)
    reply.clearCookie(SESSION_COOKIE, { path: '/' })
    reply.clearCookie(EMAIL_AUTH_COOKIE, { path: '/' })
    return { ok: true }
  })

  app.get('/auth/me', async (req) => {
    const actor = requireAuth(req)
    return { actor: getPublicActor(ctx.db, actor.id), csrfToken: req.auth?.csrfToken ?? null, via: req.auth?.via }
  })

  // ---- invites ----
  app.get('/invites', async (req) => ({ items: listInvites(ctx, requireAuth(req)) }))
  app.post('/invites', async (req, reply) => {
    const result = createInvite(ctx, requireAuth(req), parse(createInviteInput, req.body))
    return reply.status(201).send(result)
  })
  app.post('/invites/:id/revoke', async (req) => {
    const { id } = parse(idParam, req.params)
    return { invite: revokeInvite(ctx, requireAuth(req), id) }
  })
  app.post('/invites/check', { config: authRateLimit(ctx) }, async (req) => {
    const { token } = parse(z.object({ token: z.string().min(1).max(512) }), req.body)
    return { valid: checkInvite(ctx, token) }
  })
  app.post('/invites/accept', { config: authRateLimit(ctx) }, async (req, reply) => {
    const { actor, session } = await acceptInvite(ctx, parse(acceptInviteInput, req.body))
    setSessionCookie(ctx, reply, session)
    return reply.status(201).send({ actor, csrfToken: session.csrfToken })
  })
  app.post('/invites/accept-verified', { config: authRateLimit(ctx) }, async (req, reply) => {
    const { actor, session } = acceptVerifiedInvite(ctx, parse(acceptVerifiedInviteInput, req.body), req.cookies[EMAIL_AUTH_COOKIE])
    reply.clearCookie(EMAIL_AUTH_COOKIE, { path: '/' })
    setSessionCookie(ctx, reply, session)
    return reply.status(201).send({ actor, csrfToken: session.csrfToken })
  })

  // ---- actors and agents ----
  app.get('/actors', async (req) => {
    requireAuth(req)
    return { items: listActors(ctx.db, ctx.workspaceId) }
  })
  app.get('/agents', async (req) => ({ items: listAgents(ctx, requireAuth(req)) }))
  app.post('/agents', async (req, reply) => {
    return reply.status(201).send(createAgent(ctx, requireAuth(req), parse(createAgentInput, req.body)))
  })
  app.post('/agents/:id/tokens', async (req, reply) => {
    const { id } = parse(idParam, req.params)
    const { name } = parse(issueTokenInput, req.body)
    return reply.status(201).send(issueAgentToken(ctx, requireAuth(req), id, name))
  })
  app.post('/agents/:id/deactivate', async (req) => {
    const { id } = parse(idParam, req.params)
    return { agent: deactivateAgent(ctx, requireAuth(req), id) }
  })
  app.post('/agent-tokens/:id/rotate', async (req) => {
    const { id } = parse(idParam, req.params)
    return rotateAgentToken(ctx, requireAuth(req), id)
  })
  app.post('/agent-tokens/:id/revoke', async (req) => {
    const { id } = parse(idParam, req.params)
    return { token: revokeAgentToken(ctx, requireAuth(req), id) }
  })
}
