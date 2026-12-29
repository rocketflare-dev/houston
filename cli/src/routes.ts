// Every API route (method + path, as Hono registers it) and the CLI command that calls it. The rule: every route ships
// with its command in the same change. cli/src/parity.test.ts (and the edit hook, scripts/cli-parity.ts) fail when a
// route of the real app is missing here, when an entry names a route that no longer exists, or when a command named
// here isn't in the CLI's tree. Several routes may share a command.

export const ROUTE_COMMANDS: Record<string, string> = {
  // auth
  'GET /api/auth/me': 'whoami',
  'POST /api/auth/logout': 'logout',
  'POST /api/auth/cli/start': 'login',
  'POST /api/auth/cli/poll': 'login',
  'GET /api/cli-tokens': 'tokens list',
  'DELETE /api/cli-tokens/:id': 'tokens revoke',

  // the MCP server: connected apps, and its switch
  'GET /api/connections': 'connections list',
  'DELETE /api/connections/:id': 'connections revoke',
  'GET /api/admin/mcp': 'mcp status',
  'PUT /api/admin/mcp': 'mcp enable', // and mcp disable

  // every project at a glance
  'GET /api/overview': 'overview',

  // projects and keys
  'GET /api/projects': 'projects list',
  'GET /api/admin/projects': 'projects list',
  'POST /api/admin/projects': 'projects create',
  'PATCH /api/admin/projects/:ref': 'projects rename',
  'GET /api/admin/projects/:ref': 'keys list',
  'POST /api/admin/projects/:ref/keys': 'keys create',
  'DELETE /api/admin/projects/:ref/keys/:keyId': 'keys revoke',

  // users
  'GET /api/admin/users': 'users list',
  'POST /api/admin/users': 'users invite',
  'POST /api/admin/users/:id/admin': 'users admin',
  'POST /api/admin/users/:id/disable': 'users disable',
  'POST /api/admin/users/:id/enable': 'users enable',
  'DELETE /api/admin/users/:id': 'users delete',

  // search
  'POST /api/query': 'logs',
  'POST /api/query/histogram': 'histogram',
  'POST /api/query/ask': 'ask',
  'GET /api/traces/:traceId': 'trace',
  'POST /api/traces/errors': 'trace-errors',
  'GET /api/facets/:field': 'facets',
  'GET /api/services': 'services',
  'GET /api/events': 'events',
  'GET /api/saved-queries': 'saved list',
  'POST /api/saved-queries': 'saved save',
  'PATCH /api/saved-queries/:id': 'saved update',
  'DELETE /api/saved-queries/:id': 'saved delete',

  // database statements
  'GET /api/db/queries': 'db candidates',
  'GET /api/db/statements/:hash': 'db query',

  // model calls
  'GET /api/llm/usage': 'llm',
  'GET /api/llm/prices': 'prices',

  // semantic layer (X-Houston-Project from --project; without it every project)
  'GET /api/cube/meta': 'cube meta',
  'GET /api/cube/load': 'cube query',
  'POST /api/cube/load': 'cube query',
  'GET /api/cube/sql': 'cube sql',
  'POST /api/cube/dry-run': 'cube sql',
  'POST /api/cube/explain': 'cube explain',
  'POST /api/cube/agent/chat': 'notebooks ask',

  // dashboards and notebooks (scope in the body; ?project= / ?scope= / ?owner= filter the list)
  'GET /api/dashboards': 'dashboards list',
  'POST /api/dashboards': 'dashboards create',
  'GET /api/dashboards/:id': 'dashboards get',
  'PATCH /api/dashboards/:id': 'dashboards update',
  'DELETE /api/dashboards/:id': 'dashboards delete',
  'POST /api/dashboards/:id/reset': 'dashboards reset',
  'GET /api/notebooks': 'notebooks list',
  'POST /api/notebooks': 'notebooks create',
  'GET /api/notebooks/:id': 'notebooks get',
  'PATCH /api/notebooks/:id': 'notebooks update',
  'DELETE /api/notebooks/:id': 'notebooks delete',

  // tail
  'GET /api/tail': 'tail',

  // monitors
  'GET /api/monitors': 'monitors list',
  'POST /api/monitors': 'monitors create',
  'POST /api/monitors/test': 'monitors test',
  'POST /api/monitors/series': 'monitors series',
  'GET /api/monitors/:id': 'monitors get',
  'PUT /api/monitors/:id': 'monitors edit',
  'DELETE /api/monitors/:id': 'monitors delete',
  'POST /api/monitors/:id/mute': 'monitors mute',
  'POST /api/monitors/:id/unmute': 'monitors unmute',
  'POST /api/monitors/:id/test': 'monitors test',
  'GET /api/monitors/:id/events': 'monitors events',
  'GET /api/monitors/:id/series': 'monitors series',

  // issues
  'GET /api/issues': 'issues list',
  'GET /api/issues/:id': 'issues get',
  'PATCH /api/issues/:id': 'issues resolve', // and issues reopen, issues ignore
  'GET /api/issue-alerts': 'issues alerts',
  'PUT /api/issue-alerts': 'issues alerts',

  // channels
  'GET /api/channels': 'channels list',
  'GET /api/admin/channels': 'channels list',
  'POST /api/admin/channels': 'channels create',
  'PUT /api/admin/channels/:id': 'channels edit',
  'DELETE /api/admin/channels/:id': 'channels delete',
  'POST /api/admin/channels/:id/test': 'channels test',

  // OTLP ingest (an ingest key, not the CLI token)
  'POST /v1/:signal{logs|traces|metrics}': 'send',
}

/** Routes with no command, and why. Keep this short: a new route needs a very good reason to be here. */
export const NO_COMMAND: Record<string, string> = {
  'GET /api/auth/config': 'the sign-in page asks which methods are on; the CLI signs in with `login` either way',
  'POST /api/auth/magic-link': 'browser sign-in by email; the CLI signs in with `login`',
  'POST /api/auth/dev-login': 'dev-only browser sign-in (the Admin login button on /login in local dev)',
  'POST /api/auth/magic-link/verify': 'the emailed link’s verify page (a button in a browser)',
  'GET /api/auth/google/start': 'browser redirect to Google (OAuth)',
  'GET /api/auth/google/callback': 'Google’s redirect back (OAuth callback)',
  'GET /api/auth/cli/pending': 'the browser confirm page for `login` (a cookie session only)',
  'POST /api/auth/cli/confirm': 'the browser confirm page for `login` (a cookie session only, by design)',
  'GET /api/oauth/consent/:id': 'the browser page that approves an app for the MCP server (a cookie session only)',
  'POST /api/oauth/consent': 'the browser page that approves an app for the MCP server (a cookie session only, by design)',
  'POST /api/cube/batch': 'a dashboard’s fan-out of several queries in one request; use `cube query` per query',
}
