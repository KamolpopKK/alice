import type { ReactNode } from 'react'
import { authErrorMessage, type AuthErrorContext } from './authErrors'

/**
 * An error under the control that caused it. With `id` the field points at it through
 * `aria-describedby`; either way it is announced (role="alert") as soon as it appears.
 */
export function AuthError({ error, context, id }: { error: unknown; context?: AuthErrorContext; id?: string }) {
  if (!error) return null
  return (
    <p id={id} className="ui-field-message ui-field-message--error auth-error" role="alert">
      <span>{authErrorMessage(error, context)}</span>
    </p>
  )
}

/** Waiting and result messages for screen readers and sighted users alike. */
export function AuthStatus({ children }: { children?: ReactNode }) {
  return <p role="status" aria-live="polite" className="auth-status">{children}</p>
}

/** Secondary choices and links, set apart from the step's one primary action. */
export function AuthAlternatives({ label = 'Other options', children }: { label?: string; children: ReactNode }) {
  return (
    <nav className="auth-alternatives" aria-label={label}>
      {children}
    </nav>
  )
}
