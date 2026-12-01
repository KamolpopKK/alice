import { expect, it } from 'vitest'
import Database from 'better-sqlite3'
import path from 'node:path'
import { runCli, startApp, tempDataDir } from '../helpers/app'
import { bootstrapOwner, HttpClient, inviteHuman } from '../helpers/client'
import { activityFor } from '../helpers/db'
import { startSmtp } from '../helpers/smtp'

it('migrates a legacy member in place and preserves their sign-in when enrollment is paused', async () => {
  const smtp = await startSmtp()
  let app = await startApp()
  try {
    const owner = await bootstrapOwner(app)
    const member = await inviteHuman(owner, 'migration-member', 'Migrating Member')
    const previous = await member.get<{ actor: { id: string } }>('/api/auth/me')
    const created = await member.post<{ task: { id: string } }>('/api/tasks', { title: 'Work created before migration' })
    expect(created.status).toBe(201)
    const dataDir = app.dataDir
    const backup = path.join(dataDir, 'before-auth-migration')
    expect(runCli(['backup', '--out', backup], app.env).status).toBe(0)
    await app.stop()
    app = await startApp({ dataDir, env: smtp.env })
    const client = new HttpClient(app.url)
    client.cookie = member.cookie
    client.csrfToken = member.csrfToken
    const input = { email: 'migration-member@example.test', password: 'migration-member-password-123' }
    expect((await client.post('/api/auth/migrate/start', { ...input, password: 'incorrect' })).status).toBe(401)
    const issued = await client.post('/api/auth/migrate/start', input)
    expect(issued.status).toBe(202)
    client.cookie += '; ' + issued.headers.getSetCookie()[0].split(';')[0]
    expect((await client.post('/api/auth/migrate/complete')).status).toBe(401)
    expect((await client.post('/api/auth/email/verify', { code: smtp.lastCode() })).status).toBe(200)
    const results = await Promise.all([client.post('/api/auth/migrate/complete'), client.post('/api/auth/migrate/complete')])
    expect(results.filter((result) => result.status === 200)).toHaveLength(1)
    expect((await client.get('/api/auth/me')).body).toMatchObject({ actor: { ...previous.body.actor, emailVerified: true } })
    expect((await client.get(`/api/tasks/${created.body.task.id}`)).status).toBe(200)
    expect(activityFor(app, created.body.task.id).some((event) => event.actor_id === previous.body.actor.id)).toBe(true)
    const old = new HttpClient(app.url)
    expect((await old.post('/api/auth/login', { username: 'migration-member', password: input.password })).status).toBe(401)

    const db = new Database(path.join(dataDir, 'alice.db'))
    try { db.prepare('UPDATE email_auth_challenges SET issued_at = issued_at - 30001 WHERE email = ?').run(input.email) } finally { db.close() }
    await app.stop()
    app = await startApp({ dataDir, env: { ...smtp.env, ALICE_PAUSE_ACCOUNT_ENROLLMENT: 'true' } })
    const returning = new HttpClient(app.url)
    expect((await returning.post('/api/auth/email/start', { email: 'new@example.test', purpose: 'join' })).status).toBe(409)
    const loginProof = await returning.post('/api/auth/email/start', { email: input.email, purpose: 'sign-in' })
    expect(loginProof.status).toBe(202)
    returning.cookie = loginProof.headers.getSetCookie()[0].split(';')[0]
    expect((await returning.post('/api/auth/email/verify', { code: smtp.lastCode() })).status).toBe(200)
    expect((await returning.post('/api/auth/email/session')).status).toBe(200)

    const restoredDir = tempDataDir('auth-restore')
    expect(runCli(['restore', '--from', backup], { ALICE_DATA_DIR: restoredDir }).status).toBe(0)
    const restored = await startApp({ dataDir: restoredDir })
    try {
      const recoveredAccount = new HttpClient(restored.url)
      expect((await recoveredAccount.post('/api/auth/login', { username: 'migration-member', password: input.password })).status).toBe(200)
      expect((await recoveredAccount.get('/api/auth/me')).body).toMatchObject({ actor: previous.body.actor })
      expect((await recoveredAccount.get(`/api/tasks/${created.body.task.id}`)).status).toBe(200)
    } finally {
      await restored.stop()
    }
  } finally {
    await app.stop()
    await smtp.stop()
  }
})
