// Results table columns and their widths per signal, shared by the Explorer, Traces and the Tail, remembered in
// localStorage (`hs:columns`, `hs:column-widths`).
import { create } from 'zustand'
import { COLUMNS_KEY, parseStoredColumns, parseStoredWidths, storeColumns, storeWidths, WIDTHS_KEY, type ColumnWidths, type StoredColumns, type TableSignal } from '../../shared/columns'

const read = (key: string) => {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

const write = (key: string, value: string) => {
  try {
    localStorage.setItem(key, value)
  } catch {
    // private mode or full: kept for this tab
  }
}

type ColumnStore = {
  cols: StoredColumns
  widths: ColumnWidths
  setColumns(signal: TableSignal, cols: string[]): void
  /** null = back to the column's own sizing */
  setWidth(signal: TableSignal, id: string, px: number | null): void
  clearWidths(signal: TableSignal): void
}

export const useColumnStore = create<ColumnStore>((set, get) => {
  const saveWidths = (signal: TableSignal, w: Record<string, number>) => {
    const widths = { ...get().widths, [signal]: w }
    write(WIDTHS_KEY, storeWidths(widths))
    set({ widths })
  }
  return {
    cols: parseStoredColumns(read(COLUMNS_KEY)),
    widths: parseStoredWidths(read(WIDTHS_KEY)),
    setColumns(signal, cols) {
      const next = { ...get().cols, [signal]: cols }
      write(COLUMNS_KEY, storeColumns(next))
      set({ cols: next })
    },
    setWidth(signal, id, px) {
      const { [id]: _, ...rest } = get().widths[signal]
      saveWidths(signal, px === null ? rest : { ...rest, [id]: px })
    },
    clearWidths: (signal) => saveWidths(signal, {}),
  }
})
