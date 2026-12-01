import { accountButton, signOut } from './fixtures'
import { test as base, expect, type Page } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { runCli, startApp, type RunningApp } from '../helpers/app'
import { bootstrapOwner, HttpClient, OWNER } from '../helpers/client'
import { SoftAuthenticator, TestBrowser, passkeySignIn } from '../helpers/passkey'
import { startSmtp } from '../helpers/smtp'
import Database from 'better-sqlite3'
import path from 'node:path'
import fs from 'node:fs'
import type { ClientCredentials, DeviceAuthorization } from '../../src/shared/contracts'

// spec นี้ต้องการ server ที่ยังไม่ bootstrap จึงไม่ใช้ fixture owner
const test = base.extend<Record<never, never>, { app: RunningApp }>({
  app: [
    async ({ browserName }, use) => {
      void browserName
      const app = await startApp()
      await use(app)
      await app.stop()
    },
    { scope: 'worker' },
  ],
})

test('owner sets up Alice, invites a teammate and creates an agent token', async ({ app, browser }) => {
  const page = await browser.newPage()
  await page.goto(app.url)
  await expect(page).toHaveURL(/\/setup$/)
  await page.getByLabel('Bootstrap token', { exact: true }).fill(app.env.ALICE_BOOTSTRAP_TOKEN)
  await page.getByLabel('Display name').fill('Olivia Owner')
  await page.getByLabel('Username').fill('olivia')
  await page.getByLabel('Password', { exact: true }).fill('olivia-password-1')
  await page.getByRole('button', { name: 'Create owner account' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Good morning, Olivia' }).or(page.getByRole('heading', { level: 1, name: /^Good (afternoon|evening), Olivia$/ }))).toBeVisible()
  // บัญชีแรกที่เพิ่งตั้ง: ไม่มีอะไร "ใหม่" ให้บอก
  await expect(page.getByText('What’s new in Alice')).toHaveCount(0)

  // Admin อยู่ใน Settings (เฉพาะ owner)
  await page.getByRole('navigation', { name: 'More' }).getByRole('link', { name: 'Settings' }).click()
  await page.getByRole('link', { name: 'Administration' }).click()
  await page.getByRole('button', { name: 'Create invite link' }).click()
  const inviteUrl = (await page.getByTestId('secret-value').textContent())!.trim()
  expect(inviteUrl).toContain('/invite/')
  await page.getByRole('button', { name: 'Done' }).click()

  await page.getByLabel('Agent name').fill('Codex Backend')
  await page.getByRole('button', { name: 'Create agent' }).click()
  const token = (await page.getByTestId('secret-value').textContent())!.trim()
  expect(token).toMatch(/^alice_at_/)
  await page.getByRole('button', { name: 'Done' }).click()
  await expect(page.getByTestId('secret-value')).toHaveCount(0)
  await page.reload()
  await expect(page.getByText('Codex Backend', { exact: true })).toBeVisible()
  await expect(page.locator('body')).not.toContainText(token)

  // คนที่ถูกเชิญเปิดลิงก์ใน browser context แยก
  const guest = await browser.newContext()
  const guestPage = await guest.newPage()
  await guestPage.goto(inviteUrl)
  await guestPage.getByLabel('Display name').fill('Bob Builder')
  await guestPage.getByLabel('Username').fill('bob')
  await guestPage.getByLabel('Password', { exact: true }).fill('bob-password-12')
  await guestPage.getByRole('button', { name: 'Create account' }).click()
  await expect(accountButton(guestPage)).toBeVisible()
  await guestPage.getByRole('navigation', { name: 'More' }).getByRole('link', { name: 'Settings' }).click()
  await expect(guestPage.getByRole('heading', { name: 'Settings' })).toBeVisible()
  await expect(guestPage.getByRole('link', { name: 'Administration' })).toHaveCount(0)

  await signOut(guestPage)
  await expect(guestPage).toHaveURL(/\/login$/)

  // ลิงก์เชิญใช้ซ้ำไม่ได้
  await guestPage.goto(inviteUrl)
  await expect(guestPage.getByRole('heading', { name: 'Invite unavailable' })).toBeVisible()
})

test('an invited member confirms their email before creating an account', async ({ page }) => {
  const smtp = await startSmtp()
  const server = await startApp({ env: { ...smtp.env, ALICE_HOST: 'localhost' } })
  try {
    const owner = await bootstrapOwner(server)
    const invite = await owner.post<{ url: string }>('/api/invites', { email: 'member@example.test' })
    await page.goto(invite.body.url)
    await page.getByLabel('Email', { exact: true }).fill('member@example.test')
    await page.getByRole('button', { name: 'Send code' }).click()
    await expect(page.getByRole('status').filter({ hasText: 'Check your email' })).toBeVisible()
    await page.getByLabel('Verification code').fill(smtp.lastCode() ?? '')
    await page.getByRole('button', { name: 'Verify email' }).click()
    await page.getByLabel('Display name').fill('Verified Member')
    await page.getByRole('button', { name: 'Create account' }).click()
    await expect(accountButton(page)).toBeVisible()
    const webauthn = await page.context().newCDPSession(page)
    await webauthn.send('WebAuthn.enable')
    await webauthn.send('WebAuthn.addVirtualAuthenticator', {
      options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
    })
    await page.goto(new URL('/settings/devices', invite.body.url).href)
    await page.getByLabel('Passkey name').fill('Test laptop')
    await page.getByRole('button', { name: 'Add passkey' }).click()
    await expect(page.getByText('Passkey added.', { exact: true })).toBeVisible()
    await accountButton(page).click()
    await expect(page.getByRole('menuitem', { name: 'Sign out', exact: true })).toBeVisible()
    await expect(page.getByRole('menuitem', { name: 'Sign out and forget this browser' })).toHaveCount(0)
    await page.keyboard.press('Escape')
    await signOut(page)
    smtp.setFailing(true)
    await page.getByRole('button', { name: 'Sign in with a passkey' }).click()
    await expect(accountButton(page)).toBeVisible()
    await page.goto(new URL('/settings/devices', invite.body.url).href)
    await page.getByRole('button', { name: 'Remove Test laptop' }).click()
    await expect(page.getByText('Passkey removed.', { exact: true })).toBeVisible()
  } finally {
    await server.stop()
    await smtp.stop()
  }
})

test('a verified applicant waits for the Owner to approve access', async ({ page }) => {
  const smtp = await startSmtp()
  const server = await startApp({ env: smtp.env })
  try {
    const owner = await bootstrapOwner(server)
    await page.goto(server.url + '/join')
    const email = page.getByLabel('Email', { exact: true })
    await email.fill('applicant@example.test')
    await email.press('Enter')
    const field = page.getByLabel('Verification code')
    await expect(field).toBeFocused()
    const code = smtp.lastCode() ?? ''
    await field.fill(code === '00000000' ? '11111111' : '00000000')
    await field.press('Enter')
    await expect(page.getByRole('alert').filter({ hasText: 'invalid or expired' })).toBeVisible()
    await field.fill(code)
    await field.press('Enter')
    const name = page.getByLabel('Display name')
    await expect(name).toBeFocused()
    await name.fill('Approved Applicant')
    await name.press('Enter')
    await expect(page.getByRole('status').filter({ hasText: 'waiting for the server administrator' })).toBeVisible()
    const accessibility = await new AxeBuilder({ page }).withRules(['aria-valid-attr-value', 'aria-required-attr', 'label', 'button-name', 'link-name']).analyze()
    expect(accessibility.violations).toEqual([])
    const requests = await owner.get<{ items: { id: string }[] }>('/api/access-requests')
    expect(requests.body.items).toHaveLength(1)
    const decision = await owner.post(`/api/access-requests/${requests.body.items[0].id}`, { decision: 'approved' })
    expect(decision.status).toBe(200)
    await page.getByRole('button', { name: 'Check status' }).click()
    await expect(page.getByRole('status').filter({ hasText: 'Your request was approved' })).toBeVisible()
    await page.getByRole('button', { name: 'Enter Alice' }).click()
    await expect(accountButton(page)).toBeVisible()
  } finally {
    await server.stop()
    await smtp.stop()
  }
})

async function auditAuth(page: Page, label: string) {
  const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze()
  expect(result.violations.map((v) => `${label}: ${v.id} — ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([])
}

test('Owner setup, web sign-in and recovery require email plus a passkey', async ({ page }) => {
  const smtp = await startSmtp()
  const env = { ...smtp.env, ALICE_HOST: 'localhost', ALICE_REQUIRE_VERIFIED_BOOTSTRAP: 'true' }
  let server = await startApp({ env })
  const url = new URL(server.url)
  url.hostname = 'localhost'
  const ownerAddress = 'owner@example.test'
  try {
    const webauthn = await page.context().newCDPSession(page)
    await webauthn.send('WebAuthn.enable')
    const addAuthenticator = () => webauthn.send('WebAuthn.addVirtualAuthenticator', {
      options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
    })
    const main = await addAuthenticator()
    await page.goto(url.href)
    await expect(page.getByText('Step 1 of 2')).toBeVisible()
    await auditAuth(page, 'setup step 1')
    await page.getByLabel('Bootstrap token', { exact: true }).fill(server.env.ALICE_BOOTSTRAP_TOKEN)
    await page.getByLabel('Email', { exact: true }).fill(ownerAddress)
    await page.getByRole('button', { name: 'Send code' }).click()
    await expect(page.getByLabel('Verification code')).toBeVisible()
    await page.getByLabel('Verification code').fill(smtp.lastCode() ?? '')
    await page.getByRole('button', { name: 'Verify email' }).click()
    expect((await page.request.get(new URL('/api/auth/me', url).href)).status()).toBe(401)
    await expect(page.getByText('Step 2 of 2')).toBeVisible()
    await auditAuth(page, 'setup step 2')
    await page.getByLabel('Display name').fill('Verified Owner')
    await page.getByRole('button', { name: 'Create Owner passkey' }).click()
    await expect(accountButton(page)).toBeVisible()

    await webauthn.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId: main.authenticatorId })
    const backup = await addAuthenticator()
    await page.goto(new URL('/settings/devices', url).href)
    await page.getByLabel('Passkey name').fill('Backup key')
    await page.getByRole('button', { name: 'Add passkey' }).click()
    await expect(page.getByRole('button', { name: 'Remove Backup key' })).toBeVisible()
    const allowResend = () => {
      const db = new Database(path.join(server.dataDir, 'alice.db'))
      try {
        db.prepare('UPDATE email_auth_challenges SET issued_at = issued_at - 600001 WHERE email = ?').run(ownerAddress)
      } finally {
        db.close()
      }
    }
    // browser นี้ผ่านอีเมล + passkey แล้ว: ครั้งต่อไปใช้ passkey อย่างเดียว
    await signOut(page)
    await page.getByRole('button', { name: 'Sign in with a passkey', exact: true }).click()
    await expect(accountButton(page)).toBeVisible()

    // เลิกจำ browser นี้: passkey ก่อน แล้วต่อด้วยรหัสอีเมลในการ์ดเดียวกัน
    await accountButton(page).click()
    await page.getByRole('menuitem', { name: 'Sign out and forget this browser' }).click()
    await expect(page.getByRole('button', { name: 'Sign in with a passkey', exact: true })).toBeVisible()
    expect((await page.context().cookies()).some((cookie) => cookie.name === 'alice_trusted_browser')).toBe(false)
    await page.getByRole('button', { name: 'Sign in with a passkey', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'Confirm your email' })).toBeVisible()
    await expect(page.getByText('Step 2 of 2')).toBeVisible()
    await expect(page.getByText('o•••@example.test')).toBeVisible()
    await expect(page.getByRole('alert')).toHaveCount(0)
    expect((await page.request.get(new URL('/api/auth/me', url).href)).status()).toBe(401)
    allowResend()
    await page.getByRole('button', { name: 'Send code' }).click()
    await expect(page.getByLabel('Verification code')).toBeVisible()
    await page.getByLabel('Verification code').fill(smtp.lastCode() ?? '')
    await page.getByRole('button', { name: 'Verify email' }).click()
    await expect(accountButton(page)).toBeVisible()
    await signOut(page)
    await page.getByRole('button', { name: 'Sign in with a passkey', exact: true }).click()
    await expect(accountButton(page)).toBeVisible()

    // ทางอีเมลก่อนยังใช้ได้
    await signOut(page)
    await page.context().clearCookies({ name: 'alice_trusted_browser' })
    allowResend()
    await page.getByRole('button', { name: 'Use an email code instead' }).click()
    await page.getByLabel('Email', { exact: true }).fill(ownerAddress)
    await page.getByRole('button', { name: 'Send code' }).click()
    await expect(page.getByLabel('Verification code')).toBeVisible()
    await page.getByLabel('Verification code').fill(smtp.lastCode() ?? '')
    await page.getByRole('button', { name: 'Verify email' }).click()
    await expect(page.getByRole('button', { name: 'Continue with your Owner passkey' })).toBeVisible()
    expect((await page.request.get(new URL('/api/auth/me', url).href)).status()).toBe(401)
    await page.getByRole('button', { name: 'Continue with your Owner passkey' }).click()
    await expect(accountButton(page)).toBeVisible()

    // Settings → Devices: เห็นรายการ browser ที่ trusted และลบ browser อื่นด้วยคีย์บอร์ด
    const ownerMe = await page.request.get(new URL('/api/auth/me', url).href)
    const csrf = { 'x-csrf-token': ((await ownerMe.json()) as { csrfToken: string }).csrfToken }
    const softKey = new SoftAuthenticator(url.origin)
    const creation = await page.request.post(new URL('/api/auth/passkey/register/options', url).href, { headers: csrf, data: {} })
    const added = await page.request.post(new URL('/api/auth/passkey/register/verify', url).href, {
      headers: csrf, data: { name: 'Tablet key', credential: softKey.register(await creation.json()) },
    })
    expect(added.ok()).toBe(true)
    const tablet = new TestBrowser(server.url)
    tablet.userAgent = 'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0'
    expect((await passkeySignIn(tablet, softKey)).body).toMatchObject({ next: 'owner-email' })
    allowResend()
    expect((await tablet.post('/api/auth/owner/step/email/start')).status).toBe(202)
    expect((await tablet.post('/api/auth/owner/step/email/verify', { code: smtp.lastCode() })).status).toBe(200)
    await page.goto(new URL('/settings/devices', url).href)
    const trusted = page.getByRole('region', { name: 'Trusted browsers' })
    await expect(trusted.getByText('This browser')).toBeVisible()
    await expect(trusted.getByText('Firefox on Linux')).toBeVisible()
    await trusted.getByRole('button', { name: 'Remove Firefox on Linux' }).focus()
    await page.keyboard.press('Enter')
    await expect(page.getByRole('dialog', { name: 'Remove Firefox on Linux?' })).toBeVisible()
    await page.getByRole('button', { name: 'Remove browser' }).focus()
    await page.keyboard.press('Enter')
    await expect(trusted.getByRole('status')).toHaveText('Firefox on Linux removed. It will ask for an email code next time.')
    await expect(trusted.getByText('Firefox on Linux', { exact: true })).toHaveCount(0)
    expect((await tablet.get('/api/auth/me')).status).toBe(401)
    expect((await new AxeBuilder({ page }).include('section[aria-labelledby="trusted-browsers-heading"]').withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze()).violations).toEqual([])

    const native = new HttpClient(server.url)
    const started = await native.post<DeviceAuthorization>('/client/v1/device/authorize', {
      clientKind: 'cli', clientName: 'Fixture CLI', deviceName: 'Test device', clientVersion: '1.0.0',
    })
    expect(started.status).toBe(201)
    const me = await page.request.get(new URL('/api/auth/me', url).href)
    const { csrfToken } = await me.json() as { csrfToken: string }
    const denied = await page.request.post(new URL('/client/v1/device/approve', url).href, {
      headers: { 'x-csrf-token': csrfToken }, data: { userCode: started.body.userCode },
    })
    expect(denied.status()).toBe(403)
    allowResend()
    await page.goto(started.body.verificationUriComplete)
    await page.getByRole('button', { name: 'Verify Owner email' }).click()
    await expect(page.getByText('Step 1 of 2 · Confirm your Owner email for this approval.')).toBeVisible()
    await page.getByLabel('Email', { exact: true }).fill(ownerAddress)
    await page.getByRole('button', { name: 'Send code' }).click()
    await expect(page.getByLabel('Verification code')).toBeVisible()
    await page.getByLabel('Verification code').fill(smtp.lastCode() ?? '')
    await page.getByRole('button', { name: 'Verify email' }).click()
    await expect(page.getByText('Step 2 of 2 · Approve with your passkey.')).toBeVisible()
    await auditAuth(page, 'device approval step 2')
    await page.getByRole('button', { name: 'Approve with passkey' }).click()
    await expect(page.getByRole('heading', { name: 'Approved' })).toBeVisible()
    const credentials = await native.post<ClientCredentials>('/client/v1/device/token', { deviceCode: started.body.deviceCode })
    expect(credentials.status).toBe(200)
    const refreshed = await native.post<ClientCredentials>('/client/v1/auth/refresh', { refreshToken: credentials.body.refreshToken })
    expect(refreshed.status).toBe(200)

    const originalCookie = (await page.context().cookies()).find((cookie) => cookie.name === 'alice_session')
    if (!originalCookie) throw new Error('Expected an existing Owner session')
    await page.context().clearCookies()
    const dataDir = server.dataDir
    const recoveryPath = path.join(dataDir, 'owner-recovery-token')
    await server.stop()
    const cliEnv = { ...env, ALICE_DATA_DIR: dataDir }
    expect(runCli(['owner-recovery'], cliEnv).status).toBe(0)
    const canceled = fs.readFileSync(recoveryPath, 'utf8').trim()
    expect(runCli(['owner-recovery', '--cancel'], cliEnv).status).toBe(0)
    expect(fs.existsSync(recoveryPath)).toBe(false)
    const opening = runCli(['owner-recovery'], cliEnv)
    expect(opening.status).toBe(0)
    const recoveryToken = fs.readFileSync(recoveryPath, 'utf8').trim()
    expect(opening.stdout.includes(recoveryToken)).toBe(false)
    expect(fs.statSync(recoveryPath).mode & 0o777).toBe(0o600)
    const fresh = new Database(path.join(dataDir, 'alice.db'))
    try { fresh.prepare('UPDATE email_auth_challenges SET issued_at = issued_at - 30001').run() } finally { fresh.close() }
    server = await startApp({ dataDir, env })
    const recoveryUrl = new URL(server.url)
    recoveryUrl.hostname = 'localhost'
    const anon = new HttpClient(server.url)
    const previous = new HttpClient(server.url)
    previous.cookie = originalCookie.name + '=' + originalCookie.value
    expect((await anon.post('/api/auth/recovery/start', { recoveryToken: canceled })).status).toBe(401)
    const recoveryDb = new Database(path.join(dataDir, 'alice.db'))
    try {
      recoveryDb.prepare('UPDATE owner_recovery SET expires_at = 0').run()
      expect((await anon.post('/api/auth/recovery/start', { recoveryToken })).status).toBe(401)
      recoveryDb.prepare('UPDATE owner_recovery SET expires_at = ?').run(Date.now() + 30 * 60_000)
    } finally {
      recoveryDb.close()
    }
    expect((await previous.get('/api/auth/me')).status).toBe(200)
    await webauthn.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId: backup.authenticatorId })
    await addAuthenticator()
    await page.goto(new URL('/owner-recovery', recoveryUrl).href)
    await expect(page.getByText('Step 1 of 2')).toBeVisible()
    await expect(page.locator('.auth-surface')).toContainText('run alice-server owner-recovery to get a one-time recovery token')
    await page.getByRole('button', { name: 'Send code' }).click()
    await expect(page.getByRole('alert')).toHaveText('Enter the recovery token from the server first.')
    await auditAuth(page, 'recovery step 1 error')
    await page.getByLabel('Owner recovery token', { exact: true }).fill(recoveryToken)
    await page.getByRole('button', { name: 'Send code' }).click()
    await expect(page.getByLabel('Verification code')).toBeVisible()
    expect(smtp.messages.at(-1)?.includes(ownerAddress)).toBe(true)
    await page.getByLabel('Verification code').fill(smtp.lastCode() ?? '')
    await page.getByRole('button', { name: 'Verify email' }).click()
    await expect(page.getByText('Step 2 of 2')).toBeVisible()
    await auditAuth(page, 'recovery step 2')
    await page.getByRole('button', { name: 'Replace Owner passkey' }).click()
    await expect(page.getByRole('heading', { name: 'Owner access recovered' })).toBeVisible()
    await expect(page.locator('.auth-surface').getByRole('status')).toContainText('sign in with the new passkey and confirm your email once more')
    await auditAuth(page, 'recovered')
    expect((await previous.get('/api/auth/me')).status).toBe(401)
    expect((await anon.get('/api/auth/me')).status).toBe(401)
    expect((await anon.post('/api/auth/recovery/start', { recoveryToken })).status).toBe(401)
    expect((await anon.post('/client/v1/auth/refresh', { refreshToken: refreshed.body.refreshToken })).status).toBe(401)
    expect(fs.existsSync(recoveryPath)).toBe(false)
  } finally {
    await server.stop()
    await smtp.stop()
  }
})

test('an existing Owner migrates the same account before new members can join', async ({ page }) => {
  const smtp = await startSmtp()
  const legacy = await startApp()
  const owner = await bootstrapOwner(legacy)
  const previous = await owner.get<{ actor: { id: string } }>('/api/auth/me')
  await legacy.stop()
  const server = await startApp({
    dataDir: legacy.dataDir, env: { ...smtp.env, ALICE_HOST: 'localhost', ALICE_REQUIRE_VERIFIED_BOOTSTRAP: 'true' },
  })
  const url = new URL(server.url)
  url.hostname = 'localhost'
  try {
    await page.goto(url.href)
    await expect(page.getByRole('link', { name: 'Request access' })).toHaveCount(0)
    await page.getByRole('button', { name: 'Sign in with username' }).click()
    await page.getByLabel('Username').fill(OWNER.username)
    await page.getByLabel('Password', { exact: true }).fill(OWNER.password)
    await page.getByRole('button', { name: 'Sign in', exact: true }).click()
    await expect(accountButton(page)).toBeVisible()
    await page.goto(new URL('/settings/general', url).href)
    await page.getByRole('link', { name: 'Update sign-in method' }).click()
    const webauthn = await page.context().newCDPSession(page)
    await webauthn.send('WebAuthn.enable')
    await webauthn.send('WebAuthn.addVirtualAuthenticator', {
      options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
    })
    await page.getByLabel('Current password', { exact: true }).fill(OWNER.password)
    await page.getByLabel('Email', { exact: true }).fill('legacy-owner@example.test')
    await page.getByRole('button', { name: 'Send code' }).click()
    await expect(page.getByLabel('Verification code')).toBeVisible()
    await page.getByLabel('Verification code').fill(smtp.lastCode() ?? '')
    await page.getByRole('button', { name: 'Verify email' }).click()
    await page.getByRole('button', { name: 'Create Owner passkey' }).click()
    await expect(page).toHaveURL(/\/settings\/general$/)
    const migrated = await page.request.get(new URL('/api/auth/me', url).href)
    expect(await migrated.json()).toMatchObject({ actor: { id: previous.body.actor.id, isOwner: true, emailVerified: true } })
    const anon = new HttpClient(server.url)
    expect((await anon.post('/api/auth/login', OWNER)).status).toBe(401)
    expect((await anon.get('/api/auth/state')).body).toMatchObject({ admissionOpen: true, legacyPassword: false })
  } finally {
    await server.stop()
    await smtp.stop()
  }
})
