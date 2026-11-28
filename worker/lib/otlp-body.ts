// Reads an OTLP/HTTP request body with a size cap, on the wire and after gzip (so a small bomb can't blow up).

/** Largest body accepted, both as sent and decompressed. */
export const MAX_BODY = 8 * 1024 * 1024

export type Body = { ok: true; body: Uint8Array; wireBytes: number } | { ok: false; error: 'too_large' | 'bad_encoding' | 'unsupported_encoding' }

class TooLarge extends Error {}

/** Caps a stream at `max` bytes, counting them. */
function capped(max: number, count: (n: number) => void) {
  let n = 0
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, ctl) {
      n += chunk.byteLength
      count(n)
      if (n > max) ctl.error(new TooLarge())
      else ctl.enqueue(chunk)
    },
  })
}

export async function readBody(req: Request, max = MAX_BODY): Promise<Body> {
  const enc = (req.headers.get('content-encoding') ?? '').trim().toLowerCase()
  if (enc !== '' && enc !== 'identity' && enc !== 'gzip') return { ok: false, error: 'unsupported_encoding' }
  const len = Number(req.headers.get('content-length'))
  if (len > max) return { ok: false, error: 'too_large' }
  if (!req.body) return { ok: true, body: new Uint8Array(0), wireBytes: 0 }

  let wireBytes = 0
  let stream = req.body.pipeThrough(capped(max, (n) => (wireBytes = n)))
  if (enc === 'gzip') stream = stream.pipeThrough(new DecompressionStream('gzip') as unknown as TransformStream<Uint8Array, Uint8Array>).pipeThrough(capped(max, () => {}))
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    const reader = stream.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
      total += value.byteLength
    }
  } catch (e) {
    return { ok: false, error: e instanceof TooLarge ? 'too_large' : 'bad_encoding' }
  }
  const body = new Uint8Array(total)
  let o = 0
  for (const c of chunks) {
    body.set(c, o)
    o += c.byteLength
  }
  return { ok: true, body, wireBytes }
}
