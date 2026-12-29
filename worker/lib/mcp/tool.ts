// What an MCP tool is, and the arguments tools share. A tool is a CLI command with the same arguments: option names in
// snake_case, checked and turned into a request by the same code (shared/). No SDK import: the parity check loads the
// tools (scripts/cli-parity.ts).
import { z } from 'zod'
import { ALL_PROJECTS } from '../../../shared/project-scope'
import type { Api } from './api'
import { ToolError } from './errors'

export type Tool = {
  /** the command's name, spaces and hyphens as underscores */
  name: string
  title: string
  /** for a model choosing among all of them: when to use it, and what to call next */
  description: string
  /** strict: an unknown argument is refused */
  input: z.ZodObject
  /** changes something other people see: needs the mcp:write scope */
  writes: boolean
  /** a write that overwrites or deletes, rather than adds */
  destructive?: boolean
  /** a write that does nothing more when repeated */
  idempotent?: boolean
  /** listed for admins only */
  admin?: boolean
  run(api: Api, args: never): Promise<unknown>
}

export const tool = <S extends z.ZodRawShape>(t: Omit<Tool, 'input' | 'run'> & { input: S; run(api: Api, args: z.output<z.ZodObject<S>>): Promise<unknown> }): Tool => ({ ...t, input: z.strictObject(t.input) }) as Tool

/** Ends every write's description. */
export const ON_REQUEST = 'The whole team shares this: only when the user asked for it.'

// --- arguments: what the shared code takes is text, as typed in a shell; a model may send numbers and arrays ---

const orNumber = (v: unknown) => (typeof v === 'number' ? String(v) : v)
export const text = (description: string) => z.preprocess(orNumber, z.string()).describe(description)
/** Shown as a number, handed on as text. */
export const number = (description: string) =>
  z
    .preprocess((v) => (typeof v === 'string' && v.trim() !== '' ? Number(v) : v), z.number())
    .transform(String)
    .describe(description)
export const flag = (description: string) => z.boolean().describe(description)
/** `a,b`, or an array of them. */
export const commas = (description: string) => z.preprocess((v) => (Array.isArray(v) ? v.join(',') : v), z.string()).describe(description)
export const strings = (description: string) => z.preprocess((v) => (typeof v === 'string' ? [v] : v), z.array(z.string())).describe(description)
/** A JSON object; its text will do. */
export const json = (description: string) =>
  z
    .preprocess((v) => {
      if (typeof v !== 'string') return v
      try {
        return JSON.parse(v) as unknown
      } catch {
        return v
      }
    }, z.record(z.string(), z.unknown()))
    .describe(description)

export const projectArg = { project: text('project slug (see projects_list)').optional() }
export const allProjectsArg = { all_projects: flag('every project instead of one').optional() }
export const windowArgs = (def: string, max = '30d') => ({
  since: text(`the last 15m, 2h, 1d… (default ${def}, at most ${max})`).optional(),
  from: text('instead of since: start, as ISO time, epoch ms or a duration ago (2h)').optional(),
  to: text('end (default now)').optional(),
})
export const filtersArg = { filters: strings('all must match, e.g. ["severity=ERROR,FATAL", "service=api", "duration_ns>500ms", "attr.user.id?"]').optional() }
export const searchArg = { search: text('free text: a substring of the body (logs) or span name').optional() }
export const signalArg = { signal: text('logs (default) or spans').optional() }

/** The one project a tool works in. */
export function projectOf(a: { project?: string }): string {
  if (!a.project) throw new ToolError('project_required', 'This tool needs a project.', 'Pass project; projects_list has the slugs.')
  return a.project
}
/** For a tool with all_projects: `*` with it. */
export function projectsOf(a: { project?: string; all_projects?: boolean }): string {
  if (a.all_projects && a.project) throw new ToolError('invalid_arguments', 'project or all_projects, not both.')
  if (!a.all_projects && !a.project) throw new ToolError('project_required', 'This tool needs a project.', 'Pass project (projects_list has the slugs), or all_projects: true.')
  return a.all_projects ? ALL_PROJECTS : a.project!
}

export const enc = encodeURIComponent
