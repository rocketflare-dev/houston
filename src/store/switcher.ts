import { useEffect } from 'react'
import { create } from 'zustand'

/** How the rail's project switcher behaves on this page: free, pinned to a project (read-only), or hidden. */
export type SwitcherMode = { mode: 'free' } | { mode: 'pinned'; name: string } | { mode: 'hidden' }

export const useSwitcher = create<{ state: SwitcherMode; set(s: SwitcherMode): void }>((set) => ({
  state: { mode: 'free' },
  set: (state) => set({ state }),
}))

/** A page that owns its scope (a project dashboard pins the switcher; a cross-project one hides it); freed on leave. */
export function usePinSwitcher(state: SwitcherMode | null) {
  const set = useSwitcher((s) => s.set)
  const key = state ? (state.mode === 'pinned' ? `pinned:${state.name}` : state.mode) : null
  useEffect(() => {
    if (!state) return
    set(state)
    return () => set({ mode: 'free' })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, set])
}
