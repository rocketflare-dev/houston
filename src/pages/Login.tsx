import { useState } from 'react'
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
    <div className="flex h-full items-center justify-center p-4">
      <div className="panel w-full max-w-xs p-5">
        <h1 className="mb-1 text-[15px] font-semibold">houston</h1>
        {sent ? (
          <p className="text-muted" role="status">
            If <span className="font-mono text-base-content">{email}</span> has an account, a sign-in link is on its way. Check your inbox.
          </p>
        ) : (
          <form onSubmit={submit} className="flex flex-col gap-3">
            <p className="text-muted">Sign in with a link sent to your email.</p>
            <label className="flex flex-col gap-1">
              <span className="text-[12px] font-medium">Email</span>
              <input
                type="email"
                required
                autoFocus
                autoComplete="email"
                className="input input-sm w-full"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            </label>
            {error && (
              <p className="text-error text-[12px]" role="alert">
                {error}
              </p>
            )}
            <button type="submit" className="btn btn-primary btn-sm" disabled={busy}>
              Send sign-in link
            </button>
          </form>
        )}
      </div>
    </div>
  )
}
