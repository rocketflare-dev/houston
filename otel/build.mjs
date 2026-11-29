// Emits dist/ with tsc (tsconfig.build.json): one ESM module and one .d.ts per source file. tsc rewrites the
// `.ts` import specifiers in JS but not in declarations, so those are rewritten here.
import { execFileSync } from 'node:child_process'
import { readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

const here = new URL('./', import.meta.url).pathname
const dist = join(here, 'dist')
await rm(dist, { recursive: true, force: true })
const tsc = join(dirname(createRequire(import.meta.url).resolve('typescript/package.json')), 'bin', 'tsc')
execFileSync(process.execPath, [tsc, '-p', 'tsconfig.build.json'], { cwd: here, stdio: 'inherit' })
for (const file of await readdir(dist)) {
  if (!file.endsWith('.d.ts')) continue
  const path = join(dist, file)
  const text = await readFile(path, 'utf8')
  await writeFile(path, text.replace(/(from\s+'\.\/[\w-]+)\.ts'/g, "$1.js'"))
}
