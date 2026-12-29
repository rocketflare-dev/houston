// The CLI parity check, fast enough for an edit hook: bundles the real Worker app and the CLI's command tree with
// esbuild (the Worker's imports aren't runnable by node as they are), then compares routes, commands and MCP tools
// (cli/src/parity.ts). Silent and exit 0 when every route has its command and every command its tool. The MCP SDK is
// neither bundled nor loaded: the Worker imports it on /mcp's first request.
//   node --experimental-strip-types scripts/cli-parity.ts          # by hand: exit 1 on gaps
//   ... scripts/cli-parity.ts --hook                                 # Claude Code PostToolUse: reads the hook's JSON on
//                                                                    # stdin, checks only after worker/ or cli/src/ edits,
//                                                                    # exit 2 with the gaps on stderr (shown to the agent)
import { build } from 'esbuild'
import { mkdir } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

const root = new URL('..', import.meta.url).pathname
const hook = process.argv.includes('--hook')

async function stdin(): Promise<string> {
  if (process.stdin.isTTY) return ''
  let s = ''
  for await (const c of process.stdin) s += c
  return s
}

if (hook) {
  let path = ''
  try {
    const input = JSON.parse((await stdin()) || '{}') as { tool_input?: { file_path?: string } }
    path = input.tool_input?.file_path ?? ''
  } catch {
    // not JSON: check anyway
    path = 'worker/'
  }
  const rel = path.startsWith(root) ? path.slice(root.length) : path
  if (!/^(worker\/|cli\/src\/)/.test(rel)) process.exit(0)
}

const outdir = `${root}node_modules/.cache/houston`
await mkdir(outdir, { recursive: true })
const outfile = `${outdir}/cli-parity.mjs`
const entry = `
import { app } from './worker/index'
import { ingest } from './worker/ingest'
import { TOOLS } from './worker/lib/mcp/tools'
import { appRoutes, formatGaps, formatToolGaps, hasGaps, hasToolGaps, parityGaps, toolGaps } from './cli/src/parity.ts'
import { buildProgram, commandNames, commandShapes } from './cli/src/program.ts'
const program = buildProgram()
const g = parityGaps(appRoutes([...app.routes, ...ingest.routes]), commandNames(program))
const t = toolGaps(commandShapes(program), TOOLS.map((t) => ({ name: t.name, args: Object.keys(t.input.shape) })))
export const report = [hasGaps(g) && formatGaps(g), hasToolGaps(t) && formatToolGaps(t)].filter(Boolean).join('\\n\\n')
`
try {
  await build({
    stdin: { contents: entry, resolveDir: root, loader: 'ts' },
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile,
    packages: 'external',
    alias: { 'cloudflare:workers': `${root}worker/lib/test-cloudflare-workers.ts` },
    loader: { '.md': 'text' },
    logLevel: 'silent',
  })
} catch (e) {
  // a file mid-edit that doesn't parse yet: say so, but don't block on it
  process.stderr.write(`cli-parity: could not bundle the app (${(e as Error).message.split('\n')[0]})\n`)
  process.exit(hook ? 0 : 1)
}
const { report } = (await import(`${pathToFileURL(outfile).href}?t=${Date.now()}`)) as { report: string }
if (report) {
  process.stderr.write(report + '\n')
  process.exit(hook ? 2 : 1)
}
