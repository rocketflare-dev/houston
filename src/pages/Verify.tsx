import { useState } from 'react'
import { api, errorText } from '../lib/api'
import { navigate } from '../lib/router'
import { useSession } from '../store/session'

/** The emailed link lands here; signing in takes a click (a POST), so mail scanners that open links can't use it up. */
export function Verify() {
  const token = new URLSearchParams(location.search).get('token')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(token ? null : 'This link isn’t valid. Ask for a new one.')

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
    <div className="flex h-full items-center justify-center p-4">
      <div className="panel flex w-full max-w-xs flex-col gap-3 p-5">
        <h1 className="text-[15px] font-semibold">houston</h1>
        {error ? (
          <>
            <p className="text-error" role="alert">
              {error}
            </p>
            <a href="/login" className="btn btn-sm">
              Back to sign in
            </a>
          </>
        ) : (
          <button type="button" className="btn btn-primary btn-sm" onClick={confirm} disabled={busy}>
            Continue signing in
          </button>
        )}
      </div>
    </div>
  )
}
