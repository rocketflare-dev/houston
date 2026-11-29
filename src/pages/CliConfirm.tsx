import { useEffect, useState } from 'react'
import { AuthFrame } from '../components/AuthFrame'
import { Icon } from '../components/Icon'
import { api, ApiError } from '../lib/api'
import { useSession } from '../store/session'

type Pending = { userCode: string; name: string; createdAt: number; expiresAt: number }

const REASON: Record<string, string> = {
  invalid: 'There is no sign-in waiting under this code. Run houston login again.',
  expired: 'This sign-in has expired (they last 10 minutes). Run houston login again.',
  used: 'This sign-in has already been confirmed.',
}

/**
 * `/cli?code=`: where `houston login` sends the browser. Nothing happens until the button is pressed: the POST binds
 * the waiting login to this user, and the terminal's next poll collects its token.
 */
export function CliConfirm() {
  const user = useSession((s) => s.user)
  const code = new URLSearchParams(location.search).get('code') ?? ''
  const [pending, setPending] = useState<Pending | null>(null)
  const [phase, setPhase] = useState<'loading' | 'ready' | 'working' | 'done' | 'cancelled' | 'failed'>('loading')
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    api<{ login: Pending }>(`/auth/cli/pending?code=${encodeURIComponent(code)}`)
      .then((r) => {
        setPending(r.login)
        setPhase('ready')
      })
      .catch((e) => {
        setError(e instanceof ApiError ? (REASON[e.code] ?? 'Something went wrong.') : 'Something went wrong.')
        setPhase('failed')
      })
  }, [code])

  async function confirm() {
    setPhase('working')
    try {
      await api('/auth/cli/confirm', { body: { code } })
      setPhase('done')
    } catch (e) {
      setError(e instanceof ApiError ? (REASON[e.code] ?? 'Could not confirm. Try again.') : 'Could not confirm. Try again.')
      setPhase('failed')
    }
  }

  return (
    <AuthFrame>
      <div className="text-center">
        {phase === 'done' ? (
          <>
            <Icon name="check" className="tone-success mx-auto mb-3 size-9" />
            <h1 className="mb-1 text-lg font-semibold tracking-tight">Signed in</h1>
            <p className="text-muted">Go back to the terminal. You can close this tab.</p>
          </>
        ) : phase === 'cancelled' ? (
          <>
            <Icon name="terminal" className="text-muted mx-auto mb-3 size-9" />
            <h1 className="mb-1 text-lg font-semibold tracking-tight">Not signed in</h1>
            <p className="text-muted">Nothing was created. Stop the command in your terminal (Ctrl-C).</p>
          </>
        ) : phase === 'failed' ? (
          <>
            <Icon name="warning" className="tone-error mx-auto mb-3 size-9" />
            <h1 className="mb-1 text-lg font-semibold tracking-tight">Can’t sign in the command line</h1>
            <p className="text-muted mb-5" role="alert">
              {error}
            </p>
            <a href="/" className="btn btn-sm w-full">
              Open houston
            </a>
          </>
        ) : (
          <>
            <Icon name="terminal" className="text-muted mx-auto mb-3 size-9" />
            <h1 className="mb-1 text-lg font-semibold tracking-tight">Sign in the houston CLI?</h1>
            <p className="text-muted mb-4">Check that your terminal shows this code. Only continue if you just ran houston login.</p>
            <p className="mb-4 font-mono text-2xl font-semibold tracking-[0.2em]" aria-label="Code">
              {pending?.userCode ?? code}
            </p>
            {pending && (
              <p className="text-muted mb-5 text-[12px]">
                It gets a token named <span className="font-mono text-base-content">{pending.name}</span> with your access as{' '}
                <span className="font-mono text-base-content">{user?.email}</span>
                {user?.isAdmin ? ' (admin)' : ''}. Revoke it any time under your account.
              </p>
            )}
            <div className="flex gap-2">
              <button type="button" className="btn btn-ghost btn-sm flex-1" disabled={phase !== 'ready'} onClick={() => setPhase('cancelled')}>
                Cancel
              </button>
              <button type="button" className="btn btn-primary btn-sm flex-1" disabled={phase !== 'ready'} onClick={confirm}>
                {phase === 'working' ? 'Signing in…' : 'Sign in'}
              </button>
            </div>
          </>
        )}
      </div>
    </AuthFrame>
  )
}
