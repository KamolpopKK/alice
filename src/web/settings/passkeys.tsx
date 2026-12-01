import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { client } from '../api'
import type { TrustedBrowserInfo } from '../../shared/contracts'
import { useAuth } from '../auth'
import { ErrorMessage, formatDate } from '../components/ui'
import { Button, ConfirmDialog, FieldMessage, SectionHeader, TextField } from '../ui'
import { authErrorMessage, PasskeysUnsupportedError } from '../auth-ui/authErrors'

export function Passkeys() {
  const [name, setName] = useState('')
  const qc = useQueryClient()
  const entries = useQuery({ queryKey: ['passkeys'], queryFn: client.auth.passkeys })
  const refresh = () => qc.invalidateQueries({ queryKey: ['passkeys'] })
  const add = useMutation({
    mutationFn: async () => {
      const { browserSupportsWebAuthn, startRegistration } = await import('@simplewebauthn/browser')
      if (!browserSupportsWebAuthn()) throw new PasskeysUnsupportedError()
      const optionsJSON = await client.auth.passkeyRegistrationOptions()
      return client.auth.registerPasskey(name, await startRegistration({ optionsJSON }))
    },
    onSuccess: async () => { setName(''); await refresh() },
  })
  const revoke = useMutation({ mutationFn: client.auth.revokePasskey, onSuccess: refresh })
  return (
    <section className="resource-panel" aria-labelledby="passkeys-heading">
      <SectionHeader title={<span id="passkeys-heading">Passkeys</span>} level={3} />
      <form className="settings-inline-form" onSubmit={(event) => { event.preventDefault(); add.mutate() }}>
        <TextField label="Passkey name" value={name} onChange={(event) => setName(event.target.value)} maxLength={80} required />
        <Button type="submit" variant="primary" loading={add.isPending}>Add passkey</Button>
      </form>
      <ErrorMessage error={entries.error} />
      {add.error != null && <FieldMessage tone="error">{authErrorMessage(add.error, 'passkey-create')}</FieldMessage>}
      {revoke.error != null && <FieldMessage tone="error">{authErrorMessage(revoke.error)}</FieldMessage>}
      {add.isSuccess && <p role="status">Passkey added.</p>}
      {revoke.isSuccess && <p role="status">Passkey removed.</p>}
      <ul>
        {entries.data?.items.map((entry) => (
          <li key={entry.id}>
            {entry.name}{' '}
            <Button size="sm" variant="ghost" disabled={revoke.isPending} aria-label={`Remove ${entry.name}`} onClick={() => revoke.mutate(entry.id)}>Remove</Button>
          </li>
        ))}
      </ul>
    </section>
  )
}

/** Owner only: browsers that sign in with a passkey alone, each removable after a confirmation. */
export function TrustedBrowsers() {
  const qc = useQueryClient()
  const { refresh } = useAuth()
  const [pending, setPending] = useState<TrustedBrowserInfo | null>(null)
  const [removed, setRemoved] = useState<string | null>(null)
  const entries = useQuery({ queryKey: ['trusted-browsers'], queryFn: client.auth.trustedBrowsers })
  const remove = useMutation({
    mutationFn: (entry: TrustedBrowserInfo) => client.auth.removeTrustedBrowser(entry.id),
    onSuccess: async (_value, entry) => {
      setPending(null)
      setRemoved(entry.label)
      // ลบ browser ที่ใช้อยู่ = ออกจากระบบ
      if (entry.current) await refresh()
      else await qc.invalidateQueries({ queryKey: ['trusted-browsers'] })
    },
  })
  const items = entries.data?.items ?? []
  return (
    <section className="resource-panel" aria-labelledby="trusted-browsers-heading">
      <SectionHeader title={<span id="trusted-browsers-heading">Trusted browsers</span>} level={3} />
      <p className="muted">These browsers sign you in with a passkey alone. Any other browser asks for an email code as well.</p>
      <ErrorMessage error={entries.error} />
      <p role="status">{removed ? `${removed} removed. It will ask for an email code next time.` : ''}</p>
      {entries.isSuccess && items.length === 0 && <p>No trusted browsers.</p>}
      <ul>
        {items.map((entry) => (
          <li key={entry.id}>
            <strong>{entry.label}</strong>{entry.current && <> · This browser</>}
            <span className="muted"> · Trusted {formatDate(entry.createdAt)} · Last used {formatDate(entry.lastUsedAt)}</span>{' '}
            <Button size="sm" variant="ghost" aria-label={`Remove ${entry.label}${entry.current ? ' (this browser)' : ''}`} onClick={() => { remove.reset(); setPending(entry) }}>Remove</Button>
          </li>
        ))}
      </ul>
      <ConfirmDialog
        open={pending !== null}
        onOpenChange={(open) => { if (!open) setPending(null) }}
        title={`Remove ${pending?.label ?? 'this browser'}?`}
        confirmLabel={pending?.current ? 'Remove and sign out' : 'Remove browser'}
        destructive
        busy={remove.isPending}
        error={remove.error ? <ErrorMessage error={remove.error} /> : undefined}
        onConfirm={() => { if (pending) remove.mutate(pending) }}
      >
        {pending?.current
          ? 'You will be signed out here, and the next sign-in on this browser will ask for an email code as well as your passkey.'
          : 'Anyone signed in on that browser is signed out now, and it will ask for an email code as well as a passkey next time.'}
      </ConfirmDialog>
    </section>
  )
}
