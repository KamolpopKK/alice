import { AliceClientError } from '../../client/errors'

/** Where an error happened: decides the wording and which control it sits under. */
export type AuthErrorContext = 'passkey' | 'passkey-create' | 'email' | 'code' | 'form'

/** Thrown when the browser has no WebAuthn support; mapped to plain guidance like any other error. */
export class PasskeysUnsupportedError extends Error {
  constructor() {
    super('passkeys unsupported')
    this.name = 'PasskeysUnsupportedError'
  }
}

// ข้อความของ server ถูกเขียนให้คนอ่านแล้ว จึงใช้ได้ตรง ๆ; ข้อความจาก browser/library ห้ามแสดงเด็ดขาด
const SERVER_WORDED = new Set(['UNAUTHENTICATED', 'FORBIDDEN', 'CONFLICT', 'INVALID_STATE', 'NOT_FOUND'])

function passkeyError(name: string, context: AuthErrorContext): string | null {
  const creating = context === 'passkey-create'
  switch (name) {
    case 'NotAllowedError':
    case 'AbortError':
      return creating
        ? 'Passkey setup was cancelled. Try again when you are ready.'
        : 'Passkey sign-in was cancelled. Try again or use an email code.'
    case 'InvalidStateError':
      return creating
        ? 'This device already has a passkey for this account. Use it to sign in, or choose another device.'
        : 'This passkey cannot be used here. Try another passkey or use an email code.'
    case 'SecurityError':
      return 'Passkeys only work at this server’s secure address. Open Alice from its HTTPS link and try again.'
    case 'PasskeysUnsupportedError':
    case 'NotSupportedError':
      return creating
        ? 'This browser cannot create passkeys. Try a current version of Chrome, Edge, Firefox or Safari.'
        : 'This browser cannot use passkeys. Use an email code instead.'
    default:
      return null
  }
}

/** English guidance for any sign-in failure; never the raw browser or library text. */
export function authErrorMessage(error: unknown, context: AuthErrorContext = 'form'): string {
  if (error instanceof AliceClientError) {
    switch (error.code) {
      case 'VALIDATION_ERROR':
        if (context === 'email') return 'Enter a valid email address, like name@example.com.'
        if (context === 'code') return 'Enter the 8-digit code from the email.'
        return 'Check the highlighted details and try again.'
      case 'RATE_LIMITED':
        return context === 'code' || context === 'email'
          ? 'Too many attempts. Wait a minute before requesting another code.'
          : 'Too many attempts. Wait a minute, then try again.'
      case 'EMAIL_AUTH_UNAVAILABLE':
        return 'Alice could not send the email right now. Try again in a few minutes, or contact the server administrator.'
      case 'NETWORK_ERROR':
        return 'Alice cannot reach the server. Check your connection and try again.'
      default:
        if (SERVER_WORDED.has(error.code)) return error.message
        return 'Something went wrong on the server. Try again.'
    }
  }
  if (error instanceof Error || (typeof DOMException !== 'undefined' && error instanceof DOMException)) {
    const name = (error as Error).name
    const mapped = passkeyError(name, context)
    if (mapped) return mapped
    if (name === 'TypeError') return 'Alice cannot reach the server. Check your connection and try again.'
  }
  if (context === 'passkey' || context === 'passkey-create') return passkeyError('NotAllowedError', context)!
  return 'Something went wrong. Try again.'
}
