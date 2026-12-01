import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { client } from '../api'
import { ErrorMessage } from '../components/ui'
import { Button, SectionHeader, TextField } from '../ui'

export function Passkeys() {
  const [name, setName] = useState('')
  const qc = useQueryClient()
  const entries = useQuery({ queryKey: ['passkeys'], queryFn: client.auth.passkeys })
  const refresh = () => qc.invalidateQueries({ queryKey: ['passkeys'] })
  const add = useMutation({
    mutationFn: async () => {
      const { browserSupportsWebAuthn, startRegistration } = await import('@simplewebauthn/browser')
      if (!browserSupportsWebAuthn()) throw new Error('This browser does not support passkeys.')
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
      <ErrorMessage error={entries.error ?? add.error ?? revoke.error} />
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
