import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { cloudflare } from '@cloudflare/vite-plugin'

// One Worker (Hono under /api) and the SPA (index.html) on one dev server.
export default defineConfig({
  plugins: [react(), tailwindcss(), cloudflare()],
})
