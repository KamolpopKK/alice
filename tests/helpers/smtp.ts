import { SMTPServer } from 'smtp-server'

export async function startSmtp() {
  const messages: string[] = []
  let failing = false
  let stalling = false
  const server = new SMTPServer({
    authOptional: true,
    disabledCommands: ['AUTH', 'STARTTLS'],
    onData(stream, _session, done) {
      let data = ''
      stream.setEncoding('utf8')
      stream.on('data', (chunk: string) => { data += chunk })
      stream.on('end', () => {
        if (stalling) return
        if (failing) {
          done(new Error('Synthetic SMTP delivery failure'))
          return
        }
        messages.push(data)
        done()
      })
    },
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject)
      resolve()
    })
  })
  const address = server.server.address()
  if (!address || typeof address === 'string') throw new Error('SMTP did not listen on TCP')
  return {
    messages,
    lastCode: () => messages.at(-1)?.match(/\bis (\d{8})\./)?.[1],
    setFailing: (value: boolean) => { failing = value },
    setStalling: (value: boolean) => { stalling = value },
    env: {
      ALICE_SMTP_URL: `smtp://127.0.0.1:${address.port}`,
      ALICE_SMTP_FROM: 'alice@example.test',
      ALICE_EMAIL_OTP_SECRET: 'synthetic-email-otp-key-for-tests-only',
    },
    stop: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}
