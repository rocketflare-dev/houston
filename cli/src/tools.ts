// Every CLI command and the MCP tool that does the same (worker/lib/mcp/tools/). The rule: a new command ships with its
// tool in the same change, and a new tool with its command, with the same arguments. cli/src/parity.test.ts and the edit
// hook (scripts/cli-parity.ts) fail on a command or tool missing here, a stale entry, or an argument only one of them has.

/** A tool is named after its command. One command may be two tools, when its flags turn a read into a write. */
export const COMMAND_TOOLS: Record<string, string | readonly string[]> = {
  whoami: 'whoami',
  overview: 'overview',

  'projects list': 'projects_list',
  'channels list': 'channels_list',
  'keys list': 'keys_list', // admins
  'users list': 'users_list', // admins

  'issues list': 'issues_list',
  'issues get': 'issues_get',
  'issues resolve': 'issues_resolve',
  'issues reopen': 'issues_reopen',
  'issues ignore': 'issues_ignore',
  'issues alerts': ['issues_alerts', 'issues_alerts_set'], // with a flag it changes the settings

  logs: 'logs',
  spans: 'spans',
  events: 'events',
  count: 'count',
  agg: 'agg',
  histogram: 'histogram',
  facets: 'facets',
  services: 'services',
  trace: 'trace',
  'trace-errors': 'trace_errors',
  'saved list': 'saved_list',
  'saved run': 'saved_run',
  'saved save': 'saved_save',
  'saved update': 'saved_update',
  'saved delete': 'saved_delete',
  ask: 'ask',

  'db candidates': 'db_candidates',
  'db queries': 'db_queries',
  'db query': 'db_query',
  llm: 'llm',
  prices: 'prices',

  'monitors list': 'monitors_list',
  'monitors get': 'monitors_get',
  'monitors events': 'monitors_events',
  'monitors test': 'monitors_test',
  'monitors series': 'monitors_series',
  'monitors create': 'monitors_create',
  'monitors edit': 'monitors_edit',
  'monitors delete': 'monitors_delete',
  'monitors mute': 'monitors_mute',
  'monitors unmute': 'monitors_unmute',

  'cube meta': 'cube_meta',
  'cube query': 'cube_query',
  'cube sql': 'cube_sql',
  'cube explain': 'cube_explain',

  'dashboards list': 'dashboards_list',
  'dashboards get': 'dashboards_get',
  'dashboards create': 'dashboards_create',
  'dashboards update': 'dashboards_update',
  'dashboards delete': 'dashboards_delete',
  'dashboards reset': 'dashboards_reset',
  'notebooks list': 'notebooks_list',
  'notebooks get': 'notebooks_get',
  'notebooks create': 'notebooks_create',
  'notebooks update': 'notebooks_update',
  'notebooks delete': 'notebooks_delete',
}

const MACHINE = 'about the CLI’s own machine or sign-in'
const INGEST = 'needs an ingest key, not a user'
const ADMIN = 'an admin write: left out by decision'
const SELF = 'a connection shouldn’t manage connections or the server’s own switch'

/** Commands with no tool, and why. */
export const NO_TOOL: Record<string, string> = {
  login: MACHINE,
  logout: MACHINE,
  'profiles list': MACHINE,
  'profiles use': MACHINE,
  'projects use': MACHINE,
  'skill install': MACHINE,
  'skill show': MACHINE,
  'tokens list': MACHINE,
  'tokens revoke': MACHINE,

  'send logs': INGEST,
  'send events': INGEST,
  'send spans': INGEST,
  'send metrics': INGEST,
  deploy: INGEST,

  tail: 'a stream without an end; logs and spans have the same rows 1 to 2 minutes later',
  'notebooks ask': 'streams another agent for minutes; the client queries the cubes itself',

  'projects create': ADMIN,
  'projects rename': ADMIN,
  'keys create': `${ADMIN}; the answer holds a raw key`,
  'keys revoke': ADMIN,
  'users invite': ADMIN,
  'users admin': ADMIN,
  'users unadmin': ADMIN,
  'users disable': ADMIN,
  'users enable': ADMIN,
  'users delete': ADMIN,
  'channels create': ADMIN,
  'channels edit': ADMIN,
  'channels delete': ADMIN,
  'channels test': ADMIN,

  'connections list': SELF,
  'connections revoke': SELF,
  'mcp status': SELF,
  'mcp enable': SELF,
  'mcp disable': SELF,
}

/** Flags without a tool argument, and why: `--flag` on every command, or `<command> --flag` on one. */
export const CLI_ONLY_OPTIONS: Record<string, string> = {
  '--url': 'prints a link for a person instead of running',
  '--spec': 'reads a file or stdin; a tool takes the fields themselves',
  'dashboards get --config': 'only changes what a terminal shows; the tool’s answer has the config',
  'notebooks get --config': 'only changes what a terminal shows; the tool’s answer has the config',
}
