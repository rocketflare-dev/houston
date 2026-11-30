/** Light, dark or follow the system. public/theme-init.js (loaded by index.html) applies the saved choice before first
    paint and keeps following `prefers-color-scheme` while the choice is system; this mirrors it for changes in the app. */
export type ThemeChoice = 'system' | 'light' | 'dark'

export const THEME_KEY = 'hs:theme'
const prefersLight = matchMedia('(prefers-color-scheme: light)')

export function savedTheme(): ThemeChoice {
  const v = localStorage.getItem(THEME_KEY)
  return v === 'light' || v === 'dark' ? v : 'system'
}

export function applyTheme(choice: ThemeChoice) {
  if (choice === 'system') localStorage.removeItem(THEME_KEY)
  else localStorage.setItem(THEME_KEY, choice)
  const light = choice === 'light' || (choice === 'system' && prefersLight.matches)
  document.documentElement.dataset.theme = light ? 'houston-light' : 'houston-dark'
}

/** The theme in effect (`houston-dark` / `houston-light`), following `data-theme` on <html> as it changes. */
export function currentTheme(): string {
  return document.documentElement.dataset.theme ?? 'houston-dark'
}
export function watchTheme(on: (theme: string) => void): () => void {
  const mo = new MutationObserver(() => on(currentTheme()))
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
  return () => mo.disconnect()
}
