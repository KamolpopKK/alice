import path from 'node:path'
import AxeBuilder from '@axe-core/playwright'
import Database from 'better-sqlite3'
import { expect, test, type Browser, type Page } from '@playwright/test'
import type * as Contract from '../../src/shared/contracts'
import { startApp, type RunningApp } from '../helpers/app'
import { TestBrowser, bootstrapPasskeyOwner, verifiedAuthEnv } from '../helpers/passkey'
import { startSmtp } from '../helpers/smtp'

/** Sign-in errors sit next to their cause, in plain words, and every page holds up from 320 px. */
let smtp: Awaited<ReturnType<typeof startSmtp>>
let app: RunningApp
let base: URL
let joinUrl: string
let inviteUrl: string
let fresh: RunningApp
let setupUrl: string

test.beforeAll(async () => {
  smtp = await startSmtp()
  app = await startApp({ env: verifiedAuthEnv(smtp.env) })
  const owner = new TestBrowser(app.url)
  await bootstrapPasskeyOwner(app, owner, smtp.lastCode)
  base = new URL(app.url)
  base.hostname = 'localhost'
  joinUrl = new URL('/join', base).href
  const invite = await owner.post<{ invite: Contract.InviteInfo; url: string }>('/api/invites', { email: 'invitee@example.test' })
  inviteUrl = invite.body.url
  fresh = await startApp({ env: verifiedAuthEnv(smtp.env) })
  const freshBase = new URL(fresh.url)
  freshBase.hostname = 'localhost'
  setupUrl = new URL('/setup', freshBase).href
})
test.afterAll(async () => {
  await app?.stop()
  await fresh?.stop()
  await smtp?.stop()
})

async function audit(page: Page, label: string) {
  const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze()
  expect(result.violations.map((v) => `${label}: ${v.id} — ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([])
}

/** No visible text, control or link inside the card overlaps another, and nothing scrolls sideways. */
async function expectTidyLayout(page: Page, label: string) {
  const problems = await page.evaluate(() => {
    const found: string[] = []
    if (document.documentElement.scrollWidth > window.innerWidth + 1) found.push('horizontal scroll')
    const items = [...document.querySelectorAll('.auth-surface :is(h1, p, label, input, button, a)')]
      .filter((el) => !el.closest('button, a, label') || el.matches('button, a, label'))
      .filter((el) => !(el.parentElement?.closest('button, a') && el.matches('p')))
      .map((el) => ({ el, box: el.getBoundingClientRect() }))
      .filter(({ box }) => box.width > 0 && box.height > 0)
    for (let i = 0; i < items.length; i++) {
      for (let j = i + 1; j < items.length; j++) {
        const a = items[i]
        const b = items[j]
        if (a.el.contains(b.el) || b.el.contains(a.el)) continue
        // ปุ่มแสดง/ซ่อนรหัสถูกออกแบบให้อยู่ในช่องของตัวเอง
        if (a.el.closest('.secret-field') && a.el.closest('.secret-field') === b.el.closest('.secret-field')) continue
        const overlapX = Math.min(a.box.right, b.box.right) - Math.max(a.box.left, b.box.left)
        const overlapY = Math.min(a.box.bottom, b.box.bottom) - Math.max(a.box.top, b.box.top)
        if (overlapX > 1 && overlapY > 1) found.push(`${a.el.textContent?.trim().slice(0, 30) || a.el.tagName} × ${b.el.textContent?.trim().slice(0, 30) || b.el.tagName}`)
      }
    }
    return found
  })
  expect(problems, label).toEqual([])
}

async function openPage(browser: Browser, scheme: 'light' | 'dark', width: number) {
  const context = await browser.newContext({ colorScheme: scheme, viewport: { width, height: 900 } })
  return { context, page: await context.newPage() }
}

test('a cancelled passkey is explained under the passkey button without browser text', async ({ page }) => {
  // browser ปฏิเสธ passkey แบบเดียวกับที่ผู้ใช้กดยกเลิก (ข้อความดิบมี URL ของ W3C)
  await page.addInitScript(() => {
    navigator.credentials.get = () => Promise.reject(new DOMException('The operation either timed out or was not allowed. See: https://www.w3.org/TR/webauthn-2/#sctn-privacy-considerations-client.', 'NotAllowedError'))
  })
  await page.goto(new URL('/login', base).href)
  const passkey = page.getByRole('button', { name: 'Sign in with a passkey', exact: true })
  await passkey.click()
  const message = page.getByRole('alert')
  await expect(message).toHaveText('Passkey sign-in was cancelled. Try again or use an email code.')
  await expect(page.locator('.auth-surface')).not.toContainText('http')
  // อยู่ใต้ปุ่ม passkey ทันที ก่อนทางเลือกอื่น
  const [buttonBox, messageBox] = [await passkey.boundingBox(), await message.boundingBox()]
  expect(messageBox!.y).toBeGreaterThan(buttonBox!.y)
  expect(messageBox!.y - (buttonBox!.y + buttonBox!.height)).toBeLessThan(40)
  await expect(passkey).toBeEnabled()
  await audit(page, 'login passkey error')
})

test('email and code errors sit under their fields and are tied to them', async ({ page }) => {
  await page.goto(new URL('/login', base).href)
  await page.getByRole('button', { name: 'Use an email code instead' }).click()
  const email = page.getByLabel('Email', { exact: true })

  smtp.setFailing(true)
  try {
    await email.fill('person@example.test')
    await page.getByRole('button', { name: 'Send code' }).click()
    const sendError = page.getByRole('alert')
    await expect(sendError).toHaveText('Alice could not send the email right now. Try again in a few minutes, or contact the server administrator.')
    await expect(email).toHaveAttribute('aria-invalid', 'true')
    await expect(email).toHaveAccessibleDescription(/could not send the email/)
    expect((await sendError.boundingBox())!.y).toBeGreaterThan((await email.boundingBox())!.y)
    await audit(page, 'email error')
  } finally {
    smtp.setFailing(false)
  }

  // ครั้งที่ล้มเหลวก็นับเป็นการขอรหัส: ข้ามช่วงรอ 30 วินาที
  const db = new Database(path.join(app.dataDir, 'alice.db'))
  try {
    db.prepare('UPDATE email_auth_challenges SET issued_at = issued_at - 30001').run()
  } finally {
    db.close()
  }
  await page.getByRole('button', { name: 'Send code' }).click()
  const code = page.getByLabel('Verification code')
  await expect(code).toBeVisible()
  await code.fill('00000000')
  await page.getByRole('button', { name: 'Verify email' }).click()
  await expect(page.getByRole('alert')).toHaveText('The code is invalid or expired. Check the code or request a new one.')
  await expect(code).toHaveAttribute('aria-invalid', 'true')
  await expect(code).toHaveAccessibleDescription(/invalid or expired/)
  await expect(page.getByRole('status').filter({ hasText: 'Check your email' })).toBeVisible()
  await audit(page, 'code error')
})

for (const scheme of ['light', 'dark'] as const) {
  test(`sign-in, join, invite, recovery and setup pages hold their layout from 320 px (${scheme})`, async ({ browser }) => {
    test.setTimeout(90_000)
    for (const width of [320, 768, 1280]) {
      const { context, page } = await openPage(browser, scheme, width)
      try {
        await page.goto(new URL('/login', base).href)
        await expect(page.getByRole('button', { name: 'Sign in with a passkey', exact: true })).toBeVisible()
        await expectTidyLayout(page, `login ${scheme} ${width}`)
        await page.getByRole('button', { name: 'Use an email code instead' }).click()
        await expectTidyLayout(page, `login email ${scheme} ${width}`)
        await page.goto(joinUrl)
        await expect(page.getByRole('heading', { name: 'Request access' })).toBeVisible()
        await expectTidyLayout(page, `join ${scheme} ${width}`)
        await page.goto(inviteUrl)
        await expect(page.getByRole('heading', { name: 'Join Alice' })).toBeVisible()
        await expectTidyLayout(page, `invite ${scheme} ${width}`)
        await page.goto(new URL('/owner-recovery', base).href)
        await expect(page.getByText('Step 1 of 2')).toBeVisible()
        await expectTidyLayout(page, `recovery ${scheme} ${width}`)
        await page.goto(setupUrl)
        await expect(page.getByRole('heading', { name: 'Set up Alice' })).toBeVisible()
        await expectTidyLayout(page, `setup ${scheme} ${width}`)
        if (width === 320) {
          await audit(page, `setup ${scheme}`)
          await page.goto(new URL('/owner-recovery', base).href)
          await audit(page, `recovery ${scheme}`)
          await audit(page, `invite ${scheme}`)
          await page.goto(joinUrl)
          await audit(page, `join ${scheme}`)
          await page.goto(new URL('/login', base).href)
          await audit(page, `login ${scheme}`)
        }
      } finally {
        await context.close()
      }
    }
  })
}
