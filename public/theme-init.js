// The saved choice (hs:theme, src/lib/theme.ts), else dark unless the system prefers light; follows changes. A file,
// not an inline script, so the CSP can say script-src 'self'. Loaded blocking in <head>, before first paint.
;(() => {
  const m = matchMedia('(prefers-color-scheme: light)')
  const set = () => {
    let c = null
    try {
      c = localStorage.getItem('hs:theme')
    } catch {}
    document.documentElement.dataset.theme = c === 'light' || (c !== 'dark' && m.matches) ? 'houston-light' : 'houston-dark'
  }
  set()
  m.addEventListener('change', set)
})()
