// WCAG AA over the colours src/theme.css actually declares, in both themes.
import { describe, expect, it } from 'vitest'
import { contrast, deltaEok, mixOklab, themeTokens, toHex } from './contrast.ts'
import { SPAN_CATEGORIES } from './span-types.ts'

// dynamic so the app/worker tsconfigs (no node types) still typecheck this file
const fs = (await import('node:' + 'fs')) as { readFileSync(p: string, e: 'utf8'): string }
const css = fs.readFileSync(new URL('../src/theme.css', (import.meta as unknown as { url: string }).url).pathname, 'utf8')
const themes = themeTokens(css)

const TEXT = 4.5
const UI = 3
// body and muted text sit well above AA on the blue surfaces: the dark blues read dim at 4.5
const READ = 7
const RAIL = 9

const SURFACES = ['--color-base-100', '--color-base-200', '--surface-inset', '--surface-hover', '--surface-active', '--surface-raised', '--surface-raised-hover']
const BANDS = ['--band-ok', '--band-problem', '--band-unknown']
const pairs: [fg: string, bg: string, floor: number][] = [
  // body and muted text on every surface it sits on
  ...SURFACES.flatMap((bg) => [['--color-base-content', bg, READ], ['--text-muted', bg, READ]] as [string, string, number][]),
  // each daisyUI colour with its -content
  ...['primary', 'secondary', 'accent', 'neutral', 'info', 'success', 'warning', 'error'].map(
    (c) => [`--color-${c}-content`, `--color-${c}`, TEXT] as [string, string, number],
  ),
  // severity and links as text on panels
  ...['primary', 'info', 'success', 'warning', 'error'].map((c) => [`--color-${c}`, '--color-base-100', TEXT] as [string, string, number]),
  // state text on the status lines (the tail's connection state, dropped counts)
  ...['success', 'warning', 'error'].map((c) => [`--color-${c}`, '--color-base-200', TEXT] as [string, string, number]),
  // severity in result rows: hovered and selected too
  ...['info', 'warning', 'error'].flatMap((c) => ['--surface-hover', '--surface-active'].map((bg) => [`--color-${c}`, bg, TEXT] as [string, string, number])),
  // a resolved issue in the list, hovered
  ['--color-success', '--surface-hover', TEXT],
  // service colours and the error bar in the waterfall, on hovered and selected rows
  ...[1, 2, 3, 4, 5, 'error'].flatMap((n) => ['--surface-hover', '--surface-active'].map((bg) => [typeof n === 'number' ? `--series-${n}` : '--color-error', bg, UI] as [string, string, number])),
  // the SQL block in the span drawer: keywords and params on the inset surface
  ...['primary', 'info'].map((c) => [`--color-${c}`, '--surface-inset', TEXT] as [string, string, number]),
  // controls
  ['--border-control', '--color-base-100', UI],
  ['--focus-ring', '--color-base-100', UI],
  // the settings nav's current item: its primary edge on the selected tint
  ['--color-primary', '--surface-active', UI],
  ['--focus-ring', '--surface-active', UI],
  // overlays (drawers, popovers, modals): their edge stands off the page; values and links in them read
  ['--border-raised', '--color-base-100', UI],
  ['--border-raised', '--surface-raised', UI],
  ...['primary', 'info', 'success', 'warning', 'error'].map((c) => [`--color-${c}`, '--surface-raised', TEXT] as [string, string, number]),
  ['--focus-ring', '--surface-raised', UI],
  // the rail
  ['--rail-heading', '--rail-surface', RAIL],
  ['--rail-text', '--rail-surface', RAIL],
  ['--rail-text', '--rail-hover', RAIL],
  ['--rail-text-muted', '--rail-surface', RAIL],
  ['--rail-active-text', '--rail-active', READ],
  ['--rail-focus-ring', '--rail-surface', UI],
  // the current page stands out from the rail as a block, not just by its text
  ['--rail-active', '--rail-surface', UI],
  ['--rail-text-muted', '--rail-hover', READ],
  // Home's status band in each tone: text, the error under the ask box, chips, and the ask field set into it (prompt,
  // text, edge, button, focus ring)
  ...BANDS.flatMap((b) => [
    [`${b}-text`, `${b}-surface`, READ],
    [`${b}-text`, `${b}-field`, READ],
    [`${b}-text`, `${b}-chip`, READ],
    [`${b}-text-muted`, `${b}-surface`, TEXT],
    [`${b}-text-muted`, `${b}-field`, TEXT],
    [`${b}-text-muted`, `${b}-chip`, TEXT],
    [`${b}-error`, `${b}-surface`, TEXT],
    [`${b}-control`, `${b}-surface`, UI],
    [`${b}-control`, `${b}-field`, UI],
    [`${b}-control`, `${b}-chip`, UI],
    [`${b}-accent`, `${b}-surface`, TEXT],
    [`${b}-accent`, `${b}-field`, TEXT],
    [`${b}-accent-text`, `${b}-accent`, READ],
  ] as [string, string, number][]),
  // the logo's dish, the bulk of the mark, where the mark sits: the sign-in panels and the rail
  ['--logo-dish', '--color-base-100', UI],
  ['--logo-dish', '--rail-surface', UI],
  // chart series on panels
  ...[1, 2, 3, 4, 5].map((n) => [`--series-${n}`, '--color-base-100', UI] as [string, string, number]),
  // drizzle-cube (dashboards): text and muted text on its surfaces, actions, state text on its tints, member chips
  ...['--dc-surface', '--dc-surface-secondary', '--dc-surface-tertiary', '--dc-surface-hover', '--dc-card-bg', '--dc-accent-bg', '--dc-muted-bg'].flatMap(
    (bg) => [['--dc-text', bg, READ], ['--dc-text-secondary', bg, READ], ['--dc-text-muted', bg, READ]] as [string, string, number][],
  ),
  ['--dc-primary', '--dc-surface', TEXT],
  ['--dc-primary', '--dc-surface-secondary', TEXT],
  ['--dc-primary-content', '--dc-primary', TEXT],
  ['--dc-primary-content', '--dc-primary-hover', TEXT],
  ['--dc-accent-text', '--dc-accent', TEXT],
  ['--dc-accent-text', '--dc-accent-hover', TEXT],
  ['--dc-border-secondary', '--dc-surface', UI],
  ...['success', 'warning', 'error', 'info'].flatMap((c) => [[`--dc-${c}`, `--dc-${c}-bg`, TEXT], [`--dc-${c}`, '--dc-surface', TEXT]] as [string, string, number][]),
  ['--dc-danger', '--dc-danger-bg', TEXT],
  ...['measure', 'dimension', 'time-dimension', 'filter'].flatMap((k) => [[`--dc-${k}-text`, `--dc-${k}-bg`, TEXT], [`--dc-${k}-border`, '--dc-surface', UI]] as [string, string, number][]),
  // the chart palette's extra series (dashboards only) on panels and tooltips
  ...[6, 7, 8].flatMap((n) => ['--color-base-100', '--surface-inset'].map((bg) => [`--series-${n}`, bg, UI] as [string, string, number])),
  // span types: the waterfall bar edge and icons on rows (plain, hovered, selected) and the legend on panels
  ...SPAN_CATEGORIES.flatMap((c) => ['--color-base-100', '--surface-hover', '--surface-active'].map((bg) => [`--span-${c}`, bg, UI] as [string, string, number])),
]

/** A `--bar-fill` / `--bar-hatch` percentage as 0…1. */
const pct = (v: string | undefined) => Number.parseFloat(v ?? '') / 100

describe.each(['houston-light', 'houston-dark'])('%s', (name) => {
  const t = themes[name] ?? {}

  it('is defined', () => expect(Object.keys(t).length).toBeGreaterThan(20))

  it.each(pairs)('%s on %s ≥ %s:1', (fg, bg, floor) => {
    expect(t[fg], `${fg} missing`).toBeTruthy()
    expect(t[bg], `${bg} missing`).toBeTruthy()
    const r = contrast(t[fg], t[bg])
    expect(r, `${fg} ${t[fg]} on ${bg} ${t[bg]} is ${r.toFixed(2)}:1`).toBeGreaterThanOrEqual(floor)
  })

  it('Home’s band, in every tone, stands apart from the rail, the canvas, the panels (ΔEok ≥ 0.12) and the other tones (≥ 0.1)', () => {
    for (const b of BANDS) {
      for (const next of ['--rail-surface', '--color-base-200', '--color-base-100']) expect(deltaEok(t[`${b}-surface`], t[next]), `${b} beside ${next}`).toBeGreaterThanOrEqual(0.12)
      for (const o of BANDS) if (o !== b) expect(deltaEok(t[`${b}-surface`], t[`${o}-surface`]), `${b} beside ${o}`).toBeGreaterThanOrEqual(0.1)
    }
  })

  it('Home’s request bars stand off the card', () => {
    expect(contrast(mixOklab(t['--series-1'], t['--color-base-100'], pct(t['--hour-fill'])), t['--color-base-100'])).toBeGreaterThanOrEqual(UI)
  })

  // services sit side by side in the waterfall and stacked charts (dashboards use all eight): every pair must be told apart
  it('series steps are clearly distinct from each other (ΔEok ≥ 0.1)', () => {
    for (let i = 1; i <= 8; i++)
      for (let j = i + 1; j <= 8; j++) {
        const d = deltaEok(t[`--series-${i}`], t[`--series-${j}`])
        expect(d, `--series-${i} vs --series-${j}: ΔEok ${d.toFixed(3)}`).toBeGreaterThanOrEqual(0.1)
      }
  })

  const spans = SPAN_CATEGORIES.map((c) => `--span-${c}`)
  it('span types are clearly distinct from each other (ΔEok ≥ 0.1)', () => {
    for (let i = 0; i < spans.length; i++)
      for (let j = i + 1; j < spans.length; j++) {
        const d = deltaEok(t[spans[i]], t[spans[j]])
        expect(d, `${spans[i]} vs ${spans[j]}: ΔEok ${d.toFixed(3)}`).toBeGreaterThanOrEqual(0.1)
      }
  })

  // an error span keeps its red outline over any type colour: no type may read as the error state
  it.each(spans)('%s is far from the error colour (ΔEok ≥ 0.12)', (c) => {
    const d = deltaEok(t[c], t['--color-error'])
    expect(d, `${c} vs --color-error: ΔEok ${d.toFixed(3)}`).toBeGreaterThanOrEqual(0.12)
  })

  // the bar is a tint of its tone over base-100 (src/index.css .wf-bar), hatched in the tone where it has self time;
  // in Type mode the duration label sits on it when it fits (in Service mode it stays outside the bar)
  const tint = (c: string) => mixOklab(t[c], t['--color-base-100'], pct(t['--bar-fill']))
  it.each(spans)('body text on the %s bar tint ≥ 4.5:1, plain and hatched', (c) => {
    const hatched = mixOklab(t[c], tint(c), pct(t['--bar-hatch']))
    const plain = contrast(t['--color-base-content'], tint(c))
    const over = contrast(t['--color-base-content'], hatched)
    expect(plain, `text on ${c} tint is ${plain.toFixed(2)}:1`).toBeGreaterThanOrEqual(TEXT)
    expect(over, `text on hatched ${c} is ${over.toFixed(2)}:1`).toBeGreaterThanOrEqual(TEXT)
  })

  // a tint must not wash out the bar: its strong edge still marks it on the row
  it.each([...spans, ...[1, 2, 3, 4, 5].map((n) => `--series-${n}`)])('the %s edge on its own tint ≥ 1.5:1', (c) => {
    expect(contrast(t[c], tint(c))).toBeGreaterThanOrEqual(1.5)
  })

  // pale tints sit side by side: neighbouring types must still read as different
  it('span type tints are told apart (ΔEok ≥ 0.035)', () => {
    for (let i = 0; i < spans.length; i++)
      for (let j = i + 1; j < spans.length; j++) {
        const d = deltaEok(tint(spans[i]), tint(spans[j]))
        expect(d, `${spans[i]} vs ${spans[j]} tints: ΔEok ${d.toFixed(3)}`).toBeGreaterThanOrEqual(0.035)
      }
  })
})

describe('contrast', () => {
  it('matches known WCAG values', () => {
    expect(contrast('#000000', '#ffffff')).toBeCloseTo(21, 1)
    expect(contrast('#777777', '#ffffff')).toBeCloseTo(4.48, 1)
    expect(contrast('oklch(1 0 0)', '#ffffff')).toBeCloseTo(1, 2)
    expect(contrast('oklch(0 0 0)', '#fff')).toBeCloseTo(21, 1)
  })

  it('ΔEok reads hex as well as oklch', () => {
    expect(deltaEok('#ffffff', 'oklch(1 0 0)')).toBeLessThan(0.001)
    expect(deltaEok('#000000', 'oklch(0 0 0)')).toBeLessThan(0.001)
  })

  it('toHex gives sRGB hex for oklch and hex', () => {
    expect(toHex('oklch(1 0 0)')).toBe('#ffffff')
    expect(toHex('oklch(0 0 0)')).toBe('#000000')
    expect(toHex('#AbC')).toBe('#aabbcc')
    expect(deltaEok(toHex('oklch(0.52 0.13 35)'), 'oklch(0.52 0.13 35)')).toBeLessThan(0.01)
  })

  it('themeTokens resolves var() aliases', () => {
    const t = themeTokens('[data-theme="x"] { --a: #fff; --b: var(--a); --c: var(--b); }')
    expect(t.x['--c']).toBe('#fff')
  })

  it('mixOklab blends in OKLab', () => {
    expect(deltaEok(mixOklab('oklch(0.4 0 0)', 'oklch(0.8 0 0)', 0.5), 'oklch(0.6 0 0)')).toBeLessThan(1e-4)
  })

  it('ΔEok is the OKLab distance', () => {
    expect(deltaEok('oklch(0.5 0.1 35)', 'oklch(0.5 0.1 35)')).toBe(0)
    expect(deltaEok('oklch(0.5 0 0)', 'oklch(0.6 0 0)')).toBeCloseTo(0.1, 6)
    expect(deltaEok('oklch(0.5 0.1 0)', 'oklch(0.5 0.1 180)')).toBeCloseTo(0.2, 6)
  })
})
