import type { ReactNode } from 'react'
import { ApiError, errorText } from '../lib/api'

export function Loading({ label = 'Loading…' }: { label?: string }) {
  return (
    <div className="text-muted flex items-center gap-2 p-4" role="status">
      <span className="loading loading-spinner loading-xs" aria-hidden />
      {label}
    </div>
  )
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="text-muted p-4">{children}</div>
}

/** A failed request. Basin's not_configured gets its own wording: nothing is broken, it's not set up. */
export function ErrorState({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  const code = error instanceof ApiError ? error.code : null
  const detail = error instanceof ApiError && error.detail && code !== 'not_configured' ? error.detail : null
  return (
    <div className={`m-3 flex items-start gap-3 rounded-panel border p-3 ${code === 'not_configured' ? 'border-base-300' : 'border-error'}`} role="alert">
      <div className="flex min-w-0 flex-col gap-1">
        <p className={code === 'not_configured' ? '' : 'text-error'}>{errorText(error)}</p>
        {detail && <p className="text-muted font-mono text-[12px] break-words">{detail}</p>}
        {code === 'not_configured' && <p className="text-muted">See docs/self-host.md for the setup.</p>}
      </div>
      {onRetry && code !== 'not_configured' && (
        <button type="button" className="btn btn-xs ms-auto" onClick={onRetry}>
          Retry
        </button>
      )}
    </div>
  )
}

/** A strip across the page: what its numbers leave out. */
export const Notice = ({ children }: { children: ReactNode }) => (
  <p className="flex-none border-b border-base-300 bg-base-200 px-3 py-1.5 text-[12px]" role="status">
    <span className="tone-warning font-semibold">Note: </span>
    {children}
  </p>
)
