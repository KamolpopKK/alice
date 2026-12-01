import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server'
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
  logoutInput,
  passkeyNameInput,
  passkeyResponseInput,
  bootstrapTokenInput,
  verifiedBootstrapInput,
  startAccountMigrationInput,
  ownerRecoveryInput,
} from '../../shared/contracts'
import type { AppContext } from '../context'
import { getPublicActor, listActors } from '../domain/actors'
import { mutate } from '../domain/activity'
import { revokeCurrentClientSession } from '../domain/client-sessions'
import { EMAIL_AUTH_COOKIE, EMAIL_AUTH_TTL_SECONDS, consumeEmailProof, emailAuthAvailable, startEmailAuth, verifiedEmail, verifyEmailAuth } from '../domain/email-auth'
import { decideAccessRequest, finishAccessRequest, getOwnRequest, listAccessRequests, submitAccessRequest } from '../domain/access-requests'
import { accountMigrationEmail, finishAccountMigration, startAccountMigration } from '../domain/account-migration'
import { finishOwnerRecovery, proveOwnerRecoveryEmail, startOwnerRecoveryEmail } from '../domain/owner-recovery'
import { AliceError } from '../../shared/errors'
import {
  PASSKEY_COOKIE, PASSKEY_TTL_SECONDS, authenticationOptions, finishAuthentication, finishRegistration, listPasskeys,
  passkeysAvailable, recordPasskeyUse, registrationOptions, requireVerifiedPasskeyAccount, revokePasskey, storePasskey,
} from '../domain/passkeys'
import {
  acceptInvite,
  acceptVerifiedInvite,
  admissionOpen,
  bootstrapOwner,
  finishVerifiedBootstrap,
  checkInvite,
  createAgent,
  createInvite,
  createSession,
  issueOwnerSession,
  deactivateAgent,
  isBootstrapped,
  issueAgentToken,
  listAgents,
  listInvites,
  login,
  signInVerifiedMember,
  usesVerifiedMembership,
  verifiedOwnerEmail,
  requireBootstrapToken,
  requireOpenAdmission,
  revokeAgentToken,
  revokeInvite,
  findVerifiedHuman,
  revokeMemberAccess,
  revokeSession,
  resolveSession,
  rotateAgentToken,
} from '../domain/identity'
import { authRateLimit, browserContext, requireAuth, SESSION_COOKIE, setSessionCookie } from './auth'
import { TRUST_COOKIE, findTrust, forgetBrowser, listTrust, removeTrust, touchTrust } from '../domain/trusted-browsers'
import { OWNER_STEP_COOKIE, OWNER_STEP_TTL_SECONDS, consumeOwnerStep, maskEmail, ownerStep, startOwnerStep, stepExpired } from '../domain/owner-step'
import { parse } from './validate'

const idParam = z.object({ id: z.string().min(1).max(64) })

function setPasskeyCookie(ctx: AppContext, reply: FastifyReply, token: string): void {
  reply.setCookie(PASSKEY_COOKIE, token, { path: '/', httpOnly: true, sameSite: 'strict', secure: ctx.config.cookieSecure, maxAge: PASSKEY_TTL_SECONDS })
}

function setEmailAuthCookie(ctx: AppContext, reply: FastifyReply, token: string): void {
  reply.setCookie(EMAIL_AUTH_COOKIE, token, { path: '/', httpOnly: true, sameSite: 'strict', secure: ctx.config.cookieSecure, maxAge: EMAIL_AUTH_TTL_SECONDS })
}

function requireBrowserSession(req: FastifyRequest) {
  const actor = requireAuth(req)
  if (req.auth?.via !== 'session' || !req.auth.sessionId) throw new AliceError('FORBIDDEN', 'Open Alice in your browser to manage passkeys.')
  return { actor, sessionId: req.auth.sessionId }
}

export function registerIdentityRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/auth/state', async () => ({
    bootstrapped: isBootstrapped(ctx),
    ...(emailAuthAvailable(ctx) ? { emailAuth: true } : {}),
    ...(usesVerifiedMembership(ctx) ? { verifiedMembership: true } : {}),
    ...(usesVerifiedMembership(ctx) && passkeysAvailable(ctx) ? { passkeys: true } : {}),
    ...(ctx.config.requireVerifiedBootstrap ? { verifiedBootstrap: true } : {}),
    ...(admissionOpen(ctx) ? { admissionOpen: true } : {}),
    ...(usesVerifiedMembership(ctx) && !ctx.db.prepare(`SELECT 1 FROM human_credentials c JOIN actors a ON a.id = c.actor_id
      WHERE a.workspace_id = ? AND a.deactivated_at IS NULL AND c.email_verified_at IS NULL LIMIT 1`).get(ctx.workspaceId) ? { legacyPassword: false } : {}),
  }))

  app.post('/auth/email/start', { config: authRateLimit(ctx) }, async (req, reply) => {
    const { email, purpose, bootstrapToken } = parse(startEmailAuthInput, req.body)
    if (purpose === 'migrate' || purpose === 'recovery') throw new AliceError('FORBIDDEN', 'Use the dedicated account form to request this code.')
    if (purpose === 'join') requireOpenAdmission(ctx)
    if (purpose === 'bootstrap') requireBootstrapToken(ctx, bootstrapToken ?? '')
    const token = await startEmailAuth(ctx, email, purpose, req.ip)
    setEmailAuthCookie(ctx, reply, token)
    return reply.status(202).send({ sent: true })
  })

  app.post('/auth/email/verify', { config: authRateLimit(ctx) }, async (req) => {
    const { code } = parse(verifyEmailAuthInput, req.body)
    verifyEmailAuth(ctx, req.cookies[EMAIL_AUTH_COOKIE], code)
    return { verified: true }
  })
  app.post('/auth/email/session', { config: authRateLimit(ctx) }, async (req, reply) => {
    const result = signInVerifiedMember(ctx, req.cookies[EMAIL_AUTH_COOKIE])
    if ('passkeyRequired' in result) return { passkeyRequired: true }
    const { actor, session } = result
    reply.clearCookie(EMAIL_AUTH_COOKIE, { path: '/' })
    setSessionCookie(ctx, reply, session)
    return { actor, csrfToken: session.csrfToken }
  })
  app.post('/auth/migrate/start', { config: authRateLimit(ctx) }, async (req, reply) => {
    const { actor, sessionId } = requireBrowserSession(req)
    const input = parse(startAccountMigrationInput, req.body)
    const token = await startAccountMigration(ctx, actor, sessionId, { ...input, ip: req.ip })
    setEmailAuthCookie(ctx, reply, token)
    return reply.status(202).send({ sent: true })
  })
  app.post('/auth/recovery/start', { config: authRateLimit(ctx) }, async (req, reply) => {
    const { recoveryToken } = parse(ownerRecoveryInput, req.body)
    const token = await startOwnerRecoveryEmail(ctx, recoveryToken, req.ip)
    setEmailAuthCookie(ctx, reply, token)
    return reply.status(202).send({ sent: true })
  })
  app.post('/auth/recovery/passkey/options', { config: authRateLimit(ctx) }, async (req, reply) => {
    const { recoveryToken } = parse(ownerRecoveryInput, req.body)
    const { recovery, proof } = proveOwnerRecoveryEmail(ctx, recoveryToken, req.cookies[EMAIL_AUTH_COOKIE])
    const { options, token } = await registrationOptions(ctx, { actorId: recovery.actor_id, name: proof.email, flow: 'recovery', binding: proof.proofId })
    setPasskeyCookie(ctx, reply, token)
    return options
  })
  app.post('/auth/recovery/passkey/verify', { config: authRateLimit(ctx) }, async (req, reply) => {
    const { recoveryToken, credential } = parse(ownerRecoveryInput.and(passkeyResponseInput), req.body)
    const emailToken = req.cookies[EMAIL_AUTH_COOKIE]
    const { proof } = proveOwnerRecoveryEmail(ctx, recoveryToken, emailToken)
    const registration = await finishRegistration(ctx, req.cookies[PASSKEY_COOKIE], credential as unknown as RegistrationResponseJSON, 'recovery', proof.proofId)
    finishOwnerRecovery(ctx, recoveryToken, emailToken, registration)
    reply.clearCookie(EMAIL_AUTH_COOKIE, { path: '/' })
    reply.clearCookie(PASSKEY_COOKIE, { path: '/' })
    return { recovered: true }
  })
  app.post('/auth/migrate/complete', { config: authRateLimit(ctx) }, async (req, reply) => {
    const { actor, sessionId } = requireBrowserSession(req)
    const result = finishAccountMigration(ctx, actor, sessionId, req.cookies[EMAIL_AUTH_COOKIE])
    reply.clearCookie(EMAIL_AUTH_COOKIE, { path: '/' })
    setSessionCookie(ctx, reply, result.session)
    return { actor: result.actor, csrfToken: result.session.csrfToken }
  })
  app.post('/auth/migrate/passkey/options', { config: authRateLimit(ctx) }, async (req, reply) => {
    const { actor, sessionId } = requireBrowserSession(req)
    if (!actor.isOwner) throw new AliceError('FORBIDDEN', 'Only Owner migration requires a passkey.')
    const proof = accountMigrationEmail(ctx, actor, sessionId, req.cookies[EMAIL_AUTH_COOKIE])
    const { options, token } = await registrationOptions(ctx, { actorId: actor.id, name: proof.email, flow: 'migrate', binding: proof.proofId })
    setPasskeyCookie(ctx, reply, token)
    return options
  })
  app.post('/auth/migrate/passkey/verify', { config: authRateLimit(ctx) }, async (req, reply) => {
    const { actor, sessionId } = requireBrowserSession(req)
    if (!actor.isOwner) throw new AliceError('FORBIDDEN', 'Only Owner migration requires a passkey.')
    const { credential } = parse(passkeyResponseInput, req.body)
    const emailToken = req.cookies[EMAIL_AUTH_COOKIE]
    const proof = accountMigrationEmail(ctx, actor, sessionId, emailToken)
    const registration = await finishRegistration(ctx, req.cookies[PASSKEY_COOKIE], credential as unknown as RegistrationResponseJSON, 'migrate', proof.proofId)
    if (!resolveSession(ctx, req.cookies[SESSION_COOKIE] ?? '')) throw new AliceError('UNAUTHENTICATED', 'Sign in again to migrate your account.')
    const result = finishAccountMigration(ctx, actor, sessionId, emailToken, registration, browserContext(req))
    reply.clearCookie(EMAIL_AUTH_COOKIE, { path: '/' })
    reply.clearCookie(PASSKEY_COOKIE, { path: '/' })
    setSessionCookie(ctx, reply, result.session)
    return { actor: result.actor, csrfToken: result.session.csrfToken }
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

  app.post('/auth/passkey/sign-in/options', { config: authRateLimit(ctx) }, async (_req, reply) => {
    const { token, options } = await authenticationOptions(ctx)
    setPasskeyCookie(ctx, reply, token)
    return options
  })
  app.post('/auth/passkey/sign-in/verify', { config: authRateLimit(ctx) }, async (req, reply) => {
    const { credential } = parse(passkeyResponseInput, req.body)
    const proof = await finishAuthentication(ctx, req.cookies[PASSKEY_COOKIE], credential as unknown as AuthenticationResponseJSON)
    const browser = browserContext(req)
    const result = ctx.db.transaction(() => {
      const actor = recordPasskeyUse(ctx, proof)
      requireVerifiedPasskeyAccount(ctx, actor)
      if (actor.isOwner) {
        // Owner ใช้ passkey อย่างเดียวได้เฉพาะ browser ที่เคยผ่านอีเมล + passkey แล้ว ที่อื่นต่อด้วยขั้นอีเมล
        const trust = findTrust(ctx.db, ctx.workspaceId, actor.id, browser.trustToken)
        if (!trust || !browser.trustToken) {
          const email = ctx.db.prepare('SELECT email FROM human_credentials WHERE actor_id = ?').get(actor.id) as { email: string }
          return { kind: 'step' as const, step: startOwnerStep(ctx, actor.id), email: maskEmail(email.email) }
        }
        touchTrust(ctx.db, trust.id, new Date().toISOString())
        return { kind: 'session' as const, actor: getPublicActor(ctx.db, actor.id), session: { ...createSession(ctx, actor.id, 'passkey', trust.id), trustToken: browser.trustToken } }
      }
      return { kind: 'session' as const, actor: getPublicActor(ctx.db, actor.id), session: createSession(ctx, actor.id, 'passkey') }
    })()
    reply.clearCookie(PASSKEY_COOKIE, { path: '/' })
    if (result.kind === 'step') {
      reply.setCookie(OWNER_STEP_COOKIE, result.step, { path: '/', httpOnly: true, sameSite: 'strict', secure: ctx.config.cookieSecure, maxAge: OWNER_STEP_TTL_SECONDS })
      return { next: 'owner-email' as const, email: result.email }
    }
    setSessionCookie(ctx, reply, result.session)
    return { actor: result.actor, csrfToken: result.session.csrfToken }
  })
  app.post('/auth/owner/step/email/start', { config: authRateLimit(ctx) }, async (req, reply) => {
    const step = ownerStep(ctx, req.cookies[OWNER_STEP_COOKIE])
    const owner = ctx.db.prepare('SELECT email FROM human_credentials WHERE actor_id = ? AND email_verified_at IS NOT NULL').get(step.actorId) as { email: string } | undefined
    if (!owner) throw stepExpired()
    const token = await startEmailAuth(ctx, owner.email, 'sign-in', req.ip, step.stepId)
    setEmailAuthCookie(ctx, reply, token)
    return reply.status(202).send({ sent: true })
  })
  app.post('/auth/owner/step/email/verify', { config: authRateLimit(ctx) }, async (req, reply) => {
    const { code } = parse(verifyEmailAuthInput, req.body)
    const step = ownerStep(ctx, req.cookies[OWNER_STEP_COOKIE])
    verifyEmailAuth(ctx, req.cookies[EMAIL_AUTH_COOKIE], code)
    const proof = verifiedEmail(ctx, req.cookies[EMAIL_AUTH_COOKIE], 'sign-in', step.stepId)
    const browser = browserContext(req)
    const { value: session } = mutate(ctx, null, (m) => {
      const actor = findVerifiedHuman(ctx, proof.emailKey)
      if (!actor?.isOwner || actor.id !== step.actorId) throw stepExpired()
      consumeOwnerStep(ctx, step.stepId)
      consumeEmailProof(ctx, proof.proofId)
      return issueOwnerSession(ctx, m, actor.id, browser)
    })
    reply.clearCookie(OWNER_STEP_COOKIE, { path: '/' })
    reply.clearCookie(EMAIL_AUTH_COOKIE, { path: '/' })
    setSessionCookie(ctx, reply, session)
    return { actor: getPublicActor(ctx.db, step.actorId), csrfToken: session.csrfToken }
  })
  app.post('/auth/passkey/owner/options', { config: authRateLimit(ctx) }, async (req, reply) => {
    const { proof, actor } = verifiedOwnerEmail(ctx, req.cookies[EMAIL_AUTH_COOKIE], 'sign-in')
    const { options, token } = await authenticationOptions(ctx, 'owner', proof.proofId, actor.id)
    setPasskeyCookie(ctx, reply, token)
    return options
  })
  app.post('/auth/passkey/owner/verify', { config: authRateLimit(ctx) }, async (req, reply) => {
    const { credential } = parse(passkeyResponseInput, req.body)
    const { proof, actor } = verifiedOwnerEmail(ctx, req.cookies[EMAIL_AUTH_COOKIE], 'sign-in')
    const assertion = await finishAuthentication(ctx, req.cookies[PASSKEY_COOKIE], credential as unknown as AuthenticationResponseJSON, 'owner', proof.proofId)
    const browser = browserContext(req)
    const { value: session } = mutate(ctx, null, (m) => {
      const verified = recordPasskeyUse(ctx, assertion)
      if (!verified.isOwner || verified.id !== actor.id) throw new AliceError('FORBIDDEN', 'Use a passkey for the verified Owner account.')
      consumeEmailProof(ctx, proof.proofId)
      return issueOwnerSession(ctx, m, actor.id, browser)
    })
    reply.clearCookie(EMAIL_AUTH_COOKIE, { path: '/' })
    reply.clearCookie(PASSKEY_COOKIE, { path: '/' })
    setSessionCookie(ctx, reply, session)
    return { actor: getPublicActor(ctx.db, actor.id), csrfToken: session.csrfToken }
  })
  app.post('/auth/passkey/register/options', { config: authRateLimit(ctx) }, async (req, reply) => {
    const { actor, sessionId } = requireBrowserSession(req)
    requireVerifiedPasskeyAccount(ctx, actor)
    const { options, token } = await registrationOptions(ctx, { actorId: actor.id, name: actor.displayName, flow: 'register', binding: sessionId })
    setPasskeyCookie(ctx, reply, token)
    return options
  })
  app.post('/auth/passkey/register/verify', { config: authRateLimit(ctx) }, async (req, reply) => {
    const { actor, sessionId } = requireBrowserSession(req)
    const { credential, name } = parse(passkeyResponseInput.and(passkeyNameInput), req.body)
    requireVerifiedPasskeyAccount(ctx, actor)
    const registration = await finishRegistration(ctx, req.cookies[PASSKEY_COOKIE], credential as unknown as RegistrationResponseJSON, 'register', sessionId)
    const result = mutate(ctx, actor, (m) => {
      if (registration.actorId !== actor.id || !resolveSession(ctx, req.cookies[SESSION_COOKIE] ?? '')) throw new AliceError('UNAUTHENTICATED', 'Sign in again to add a passkey.')
      return storePasskey(m, actor.id, name, registration)
    })
    reply.clearCookie(PASSKEY_COOKIE, { path: '/' })
    return { passkey: result.value }
  })
  app.get('/auth/trusted-browsers', async (req) => ({ items: listTrust(ctx, requireAuth(req), req.cookies[TRUST_COOKIE]) }))
  app.delete('/auth/trusted-browsers/:id', async (req, reply) => {
    const { id } = parse(idParam, req.params)
    const actor = requireAuth(req)
    const current = actor.isOwner ? findTrust(ctx.db, ctx.workspaceId, actor.id, req.cookies[TRUST_COOKIE]) : undefined
    removeTrust(ctx, actor, id)
    // ลบ browser ที่ใช้อยู่ = ออกจากระบบและเลิกจำ browser นี้
    if (current?.id === id) {
      reply.clearCookie(TRUST_COOKIE, { path: '/' })
      reply.clearCookie(SESSION_COOKIE, { path: '/' })
    }
    return reply.status(204).send()
  })
  app.get('/auth/passkeys', async (req) => ({ items: listPasskeys(ctx, requireBrowserSession(req).actor) }))
  app.delete('/auth/passkeys/:id', async (req, reply) => {
    const { id } = parse(z.object({ id: z.string().min(1).max(1024) }), req.params)
    revokePasskey(ctx, requireBrowserSession(req).actor, id)
    return reply.status(204).send()
  })

  app.post('/auth/bootstrap', { config: authRateLimit(ctx) }, async (req, reply) => {
    const input = parse(bootstrapInput, req.body)
    const actor = await bootstrapOwner(ctx, input)
    const session = createSession(ctx, actor.id)
    setSessionCookie(ctx, reply, session)
    return reply.status(201).send({ actor, csrfToken: session.csrfToken })
  })

  app.post('/auth/bootstrap/passkey/options', { config: authRateLimit(ctx) }, async (req, reply) => {
    const { bootstrapToken } = parse(bootstrapTokenInput, req.body)
    requireBootstrapToken(ctx, bootstrapToken)
    const proof = verifiedEmail(ctx, req.cookies[EMAIL_AUTH_COOKIE], 'bootstrap')
    const { options, token } = await registrationOptions(ctx, { actorId: null, name: proof.email, flow: 'bootstrap', binding: proof.proofId })
    setPasskeyCookie(ctx, reply, token)
    return options
  })
  app.post('/auth/bootstrap/passkey/verify', { config: authRateLimit(ctx) }, async (req, reply) => {
    const input = parse(verifiedBootstrapInput.and(passkeyResponseInput), req.body)
    requireBootstrapToken(ctx, input.bootstrapToken)
    const emailToken = req.cookies[EMAIL_AUTH_COOKIE]
    const proof = verifiedEmail(ctx, emailToken, 'bootstrap')
    const registration = await finishRegistration(ctx, req.cookies[PASSKEY_COOKIE], input.credential as unknown as RegistrationResponseJSON, 'bootstrap', proof.proofId)
    const { actor, session } = finishVerifiedBootstrap(ctx, input, emailToken, registration, browserContext(req))
    reply.clearCookie(EMAIL_AUTH_COOKIE, { path: '/' })
    reply.clearCookie(PASSKEY_COOKIE, { path: '/' })
    setSessionCookie(ctx, reply, session)
    return reply.status(201).send({ actor, csrfToken: session.csrfToken })
  })
  app.post('/auth/login', { config: authRateLimit(ctx) }, async (req, reply) => {
    const { actor, session } = await login(ctx, parse(loginInput, req.body))
    setSessionCookie(ctx, reply, session)
    return { actor, csrfToken: session.csrfToken }
  })

  app.post('/auth/logout', async (req, reply) => {
    const forget = parse(logoutInput, req.body)?.forgetBrowser === true
    if (forget) {
      if (req.auth?.via === 'session' && req.auth.actor.isOwner) forgetBrowser(ctx, req.auth.actor, req.cookies[TRUST_COOKIE])
      reply.clearCookie(TRUST_COOKIE, { path: '/' })
    }
    if (req.auth?.sessionId) revokeSession(ctx, req.auth.sessionId)
    if (req.auth?.clientSessionId) revokeCurrentClientSession(ctx, req.auth.actor, req.auth.clientSessionId)
    reply.clearCookie(SESSION_COOKIE, { path: '/' })
    reply.clearCookie(EMAIL_AUTH_COOKIE, { path: '/' })
    reply.clearCookie(PASSKEY_COOKIE, { path: '/' })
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
  app.post('/members/:id/revoke', async (req) => {
    const { id } = parse(idParam, req.params)
    return { actor: revokeMemberAccess(ctx, requireAuth(req), id) }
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
