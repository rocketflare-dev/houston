// WCAG AA over the colours src/theme.css actually declares, in both themes.
import { describe, expect, it } from 'vitest'
import { contrast, themeTokens } from './contrast.ts'

// dynamic so the app/worker tsconfigs (no node types) still typecheck this file
const fs = (await import('node:' + 'fs')) as { readFileSync(p: string, e: 'utf8'): string }
const css = fs.readFileSync(new URL('../src/theme.css', (import.meta as unknown as { url: string }).url).pathname, 'utf8')
const themes = themeTokens(css)

const TEXT = 4.5
const UI = 3

const SURFACES = ['--color-base-100', '--color-base-200', '--surface-inset', '--surface-hover', '--surface-active']
const pairs: [fg: string, bg: string, floor: number][] = [
  // body and muted text on every surface it sits on
  ...SURFACES.flatMap((bg) => [['--color-base-content', bg, TEXT], ['--text-muted', bg, TEXT]] as [string, string, number][]),
  // each daisyUI colour with its -content
  ...['primary', 'secondary', 'accent', 'neutral', 'info', 'success', 'warning', 'error'].map(
    (c) => [`--color-${c}-content`, `--color-${c}`, TEXT] as [string, string, number],
  ),
  // severity and links as text on panels
  ...['primary', 'info', 'success', 'warning', 'error'].map((c) => [`--color-${c}`, '--color-base-100', TEXT] as [string, string, number]),
  // controls
  ['--border-control', '--color-base-100', UI],
  ['--focus-ring', '--color-base-100', UI],
  // the rail
  ['--rail-text', '--rail-surface', TEXT],
  ['--rail-text', '--rail-hover', TEXT],
  ['--rail-text-muted', '--rail-surface', TEXT],
  ['--rail-active-text', '--rail-active', TEXT],
  ['--rail-focus-ring', '--rail-surface', UI],
  // chart series on panels
  ...[1, 2, 3, 4, 5].map((n) => [`--series-${n}`, '--color-base-100', UI] as [string, string, number]),
]

describe.each(['houston-light', 'houston-dark'])('%s', (name) => {
  const t = themes[name] ?? {}

  it('is defined', () => expect(Object.keys(t).length).toBeGreaterThan(20))

  it.each(pairs)('%s on %s ≥ %s:1', (fg, bg, floor) => {
    expect(t[fg], `${fg} missing`).toBeTruthy()
    expect(t[bg], `${bg} missing`).toBeTruthy()
    const r = contrast(t[fg], t[bg])
    expect(r, `${fg} ${t[fg]} on ${bg} ${t[bg]} is ${r.toFixed(2)}:1`).toBeGreaterThanOrEqual(floor)
  })
})

describe('contrast', () => {
  it('matches known WCAG values', () => {
    expect(contrast('#000000', '#ffffff')).toBeCloseTo(21, 1)
    expect(contrast('#777777', '#ffffff')).toBeCloseTo(4.48, 1)
    expect(contrast('oklch(1 0 0)', '#ffffff')).toBeCloseTo(1, 2)
    expect(contrast('oklch(0 0 0)', '#fff')).toBeCloseTo(21, 1)
  })
})
