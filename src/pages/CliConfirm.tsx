import { useEffect, useRef, useState } from 'react'
import { normalizeCode, startedAgo } from '../../shared/cli-code'
import { AuthFrame } from '../components/AuthFrame'
import { Icon } from '../components/Icon'
import { api, ApiError } from '../lib/api'
import { useSession } from '../store/session'

type Pending = { userCode: string; name: string; createdAt: number; expiresAt: number; ageS: number }

const REASON: Record<string, string> = {
  invalid: 'No sign-in is waiting under this code. Check it against your terminal.',
  expired: 'This sign-in has expired (they last 10 minutes). Run houston login again.',
  used: 'This sign-in has already been confirmed.',
}
const reason = (e: unknown, fallback: string) => (e instanceof ApiError ? (REASON[e.code] ?? fallback) : fallback)

/**
 * `/cli`: where `houston login` sends the browser. The person types or pastes the code their terminal shows (never
 * taken from the URL, so a link can't carry someone else's); a full code confirms at once, binding the login to this
 * user. The terminal's next poll then collects its token.
 */
export function CliConfirm() {
  const user = useSession((s) => s.user)
  const [input, setInput] = useState('')
  const [pending, setPending] = useState<Pending | null>(null)
  const [phase, setPhase] = useState<'entering' | 'working' | 'done' | 'cancelled' | 'failed'>('entering')
  const [error, setError] = useState<string | null>(null)
  const tried = useRef<string | null>(null)

  // an old link's ?code= is ignored, and dropped from the address bar
  useEffect(() => {
    if (location.search) history.replaceState(history.state, '', location.pathname)
  }, [])

  const code = normalizeCode(input)
  useEffect(() => {
    if (!code || code === tried.current) return
    tried.current = code
    setPhase('working')
    setError(null)
    api<{ login: Pending }>(`/auth/cli/pending?code=${encodeURIComponent(code)}`)
      .then(async (r) => {
        setPending(r.login)
        try {
          await api('/auth/cli/confirm', { body: { code: r.login.userCode } })
          setPhase('done')
        } catch (e) {
          setError(reason(e, 'Could not confirm. Try again.'))
          setPhase('failed')
        }
      })
      .catch((e) => {
        setError(reason(e, 'Something went wrong. Try again.'))
        setPhase('entering')
      })
  }, [code])

  function edit(v: string) {
    setInput(v)
    if (normalizeCode(v) !== tried.current) tried.current = null
  }

  return (
    <AuthFrame>
      <div className="text-center">
        {phase === 'done' ? (
          <>
            <Icon name="check" className="tone-success mx-auto mb-3 size-9" />
            <h1 className="mb-1 text-lg font-semibold tracking-tight">Signed in</h1>
            {pending && (
              <p className="text-muted mb-2 text-[12px]">
                <span className="font-mono text-base-content">{pending.name}</span>, started {startedAgo(pending.ageS)}, now has a token with
                your access as <span className="font-mono text-base-content">{user?.email}</span>
                {user?.isAdmin ? ' (admin)' : ''}. Not you? Revoke it under your account.
              </p>
            )}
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
            <h1 className="mb-1 text-lg font-semibold tracking-tight">Sign in the houston CLI</h1>
            <p className="text-muted mb-4">Enter the code your terminal shows. Only continue if you just ran houston login.</p>
            <form className="mb-4 flex flex-col gap-1 text-left" onSubmit={(e) => e.preventDefault()}>
              <label htmlFor="cli-code" className="text-[12px] font-medium">
                Code
              </label>
              <input
                id="cli-code"
                autoFocus
                autoComplete="off"
                autoCapitalize="characters"
                spellCheck={false}
                maxLength={20}
                placeholder="XXXX-XXXX"
                className="input input-sm w-full text-center font-mono text-lg tracking-[0.2em] uppercase"
                value={input}
                onChange={(e) => edit(e.target.value)}
                disabled={phase === 'working'}
                aria-invalid={!!error}
                aria-describedby={error ? 'cli-code-error' : undefined}
              />
              {error && (
                <p id="cli-code-error" className="tone-error flex items-start gap-1.5 text-[12px]" role="alert">
                  <Icon name="warning" className="mt-px size-4" />
                  {error}
                </p>
              )}
            </form>
            <p className="text-muted mb-5 text-[12px]">
              Signing in gives that terminal a token with your access as <span className="font-mono text-base-content">{user?.email}</span>
              {user?.isAdmin ? ' (admin)' : ''}.
            </p>
            <button type="button" className="btn btn-ghost btn-sm w-full" disabled={phase === 'working'} onClick={() => setPhase('cancelled')}>
              {phase === 'working' ? 'Signing in…' : 'Cancel'}
            </button>
          </>
        )}
      </div>
    </AuthFrame>
  )
}
