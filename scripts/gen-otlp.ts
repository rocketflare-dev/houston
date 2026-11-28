// Regenerates shared/otlp/gen/ (protobuf types for the OTLP collector requests) from opentelemetry-proto.
// The output is committed, so builds need neither buf nor the network. Run after bumping TAG:
//   node --experimental-strip-types scripts/gen-otlp.ts
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const TAG = 'v1.11.1'
const root = new URL('..', import.meta.url).pathname
const out = join(root, 'shared/otlp/gen')
const src = mkdtempSync(join(tmpdir(), 'otlp-proto-'))
const run = (cmd: string, args: string[], cwd = root) => execFileSync(cmd, args, { cwd, stdio: 'inherit' })

try {
  run('git', ['-c', 'advice.detachedHead=false', 'clone', '--quiet', '--depth', '1', '--branch', TAG, 'https://github.com/open-telemetry/opentelemetry-proto', src])
  rmSync(out, { recursive: true, force: true })
  const template = {
    version: 'v2',
    plugins: [{ local: join(root, 'node_modules/.bin/protoc-gen-es'), out, opt: ['target=ts', 'import_extension=ts'] }],
  }
  run(join(root, 'node_modules/.bin/buf'), [
    'generate', src,
    '--template', JSON.stringify(template),
    '--path', join(src, 'opentelemetry/proto/collector/logs/v1/logs_service.proto'),
    '--path', join(src, 'opentelemetry/proto/collector/trace/v1/trace_service.proto'),
    '--path', join(src, 'opentelemetry/proto/collector/metrics/v1/metrics_service.proto'),
    '--include-imports',
  ], src)
  console.log(`generated ${out} from opentelemetry-proto ${TAG}`)
} finally {
  rmSync(src, { recursive: true, force: true })
}
