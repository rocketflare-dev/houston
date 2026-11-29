// The app-wide time range, remembered in localStorage (`hs:range`). Pages read it through `lib/explorer.ts`.
import { create } from 'zustand'
import type { TimeRange } from '../../shared/query/ast'
import { parseStoredRange, RANGE_KEY, sameRange, storeRange } from '../../shared/query/range'

const read = () => {
  try {
    return parseStoredRange(localStorage.getItem(RANGE_KEY))
  } catch {
    return parseStoredRange(null)
  }
}

export const useTimeRange = create<{ range: TimeRange; setRange(r: TimeRange): void }>((set, get) => ({
  range: read(),
  setRange(range) {
    if (sameRange(range, get().range)) return
    try {
      localStorage.setItem(RANGE_KEY, storeRange(range))
    } catch {
      // private mode or full: still global for this tab
    }
    set({ range })
  },
}))
