import { defineConfig } from 'vitest/config'

export default defineConfig({
  // worker/index.ts exports the Tail Durable Object, whose base class only exists in workerd
  resolve: { alias: { 'cloudflare:workers': new URL('./worker/lib/test-cloudflare-workers.ts', import.meta.url).pathname } },
  test: { include: ['shared/**/*.test.ts', 'worker/lib/**/*.test.ts', 'cli/src/**/*.test.ts', 'otel/test/**/*.test.ts'] },
})
