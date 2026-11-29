import { existsSync, readFileSync } from 'node:fs'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { cloudflare } from '@cloudflare/vite-plugin'

/** DEV_STREAM_<BINDING>=<stream id> lines from .dev.vars (gitignored): dev sends ingest to those real streams. */
function devStreams(): Record<string, string> {
  const path = new URL('.dev.vars', import.meta.url)
  if (!existsSync(path)) return {}
  const out: Record<string, string> = {}
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = /^\s*DEV_STREAM_([A-Z]+)\s*=\s*([0-9a-f]{32})\s*$/.exec(line)
    if (m) out[m[1]] = m[2]
  }
  return out
}

// One Worker (Hono under /api, ingest under /v1) and the SPA (index.html) on one dev server.
export default defineConfig(({ command }) => {
  const streams = command === 'serve' ? devStreams() : {}
  return {
    plugins: [
      react(),
      tailwindcss(),
      cloudflare({
        // npm run deploy builds from the generated production config (scripts/deploy-config.ts); otherwise wrangler.jsonc
        configPath: process.env.WRANGLER_CONFIG || undefined,
        // dev only: pipelines with a DEV_STREAM_* id become remote bindings to that stream; the rest stay local
        // stand-ins. Edited in place: a returned config is merged with defu, which would append to the array.
        config: (cfg) => {
          for (const p of cfg.pipelines) if (streams[p.binding]) Object.assign(p, { stream: streams[p.binding], remote: true })
        },
      }),
    ],
  }
})
