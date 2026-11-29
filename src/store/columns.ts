// Results table columns per signal, shared by the Explorer and the Tail, remembered in localStorage (`hs:columns`).
import { create } from 'zustand'
import { COLUMNS_KEY, parseStoredColumns, storeColumns, type StoredColumns, type TableSignal } from '../../shared/columns'

const read = () => {
  try {
    return parseStoredColumns(localStorage.getItem(COLUMNS_KEY))
  } catch {
    return parseStoredColumns(null)
  }
}

export const useColumnStore = create<{ cols: StoredColumns; setColumns(signal: TableSignal, cols: string[]): void }>((set, get) => ({
  cols: read(),
  setColumns(signal, cols) {
    const next = { ...get().cols, [signal]: cols }
    try {
      localStorage.setItem(COLUMNS_KEY, storeColumns(next))
    } catch {
      // private mode or full: kept for this tab
    }
    set({ cols: next })
  },
}))
