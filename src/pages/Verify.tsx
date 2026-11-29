import { useEffect, useState } from 'react'
import { AuthFrame } from '../components/AuthFrame'
import { Icon } from '../components/Icon'
import { api, errorText } from '../lib/api'
import { navigate } from '../lib/router'
import { useSession } from '../store/session'

/** The emailed link lands here; signing in takes a click (a POST), so mail scanners that open links can't use it up. */
export function Verify() {
  const token = new URLSearchParams(location.search).get('token')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(token ? null : 'This link isn’t valid. Ask for a new one.')

  // MAGIC_LINKS_ENABLED=false: say so rather than offer a button that can only fail
  useEffect(() => {
    api<{ magicLinks?: boolean }>('/auth/config')
      .then((c) => {
        if (c.magicLinks === false) setError('Sign-in links are disabled on this server. Sign in with Google instead.')
      })
      .catch(() => {})
  }, [])

  async function confirm() {
    setBusy(true)
    try {
      const { returnTo } = await api<{ returnTo: string }>('/auth/magic-link/verify', { body: { token } })
      await useSession.getState().load()
      navigate(returnTo, true)
    } catch (e) {
      setError(errorText(e))
      setBusy(false)
    }
  }

  return (
    <AuthFrame>
      {error ? (
        <div className="text-center">
          <Icon name="warning" className="tone-error mx-auto mb-3 size-9" />
          <h1 className="mb-1 text-lg font-semibold tracking-tight">Can’t sign in with this link</h1>
          <p className="text-muted mb-5" role="alert">
            {error}
          </p>
          <a href="/login" className="btn btn-sm w-full">
            Back to sign in
          </a>
        </div>
      ) : (
        <div className="text-center">
          <Icon name="envelopeOpen" className="text-muted mx-auto mb-3 size-9" />
          <h1 className="mb-1 text-lg font-semibold tracking-tight">Finish signing in</h1>
          <p className="text-muted mb-5">One click and you’re in houston.</p>
          <button type="button" className="btn btn-primary btn-sm w-full" onClick={confirm} disabled={busy}>
            {busy ? 'Signing in…' : 'Continue signing in'}
          </button>
        </div>
      )}
    </AuthFrame>
  )
}
