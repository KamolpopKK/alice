import { markWhatsNewSeen } from '../whats-new'
import { useId, useState, type FormEvent } from 'react'
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { client } from '../api'
import { useAuth } from '../auth'
import { PasswordInput, TextInput } from '../components/ui'
import { AuthAlternatives, AuthError, AuthStatus } from '../auth-ui/AuthStep'
import { AuthInputError, PasskeysUnsupportedError } from '../auth-ui/authErrors'
import { AuthShell } from '../brand'
import { safeReturnPath } from '../navigation'
import type { EmailAuthPurpose } from '../../shared/contracts'

// ทั้ง 4 สถานะ (sign in, setup, invite ใช้ได้/ใช้ไม่ได้) ใช้ฉากเดียวกัน — ดู AuthShell
const AuthCard = AuthShell

function useSubmit<T>(fn: () => Promise<T>, onDone: (value: T) => void | Promise<void>) {
  const [error, setError] = useState<unknown>(null)
  const [busy, setBusy] = useState(false)
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      await onDone(await fn())
    } catch (err) {
      setError(err)
    } finally {
      setBusy(false)
    }
  }
  return { submit, error, busy }
}

export function EmailVerificationForm({ purpose, bootstrapToken, sendCode, verifyCode, addressless, onVerified }: {
  purpose: EmailAuthPurpose
  bootstrapToken?: string
  sendCode?: (email: string) => Promise<unknown>
  verifyCode?: (code: string) => Promise<unknown>
  addressless?: boolean
  onVerified: () => void | Promise<void>
}) {
  const [email, setEmail] = useState('')
  const [code, setCode] = useState('')
  const [step, setStep] = useState<'email' | 'code' | 'verified'>('email')
  const send = useSubmit(
    () => sendCode ? sendCode(email) : client.auth.startEmail({ email, purpose, bootstrapToken }),
    () => {
      setCode('')
      setStep('code')
    },
  )
  const verify = useSubmit(
    () => verifyCode ? verifyCode(code) : client.auth.verifyEmail(code),
    async () => {
      setStep('verified')
      await onVerified()
    },
  )
  const fieldErrorId = useId()
  if (step === 'verified') return (
    <div className="stack">
      <AuthStatus>Email verified.</AuthStatus>
      <AuthError error={verify.error} />
      {verify.error != null && <button type="button" onClick={() => setStep('email')}>Start over</button>}
    </div>
  )
  if (step === 'email') {
    return (
      <form onSubmit={send.submit} className="stack">
        {!addressless && <TextInput label="Email" type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} required
          aria-invalid={send.error != null || undefined} aria-describedby={send.error != null ? fieldErrorId : undefined} />}
        {!addressless && <AuthError error={send.error} context="email" id={fieldErrorId} />}
        <button className="primary" type="submit" disabled={send.busy}>{send.busy ? 'Sending…' : 'Send code'}</button>
        {addressless && <AuthError error={send.error} context="email" />}
        <AuthStatus>{send.busy ? 'Sending the code…' : ''}</AuthStatus>
      </form>
    )
  }
  return (
    <div className="stack">
      <AuthStatus>{verify.busy ? 'Checking the code…' : send.busy ? 'Sending a new code…' : 'Check your email for an 8-digit code.'}</AuthStatus>
      <form onSubmit={verify.submit} className="stack">
        <TextInput label="Verification code" inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value)} pattern="[0-9]{8}" maxLength={8} required autoFocus
          aria-invalid={verify.error != null || undefined} aria-describedby={verify.error != null ? fieldErrorId : undefined} />
        <AuthError error={verify.error} context="code" id={fieldErrorId} />
        <button className="primary" type="submit" disabled={verify.busy || send.busy}>{verify.busy ? 'Verifying…' : 'Verify email'}</button>
      </form>
      <form onSubmit={send.submit} className="stack">
        <button type="submit" disabled={send.busy || verify.busy}>{send.busy ? 'Sending…' : 'Send a new code'}</button>
        <AuthError error={send.error} context="email" />
        {!addressless && <button type="button" disabled={send.busy || verify.busy} onClick={() => setStep('email')}>Change email</button>}
      </form>
    </div>
  )
}

export function LoginPage() {
  const { refresh, emailAuth, passkeys, admissionOpen, legacyPassword } = useAuth()
  const navigate = useNavigate()
  const location = useLocation()
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [mode, setMode] = useState<'passkey' | 'email' | 'password' | null>(null)
  const [ownerPasskey, setOwnerPasskey] = useState(false)
  // Owner บน browser ที่ยังไม่ trusted: ผ่าน passkey แล้วต่อด้วยรหัสอีเมลในการ์ดเดียวกัน
  const [ownerStep, setOwnerStep] = useState<{ email: string } | null>(null)
  const signedIn = async () => {
    await refresh()
    navigate(safeReturnPath(location.state), { replace: true })
  }
  const { submit, error, busy } = useSubmit(
    () => client.auth.login({ username, password }),
    signedIn,
  )
  const passkey = useSubmit(async () => {
    const { browserSupportsWebAuthn, startAuthentication } = await import('@simplewebauthn/browser')
    if (!browserSupportsWebAuthn()) throw new PasskeysUnsupportedError()
    const optionsJSON = await (ownerPasskey ? client.auth.ownerPasskeyOptions() : client.auth.passkeySignInOptions())
    const credential = await startAuthentication({ optionsJSON })
    return ownerPasskey ? client.auth.verifyOwnerPasskey(credential) : client.auth.verifyPasskeySignIn(credential)
  }, async (result) => {
    if ('next' in result) setOwnerStep({ email: result.email })
    else await signedIn()
  })

  if (ownerStep) return (
    <AuthCard title="Confirm your email" step="Step 2 of 2" intro={`We'll send a code to ${ownerStep.email} to confirm this browser. Next time, your passkey alone is enough here.`}>
      <EmailVerificationForm
        purpose="sign-in"
        addressless
        sendCode={() => client.auth.ownerStepStart()}
        verifyCode={(code) => client.auth.ownerStepVerify(code)}
        onVerified={signedIn}
      />
      <AuthAlternatives>
        <button type="button" onClick={() => setOwnerStep(null)}>Back to passkey sign-in</button>
      </AuthAlternatives>
    </AuthCard>
  )

  const current = mode ?? (passkeys ? 'passkey' : emailAuth && !legacyPassword ? 'email' : legacyPassword ? 'password' : 'email')
  const passkeyForm = <form onSubmit={passkey.submit} className="stack">
    <button className="primary" type="submit" disabled={passkey.busy}>
      {passkey.busy ? 'Waiting for passkey…' : ownerPasskey ? 'Continue with your Owner passkey' : 'Sign in with a passkey'}
    </button>
    <AuthError error={passkey.error} context="passkey" />
    <AuthStatus>{passkey.busy ? 'Waiting for your passkey…' : ''}</AuthStatus>
  </form>
  const switchTo = (next: 'passkey' | 'email' | 'password') => {
    setOwnerPasskey(false)
    setMode(next)
  }
  return (
    <AuthCard title="Sign in" voice="login">
      {current === 'passkey' && passkeys ? passkeyForm : current === 'password' && legacyPassword ? <form onSubmit={submit} className="stack">
        <TextInput label="Username" autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} required autoFocus />
        <PasswordInput label="Password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
        <AuthError error={error} />
        <button className="primary" type="submit" disabled={busy}>
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
      </form> : emailAuth ? <>
        <EmailVerificationForm purpose="sign-in" onVerified={async () => {
          const result = await client.auth.emailSession()
          if ('passkeyRequired' in result) setOwnerPasskey(true)
          else await signedIn()
        }} />
        {ownerPasskey && passkeys && passkeyForm}
      </> : <p role="status">Email verification is unavailable.</p>}
      <AuthAlternatives>
        {!ownerPasskey && passkeys && current !== 'passkey' && <button type="button" onClick={() => switchTo('passkey')}>Sign in with a passkey instead</button>}
        {!ownerPasskey && emailAuth && current !== 'email' && <button type="button" onClick={() => switchTo('email')}>Use an email code instead</button>}
        {!ownerPasskey && legacyPassword && current !== 'password' && <button type="button" onClick={() => switchTo('password')}>Sign in with username</button>}
        {admissionOpen && <Link to="/join" state={location.state}>Request access</Link>}
        {passkeys && <Link to="/owner-recovery">Recover Owner access</Link>}
      </AuthAlternatives>
    </AuthCard>
  )
}

export function JoinPage() {
  const { refresh, admissionOpen } = useAuth()
  const location = useLocation()
  const navigate = useNavigate()
  const instance = useId()
  const [verification, setVerification] = useState(0)
  const [verified, setVerified] = useState(false)
  const [displayName, setDisplayName] = useState('')
  const status = useQuery({
    queryKey: ['join-request', instance, verification],
    queryFn: () => client.auth.joinRequest(),
    enabled: verified,
    retry: false,
    refetchInterval: (query) => query.state.data?.request?.status === 'pending' ? 5_000 : false,
  })
  const request = useSubmit(() => client.auth.submitJoinRequest(displayName), async () => { await status.refetch() })
  const signIn = useSubmit(() => client.auth.joinSession(), async () => {
    markWhatsNewSeen()
    await refresh()
    navigate(safeReturnPath(location.state), { replace: true })
  })
  const state = status.data?.request?.status
  return (
    <AuthCard title="Request access" voice="invite">
      {!verified ? (
        admissionOpen ? <EmailVerificationForm purpose="join" onVerified={() => {
          setVerification((value) => value + 1)
          setVerified(true)
        }} /> : <p role="status">Joining is unavailable. Contact the server administrator.</p>
      ) : status.isPending ? (
        <p role="status">Checking your request…</p>
      ) : status.error ? (
        <div className="stack">
          <AuthError error={status.error} />
          <button type="button" onClick={() => setVerified(false)}>Verify email again</button>
        </div>
      ) : state === 'pending' ? (
        <div className="stack">
          <p role="status">Your request is waiting for the server administrator.</p>
          <button type="button" onClick={() => { void status.refetch() }}>Check status</button>
        </div>
      ) : state === 'rejected' ? (
        <p role="status">Your request was declined. Contact the server administrator if you need access.</p>
      ) : state === 'approved' ? (
        <form onSubmit={signIn.submit} className="stack">
          <p role="status">Your request was approved.</p>
          <AuthError error={signIn.error} />
          <button className="primary" type="submit" disabled={signIn.busy}>Enter Alice</button>
        </form>
      ) : (
        <form onSubmit={request.submit} className="stack">
          <TextInput label="Display name" value={displayName} onChange={(event) => setDisplayName(event.target.value)} maxLength={80} required autoFocus />
          <AuthError error={request.error} />
          <button className="primary" type="submit" disabled={request.busy}>Send request</button>
        </form>
      )}
      <AuthAlternatives>
        <Link to="/login" state={location.state}>Back to sign in</Link>
      </AuthAlternatives>
    </AuthCard>
  )
}

function AccountFields(props: {
  username: string
  setUsername: (v: string) => void
  displayName: string
  setDisplayName: (v: string) => void
  password: string
  setPassword: (v: string) => void
}) {
  return (
    <>
      <TextInput label="Display name" value={props.displayName} onChange={(e) => props.setDisplayName(e.target.value)} required maxLength={80} autoComplete="name" />
      <TextInput
        label="Username"
        hint="Used to sign in. Letters, digits, dot, dash or underscore."
        value={props.username}
        onChange={(e) => props.setUsername(e.target.value)}
        required
        autoComplete="username"
        pattern="[A-Za-z0-9][A-Za-z0-9._\-]{1,31}"
      />
      <PasswordInput
        label="Password"
        hint="At least 10 characters."
        value={props.password}
        onChange={(e) => props.setPassword(e.target.value)}
        required
        minLength={10}
        autoComplete="new-password"
      />
    </>
  )
}

export function SetupPage() {
  const { verifiedBootstrap } = useAuth()
  return verifiedBootstrap ? <VerifiedSetupPage /> : <LegacySetupPage />
}

export function OwnerRecoveryPage() {
  const { emailAuth } = useAuth()
  const [token, setToken] = useState('')
  const [verified, setVerified] = useState(false)
  const [recovered, setRecovered] = useState(false)
  const recover = useSubmit(async () => {
    const { startRegistration, browserSupportsWebAuthn } = await import('@simplewebauthn/browser')
    if (!browserSupportsWebAuthn()) throw new PasskeysUnsupportedError()
    const optionsJSON = await client.auth.recoveryPasskeyOptions(token)
    return client.auth.recoverOwner(token, await startRegistration({ optionsJSON }))
  }, () => {
    setToken('')
    setRecovered(true)
  })
  if (recovered) return (
    <AuthCard title="Owner access recovered">
      <AuthStatus>Your new passkey is ready. Every browser was signed out, so sign in with the new passkey and confirm your email once more.</AuthStatus>
      <Link className="auth-primary-link" to="/login">Go to sign in</Link>
    </AuthCard>
  )
  return (
    <AuthCard
      title="Recover Owner access"
      step={emailAuth ? `Step ${verified ? 2 : 1} of 2` : undefined}
      intro={verified ? 'Create a new passkey for the Owner account. It replaces the Owner’s old passkeys.' : undefined}
    >
      {!emailAuth ? <p role="status">Email verification is unavailable. Contact the server operator.</p>
        : verified ? <form className="stack" onSubmit={recover.submit}>
          <button className="primary" type="submit" disabled={recover.busy}>{recover.busy ? 'Waiting for passkey…' : 'Replace Owner passkey'}</button>
          <AuthError error={recover.error} context="passkey-create" />
        </form> : <>
          <p className="muted">
            On the server, run <code>alice-server owner-recovery</code> to get a one-time recovery token. It lasts 30 minutes.
            The code then goes to the Owner’s existing email address.
          </p>
          <PasswordInput label="Owner recovery token" value={token} onChange={(event) => setToken(event.target.value)} autoComplete="off" />
          <EmailVerificationForm addressless purpose="recovery" sendCode={() => {
            if (!token.trim()) throw new AuthInputError('Enter the recovery token from the server first.')
            return client.auth.startOwnerRecovery(token.trim())
          }} onVerified={() => {
            setToken(token.trim())
            setVerified(true)
          }} />
        </>}
      <AuthAlternatives>
        {verified && <button type="button" onClick={() => setVerified(false)} disabled={recover.busy}>Start over</button>}
        <Link to="/login">Back to sign in</Link>
      </AuthAlternatives>
    </AuthCard>
  )
}

export function MigrateAccountPage() {
  const { refresh, actor, emailAuth } = useAuth()
  const navigate = useNavigate()
  const [password, setPassword] = useState('')
  const [ownerEmailVerified, setOwnerEmailVerified] = useState(false)
  const onComplete = async () => {
    await refresh()
    navigate('/settings/general', { replace: true })
  }
  const ownerMigration = useSubmit(async () => {
    const { startRegistration, browserSupportsWebAuthn } = await import('@simplewebauthn/browser')
    if (!browserSupportsWebAuthn()) throw new PasskeysUnsupportedError()
    const optionsJSON = await client.auth.migrationPasskeyOptions()
    return client.auth.finishOwnerMigration(await startRegistration({ optionsJSON }))
  }, onComplete)
  const available = emailAuth && !actor?.emailVerified
  return (
    <AuthCard
      title="Update sign-in method"
      voice="setup"
      step={available && actor?.isOwner ? `Step ${ownerEmailVerified ? 2 : 1} of 2` : undefined}
      intro={ownerEmailVerified ? 'Create the Owner passkey to finish. Your tasks, documents and history stay as they are.' : 'Keep your Alice account and switch to verified email and passkeys.'}
    >
      {!available ? <p role="status">Account migration is unavailable.</p> : ownerEmailVerified ? (
        <form className="stack" onSubmit={ownerMigration.submit}>
          <button className="primary" type="submit" disabled={ownerMigration.busy}>{ownerMigration.busy ? 'Waiting for passkey…' : 'Create Owner passkey'}</button>
          <AuthError error={ownerMigration.error} context="passkey-create" />
        </form>
      ) : <>
        <PasswordInput label="Current password" value={password} onChange={(event) => setPassword(event.target.value)} autoComplete="current-password" />
        <EmailVerificationForm purpose="migrate" sendCode={(email) => {
          if (!password) throw new AuthInputError('Enter your current Alice password first.')
          return client.auth.startMigration(email, password)
        }} onVerified={async () => {
          setPassword('')
          if (actor?.isOwner) setOwnerEmailVerified(true)
          else {
            await client.auth.finishMigration()
            await onComplete()
          }
        }} />
      </>}
      <AuthAlternatives>
        {ownerEmailVerified && <button type="button" onClick={() => setOwnerEmailVerified(false)} disabled={ownerMigration.busy}>Verify email again</button>}
        <Link to="/settings/general">Back to settings</Link>
      </AuthAlternatives>
    </AuthCard>
  )
}

function VerifiedSetupPage() {
  const { refresh, emailAuth } = useAuth()
  const navigate = useNavigate()
  const [bootstrapToken, setToken] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [emailVerified, setEmailVerified] = useState(false)
  const setup = useSubmit(async () => {
    const { startRegistration, browserSupportsWebAuthn } = await import('@simplewebauthn/browser')
    if (!browserSupportsWebAuthn()) throw new PasskeysUnsupportedError()
    const optionsJSON = await client.auth.bootstrapPasskeyOptions(bootstrapToken)
    return client.auth.bootstrapVerified(bootstrapToken, displayName, await startRegistration({ optionsJSON }))
  }, async () => {
    markWhatsNewSeen()
    await refresh()
    navigate('/')
  })
  return (
    <AuthCard
      title="Set up Alice"
      voice="setup"
      step={emailAuth ? `Step ${emailVerified ? 2 : 1} of 2` : undefined}
      intro={emailVerified ? 'Choose your name and create the Owner passkey.' : 'Verify the Owner’s email first. The Owner invites people and manages agents.'}
    >
      {emailAuth ? <>
        {!emailVerified && <PasswordInput label="Bootstrap token" hint="From ALICE_BOOTSTRAP_TOKEN, or the bootstrap-token file in the server’s data directory." value={bootstrapToken} onChange={(event) => setToken(event.target.value)} autoComplete="off" required />}
        {emailVerified ? <form onSubmit={setup.submit} className="stack">
          <TextInput label="Display name" value={displayName} onChange={(event) => setDisplayName(event.target.value)} maxLength={80} required autoFocus />
          <button className="primary" type="submit" disabled={setup.busy}>{setup.busy ? 'Waiting for passkey…' : 'Create Owner passkey'}</button>
          <AuthError error={setup.error} context="passkey-create" />
        </form> : <EmailVerificationForm purpose="bootstrap" bootstrapToken={bootstrapToken} onVerified={() => setEmailVerified(true)} />}
        {emailVerified && <AuthAlternatives>
          <button type="button" onClick={() => setEmailVerified(false)} disabled={setup.busy}>Verify email again</button>
        </AuthAlternatives>}
      </> : <p role="status">Configure email delivery on the server before creating the Owner account.</p>}
    </AuthCard>
  )
}

function LegacySetupPage() {
  const { refresh } = useAuth()
  const navigate = useNavigate()
  const [bootstrapToken, setToken] = useState('')
  const [username, setUsername] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [password, setPassword] = useState('')
  const { submit, error, busy } = useSubmit(
    () => client.auth.bootstrap({ bootstrapToken, username, displayName, password }),
    async () => {
      // บัญชีใหม่บนอุปกรณ์นี้: ไม่ต้องบอกว่าอะไรเปลี่ยนไป
      markWhatsNewSeen()
      await refresh()
      navigate('/')
    },
  )
  return (
    <AuthCard title="Set up Alice" voice="setup" intro="Create the owner account. The owner invites people and manages agent tokens.">
      <form onSubmit={submit} className="stack">
        <PasswordInput
          label="Bootstrap token"
          hint="From ALICE_BOOTSTRAP_TOKEN, or the bootstrap-token file in the data directory."
          value={bootstrapToken}
          onChange={(e) => setToken(e.target.value)}
          required
          autoComplete="off"
        />
        <AccountFields {...{ username, setUsername, displayName, setDisplayName, password, setPassword }} />
        <AuthError error={error} />
        <button className="primary" type="submit" disabled={busy}>
          Create owner account
        </button>
      </form>
    </AuthCard>
  )
}

export function InvitePage() {
  const { token = '' } = useParams()
  const { refresh, verifiedMembership, admissionOpen } = useAuth()
  const navigate = useNavigate()
  const check = useQuery({ queryKey: ['invite-check', token], queryFn: () => client.invites.check(token), retry: false })
  const [username, setUsername] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [password, setPassword] = useState('')
  const [verified, setVerified] = useState(false)
  const { submit, error, busy } = useSubmit(
    () => verifiedMembership ? client.invites.acceptVerified({ token, displayName }) : client.invites.accept({ token, username, displayName, password }),
    async () => {
      // บัญชีใหม่บนอุปกรณ์นี้: ไม่ต้องบอกว่าอะไรเปลี่ยนไป
      markWhatsNewSeen()
      await refresh()
      navigate('/')
    },
  )
  if (check.data && !check.data.valid) {
    return <AuthCard title="Invite unavailable" intro="This invite link is invalid, expired, or has already been used. Ask the workspace owner for a new one." />
  }
  if (verifiedMembership && !admissionOpen) return <AuthCard title="Joining unavailable" intro="Contact the server administrator." />
  return (
    <AuthCard title="Join Alice" voice="invite" intro={verifiedMembership && !verified ? 'Verify your email to accept this invitation.' : 'Choose how your name appears to teammates and agents.'}>
      {verifiedMembership && !verified ? <EmailVerificationForm purpose="join" onVerified={() => setVerified(true)} /> : (
      <form onSubmit={submit} className="stack">
        {verifiedMembership
          ? <TextInput label="Display name" value={displayName} onChange={(e) => setDisplayName(e.target.value)} required maxLength={80} autoComplete="name" autoFocus />
          : <AccountFields {...{ username, setUsername, displayName, setDisplayName, password, setPassword }} />}
        <AuthError error={error} />
        {verifiedMembership && error != null && <button type="button" onClick={() => setVerified(false)}>Verify email again</button>}
        <button className="primary" type="submit" disabled={busy}>
          {busy ? 'Creating account…' : 'Create account'}
        </button>
      </form>
      )}
    </AuthCard>
  )
}
