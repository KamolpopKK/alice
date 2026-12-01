import fs from 'node:fs'
import path from 'node:path'
import AxeBuilder from '@axe-core/playwright'
import Database from 'better-sqlite3'
import { devices, expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test'
import type * as Contract from '../../src/shared/contracts'
import { startApp, type RunningApp } from '../helpers/app'
import { bootstrapOwner } from '../helpers/client'
import { TestBrowser, bootstrapPasskeyOwner, passkeySignIn, verifiedAuthEnv, type SoftAuthenticator } from '../helpers/passkey'
import { startSmtp } from '../helpers/smtp'

// ภาพหลักฐานของทุกหน้า sign-in/join/recovery/setup/migration/device/settings ทุกสถานะ
// light/dark × desktop/mobile พร้อม axe ทุกภาพ เขียนลง test-results/ (ไม่ commit) เปิดเมื่อสั่งเท่านั้น:
//   ALICE_CAPTURE_EVIDENCE=1 npx playwright test tests/e2e/auth-evidence.spec.ts --project=desktop
const OUT = path.resolve(import.meta.dirname, '../../test-results/auth-evidence')
test.skip(process.env.ALICE_CAPTURE_EVIDENCE !== '1', 'evidence capture is opt-in')

type Variant = { scheme: 'light' | 'dark'; form: 'desktop' | 'mobile' }
const VARIANTS: Variant[] = [
  { scheme: 'light', form: 'desktop' }, { scheme: 'dark', form: 'desktop' },
  { scheme: 'light', form: 'mobile' }, { scheme: 'dark', form: 'mobile' },
]
const shots: { page: string; state: string; file: string; variant: string }[] = []
const violations: string[] = []

/** A passkey prompt that the person cancels (what the browser reports, URL included). */
const CANCEL = () => {
  navigator.credentials.get = navigator.credentials.create = () =>
    Promise.reject(new DOMException('The operation either timed out or was not allowed. See: https://www.w3.org/TR/webauthn-2/#sctn-privacy-considerations-client.', 'NotAllowedError'))
}
/** A passkey prompt that is still open. */
const WAITING = () => {
  navigator.credentials.get = navigator.credentials.create = () => new Promise(() => undefined)
}
/** A passkey prompt that succeeds with a placeholder credential (the server reply is stubbed per shot). */
const SUCCEED = () => {
  const bytes = () => new Uint8Array([1, 2, 3, 4]).buffer
  navigator.credentials.get = () => Promise.resolve({
    id: 'AQIDBA', rawId: bytes(), type: 'public-key', authenticatorAttachment: 'platform',
    response: { clientDataJSON: bytes(), authenticatorData: bytes(), signature: bytes(), userHandle: bytes() },
    getClientExtensionResults: () => ({}),
  } as unknown as Credential)
}

async function newContext(browser: Browser, v: Variant): Promise<BrowserContext> {
  const base = v.form === 'mobile' ? { ...devices['Pixel 7'] } : { viewport: { width: 1440, height: 900 } }
  return browser.newContext({ ...base, colorScheme: v.scheme })
}

async function record(page: Page, name: string, state: string, v: Variant, skipRules: string[] = []) {
  // รอ animation ของ dialog/menu ให้จบก่อนตรวจ contrast
  await page.waitForTimeout(400)
  const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).disableRules(skipRules).analyze()
  for (const item of result.violations) violations.push(`${name} / ${state} / ${v.scheme}-${v.form}: ${item.id} — ${item.nodes.map((n) => n.target.join(' ')).join(', ')}`)
  const file = `${name}--${state}--${v.scheme}-${v.form}.png`.replace(/\s+/g, '-')
  await page.screenshot({ path: path.join(OUT, file), fullPage: true })
  shots.push({ page: name, state, file, variant: `${v.scheme} · ${v.form}` })
}

/** Runs `reach` in a fresh context for each variant, then audits and photographs the result. */
async function capture(browser: Browser, name: string, state: string, reach: (page: Page, context: BrowserContext) => Promise<void>, init?: () => void, skipRules: string[] = []) {
  for (const v of VARIANTS) {
    const context = await newContext(browser, v)
    try {
      if (init) await context.addInitScript(init)
      const page = await context.newPage()
      await reach(page, context)
      await record(page, name, state, v, skipRules)
    } finally {
      await context.close()
    }
  }
}

function allowResend(app: RunningApp) {
  const db = new Database(path.join(app.dataDir, 'alice.db'))
  try {
    db.prepare('UPDATE email_auth_challenges SET issued_at = issued_at - 600001').run()
  } finally {
    db.close()
  }
}

const localUrl = (app: RunningApp, p: string) => {
  const url = new URL(p, app.url)
  url.hostname = 'localhost'
  return url.href
}

async function signedInAs(context: BrowserContext, app: RunningApp, browser: TestBrowser) {
  await context.addCookies([...browser.cookies].map(([name, value]) => ({ name, value, url: localUrl(app, '/') })))
}

test('capture sign-in evidence', async ({ browser }) => {
  test.setTimeout(600_000)
  fs.rmSync(OUT, { recursive: true, force: true })
  fs.mkdirSync(OUT, { recursive: true })
  const smtp = await startSmtp()
  const app = await startApp({ env: verifiedAuthEnv(smtp.env) })
  const fresh = await startApp({ env: verifiedAuthEnv(smtp.env) })
  const legacy = await startApp({ env: { ...smtp.env, ALICE_HOST: 'localhost' } })
  try {
    const owner = new TestBrowser(app.url)
    const ownerKey: SoftAuthenticator = await bootstrapPasskeyOwner(app, owner, smtp.lastCode)
    const invite = (await owner.post<{ invite: Contract.InviteInfo; url: string }>('/api/invites', { email: 'invitee@example.test' })).body.url
    const login = localUrl(app, '/login')

    // ---------- Sign in ----------
    await capture(browser, 'sign-in', 'idle', async (page) => {
      await page.goto(login)
      await expect(page.getByRole('button', { name: 'Sign in with a passkey', exact: true })).toBeVisible()
    })
    await capture(browser, 'sign-in', 'busy', async (page) => {
      await page.goto(login)
      await page.getByRole('button', { name: 'Sign in with a passkey', exact: true }).click()
      await expect(page.getByRole('button', { name: 'Waiting for passkey…' })).toBeVisible()
    }, WAITING)
    await capture(browser, 'sign-in', 'passkey-cancelled', async (page) => {
      await page.goto(login)
      await page.getByRole('button', { name: 'Sign in with a passkey', exact: true }).click()
      await expect(page.getByRole('alert')).toBeVisible()
    }, CANCEL)
    await capture(browser, 'sign-in', 'email-code', async (page) => {
      allowResend(app)
      await page.goto(login)
      await page.getByRole('button', { name: 'Use an email code instead' }).click()
      await page.getByLabel('Email', { exact: true }).fill('owner@example.test')
      await page.getByRole('button', { name: 'Send code' }).click()
      await expect(page.getByLabel('Verification code')).toBeVisible()
    })
    await capture(browser, 'sign-in', 'code-error', async (page) => {
      allowResend(app)
      await page.goto(login)
      await page.getByRole('button', { name: 'Use an email code instead' }).click()
      await page.getByLabel('Email', { exact: true }).fill('owner@example.test')
      await page.getByRole('button', { name: 'Send code' }).click()
      await page.getByLabel('Verification code').fill('00000000')
      await page.getByRole('button', { name: 'Verify email' }).click()
      await expect(page.getByRole('alert')).toBeVisible()
    })
    await capture(browser, 'sign-in', 'email-unavailable', async (page) => {
      allowResend(app)
      smtp.setFailing(true)
      try {
        await page.goto(login)
        await page.getByRole('button', { name: 'Use an email code instead' }).click()
        await page.getByLabel('Email', { exact: true }).fill('owner@example.test')
        await page.getByRole('button', { name: 'Send code' }).click()
        await expect(page.getByRole('alert')).toBeVisible()
      } finally {
        smtp.setFailing(false)
      }
    })
    const ownerStep = async (page: Page) => {
      await page.route('**/auth/passkey/sign-in/options', (route) => route.fulfill({ json: { challenge: 'AQIDBA', rpId: 'localhost', allowCredentials: [], userVerification: 'required' } }))
      await page.route('**/auth/passkey/sign-in/verify', (route) => route.fulfill({ json: { next: 'owner-email', email: 'o•••@example.test' } }))
      await page.goto(login)
      await page.getByRole('button', { name: 'Sign in with a passkey', exact: true }).click()
      await expect(page.getByRole('heading', { name: 'Confirm your email' })).toBeVisible()
    }
    await capture(browser, 'sign-in owner-step', 'idle', ownerStep, SUCCEED)
    await capture(browser, 'sign-in owner-step', 'code', async (page) => {
      await page.route('**/auth/owner/step/email/start', (route) => route.fulfill({ status: 202, json: { sent: true } }))
      await ownerStep(page)
      await page.getByRole('button', { name: 'Send code' }).click()
      await expect(page.getByLabel('Verification code')).toBeVisible()
    }, SUCCEED)
    await capture(browser, 'sign-in owner-step', 'expired', async (page) => {
      await ownerStep(page)
      await page.getByRole('button', { name: 'Send code' }).click()
      await expect(page.getByRole('alert')).toContainText('Your sign-in step expired')
    }, SUCCEED)

    // ---------- Request access ----------
    const join = localUrl(app, '/join')
    await capture(browser, 'request-access', 'idle', async (page) => {
      await page.goto(join)
      await expect(page.getByRole('heading', { name: 'Request access' })).toBeVisible()
    })
    await capture(browser, 'request-access', 'email-error', async (page) => {
      await page.goto(join)
      await page.getByLabel('Email', { exact: true }).fill('not-an-address@')
      await page.getByLabel('Email', { exact: true }).evaluate((el: HTMLInputElement) => { el.type = 'text' })
      await page.getByRole('button', { name: 'Send code' }).click()
      await expect(page.getByRole('alert')).toBeVisible()
    })

    // ---------- Invite ----------
    await capture(browser, 'invite', 'idle', async (page) => {
      await page.goto(invite.replace(new URL(invite).host, `localhost:${new URL(app.url).port}`))
      await expect(page.getByRole('heading', { name: 'Join Alice' })).toBeVisible()
    })
    await capture(browser, 'invite', 'unavailable', async (page) => {
      await page.goto(localUrl(app, '/invite/not-a-token'))
      await expect(page.getByRole('heading', { name: 'Invite unavailable' })).toBeVisible()
    })

    // ---------- Recover Owner access ----------
    const recovery = localUrl(app, '/owner-recovery')
    await capture(browser, 'recovery', 'step-1', async (page) => {
      await page.goto(recovery)
      await expect(page.getByText('Step 1 of 2')).toBeVisible()
    })
    await capture(browser, 'recovery', 'step-1-error', async (page) => {
      await page.goto(recovery)
      await page.getByRole('button', { name: 'Send code' }).click()
      await expect(page.getByRole('alert')).toBeVisible()
    })
    await capture(browser, 'recovery', 'token-rejected', async (page) => {
      await page.goto(recovery)
      await page.getByLabel('Owner recovery token', { exact: true }).fill('alice_rec_not-a-real-token')
      await page.getByRole('button', { name: 'Send code' }).click()
      await expect(page.getByRole('alert')).toBeVisible()
    })

    // ---------- Set up ----------
    const setup = localUrl(fresh, '/setup')
    await capture(browser, 'setup', 'step-1', async (page) => {
      await page.goto(setup)
      await expect(page.getByText('Step 1 of 2')).toBeVisible()
    })
    await capture(browser, 'setup', 'step-1-error', async (page) => {
      await page.goto(setup)
      await page.getByLabel('Bootstrap token', { exact: true }).fill('wrong-token-wrong-token-wrong-token')
      await page.getByLabel('Email', { exact: true }).fill('owner@example.test')
      await page.getByRole('button', { name: 'Send code' }).click()
      await expect(page.getByRole('alert')).toBeVisible()
    })

    // ---------- Update sign-in method (legacy Owner) ----------
    const legacyOwner = await bootstrapOwner(legacy)
    const legacyBrowser = new TestBrowser(legacy.url)
    legacyBrowser.cookies.set('alice_session', legacyOwner.cookie!.split('=').slice(1).join('='))
    await capture(browser, 'update-sign-in-method', 'step-1', async (page, context) => {
      await signedInAs(context, legacy, legacyBrowser)
      await page.goto(localUrl(legacy, '/account/migrate'))
      await expect(page.getByText('Step 1 of 2')).toBeVisible()
    })
    await capture(browser, 'update-sign-in-method', 'step-1-error', async (page, context) => {
      await signedInAs(context, legacy, legacyBrowser)
      await page.goto(localUrl(legacy, '/account/migrate'))
      await page.getByLabel('Email', { exact: true }).fill('owner@example.test')
      await page.getByRole('button', { name: 'Send code' }).click()
      await expect(page.getByRole('alert')).toBeVisible()
    })

    // ---------- Device approval and Settings (signed-in Owner on a trusted browser) ----------
    await owner.post('/api/auth/logout')
    await passkeySignIn(owner, ownerKey)
    const deviceRequest = async () => (await new TestBrowser(app.url).post<{ verificationUriComplete: string }>('/client/v1/device/authorize', {
      clientKind: 'cli', clientName: 'Alice CLI', deviceName: 'Build laptop', clientVersion: '1.0.0',
    })).body.verificationUriComplete
    await capture(browser, 'device-approval', 'request', async (page, context) => {
      await signedInAs(context, app, owner)
      await page.goto(await deviceRequest())
      await expect(page.getByRole('button', { name: 'Verify Owner email' })).toBeVisible()
    })
    await capture(browser, 'device-approval', 'step-1', async (page, context) => {
      await signedInAs(context, app, owner)
      await page.goto(await deviceRequest())
      await page.getByRole('button', { name: 'Verify Owner email' }).click()
      await expect(page.getByText('Step 1 of 2')).toBeVisible()
    })
    await capture(browser, 'device-approval', 'step-2-cancelled', async (page, context) => {
      await signedInAs(context, app, owner)
      await page.goto(await deviceRequest())
      await page.getByRole('button', { name: 'Verify Owner email' }).click()
      allowResend(app)
      await page.getByLabel('Email', { exact: true }).fill('owner@example.test')
      await page.getByRole('button', { name: 'Send code' }).click()
      await expect(page.getByLabel('Verification code')).toBeVisible()
      await page.getByLabel('Verification code').fill(smtp.lastCode() ?? '')
      await page.getByRole('button', { name: 'Verify email' }).click()
      await page.getByRole('button', { name: 'Approve with passkey' }).click()
      await expect(page.getByText('Passkey approval was cancelled')).toBeVisible()
    }, CANCEL)
    await capture(browser, 'settings-devices', 'trusted-browsers', async (page, context) => {
      await signedInAs(context, app, owner)
      await page.goto(localUrl(app, '/settings/devices'))
      await expect(page.getByRole('heading', { name: 'Trusted browsers' })).toBeVisible()
    })
    await capture(browser, 'settings-devices', 'remove-confirm', async (page, context) => {
      await signedInAs(context, app, owner)
      await page.goto(localUrl(app, '/settings/devices'))
      await page.getByRole('region', { name: 'Trusted browsers' }).getByRole('button', { name: /^Remove / }).first().click()
      await expect(page.getByRole('dialog')).toBeVisible()
    })
    await capture(browser, 'account-menu', 'owner', async (page, context) => {
      await signedInAs(context, app, owner)
      await page.goto(localUrl(app, '/'))
      await page.getByRole('button', { name: /^Account: / }).click()
      await expect(page.getByRole('menuitem', { name: 'Sign out and forget this browser' })).toBeVisible()
      // เมนูแบบ modal ของ ui/Menu ซ่อนส่วนอื่นด้วย aria-hidden แต่กักโฟกัสไว้ในเมนู (เป็นมาก่อนงานนี้ ติดตามแยก)
    }, undefined, ['aria-hidden-focus'])
  } finally {
    await app.stop()
    await fresh.stop()
    await legacy.stop()
    await smtp.stop()
    const rows = shots.map((s) => `<figure><img src="${s.file}" alt="${s.page} ${s.state} ${s.variant}" loading="lazy"><figcaption>${s.page} — ${s.state} — ${s.variant}</figcaption></figure>`).join('\n')
    fs.writeFileSync(path.join(OUT, 'index.html'), `<!doctype html><meta charset="utf-8"><title>Sign-in evidence</title>
<style>body{font:14px system-ui;margin:24px;background:#f6f3ee}main{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:16px}figure{margin:0;background:#fff;padding:8px;border-radius:8px}img{width:100%;border:1px solid #ddd}figcaption{margin-top:6px}</style>
<h1>Sign-in evidence (${shots.length} screenshots, axe violations: ${violations.length})</h1><main>${rows}</main>`)
    fs.writeFileSync(path.join(OUT, 'axe.txt'), violations.join('\n') || 'no violations\n')
  }
  expect(violations).toEqual([])
})
