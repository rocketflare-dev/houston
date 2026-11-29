// Bundles src/cli.ts (and the ../shared/ code it imports) into one dependency-free dist/cli.js with a shebang.
import { build } from 'esbuild'
import { chmod, rm } from 'node:fs/promises'

const outfile = new URL('./dist/cli.js', import.meta.url).pathname
await rm(new URL('./dist/', import.meta.url), { recursive: true, force: true })
await build({
  entryPoints: [new URL('./src/cli.ts', import.meta.url).pathname],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  minifyWhitespace: true,
  legalComments: 'none',
  loader: { '.md': 'text' },
  // commander is CommonJS: give the bundle a require for its node: builtins
  banner: { js: "#!/usr/bin/env node\nimport { createRequire as __houstonRequire } from 'node:module'\nconst require = __houstonRequire(import.meta.url)" },
  logLevel: 'warning',
})
await chmod(outfile, 0o755)
