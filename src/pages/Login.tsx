import { useState } from 'react'
import { AuthFrame } from '../components/AuthFrame'
import { Icon } from '../components/Icon'
import { api, errorText } from '../lib/api'

export function Login() {
  const [email, setEmail] = useState('')
  const [sent, setSent] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      const returnTo = new URLSearchParams(location.search).get('returnTo') ?? '/'
      await api('/auth/magic-link', { body: { email, returnTo } })
      setSent(true)
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <AuthFrame split>
      {sent ? (
        <div className="text-center" role="status">
          <Icon name="check" className="tone-success mx-auto mb-3 size-9" />
          <h1 className="mb-1 text-lg font-semibold tracking-tight">Check your inbox</h1>
          <p className="text-muted">
            If <span className="font-mono text-base-content">{email}</span> has an account, a sign-in link is on its way. It works once, for 15 minutes.
          </p>
          <p className="text-muted mt-4 text-[12px]">
            Nothing arrived? Check spam, or{' '}
            <button type="button" className="link link-hover text-base-content" onClick={() => setSent(false)}>
              try another address
            </button>
            .
          </p>
        </div>
      ) : (
        <>
          <h1 className="mb-1 text-xl font-semibold tracking-tight">Sign in</h1>
          <p className="text-muted mb-5">We’ll email you a sign-in link.</p>
          <form onSubmit={submit} className="flex flex-col gap-3">
            <div className="flex flex-col gap-1">
              <label htmlFor="login-email" className="text-[12px] font-medium">
                Email address
              </label>
              <label className="input input-sm w-full">
                <Icon name="envelope" className="text-muted size-4" />
                <input
                  id="login-email"
                  type="email"
                  required
                  autoFocus
                  autoComplete="email"
                  placeholder="you@example.com"
                  className="grow"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  disabled={busy}
                  aria-describedby={error ? 'login-error' : undefined}
                />
              </label>
            </div>
            {error && (
              <p id="login-error" className="tone-error flex items-start gap-1.5 text-[12px]" role="alert">
                <Icon name="warning" className="mt-px size-4" />
                {error}
              </p>
            )}
            <button type="submit" className="btn btn-primary btn-sm w-full" disabled={busy}>
              {busy ? <span className="loading loading-spinner loading-xs" /> : 'Email me a sign-in link'}
            </button>
          </form>
        </>
      )}
    </AuthFrame>
  )
}
