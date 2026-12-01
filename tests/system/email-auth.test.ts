import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import path from 'node:path'
import Database from 'better-sqlite3'
import { startApp, type RunningApp } from '../helpers/app'
import { bootstrapOwner, HttpClient } from '../helpers/client'
import { startSmtp } from '../helpers/smtp'

describe('email OTP', () => {
  let app: RunningApp
  let owner: HttpClient
  let smtp: Awaited<ReturnType<typeof startSmtp>>

  beforeAll(async () => {
    smtp = await startSmtp()
    app = await startApp({ env: smtp.env })
    owner = await bootstrapOwner(app)
  })
  afterAll(async () => {
    await app?.stop()
    await smtp?.stop()
  })

  async function issue(email: string, purpose = 'join') {
    const client = new HttpClient(app.url)
    const response = await client.post('/api/auth/email/start', { email, purpose })
    expect(response.status).toBe(202)
    expect(response.body).toEqual({ sent: true })
    const cookie = response.headers.getSetCookie()[0]
    expect(cookie).toContain('HttpOnly')
    expect(cookie).toContain('SameSite=Strict')
    client.cookie = cookie.split(';')[0]
    const code = smtp.lastCode()
    if (!code) throw new Error('No verification code in test mailbox')
    return { client, code }
  }

  it('binds an OTP to its browser and accepts it only once without issuing a session', async () => {
    const { client, code } = await issue('new@example.test')
    const anotherBrowser = new HttpClient(app.url)
    expect((await anotherBrowser.post('/api/auth/email/verify', { code })).status).toBe(401)
    const results = await Promise.all([
      client.post('/api/auth/email/verify', { code }),
      client.post('/api/auth/email/verify', { code }),
    ])
    expect(results.map((result) => result.status).sort()).toEqual([200, 401])
    expect((await client.get('/api/auth/me')).status).toBe(401)
    expect(app.output()).not.toContain(code)
  })

  it('limits attempts and resends for the same normalized address', async () => {
    const { client, code } = await issue('limit@example.test')
    const wrong = code === '00000000' ? '11111111' : '00000000'
    for (let attempt = 0; attempt < 5; attempt++) {
      expect((await client.post('/api/auth/email/verify', { code: wrong })).status).toBe(401)
    }
    expect((await client.post('/api/auth/email/verify', { code })).status).toBe(401)
    expect((await client.post('/client/v1/auth/email/start', { email: 'LIMIT@example.test', purpose: 'sign-in' })).status).toBe(429)
  })

  it('rejects an expired code even with the original browser cookie', async () => {
    const { client, code } = await issue('expiry@example.test')
    const db = new Database(path.join(app.dataDir, 'alice.db'))
    try {
      db.prepare('UPDATE email_auth_challenges SET expires_at = 0 WHERE email = ?').run('expiry@example.test')
    } finally {
      db.close()
    }
    expect((await client.post('/api/auth/email/verify', { code })).status).toBe(401)
  })

  it('returns a retryable outcome and records no sensitive SMTP details on delivery failure', async () => {
    smtp.setFailing(true)
    try {
      const client = new HttpClient(app.url)
      const response = await client.post('/api/auth/email/start', { email: 'failure@example.test', purpose: 'join' })
      expect(response.status).toBe(503)
      expect(response.body).toMatchObject({ error: { code: 'EMAIL_AUTH_UNAVAILABLE' } })
      expect(response.headers.getSetCookie()).toEqual([])
      // log มาจาก process ของ server จึงอาจถึงหลัง HTTP response เล็กน้อยเมื่อเครื่องโหลดหนัก
      await expect.poll(() => app.output(), { timeout: 5_000 }).toContain('alice.email_verification.delivery_failed')
      expect(app.output()).not.toContain('Synthetic SMTP delivery failure')
      expect(app.output()).not.toContain('failure@example.test')
    } finally {
      smtp.setFailing(false)
    }
  })

  it('times out when delivery stalls after accepting message data', async () => {
    smtp.setStalling(true)
    try {
      const result = await new HttpClient(app.url).post('/api/auth/email/start', { email: 'stall@example.test', purpose: 'join' })
      expect(result.status).toBe(503)
      expect(result.body).toMatchObject({ error: { code: 'EMAIL_AUTH_UNAVAILABLE' } })
      expect(result.headers.getSetCookie()).toEqual([])
    } finally {
      smtp.setStalling(false)
    }
  }, 12_000)

  it('binds invitations to verified recipients and lets them return with an OTP', async () => {
    const invite = await owner.post<{ url: string }>('/api/invites', { email: 'invited@example.test' })
    expect(invite.status).toBe(201)
    const token = new URL(invite.body.url).pathname.split('/').at(-1)!
    const input = { token, displayName: 'Invited Member' }
    const stranger = new HttpClient(app.url)
    expect((await stranger.post('/api/invites/accept-verified', input)).status).toBe(401)
    expect((await stranger.post('/api/invites/accept', { ...input, username: 'legacy', password: 'legacy-pass-123' })).status).toBe(401)

    const wrong = await issue('other@example.test')
    expect((await wrong.client.post('/api/auth/email/verify', { code: wrong.code })).status).toBe(200)
    expect((await wrong.client.post('/api/invites/accept-verified', input)).status).toBe(401)
    const member = await issue('invited@example.test')
    expect((await member.client.post('/api/auth/email/verify', { code: member.code })).status).toBe(200)
    expect((await member.client.post('/api/auth/email/session')).status).toBe(401)
    const accepted = await Promise.all([
      member.client.post('/api/invites/accept-verified', input),
      member.client.post('/api/invites/accept-verified', input),
    ])
    expect(accepted.map((response) => response.status).sort()).toEqual([201, 401])
    expect((await member.client.get('/api/auth/me')).body).toMatchObject({ actor: { displayName: input.displayName } })

    // Advance the fixture's issuance clock past the resend window.
    const db = new Database(path.join(app.dataDir, 'alice.db'))
    try {
      db.prepare('UPDATE email_auth_challenges SET issued_at = issued_at - 30001 WHERE email = ?').run('invited@example.test')
    } finally {
      db.close()
    }
    const returning = await issue('invited@example.test', 'sign-in')
    expect((await returning.client.post('/api/auth/email/verify', { code: returning.code })).status).toBe(200)
    expect((await returning.client.post('/api/auth/email/session')).status).toBe(200)
    expect((await returning.client.get('/api/auth/me')).body).toMatchObject({ actor: { displayName: input.displayName } })

    const actor = await returning.client.get<{ actor: { id: string } }>('/api/auth/me')
    expect((await owner.post(`/api/members/${actor.body.actor.id}/revoke`)).status).toBe(200)
    const later = new Database(path.join(app.dataDir, 'alice.db'))
    try {
      later.prepare('UPDATE email_auth_challenges SET issued_at = issued_at - 30001 WHERE email = ?').run('invited@example.test')
    } finally {
      later.close()
    }
    const revoked = await issue('invited@example.test', 'sign-in')
    expect((await revoked.client.post('/api/auth/email/verify', { code: revoked.code })).status).toBe(200)
    expect((await revoked.client.post('/api/auth/email/session')).status).toBe(403)

    const unknown = await issue('no-membership@example.test', 'sign-in')
    expect((await unknown.client.post('/api/auth/email/verify', { code: unknown.code })).status).toBe(200)
    expect((await unknown.client.post('/api/auth/email/session')).status).toBe(403)
  })

  it('limits request access to the verified applicant and lets the Owner decide once', async () => {
    const pending = await issue('pending@example.test')
    const rejected = await issue('declined@example.test')
    for (const proof of [pending, rejected]) {
      expect((await proof.client.post('/api/auth/email/verify', { code: proof.code })).status).toBe(200)
    }
    const input = { displayName: 'Requesting Member' }
    const first = await Promise.all([
      pending.client.post<{ request: { id: string } }>('/api/auth/join/request', input),
      pending.client.post<{ request: { id: string } }>('/api/auth/join/request', input),
    ])
    const id = first[0].body.request.id
    expect(first[1].body.request.id).toBe(id)
    expect((await rejected.client.get('/api/auth/join/request')).body).toEqual({ request: null })
    expect((await pending.client.get('/api/tasks')).status).toBe(401)
    expect((await pending.client.get('/api/documents')).status).toBe(401)
    expect((await pending.client.get('/api/access-requests')).status).toBe(401)
    expect((await pending.client.post('/api/auth/passkey/register/options')).status).toBe(401)
    expect((await pending.client.post('/api/auth/join/session')).status).toBe(403)
    const decline = await rejected.client.post<{ request: { id: string } }>('/api/auth/join/request', { displayName: 'Declined Applicant' })
    expect((await owner.post(`/api/access-requests/${decline.body.request.id}`, { decision: 'rejected' })).body).toMatchObject({
      request: { status: 'rejected', decidedBy: expect.any(String), decidedAt: expect.any(String) },
    })
    expect((await rejected.client.post('/api/auth/join/session')).status).toBe(403)
    const decisions = await Promise.all([
      owner.post(`/api/access-requests/${id}`, { decision: 'approved' }),
      owner.post(`/api/access-requests/${id}`, { decision: 'approved' }),
    ])
    for (const d of decisions) expect(d.body).toMatchObject({ request: { status: 'approved' } })
    expect((await pending.client.get('/api/auth/join/request')).body).toMatchObject({ request: { status: 'approved' } })
    expect((await pending.client.post('/api/auth/join/session')).status).toBe(200)
    expect((await pending.client.get('/api/auth/me')).body).toMatchObject({ actor: input })
    const otherServer = await startApp({ env: smtp.env })
    try {
      const foreignClient = new HttpClient(otherServer.url)
      foreignClient.cookie = pending.client.cookie
      expect((await foreignClient.get('/api/auth/me')).status).toBe(401)
    } finally {
      await otherServer.stop()
    }
  })
})
