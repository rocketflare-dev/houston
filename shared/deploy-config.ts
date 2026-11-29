// The deploy config: wrangler.jsonc (tracked, placeholders) with a local overlay (deploy.jsonc, gitignored) on top.
// scripts/deploy-config.ts writes the result to wrangler.production.jsonc, which npm run deploy builds from.

type Json = null | boolean | number | string | Json[] | { [k: string]: Json }
export type Config = { [k: string]: Json }

/** JSON with // and /* comments and trailing commas (wrangler.jsonc's dialect). */
export function parseJsonc(text: string): Json {
  let out = ''
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === '"') {
      const start = i
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === '\\') i++
      out += text.slice(start, i + 1)
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++
      out += '\n'
    } else if (c === '/' && text[i + 1] === '*') {
      i = text.indexOf('*/', i + 2)
      if (i < 0) throw new Error('unterminated comment')
      i++
    } else out += c
  }
  // second pass, comments gone: drop trailing commas outside strings
  let clean = ''
  for (let i = 0; i < out.length; i++) {
    const c = out[i]
    if (c === '"') {
      const start = i
      for (i++; i < out.length && out[i] !== '"'; i++) if (out[i] === '\\') i++
      clean += out.slice(start, i + 1)
    } else if (c === ',' && /^\s*[}\]]/.test(out.slice(i + 1))) continue
    else clean += c
  }
  return JSON.parse(clean)
}

const isObject = (v: Json | undefined): v is Config => typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * The overlay on the base: `vars` is merged key by key (so a var added to wrangler.jsonc reaches production with its
 * default), every other key the overlay names replaces the base's whole value (arrays included). Keys starting with
 * `$` (like `$schema`) are ignored.
 */
export function applyOverlay(base: Config, overlay: Config): Config {
  const out: Config = { ...base }
  for (const [k, v] of Object.entries(overlay)) {
    if (k.startsWith('$')) continue
    out[k] = k === 'vars' && isObject(v) && isObject(base.vars) ? { ...base.vars, ...v } : v
  }
  return out
}

/** Values still unfilled after the overlay: wrangler.jsonc's all-zero ids and the example's `<...>` slots. */
export function placeholders(config: Config): string[] {
  const found: string[] = []
  const walk = (v: Json, path: string) => {
    if (typeof v === 'string' && /^0{8}-0{4}-0{4}-0{4}-0{11}\d$|^0{31}\d$|^<.*>$/.test(v)) found.push(path)
    else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`))
    else if (isObject(v)) for (const [k, x] of Object.entries(v)) walk(x, path ? `${path}.${k}` : k)
  }
  walk(config, '')
  return found
}
