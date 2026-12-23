# houston CLI

`houston` lets you work with [houston](https://github.com/rocketflare-dev/houston), Workers-native observability for OTLP logs, traces and
metrics, from a terminal, a script or a coding agent. It can search logs and spans, aggregate, follow traces, tail
live, ask in plain words, query metrics and rollups across projects, ask a notebook, and manage dashboards, notebooks,
saved queries, issues, monitors and channels. Admins can also manage projects, keys and
users. Every houston API route has a command.

## Install

```sh
npm i -g @rocketflare/houston     # Node 22 or later
houston --help
```

Or without installing: `npx @rocketflare/houston <command>`.

## Sign in

```sh
houston login --url https://<your houston>
```

`login` prints a URL and a code. Open the URL in a browser where you're signed in to houston, check the code matches,
and press Sign in. Nothing has to reach back to your machine, so this works over SSH and in containers.

- The server URL is saved, so later commands need no `--url`.
- The token acts as you, with your rights. It expires 90 days after it was last used. `houston tokens list` and
  `houston tokens revoke <id>` manage your tokens, and so does your account page in the app.
- `houston logout` revokes the token and removes it locally. `houston whoami` shows the user, server, profile and
  project.

Profiles hold one server each: `houston --profile staging login --url …`, `houston profiles list`,
`houston profiles use staging`. They're stored in `~/.config/houston/config.json` (mode 600).

| Env | Overrides |
| --- | --- |
| `HOUSTON_URL` | the server |
| `HOUSTON_TOKEN` | the token (for CI, store one from `houston login` as a secret) |
| `HOUSTON_PROJECT` | the project |
| `HOUSTON_PROFILE` | the profile |
| `HOUSTON_CONFIG` | the config file's path |
| `HOUSTON_INGEST_KEY` | the ingest key for `houston send` |

## Choose a project

```sh
houston projects use <slug>       # saved in the profile
houston logs --project <slug>     # or per command
houston overview                  # every project: monitors firing, new and regressed issues
```

## Search

```sh
houston logs severity=ERROR service=checkout --since 1h
houston spans 'http_status>=500' --since 15m --fields ts,service,name,trace_id
houston spans --roots 'duration_ns>1s' --since 1h           # one row per trace
houston count --by service --since 1h
houston agg p95:duration_ns 'kind=SERVER' --signal spans --by http_route --since 1h
houston agg error_ratio --signal spans --by service
houston histogram --since 1h
houston facets http_route --signal spans --window 24h
houston services --window 1h
houston trace <trace id>                                     # a text waterfall
```

Filters are arguments of the form `field<op>value`:

| Form | Meaning |
| --- | --- |
| `field=value`, `field=a,b` | equals, one of |
| `field!=value`, `field!=a,b` | not equal, not one of (absent counts as not equal) |
| `field>n`, `>=`, `<`, `<=` | numbers, or RFC3339 times on `ts` |
| `field~text` | contains (case-insensitive) |
| `field^prefix` | starts with |
| `field?`, `field!?` | present, absent |
| `field="a, b"` | a JSON-quoted string |

Quote filters that contain `>`, `<`, `?`, `!` or spaces, so your shell leaves them alone. Fields are the signal's
columns, plus `attr.<key>` and `res.<key>` for attributes. `duration_ns` takes units (`250ms`, `1.5s`). Any other
words are a free-text search.

Time is `--since 15m` (the default), or `--from` / `--to` (ISO times, epoch ms, or durations ago), up to 30 days. Each
search prints the data it scanned on stderr, and narrow windows are cheaper as well as faster. Search lags ingest by
1–2 minutes; `tail` doesn't.

`--url` on any search prints the link that opens the same query in the app, instead of running it.

## Tail, ask, issues, monitors

```sh
houston tail service=api 'severity=ERROR,FATAL'               # live, until Ctrl-C
houston tail --signal spans 'status=ERROR' --for 2m --json    # NDJSON

houston ask "p95 latency of checkout by route in the last hour"   # prints the proposed command
houston ask "errors in payments" --run

houston saved save "5xx" spans 'http_status>=500' --since 1h
houston saved run 5xx
houston issues list                                           # errors grouped: count, first and last seen
houston issues get <id>                                       # message, stack, versions, sample traces
houston issues resolve <id>
houston monitors list
houston monitors test --signal spans 'kind=SERVER' --agg error_ratio --by service --threshold 0.02
houston monitors create --name "Server errors" --signal spans 'kind=SERVER' --agg error_ratio --by service \
  --threshold 0.02 --window 5m --channel <id>
houston monitors mute <id> --for 2h
```

## Cubes, dashboards, notebooks

```sh
houston cube meta                                             # the Logs, Spans, Metrics cubes: measures, dimensions
houston cube query '{"measures":["Spans.p95DurationMs"],"dimensions":["Spans.service"],
  "timeDimensions":[{"dimension":"Spans.ts","dateRange":"last 1 day"}]}'   # every project unless --project
houston cube sql @query.json                                  # the SQL it would run; runs nothing
houston dashboards list
houston dashboards get overview --config                      # Houston overview's drizzle-cube config
houston notebook ask "Which routes fail most?" --since 6h     # streamed: text, queries, charts
houston notebook ask "And by version?" --notebook <id>        # continues a notebook and saves the exchange
```

Cube queries are drizzle-cube JSON (inline, `@file` or `-` for stdin), windowed by their `dateRange` (default the last
24 hours, at most 30 days).

## Send test data

```sh
HOUSTON_INGEST_KEY=hs_… houston send logs "hello" --service my-svc --severity WARN --attr build=42
houston send spans --service my-svc --name "GET /checkout" --duration 320ms --status error --http-status 503
```

Each record appears in `houston tail` straight away, which makes `send` a quick end-to-end check of a project and its
key.

## Output and exit codes

Human output is plain-text tables, with colour only for severity, status and monitor state. Colour is off when the
output isn't a terminal or `NO_COLOR` is set. `--json` prints the API's JSON (NDJSON for `tail`), and its shapes are
stable.

| Exit | Meaning |
| --- | --- |
| 0 | ok |
| 1 | error |
| 2 | not signed in, or the token was revoked or expired |
| 3 | not found |
| 4 | invalid input |
| 5 | server unavailable or rate-limited |

## For coding agents

```sh
houston skill install     # writes ~/.claude/skills/houston/SKILL.md
```

The skill teaches an agent to use `--json` and narrow windows, the search lag, and recipes such as "what's failing",
a slow endpoint, an error log to its trace, checking a deploy, and creating a monitor.

## More

The full reference is [docs/cli.md](https://github.com/rocketflare-dev/houston/blob/main/docs/cli.md). The source is in
[`cli/`](https://github.com/rocketflare-dev/houston/tree/main/cli). MIT licence.
