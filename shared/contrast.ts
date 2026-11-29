// WCAG 2.x contrast for the colour forms src/theme.css uses: oklch(L C H) and #rgb/#rrggbb.

type Rgb = [number, number, number] // linear sRGB, 0..1

function fromHex(s: string): Rgb | null {
  const m = s.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i)
  if (!m) return null
  const h = m[1].length === 3 ? [...m[1]].map((c) => c + c).join('') : m[1]
  const srgb = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255)
  return srgb.map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)) as Rgb
}

function fromOklch(s: string): Rgb | null {
  const m = s.match(/^oklch\(\s*([\d.]+)(%?)\s+([\d.]+)\s+([\d.]+)\s*\)$/i)
  if (!m) return null
  const L = Number(m[1]) / (m[2] ? 100 : 1)
  const C = Number(m[3])
  const h = (Number(m[4]) * Math.PI) / 180
  const a = C * Math.cos(h)
  const b = C * Math.sin(h)
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const mm = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s3 = (L - 0.0894841775 * a - 1.291485548 * b) ** 3
  const rgb: Rgb = [
    4.0767416621 * l - 3.3077115913 * mm + 0.2309699292 * s3,
    -1.2684380046 * l + 2.6097574011 * mm - 0.3413193965 * s3,
    -0.0041960863 * l - 0.7034186147 * mm + 1.707614701 * s3,
  ]
  return rgb.map((c) => Math.min(1, Math.max(0, c))) as Rgb
}

/** OKLab distance (ΔEok) between two oklch() colours: about 0.02 is just noticeable. */
export function deltaEok(x: string, y: string): number {
  const lab = (s: string) => {
    const m = s.trim().match(/^oklch\(\s*([\d.]+)(%?)\s+([\d.]+)\s+([\d.]+)\s*\)$/i)
    if (!m) throw new Error(`deltaEok takes oklch(): ${s}`)
    const h = (Number(m[4]) * Math.PI) / 180
    return [Number(m[1]) / (m[2] ? 100 : 1), Number(m[3]) * Math.cos(h), Number(m[3]) * Math.sin(h)]
  }
  const [a, b] = [lab(x), lab(y)]
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
}

export function luminance(colour: string): number {
  const rgb = fromHex(colour.trim()) ?? fromOklch(colour.trim())
  if (!rgb) throw new Error(`unsupported colour: ${colour}`)
  return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]
}

export function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p)
  return (x + 0.05) / (y + 0.05)
}

/**
 * Custom properties of each theme in a stylesheet: the daisyUI `@plugin "daisyui/theme"` block named `name`,
 * plus any `[data-theme="name"]` block, over the `:root` tokens every theme shares. Values are as written (comments stripped).
 */
export function themeTokens(css: string): Record<string, Record<string, string>> {
  const src = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const out: Record<string, Record<string, string>> = {}
  const add = (name: string, body: string) => {
    const t = (out[name] ??= {})
    for (const m of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) t[m[1]] = m[2].trim()
  }
  for (const m of src.matchAll(/@plugin\s+"daisyui\/theme"\s*\{([^}]*)\}/g)) {
    const name = m[1].match(/name:\s*"([^"]+)"/)?.[1]
    if (name) add(name, m[1])
  }
  for (const m of src.matchAll(/\[data-theme="([^"]+)"\]\s*\{([^}]*)\}/g)) add(m[1], m[2])
  const root = [...src.matchAll(/:root\s*\{([^}]*)\}/g)].flatMap((m) => [...m[1].matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)])
  for (const name of Object.keys(out)) for (const m of root) out[name][m[1]] ??= m[2].trim()
  return out
}
