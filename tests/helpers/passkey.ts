import { createHash, createSign, generateKeyPairSync, randomBytes, type KeyObject } from 'node:crypto'
import { isoBase64URL, isoCBOR } from '@simplewebauthn/server/helpers'
import type { RunningApp } from './app'

/** A browser for system tests: one cookie jar per instance, same-origin headers, CSRF token. */
export class TestBrowser {
  readonly cookies = new Map<string, string>()
  csrfToken: string | null = null
  userAgent = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'

  constructor(readonly baseUrl: string) {}

  async request<T = unknown>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T; setCookies: string[] }> {
    const headers: Record<string, string> = { origin: new URL(this.baseUrl).origin, 'user-agent': this.userAgent }
    if (body !== undefined) headers['content-type'] = 'application/json'
    if (this.cookies.size) headers.cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ')
    if (this.csrfToken && method !== 'GET') headers['x-csrf-token'] = this.csrfToken
    const res = await fetch(this.baseUrl + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    const setCookies = res.headers.getSetCookie()
    for (const c of setCookies) {
      const [pair, ...attrs] = c.split(';')
      const eq = pair.indexOf('=')
      const name = pair.slice(0, eq).trim()
      const value = pair.slice(eq + 1).trim()
      const expired = !value || attrs.some((a) => /^\s*max-age=0\s*$/i.test(a) || /^\s*expires=Thu, 01 Jan 1970/i.test(a))
      if (expired) this.cookies.delete(name)
      else this.cookies.set(name, value)
    }
    const text = await res.text()
    let parsed: unknown = text
    try {
      parsed = text ? JSON.parse(text) : null
    } catch {
      /* not json */
    }
    const csrf = (parsed as { csrfToken?: unknown } | null)?.csrfToken
    if (typeof csrf === 'string') this.csrfToken = csrf
    return { status: res.status, body: parsed as T, setCookies }
  }

  get<T = unknown>(path: string) {
    return this.request<T>('GET', path)
  }
  post<T = unknown>(path: string, body: unknown = {}) {
    return this.request<T>('POST', path, body)
  }
  delete<T = unknown>(path: string, body?: unknown) {
    return this.request<T>('DELETE', path, body)
  }
}

interface CreationOptions { challenge: string; rp: { id?: string }; user: { id: string } }
interface RequestOptions { challenge: string; rpId?: string }

/**
 * Software WebAuthn authenticator (P-256, "none" attestation, user verification on). It produces
 * the same JSON a browser hands to @simplewebauthn/browser callers, so server checks run unchanged.
 */
export class SoftAuthenticator {
  private readonly keys: { privateKey: KeyObject; publicKey: KeyObject } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  readonly credentialId = randomBytes(16)
  private counter = 0
  private userHandle: string | null = null

  constructor(readonly origin: string) {}

  get id(): string {
    return isoBase64URL.fromBuffer(this.credentialId)
  }

  private rpIdHash(rpId: string): Buffer {
    return createHash('sha256').update(rpId).digest()
  }

  private clientData(type: string, challenge: string): Buffer {
    return Buffer.from(JSON.stringify({ type, challenge, origin: this.origin, crossOrigin: false }))
  }

  register(options: CreationOptions) {
    const rpId = options.rp.id ?? new URL(this.origin).hostname
    this.userHandle = options.user.id
    const jwk = this.keys.publicKey.export({ format: 'jwk' })
    const cose = isoCBOR.encode(new Map<number, number | Uint8Array>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, Buffer.from(jwk.x!, 'base64url')],
      [-3, Buffer.from(jwk.y!, 'base64url')],
    ]))
    const idLength = Buffer.alloc(2)
    idLength.writeUInt16BE(this.credentialId.length)
    const authData = Buffer.concat([this.rpIdHash(rpId), Buffer.from([0x45]), Buffer.alloc(4), Buffer.alloc(16), idLength, this.credentialId, Buffer.from(cose)])
    const attestationObject = isoCBOR.encode(new Map<string, string | Map<string, never> | Uint8Array>([['fmt', 'none'], ['attStmt', new Map<string, never>()], ['authData', new Uint8Array(authData)]]))
    return {
      id: this.id,
      rawId: this.id,
      type: 'public-key' as const,
      response: {
        clientDataJSON: isoBase64URL.fromBuffer(new Uint8Array(this.clientData('webauthn.create', options.challenge))),
        attestationObject: isoBase64URL.fromBuffer(attestationObject),
        transports: ['internal'],
      },
      clientExtensionResults: {},
      authenticatorAttachment: 'platform' as const,
    }
  }

  assert(options: RequestOptions) {
    const rpId = options.rpId ?? new URL(this.origin).hostname
    this.counter += 1
    const counter = Buffer.alloc(4)
    counter.writeUInt32BE(this.counter)
    const authData = Buffer.concat([this.rpIdHash(rpId), Buffer.from([0x05]), counter])
    const clientDataJSON = this.clientData('webauthn.get', options.challenge)
    const signer = createSign('SHA256')
    signer.update(Buffer.concat([authData, createHash('sha256').update(clientDataJSON).digest()]))
    return {
      id: this.id,
      rawId: this.id,
      type: 'public-key' as const,
      response: {
        clientDataJSON: isoBase64URL.fromBuffer(new Uint8Array(clientDataJSON)),
        authenticatorData: isoBase64URL.fromBuffer(authData),
        signature: isoBase64URL.fromBuffer(signer.sign(this.keys.privateKey)),
        ...(this.userHandle ? { userHandle: this.userHandle } : {}),
      },
      clientExtensionResults: {},
      authenticatorAttachment: 'platform' as const,
    }
  }
}

/** Env for a server whose Owner signs in with email + passkey (passkeys need the localhost name). */
export function verifiedAuthEnv(smtpEnv: Record<string, string>): Record<string, string> {
  return { ...smtpEnv, ALICE_HOST: 'localhost', ALICE_REQUIRE_VERIFIED_BOOTSTRAP: 'true' }
}

/** Sets up the Owner with a verified email and a passkey in `browser`; returns the authenticator. */
export async function bootstrapPasskeyOwner(app: RunningApp, browser: TestBrowser, lastCode: () => string | undefined, email = 'owner@example.test') {
  const bootstrapToken = app.env.ALICE_BOOTSTRAP_TOKEN
  const started = await browser.post('/api/auth/email/start', { email, purpose: 'bootstrap', bootstrapToken })
  if (started.status !== 202) throw new Error(`email start failed: ${JSON.stringify(started.body)}`)
  const verified = await browser.post('/api/auth/email/verify', { code: lastCode() })
  if (verified.status !== 200) throw new Error(`email verify failed: ${JSON.stringify(verified.body)}`)
  const options = await browser.post<CreationOptions>('/api/auth/bootstrap/passkey/options', { bootstrapToken })
  if (options.status !== 200) throw new Error(`passkey options failed: ${JSON.stringify(options.body)}`)
  // WebAuthn ตรวจ origin กับ public URL ของ server (localhost) ไม่ใช่ address ที่ test ต่อจริง ([::1])
  const info = (await browser.get<{ publicUrl: string }>('/client/v1/info')).body
  const authenticator = new SoftAuthenticator(new URL(info.publicUrl).origin)
  const finished = await browser.post('/api/auth/bootstrap/passkey/verify', { bootstrapToken, displayName: 'Olivia Owner', credential: authenticator.register(options.body) })
  if (finished.status !== 201) throw new Error(`passkey bootstrap failed: ${JSON.stringify(finished.body)}`)
  return authenticator
}

/** Runs passkey sign-in in `browser` with `authenticator`. */
export async function passkeySignIn(browser: TestBrowser, authenticator: SoftAuthenticator) {
  const options = await browser.post<RequestOptions>('/api/auth/passkey/sign-in/options')
  if (options.status !== 200) throw new Error(`sign-in options failed: ${JSON.stringify(options.body)}`)
  return browser.post<Record<string, unknown>>('/api/auth/passkey/sign-in/verify', { credential: authenticator.assert(options.body) })
}
