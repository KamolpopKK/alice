import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startApp, type RunningApp } from '../helpers/app'
import { bootstrapOwner, deviceLogin, HttpClient } from '../helpers/client'
import { startSmtp } from '../helpers/smtp'

/**
 * Proof from one Alice Server never works on another: email codes, verification cookies, web
 * sessions and native credentials are all bound to the server that issued them.
 */
describe('auth proofs are bound to the issuing server', () => {
  let a: RunningApp
  let b: RunningApp
  let smtp: Awaited<ReturnType<typeof startSmtp>>
  let ownerA: HttpClient

  beforeAll(async () => {
    smtp = await startSmtp()
    a = await startApp({ env: smtp.env })
    b = await startApp({ env: smtp.env })
    ownerA = await bootstrapOwner(a)
    await bootstrapOwner(b)
  })
  afterAll(async () => {
    await a?.stop()
    await b?.stop()
    await smtp?.stop()
  })

  it('rejects an email code and its verification cookie on another server', async () => {
    const onA = new HttpClient(a.url)
    const started = await onA.post('/api/auth/email/start', { email: 'roamer@example.test', purpose: 'join' })
    expect(started.status).toBe(202)
    const cookie = started.headers.getSetCookie()[0].split(';')[0]
    const code = smtp.lastCode()
    expect(code).toBeTruthy()

    const onB = new HttpClient(b.url)
    onB.cookie = cookie
    expect((await onB.post('/api/auth/email/verify', { code })).status).toBe(401)
    expect((await onB.get('/api/auth/me')).status).toBe(401)
    // the code still works where it was issued (proving the rejection was about the server)
    onA.cookie = cookie
    expect((await onA.post('/api/auth/email/verify', { code })).status).toBe(200)
  })

  it('rejects a web session and native credentials from another server', async () => {
    const session = ownerA
    expect((await session.get('/api/auth/me')).status).toBe(200)
    const stolen = new HttpClient(b.url)
    stolen.cookie = session.cookie
    stolen.csrfToken = session.csrfToken
    expect((await stolen.get('/api/auth/me')).status).toBe(401)
    expect((await stolen.post('/api/tasks', { title: 'Should not exist' })).status).not.toBe(201)

    const native = await deviceLogin(a, session, { clientKind: 'cli' })
    const bearerOnB = new HttpClient(b.url)
    bearerOnB.bearer = native.accessToken
    expect((await bearerOnB.get('/client/v1/tasks')).status).toBe(401)
    const refreshOnB = await new HttpClient(b.url).post('/client/v1/auth/refresh', { refreshToken: native.refreshToken })
    expect(refreshOnB.status).toBe(401)
    expect((await native.client.get('/client/v1/tasks')).status).toBe(200)
  })
})
