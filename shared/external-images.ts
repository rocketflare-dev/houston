// Notebook and dashboard markdown may not load images from elsewhere: a model can be steered by data it read into
// writing one whose URL carries that data out. The CSP blocks the load; the page shows such an image as a link.

/** The text an image from another origin shows instead ("[image: host]"), or null when it may load (same origin, data:). */
export function externalImageLabel(src: string, origin: string): string | null {
  let u: URL
  try {
    u = new URL(src, origin)
  } catch {
    return '[image]'
  }
  if (u.protocol === 'data:' || u.origin === origin) return null
  return u.host ? `[image: ${u.host}]` : '[image]'
}
