import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: { include: ['shared/**/*.test.ts', 'worker/lib/**/*.test.ts'] },
})
