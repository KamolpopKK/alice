import path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { startApp, type RunningApp } from '../helpers/app'
import { HttpClient, OWNER, bootstrapOwner } from '../helpers/client'
import { SoftAuthenticator, TestBrowser, bootstrapPasskeyOwner, passkeySignIn, verifiedAuthEnv } from '../helpers/passkey'
import { startSmtp } from '../helpers/smtp'

const TRUST_COOKIE = 'alice_trusted_browser'

function withDb<T>(app: RunningApp, fn: (db: Database.Database) => T): T {
  const db = new Database(path.join(app.dataDir, 'alice.db'))
  try {
    return fn(db)
  } finally {
    db.close()
  }
}

// ข้ามช่วงรอส่งรหัสซ้ำ 30 วินาที
const allowResend = (app: RunningApp) => withDb(app, (db) => db.prepare('UPDATE email_auth_challenges SET issued_at = issued_at - 30001').run())

function trustRows(app: RunningApp) {
  return withDb(app, (db) => db.prepare('SELECT id, revoked_at, revoke_reason FROM owner_trusted_browsers ORDER BY created_at, id').all() as
    { id: string; revoked_at: string | null; revoke_reason: string | null }[])
}

/** Trusts `browser` for the Owner through passkey + email step. */
async function trustThroughEmailStep(app: RunningApp, browser: TestBrowser, key: SoftAuthenticator, lastCode: () => string | undefined) {
  expect((await passkeySignIn(browser, key)).body).toMatchObject({ next: 'owner-email' })
  allowResend(app)
  expect((await browser.post('/api/auth/owner/step/email/start')).status).toBe(202)
  expect((await browser.post('/api/auth/owner/step/email/verify', { code: lastCode() })).status).toBe(200)
}

/** Writes an Owner recovery token as `alice-server owner-recovery` would (the command runs offline). */
function prepareRecovery(app: RunningApp, expiresInMs = 30 * 60_000): string {
  const token = 'alice_rec_' + randomBytes(32).toString('base64url')
  withDb(app, (db) => {
    const owner = db.prepare('SELECT id, workspace_id FROM actors WHERE is_owner = 1').get() as { id: string; workspace_id: string }
    db.prepare(`INSERT INTO owner_recovery (workspace_id, actor_id, token_hash, expires_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(workspace_id) DO UPDATE SET actor_id = excluded.actor_id, token_hash = excluded.token_hash, expires_at = excluded.expires_at, used_at = NULL`)
      .run(owner.workspace_id, owner.id, createHash('sha256').update(token).digest('hex'), Date.now() + expiresInMs)
  })
  return token
}

describe('clearing Owner trusted browsers', () => {
  it('keeps trust through an abandoned or expired recovery, and clears all of it when recovery completes', async () => {
    const smtp = await startSmtp()
    const app = await startApp({ env: verifiedAuthEnv(smtp.env) })
    try {
      const laptop = new TestBrowser(app.url)
      const key = await bootstrapPasskeyOwner(app, laptop, smtp.lastCode)
      const desk = new TestBrowser(app.url)
      await trustThroughEmailStep(app, desk, key, smtp.lastCode)
      expect(trustRows(app).filter((r) => !r.revoked_at)).toHaveLength(2)

      // หมดอายุก่อนเริ่ม: trust ไม่เปลี่ยน
      const expired = prepareRecovery(app, -1)
      const rescue = new TestBrowser(app.url)
      expect((await rescue.post('/api/auth/recovery/start', { recoveryToken: expired })).status).toBe(401)

      // เริ่มแล้วทิ้งกลางทาง: trust ไม่เปลี่ยน
      const abandoned = prepareRecovery(app)
      allowResend(app)
      expect((await rescue.post('/api/auth/recovery/start', { recoveryToken: abandoned })).status).toBe(202)
      expect((await rescue.post('/api/auth/email/verify', { code: smtp.lastCode() })).status).toBe(200)
      expect((await rescue.post('/api/auth/recovery/passkey/verify', { recoveryToken: abandoned, credential: { id: 'x', rawId: 'x', type: 'public-key', response: {} } })).status).not.toBe(200)
      expect(trustRows(app).filter((r) => !r.revoked_at)).toHaveLength(2)
      expect((await laptop.get('/api/auth/me')).status).toBe(200)
      await laptop.post('/api/auth/logout')
      expect((await passkeySignIn(laptop, key)).body).toMatchObject({ actor: { isOwner: true } })

      // กู้คืนสำเร็จ: ทุก browser ที่เคย trusted หลุดและต้องผ่านอีเมลใหม่
      const recoveryToken = prepareRecovery(app)
      const fresh = new TestBrowser(app.url)
      allowResend(app)
      expect((await fresh.post('/api/auth/recovery/start', { recoveryToken })).status).toBe(202)
      expect((await fresh.post('/api/auth/email/verify', { code: smtp.lastCode() })).status).toBe(200)
      const options = await fresh.post<Parameters<SoftAuthenticator['register']>[0]>('/api/auth/recovery/passkey/options', { recoveryToken })
      expect(options.status).toBe(200)
      const info = (await fresh.get<{ publicUrl: string }>('/client/v1/info')).body
      const newKey = new SoftAuthenticator(new URL(info.publicUrl).origin)
      expect((await fresh.post('/api/auth/recovery/passkey/verify', { recoveryToken, credential: newKey.register(options.body) })).body).toEqual({ recovered: true })

      const rows = trustRows(app)
      expect(rows).toHaveLength(2)
      expect(rows.every((r) => r.revoked_at && r.revoke_reason === 'owner_recovered')).toBe(true)
      expect((await laptop.get('/api/auth/me')).status).toBe(401)
      expect((await desk.get('/api/auth/me')).status).toBe(401)
      expect(laptop.cookies.has(TRUST_COOKIE)).toBe(true)
      expect((await passkeySignIn(laptop, newKey)).body).toMatchObject({ next: 'owner-email' })
      // browser ที่กู้คืนได้ trust ใหม่เมื่อเข้าสู่ระบบครั้งถัดไปด้วยอีเมล + passkey
      await trustThroughEmailStep(app, fresh, newKey, smtp.lastCode)
      await fresh.post('/api/auth/logout')
      expect((await passkeySignIn(fresh, newKey)).body).toMatchObject({ actor: { isOwner: true } })
    } finally {
      await app.stop()
      await smtp.stop()
    }
  })

  it('still needs an email code to approve a CLI sign-in from a trusted browser', async () => {
    const smtp = await startSmtp()
    const app = await startApp({ env: verifiedAuthEnv(smtp.env) })
    try {
      const laptop = new TestBrowser(app.url)
      const key = await bootstrapPasskeyOwner(app, laptop, smtp.lastCode)
      await laptop.post('/api/auth/logout')
      expect((await passkeySignIn(laptop, key)).body).toMatchObject({ actor: { isOwner: true } })
      const native = new HttpClient(app.url)
      const started = await native.post<{ userCode: string }>('/client/v1/device/authorize', {
        clientKind: 'cli', clientName: 'Fixture CLI', deviceName: 'Test device', clientVersion: '1.0.0',
      })
      expect(started.status).toBe(201)
      const denied = await laptop.post('/client/v1/device/approve', { userCode: started.body.userCode })
      expect(denied.status).toBe(403)
      const withoutEmail = await laptop.post('/client/v1/device/owner-passkey/options', { userCode: started.body.userCode })
      expect(withoutEmail.status).toBe(401)
    } finally {
      await app.stop()
      await smtp.stop()
    }
  })
})

describe('Owner email changes', () => {
  /** A legacy Owner with one stray trust row, then migrated to `email` with a passkey. */
  async function migrateOwner(storedEmail: string | null, email: string) {
    const smtp = await startSmtp()
    const app = await startApp({ env: { ...smtp.env, ALICE_HOST: 'localhost' } })
    const legacy = await bootstrapOwner(app)
    const browser = new TestBrowser(app.url)
    browser.cookies.set('alice_session', legacy.cookie!.split('=').slice(1).join('='))
    browser.csrfToken = legacy.csrfToken
    withDb(app, (db) => {
      const owner = db.prepare('SELECT id, workspace_id FROM actors WHERE is_owner = 1').get() as { id: string; workspace_id: string }
      if (storedEmail) db.prepare('UPDATE human_credentials SET email = ?, email_key = ? WHERE actor_id = ?').run(storedEmail, storedEmail, owner.id)
      const now = new Date().toISOString()
      db.prepare(`INSERT INTO owner_trusted_browsers (id, workspace_id, actor_id, token_hash, label, created_at, last_used_at)
        VALUES ('tbr_existing', ?, ?, ?, 'Firefox on Linux', ?, ?)`).run(owner.workspace_id, owner.id, randomBytes(32).toString('hex'), now, now)
    })
    expect((await browser.post('/api/auth/migrate/start', { email, password: OWNER.password })).status).toBe(202)
    expect((await browser.post('/api/auth/email/verify', { code: smtp.lastCode() })).status).toBe(200)
    const options = await browser.post<Parameters<SoftAuthenticator['register']>[0]>('/api/auth/migrate/passkey/options')
    expect(options.status).toBe(200)
    const info = (await browser.get<{ publicUrl: string }>('/client/v1/info')).body
    const key = new SoftAuthenticator(new URL(info.publicUrl).origin)
    const migrated = await browser.post('/api/auth/migrate/passkey/verify', { credential: key.register(options.body) })
    expect(migrated.status).toBe(200)
    const rows = trustRows(app)
    await app.stop()
    await smtp.stop()
    return rows
  }

  it('clears every trusted browser when the Owner email is written with a different address', async () => {
    const rows = await migrateOwner(null, 'owner@example.test')
    expect(rows.find((r) => r.id === 'tbr_existing')).toMatchObject({ revoke_reason: 'email_changed' })
    expect(rows.filter((r) => !r.revoked_at)).toHaveLength(1)
  })

  it('keeps trusted browsers when the same address is written again', async () => {
    const rows = await migrateOwner('owner@example.test', 'owner@example.test')
    expect(rows.find((r) => r.id === 'tbr_existing')).toMatchObject({ revoked_at: null })
  })
})
