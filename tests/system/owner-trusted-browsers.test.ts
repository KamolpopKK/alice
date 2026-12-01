import path from 'node:path'
import Database from 'better-sqlite3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startApp, type RunningApp } from '../helpers/app'
import { activityFor, inspectDb } from '../helpers/db'
import { TestBrowser, bootstrapPasskeyOwner, passkeySignIn, verifiedAuthEnv, type SoftAuthenticator } from '../helpers/passkey'
import { startSmtp } from '../helpers/smtp'

const TRUST_COOKIE = 'alice_trusted_browser'

describe('Owner trusted browsers', () => {
  let smtp: Awaited<ReturnType<typeof startSmtp>>
  let app: RunningApp
  let laptop: TestBrowser
  let ownerKey: SoftAuthenticator

  beforeAll(async () => {
    smtp = await startSmtp()
    app = await startApp({ env: verifiedAuthEnv(smtp.env) })
    laptop = new TestBrowser(app.url)
    ownerKey = await bootstrapPasskeyOwner(app, laptop, smtp.lastCode)
  })
  const withDb = <T>(fn: (db: import('better-sqlite3').Database) => T): T => {
    const db = new Database(path.join(app.dataDir, 'alice.db'))
    try {
      return fn(db)
    } finally {
      db.close()
    }
  }
  // ข้ามช่วงรอส่งรหัสซ้ำ (30 วินาที) และเพดาน 5 รหัสต่อ 10 นาที
  const allowResend = () => withDb((db) => db.prepare('UPDATE email_auth_challenges SET issued_at = issued_at - 600001').run())

  afterAll(async () => {
    await app?.stop()
    await smtp?.stop()
  })

  it('trusts the browser after email + passkey and then signs the Owner in with a passkey alone', async () => {
    expect(laptop.cookies.get(TRUST_COOKIE)).toMatch(/^alice_tb_/)
    const sentBefore = smtp.messages.length
    expect((await laptop.post('/api/auth/logout')).status).toBe(200)
    expect((await laptop.get('/api/auth/me')).status).toBe(401)
    expect(laptop.cookies.has(TRUST_COOKIE)).toBe(true)

    const signedIn = await passkeySignIn(laptop, ownerKey)
    expect(signedIn.status).toBe(200)
    expect(signedIn.body).toMatchObject({ actor: { isOwner: true } })
    expect((await laptop.get('/api/auth/me')).status).toBe(200)
    expect(smtp.messages.length).toBe(sentBefore)
    // ต่ออายุ cookie ทุกครั้งที่ใช้
    expect(signedIn.setCookies.some((c) => c.startsWith(`${TRUST_COOKIE}=`) && /Max-Age=34560000/i.test(c) && /HttpOnly/i.test(c))).toBe(true)
  })

  it('continues an untrusted browser to an email step, then trusts it', async () => {
    const phone = new TestBrowser(app.url)
    const attempt = await passkeySignIn(phone, ownerKey)
    expect(attempt.status).toBe(200)
    expect(attempt.body).toEqual({ next: 'owner-email', email: 'o•••@example.test' })
    expect(phone.cookies.has('alice_session')).toBe(false)
    expect(attempt.setCookies.some((c) => c.startsWith('alice_owner_step=') && /HttpOnly/i.test(c) && /SameSite=Strict/i.test(c) && /Max-Age=600/i.test(c))).toBe(true)
    expect((await phone.get('/api/auth/me')).status).toBe(401)

    allowResend()
    expect((await phone.post('/api/auth/owner/step/email/start')).status).toBe(202)
    expect(smtp.messages.at(-1)).toContain('owner@example.test')
    const wrong = await phone.post('/api/auth/owner/step/email/verify', { code: '00000000' })
    expect(wrong.status).toBe(401)
    expect(wrong.body).toMatchObject({ error: { message: 'The code is invalid or expired. Check the code or request a new one.' } })
    const done = await phone.post('/api/auth/owner/step/email/verify', { code: smtp.lastCode() })
    expect(done.status).toBe(200)
    expect(done.body).toMatchObject({ actor: { isOwner: true } })
    expect(phone.cookies.get(TRUST_COOKIE)).toMatch(/^alice_tb_/)
    expect(phone.cookies.has('alice_owner_step')).toBe(false)
    // ใช้ซ้ำไม่ได้
    expect((await phone.post('/api/auth/owner/step/email/verify', { code: smtp.lastCode() })).status).toBe(401)

    await phone.post('/api/auth/logout')
    expect((await passkeySignIn(phone, ownerKey)).body).toMatchObject({ actor: { isOwner: true } })
  })

  it('asks for the passkey again when the step is missing or expired', async () => {
    const stranger = new TestBrowser(app.url)
    for (const path of ['/api/auth/owner/step/email/start', '/api/auth/owner/step/email/verify']) {
      const res = await stranger.post(path, path.endsWith('verify') ? { code: '12345678' } : {})
      expect(res.status).toBe(401)
      expect(res.body).toMatchObject({ error: { code: 'UNAUTHENTICATED', message: 'Your sign-in step expired. Sign in with your passkey again.' } })
    }
    const tablet = new TestBrowser(app.url)
    expect((await passkeySignIn(tablet, ownerKey)).body).toMatchObject({ next: 'owner-email' })
    withDb((db) => db.prepare("UPDATE webauthn_challenges SET expires_at = 0 WHERE flow = 'owner-step'").run())
    const expired = await tablet.post('/api/auth/owner/step/email/start')
    expect(expired.status).toBe(401)
    expect(expired.body).toMatchObject({ error: { message: 'Your sign-in step expired. Sign in with your passkey again.' } })
  })

  it('signs in a trusted browser with a passkey while email is down, and stops a new one at the email step', async () => {
    smtp.setFailing(true)
    try {
      await laptop.post('/api/auth/logout')
      expect((await passkeySignIn(laptop, ownerKey)).status).toBe(200)
      const fresh = new TestBrowser(app.url)
      expect((await passkeySignIn(fresh, ownerKey)).body).toMatchObject({ next: 'owner-email' })
      allowResend()
      const send = await fresh.post('/api/auth/owner/step/email/start')
      expect(send.status).toBe(503)
      expect(send.body).toMatchObject({ error: { code: 'EMAIL_AUTH_UNAVAILABLE' } })
      expect((await fresh.get('/api/auth/me')).status).toBe(401)
    } finally {
      smtp.setFailing(false)
    }
  })

  it('never accepts trust from another server', async () => {
    const otherSmtp = await startSmtp()
    const other = await startApp({ env: verifiedAuthEnv(otherSmtp.env) })
    try {
      const otherBrowser = new TestBrowser(other.url)
      const otherKey = await bootstrapPasskeyOwner(other, otherBrowser, otherSmtp.lastCode)
      await otherBrowser.post('/api/auth/logout')
      // cookie ของ server แรกถูกคัดลอกมาใช้กับ server ที่สอง
      const copied = new TestBrowser(other.url)
      copied.cookies.set(TRUST_COOKIE, laptop.cookies.get(TRUST_COOKIE)!)
      expect((await passkeySignIn(copied, otherKey)).body).toMatchObject({ next: 'owner-email' })
      expect((await copied.get('/api/auth/me')).status).toBe(401)
    } finally {
      await other.stop()
      await otherSmtp.stop()
    }
  })

  it('stores only a hash of the trust token and never logs it', () => {
    const token = laptop.cookies.get(TRUST_COOKIE)!
    const rows = inspectDb(app, (db) => db.prepare('SELECT token_hash, label FROM owner_trusted_browsers').all() as { token_hash: string; label: string }[])
    expect(rows.length).toBeGreaterThanOrEqual(1)
    expect(rows.every((r) => !r.token_hash.includes(token))).toBe(true)
    expect(rows[0].label).toBe('Chrome on macOS')
    expect(app.output()).not.toContain(token)
  })

  it('keeps trust on a plain sign out and drops it when the Owner forgets the browser', async () => {
    const kiosk = new TestBrowser(app.url)
    expect((await passkeySignIn(kiosk, ownerKey)).body).toMatchObject({ next: 'owner-email' })
    allowResend()
    await kiosk.post('/api/auth/owner/step/email/start')
    const signedIn = await kiosk.post<{ actor: { id: string } }>('/api/auth/owner/step/email/verify', { code: smtp.lastCode() })
    const ownerId = signedIn.body.actor.id
    const token = kiosk.cookies.get(TRUST_COOKIE)!

    expect((await kiosk.post('/api/auth/logout', { forgetBrowser: false })).status).toBe(200)
    expect((await passkeySignIn(kiosk, ownerKey)).body).toMatchObject({ actor: { isOwner: true } })

    const forgot = await kiosk.post('/api/auth/logout', { forgetBrowser: true })
    expect(forgot.status).toBe(200)
    expect(forgot.setCookies.some((c) => c.startsWith(`${TRUST_COOKIE}=;`))).toBe(true)
    expect(kiosk.cookies.has(TRUST_COOKIE)).toBe(false)
    expect((await kiosk.get('/api/auth/me')).status).toBe(401)
    expect((await passkeySignIn(kiosk, ownerKey)).body).toMatchObject({ next: 'owner-email' })
    // ค่าเดิมที่ถูกคัดลอกไว้ก็ใช้ไม่ได้แล้ว
    const copy = new TestBrowser(app.url)
    copy.cookies.set(TRUST_COOKIE, token)
    expect((await passkeySignIn(copy, ownerKey)).body).toMatchObject({ next: 'owner-email' })

    const forgotten = activityFor<{ reason: string; trustedBrowserId: string }>(app, ownerId).filter((e) => e.verb === 'owner.browser_forgotten')
    expect(forgotten.at(-1)).toMatchObject({ actor_id: ownerId, data: { reason: 'forgotten' } })
    expect(JSON.stringify(forgotten)).not.toContain(token)
  })

  it('lists trusted browsers and removes one so its sessions end at once', async () => {
    await laptop.post('/api/auth/logout')
    expect((await passkeySignIn(laptop, ownerKey)).body).toMatchObject({ actor: { isOwner: true } })
    const tablet = new TestBrowser(app.url)
    tablet.userAgent = 'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'
    expect((await passkeySignIn(tablet, ownerKey)).body).toMatchObject({ next: 'owner-email' })
    allowResend()
    await tablet.post('/api/auth/owner/step/email/start')
    expect((await tablet.post('/api/auth/owner/step/email/verify', { code: smtp.lastCode() })).status).toBe(200)

    const listed = await laptop.get<{ items: { id: string; label: string; createdAt: string; lastUsedAt: string; current: boolean }[] }>('/api/auth/trusted-browsers')
    expect(listed.status).toBe(200)
    const mine = listed.body.items.filter((i) => i.current)
    expect(mine).toHaveLength(1)
    const other = listed.body.items.find((i) => !i.current && i.lastUsedAt === listed.body.items.filter((x) => !x.current).map((x) => x.lastUsedAt).sort().at(-1))!
    expect(Object.keys(other).sort()).toEqual(['createdAt', 'current', 'id', 'label', 'lastUsedAt'])
    expect(JSON.stringify(listed.body)).not.toContain(tablet.cookies.get(TRUST_COOKIE)!)

    expect((await laptop.delete(`/api/auth/trusted-browsers/${other.id}`)).status).toBe(204)
    expect((await laptop.delete(`/api/auth/trusted-browsers/${other.id}`)).status).toBe(204)
    expect((await tablet.get('/api/auth/me')).status).toBe(401)
    await tablet.post('/api/auth/logout')
    expect((await passkeySignIn(tablet, ownerKey)).body).toMatchObject({ next: 'owner-email' })
    expect((await laptop.get('/api/auth/me')).status).toBe(200)
    expect((await laptop.delete('/api/auth/trusted-browsers/tbr_not_mine')).status).toBe(404)

    const ownerId = ((await laptop.get<{ actor: { id: string } }>('/api/auth/me')).body).actor.id
    expect(activityFor<{ reason: string }>(app, ownerId).filter((e) => e.verb === 'owner.browser_forgotten').at(-1)).toMatchObject({ data: { reason: 'revoked' } })

    const agent = await laptop.post<{ plaintextToken: string }>('/api/agents', { displayName: 'Trust checker' })
    const asAgent = await fetch(app.url + '/api/auth/trusted-browsers', { headers: { authorization: `Bearer ${agent.body.plaintextToken}` } })
    expect(asAgent.status).toBe(403)

    // ลบ browser ที่ใช้อยู่ = เลิกจำและออกจากระบบ
    const self = mine[0]
    const removedSelf = await laptop.delete(`/api/auth/trusted-browsers/${self.id}`)
    expect(removedSelf.status).toBe(204)
    expect(laptop.cookies.has(TRUST_COOKIE)).toBe(false)
    expect((await laptop.get('/api/auth/me')).status).toBe(401)
    expect((await passkeySignIn(laptop, ownerKey)).body).toMatchObject({ next: 'owner-email' })
    allowResend()
    await laptop.post('/api/auth/owner/step/email/start')
    expect((await laptop.post('/api/auth/owner/step/email/verify', { code: smtp.lastCode() })).status).toBe(200)
  })

  it('keeps a two-step Owner session from before the upgrade working', async () => {
    // session สองขั้นแบบเก่าไม่มี trusted_browser_id
    withDb((db) => {
      db.prepare("UPDATE sessions SET trusted_browser_id = NULL WHERE auth_method = 'passkey' AND revoked_at IS NULL").run()
      db.prepare("UPDATE sessions SET auth_method = 'email-passkey' WHERE revoked_at IS NULL").run()
    })
    expect((await laptop.get('/api/auth/me')).status).toBe(200)
  })
})
