import { useCallback, useEffect, useRef, useState } from 'react'

export type Async<T> = { data: T | undefined; error: unknown; loading: boolean; reload(): void }

/**
 * Runs `fn` whenever `key` changes (and on reload()), aborting the previous run. Keeps the last data while a new run
 * loads, so tables don't flash empty. `key` null means don't run (and clear).
 */
export function useAsync<T>(key: string | null, fn: (signal: AbortSignal) => Promise<T>): Async<T> {
  const [state, setState] = useState<{ data?: T; error: unknown; loading: boolean }>({ error: null, loading: key !== null })
  const [nonce, setNonce] = useState(0)
  const fnRef = useRef(fn)
  fnRef.current = fn

  useEffect(() => {
    if (key === null) {
      setState({ error: null, loading: false })
      return
    }
    const ac = new AbortController()
    setState((s) => ({ ...s, error: null, loading: true }))
    fnRef.current(ac.signal).then(
      (data) => !ac.signal.aborted && setState({ data, error: null, loading: false }),
      (error) => !ac.signal.aborted && setState({ data: undefined, error, loading: false }),
    )
    return () => ac.abort()
  }, [key, nonce])

  const reload = useCallback(() => setNonce((n) => n + 1), [])
  return { data: state.data, error: state.error, loading: state.loading, reload }
}
