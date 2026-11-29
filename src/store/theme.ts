import { create } from 'zustand'
import { applyTheme, savedTheme, type ThemeChoice } from '../lib/theme'

export const useTheme = create<{ choice: ThemeChoice; setChoice(choice: ThemeChoice): void }>((set) => ({
  choice: savedTheme(),
  setChoice(choice) {
    applyTheme(choice)
    set({ choice })
  },
}))
