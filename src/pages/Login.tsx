import { useEffect, useState } from 'react'
import { AuthFrame } from '../components/AuthFrame'
import { Icon } from '../components/Icon'
import { api, errorText } from '../lib/api'
import { navigate } from '../lib/router'
import { useSession } from '../store/session'

/** What the Google callback sends back in ?error=. One message for every refusal, so it doesn't tell who has an account. */
const GOOGLE_ERRORS: Record<string, string> = {
  google_refused: 'That Google account can’t sign in here.',
  google_cancelled: 'Google sign-in was cancelled.',
  google_failed: 'Google sign-in didn’t finish. Try again.',
}

/** Google's "G", in the mark's own colours. */
function GoogleMark() {
  return (
    <svg viewBox="0 0 48 48" className="size-4 shrink-0" aria-hidden="true">
      <path fill="var(--google-red)" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
      <path fill="var(--google-blue)" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
      <path fill="var(--google-yellow)" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
      <path fill="var(--google-green)" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
    </svg>
  )
}

export function Login() {
  const params = new URLSearchParams(location.search)
  const returnTo = params.get('returnTo') ?? '/'
  const [email, setEmail] = useState('')
  const [sent, setSent] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [googleError] = useState(() => GOOGLE_ERRORS[params.get('error') ?? ''] ?? (params.has('error') ? GOOGLE_ERRORS.google_failed : null))
  /** null until /api/auth/config answers */
  const [methods, setMethods] = useState<{ google: boolean; magicLinks: boolean; devLogin: boolean } | null>(null)
  const google = !!methods?.google
  const magicLinks = methods?.magicLinks ?? true
  const devLogin = !!methods?.devLogin

  useEffect(() => {
    // the error is shown once: a reload shouldn't bring it back
    if (params.has('error')) {
      params.delete('error')
      history.replaceState(null, '', location.pathname + (params.size ? `?${params}` : ''))
    }
    api<{ google: boolean; magicLinks: boolean; devLogin?: boolean }>('/auth/config')
      .then((c) => setMethods({ google: c.google, magicLinks: c.magicLinks !== false, devLogin: c.devLogin === true }))
      .catch(() => setMethods({ google: false, magicLinks: true, devLogin: false }))
  }, [])

  // local dev only: straight in as the admin, then where the link would have gone
  async function adminLogin() {
    setBusy(true)
    setError(null)
    try {
      const r = await api<{ returnTo: string }>('/auth/dev-login', { body: { returnTo } })
      await useSession.getState().load()
      navigate(r.returnTo, true)
    } catch (err) {
      setError(errorText(err))
      setBusy(false)
    }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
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
          <p className="text-muted mb-5">
            {methods && !google && !magicLinks
              ? 'No sign-in method is configured. Ask the person who runs this server.'
              : google && magicLinks
                ? 'With your Google work account, or a link by email.'
                : google
                  ? 'With your Google work account.'
                  : 'We’ll email you a sign-in link.'}
          </p>
          {googleError && (
            <p className="tone-error mb-4 flex items-start gap-1.5 text-[12px]" role="alert">
              <Icon name="warning" className="mt-px size-4" />
              {googleError}
            </p>
          )}
          {devLogin && (
            <>
              <button type="button" className="btn btn-primary w-full gap-2" onClick={adminLogin} disabled={busy}>
                {busy ? <span className="loading loading-spinner loading-xs" /> : <Icon name="terminal" className="size-4" />}
                Admin login
              </button>
              <p className="text-muted mt-2 text-center text-[12px]">Only shows in local dev: signs you in as the admin, no link.</p>
              {(google || magicLinks) && <div className="divider text-muted my-4 text-[12px]">or</div>}
            </>
          )}
          {google && (
            <>
              <a href={`/api/auth/google/start?${new URLSearchParams({ returnTo })}`} className="btn btn-sm w-full gap-2">
                <GoogleMark />
                Continue with Google
              </a>
              {magicLinks && <div className="divider text-muted my-4 text-[12px]">or</div>}
            </>
          )}
          {magicLinks && methods && (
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
          )}
        </>
      )}
    </AuthFrame>
  )
}
