// The houston CLI's entry point (bundled to dist/cli.js by build.mjs).
import chalk from 'chalk'
import { buildProgram } from './program.ts'

// https://no-color.org: chalk only looks at the terminal
if (process.env.NO_COLOR) chalk.level = 0

// `houston tail | head`: the reader went away, which is a normal way to stop
process.stdout.on('error', (e: NodeJS.ErrnoException) => {
  if (e.code === 'EPIPE') process.exit(0)
  throw e
})

await buildProgram().parseAsync(process.argv)
