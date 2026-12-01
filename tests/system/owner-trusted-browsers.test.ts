import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startApp, type RunningApp } from '../helpers/app'
import { inspectDb } from '../helpers/db'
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

  it('still needs email on a browser that has not been trusted, even with the same passkey', async () => {
    const phone = new TestBrowser(app.url)
    const attempt = await passkeySignIn(phone, ownerKey)
    expect(attempt.status).toBe(403)
    expect((await phone.get('/api/auth/me')).status).toBe(401)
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
      expect((await passkeySignIn(copied, otherKey)).status).toBe(403)
      expect((await copied.get('/api/auth/me')).status).toBe(401)
    } finally {
      await other.stop()
      await otherSmtp.stop()
    }
  })

  it('stores only a hash of the trust token and never logs it', () => {
    const token = laptop.cookies.get(TRUST_COOKIE)!
    const rows = inspectDb(app, (db) => db.prepare('SELECT token_hash, label FROM owner_trusted_browsers').all() as { token_hash: string; label: string }[])
    expect(rows).toHaveLength(1)
    expect(rows[0].token_hash).not.toContain(token)
    expect(rows[0].label).toBe('Chrome on macOS')
    expect(app.output()).not.toContain(token)
  })

  it('keeps a two-step Owner session from before the upgrade working', async () => {
    // session สองขั้นแบบเก่าไม่มี trusted_browser_id
    inspectDb(app, () => undefined)
    const Database = (await import('better-sqlite3')).default
    const path = await import('node:path')
    const db = new Database(path.join(app.dataDir, 'alice.db'))
    try {
      db.prepare("UPDATE sessions SET trusted_browser_id = NULL WHERE auth_method = 'passkey' AND revoked_at IS NULL").run()
      db.prepare("UPDATE sessions SET auth_method = 'email-passkey' WHERE revoked_at IS NULL").run()
    } finally {
      db.close()
    }
    expect((await laptop.get('/api/auth/me')).status).toBe(200)
  })
})
