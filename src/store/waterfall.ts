// What the trace waterfall colours its bars by, remembered in localStorage (`hs:wf-color`): span type by default.
import { create } from 'zustand'

export type ColorBy = 'type' | 'service'
const KEY = 'hs:wf-color'

const saved = (): ColorBy => {
  try {
    return localStorage.getItem(KEY) === 'service' ? 'service' : 'type'
  } catch {
    return 'type'
  }
}

export const useColorBy = create<{ colorBy: ColorBy; setColorBy(c: ColorBy): void }>((set) => ({
  colorBy: saved(),
  setColorBy(colorBy) {
    try {
      localStorage.setItem(KEY, colorBy)
    } catch {
      // private mode: the choice lasts the session
    }
    set({ colorBy })
  },
}))
