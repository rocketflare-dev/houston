# The houston CLI

`houston` does from a terminal what the app does in a browser: search logs and spans, aggregate, chart, follow traces,
tail live, see every project at a glance, run `ask`, query the cubes (metrics, rollups across projects), manage dashboards and notebooks and ask a
notebook, triage issues, manage saved queries, monitors and channels, and (for admins) projects, keys and users. Every API
route has a command; the rule is enforced by a test (see "For contributors" below).

## Install

```sh
npm i -g @rocketflare/houston    # Node 22 or later
houston --help
```

Or without installing: `npx @rocketflare/houston <command>`.

## Sign in

```sh
houston login --url https://<your houston>
```

The CLI prints a URL (`https://<your houston>/cli`) and a code (`BCDF-GHJK`). Open the URL in a browser where you're
signed in to houston and type or paste the code (any case, with or without the dash): as soon as it is complete the
page signs the CLI in and says which machine started the sign-in and how long ago. A wrong code shows an error and
keeps what you typed. The URL never carries the code, so nobody can send you a link that signs in their
terminal. The CLI is waiting and picks up the token. This works over SSH and in
containers: nothing has to reach back to the machine you ran `login` on. The browser can be signed in by magic link
or by Google; either works.

- The server URL is saved, so later logins and commands need no `--url`.
- The token (`hsc_…`) acts as you, with your admin rights if you have them. It expires 90 days after it was last used.
  Your CLI sessions are listed under Settings > Account in the app (`/settings/account`; or click your address in the rail), where you can revoke
  them. `houston tokens list` and `houston tokens revoke <id>` do the same.
- `houston logout` revokes the token on the server and removes it locally.
- Starting sign-ins is rate limited per IP address (10 a minute): past it, `login` fails with the server's
  `rate_limited` message (exit 5, like any 429); wait a minute.
- Disabling or deleting a user revokes their tokens.

### Connected apps

AI clients can sign in to houston's MCP server (`https://<your houston>/mcp`) as you; you approve each one in the browser
([mcp.md](mcp.md) says how to connect them). Its tools are this CLI's commands: `houston issues get` is `issues_get`, with the flags as
arguments (`--all-projects` is `all_projects`) and the `--json` output as the answer. Row searches give 20 rows there, not 100. Commands about this
machine, admin changes, `tail`, `notebooks ask`, `send` and `deploy` have no tool.

```sh
houston connections list            # app, host, access, last use; ended ones stay for 30 days
houston connections revoke <id>     # that app loses access at once
houston mcp status                  # admin: is the server on, and its URL
houston mcp disable                 # admin: refuses every app at once; connections are kept
houston mcp enable                  # admin: they work again
```

`--json` prints `{ connections, server: { enabled, url } }` for `connections list` and `{ enabled, url }` for `mcp`. The same is in the
app under Settings > Account and Settings > MCP server. The switch doesn't affect the CLI.

### Config

`~/.config/houston/config.json` (mode 600) holds named profiles, each with a server URL, token and default project.
`--profile <name>` picks one for a single command, and `houston profiles use <name>` changes the default. `houston login
--profile staging --url …` adds a profile.

| Env | Overrides |
| --- | --- |
| `HOUSTON_URL` | the server |
| `HOUSTON_TOKEN` | the token (CI: a token from `houston login` stored as a secret) |
| `HOUSTON_PROJECT` | the project |
| `HOUSTON_PROFILE` | the profile |
| `HOUSTON_CONFIG` | the config file's path |
| `HOUSTON_INGEST_KEY` | the ingest key for `houston send` and `houston deploy` |

## Projects

Every query command needs a project: `houston projects use <slug>` saves a default, and `--project <slug>` overrides it
for one command. `houston overview` covers every project, and so do `issues list`, `monitors list`, `db candidates`, `db queries` and `llm` with
`--all-projects` (instead of `--project`; no default project needed), which adds a PROJECT column.

```sh
houston overview                                             # is anything wrong, anywhere?
houston issues list --all-projects
houston monitors list --all-projects
houston db candidates --all-projects                         # the slowest and busiest queries anywhere, in one list
houston llm --all-projects                                   # what each model costs over all of them
```

`overview` looks at the last 24 hours. It lists the enabled monitors that are firing or in error (longest first, muted ones
marked) and the open issues that are new or regressed (the latest 10, with their estimated count over the day, and how many more), then a row per project: open,
new and regressed issues, monitors, and the rows received since midnight UTC. Issues are counted as `issues list` shows them:
in `production` when the project has it, else in every environment. It costs no scan.

## Searching

```sh
houston logs 'severity=ERROR' service=checkout --since 1h
houston spans 'http_status>=500' --since 15m --fields ts,service,name,trace_id
houston spans --roots 'duration_ns>1s' --since 1h          # one row per trace
houston count --by service --since 1h
houston agg p95:duration_ns 'kind=SERVER' --signal spans --by http_route --since 1h
houston agg error_ratio --signal spans --by service
houston histogram --since 1h                                # stacked by severity (logs) or status (spans)
houston facets http_route --signal spans --window 24h
houston services --window 1h
houston events                                               # every event name: count, errors, services, last seen
houston events order.placed attr.plan=pro --since 7d         # one event's occurrences
houston count event_name=order.placed --by attr.plan --since 7d
houston trace <trace id> --ts <time of one of its rows>       # ± 1 h around it
houston trace <trace id> --ts <root ts> --dur <root ms>      # a root span: 2 min before it to 5 min past its end
houston trace-errors <id> <id> … --since 1h                  # --since/--from/--to: where their roots are
```

`logs` and `spans` show the app's default columns (time, severity or name, service, method, route, status, and domain,
path and duration for spans; the event name for logs), hiding the HTTP and event ones when no row has them, plus the trace id for spans; the message or span name comes last
and is cut to the terminal. `--fields a,b,c` picks your own (and trims `--json` rows to them).

Filters are arguments of the form `field<op>value`:

| Form | Meaning |
| --- | --- |
| `field=value` | equals |
| `field=a,b` | one of |
| `field!=value`, `field!=a,b` | not equal, not one of (absent counts as not equal) |
| `field>n`, `>=`, `<`, `<=` | numbers, or RFC3339 times on `ts` |
| `field~text` | contains (case-insensitive) |
| `field^prefix` | starts with |
| `field?` / `field!?` | present / absent |
| `field="a, b"` | a JSON-quoted string (commas, spaces, `"42"` as text) |

Quote filters with `>`, `<`, `?`, `!` or spaces for your shell. Fields are the signal's columns (`houston logs bogus=1`
lists them), `attr.<key>` and `res.<key>`; promoted OpenTelemetry keys map to their columns (`attr.http.route` →
`http_route`). Number columns take numbers, and `duration_ns` takes units (`250ms`, `1.5s`). Attribute values are
typed by the text: `42` is a number, `true` a boolean, `"42"` a string. Other words are the free-text search (body for
logs, name for spans), or use `--search`.

`houston trace` prints a text waterfall; `--dur` without `--ts` exits 4. Each row starts with a one-character span type: `D` database, `A` AI,
`H` HTTP in, `→` HTTP out, `Q` queue, `C` cron, `R` RPC, `·` internal.

Time: `--since 15m` (the default), or `--from` / `--to` as ISO times, epoch ms or durations ago (`--from 2h --to 1h`).
`events` looks back 24 hours by default. At most 30 days. Each search prints its cost on stderr (`50 rows · 2.1 s · 1.9 MB scanned`): it's the data scanned, so
narrow windows and filters are cheaper as well as faster.

Search lags ingest by 1–2 minutes. `tail` doesn't.

`--url` on any search prints the app's link for the same query instead of running it.

## Database

```sh
houston db candidates                                        # what to optimise, the most time at stake first
houston db candidates --kind repeated,slow --since 7d
houston db queries --sort p95                                # every statement; or total (default), calls, p50, max, errors, rows, repeats, statement
houston db candidates --all-projects                         # over every project, one ranked list; db queries takes it too
houston db query <id>                                        # its SQL, numbers, callers and example traces
```

The window is `--since`, or `--from` / `--to`: the last 24 hours by default, at most 7 days. `--url` prints the link to the app's
Database page (same window, kinds, sort or statement) instead.

`candidates` prints each with its evidence, a next step, and the commands that show an example trace and the statement:

| Kind | When |
| --- | --- |
| `repeated` | 10 or more calls in one trace (p95 over its traces): likely one query per item |
| `slow` | p95 of 500 ms or more; with 5 to 19 calls, the median |
| `connection` | at least 80% of its slow calls are the first query of a trace that has more: likely a connection or a database waking up, not the SQL |
| `busy` | 10% or more of the database time, though no call is slow, and it isn't `repeated` |
| `rows` | 500 or more rows returned per call on average |
| `failing` | at least 5 errors and 1% of the calls |

Time at stake is an upper estimate of what a fix could save: for `repeated` all but one call per trace, for `slow` and
`connection` the time above 500 ms, for `busy` the total, for `rows` the share above 500 rows, for `failing` the time in
failed calls. A statement can be listed under several kinds, so the times don't add up. p95 rules need 20 calls. houston sees the
client's side only, so these are leads: confirm with `EXPLAIN`.

`queries` has one row per statement: total time, calls, p50, p95 (`~` when it is approximate), max, error rate, average rows
returned and calls per trace (p95). The server gives the 200 statements with the most time and says when there are more. `transaction` spans are left out, because they
contain their statements.

With `--all-projects` both lists cover every project together: the most time at stake anywhere comes first, and `--sort p95` starts with the
slowest statements there are. Each row says whose it is, the same SQL in two projects is two rows, `busy` is a share of the
statement's own project's time, and the printed commands carry its `--project`. When there are more than 200 statements, the list has the first ones by every sort and some
of each project, and a note says whose were left out. `db query` works in one project.

Neither list shows SQL. A database span carries the hash of its SQL (`houston.db.query_hash`), not the text; that hash is the statement's id.
`db query <id>` prints the text, laid out, with every literal as `?`. Spans stored before the hash existed are matched to it by their own
text; ones too large to read are grouped by span name, with an id like `name-…` and no SQL. `--json` is `{ id, hash, text,
statement, candidates, meta }`: `text` null when no SQL is stored, `statement` null when it has no calls in the window.
It exits 3 when there is neither. The hash is also a filter: `houston spans attr.houston.db.query_hash=<hash>` lists
every run of the statement.

`--json` gives `{ totals, projects, candidates, meta }` and `{ totals, projects, queries, meta }`, durations in nanoseconds; `projects` has
each project's own totals, and every candidate and query its `project`.

## Model calls

```sh
houston llm                                                   # cost, latency, errors and tokens per model, last 24 hours
houston llm --by path --since 7d                              # by what made the calls: a route, a job, a queue; or service
houston llm --all-projects                                    # over every project; --by project compares them
houston llm --sort p95 --limit 10                             # or cost (default), tokens, calls, p50, max, errors, truncated, input, cached, output
```

The window works as in Database (at most 7 days). `--url` prints the link to the app's AI page (same window, grouping and sort)
instead. Each row has the cost, calls, p50, p95, max, error rate, replies cut at the
token limit (`CUT`), and the tokens, each counted once: input that wasn't cached, cache reads, cache writes, output. A
line with the totals follows.

With `--all-projects` a model is one row over every project (the PROJECT column lists which call it), while a path or a service is its
project's own. `--by project` has one row per project, and needs `--all-projects`.

Costs are list prices in USD on the tokens each call reported, at today's prices, also for past calls. Batch,
long-context, regional and negotiated rates aren't known. The prices are fetched once a day and after each deploy, and a model the
list lacks has none ([self-hosting](self-host.md)); a note says how old they are. What has no price is never shown as $0:

- `unpriced`: the model has no known price at that provider. houston doesn't use another provider's.
- `≥$0.41`: part of it has none (another model in the row, or cached tokens where no cache price is known). A note counts the
  tokens left out.
- `-`: the calls reported no tokens, as most failed ones do.

Providers differ on whether the input tokens include the cached ones. houston decides per call: input at least as large as the
cached tokens includes them. A sender that leaves them out is therefore read wrongly on a call with more uncached input
than cached, and that call's cost comes out too low.

```sh
houston prices clef                                           # what a model is priced at, and when prices were last synced
houston prices --provider openai --sort output                # or model (default), provider, input, cacheRead, cacheWrite
```

`houston prices` lists the prices in use, in USD per million tokens, and needs no project. Words match the model or provider name. `–` is a price that
isn't known. `--url` prints the link to the same list in the app (Settings > Model prices). `--json` gives `{ prices, sync }`, where `sync` has `sources` (each
`name` and `host`, and `checkedAt`, its last sync that worked) and `nextAt`. In a search `5.6` and `5-6` are the same.

A model call is a span whose `gen_ai.operation.name` is `chat`, `text_completion`, `generate_content` or `embeddings`, or one
that names a model and is a `rerank`, a `retrieval` or says no operation. Agent and tool spans hold calls and aren't
counted. When one call is recorded by two spans, one directly inside the other with the same model, the inner one counts. Spans whose
attributes are over 2,000 bytes can't be read; a note says how many look like model calls.

`--json` gives the API's answer, `{ totals, models, paths, services, rows, series, prices, meta }`, with the list that
`--by` names sorted and cut as asked; durations in nanoseconds, `cost` null when nothing has a price.

## Tail

```sh
houston tail service=api 'severity=ERROR,FATAL'
houston tail --signal spans 'status=ERROR' --json            # NDJSON, one row per line
houston tail service=api --for 2m --count 100                 # stops by itself
```

Rows stream until Ctrl-C, `--for` or `--count`. A new tail starts with the matching rows of the last few minutes
(`--no-replay` skips them). It reconnects on its own and doesn't print a row twice.

## Ask

```sh
houston ask "p95 latency of checkout by route in the last hour"
houston ask "errors in payments" --run --json
```

`ask` prints the query it proposes as a `houston` command. `--run` runs it, and `--json` includes the AST and the
command.

## Cubes (metrics, rollups across projects)

```sh
houston cube meta                                             # Logs, Spans, Metrics: measures and dimensions
houston cube query '{"measures":["Spans.p95DurationMs"],"dimensions":["Spans.service"],
  "timeDimensions":[{"dimension":"Spans.ts","dateRange":"last 1 day"}]}'
houston cube query @cpu.json --project shop                   # a file, or - for stdin; one project only
houston cube query @cpu.json --no-cache                       # skip the cached result, run it on Basin
houston cube sql @cpu.json                                    # the SQL it runs, with its bounds; runs nothing
houston cube sql --analysis @cpu.json                         # the dry run: valid, cubes used, complexity
houston cube explain @cpu.json                                # Basin's plan (files and MB it would read)
```

The semantic layer's queries are drizzle-cube JSON: `measures`, `dimensions`, `timeDimensions` (`dateRange`:
`today`, `last 7 days`, `this month`, `["2026-11-01", "2026-11-02"]`, …; `granularity`: `minute` … `month`), `filters`
(`{"member":"Metrics.name","operator":"equals","values":["process.cpu.utilization"]}`), `order`, `limit`. Every
cube has `project` and `projectName` dimensions, so a query can group or filter by project. Without `--project` a
query covers every project (the profile's project is not used here); with it, only that one. The window is the query's
`dateRange` (or an `inDateRange` filter on `ts`), else the last 24 hours, and at most 30 days (`window_too_large`, exit
4). Metrics: filter on `name`, then `valueAvg` / `valueLast` for gauges, `valueSum` for delta sums, `valueLast` for
cumulative sums, `histogramCount` / `histogramSum` / `histogramAvg` for histograms (`histogramAvgMs` for durations
in seconds; `tokens` and `cost`, in USD, for the Workers client's gen_ai metrics). Span durations are milliseconds.
Results are cached on the server by the window's length (1 min up to 1 h, 5 min up to 24 h, else 1 h; or
`CUBE_CACHE_TTL_S`); `results[0].cache.hit` in `--json` says when one was; `--no-cache` skips it.

## Dashboards and notebooks

```sh
houston dashboards list                                      # Mine and Others (with owner); --mine, --others
houston dashboards list --project shop                       # cross-project ones plus the shop project's
houston dashboards list --cross                              # cross-project ones only
houston dashboards get overview                              # by id, or Houston overview by name; --config for the JSON
houston dashboards create --name "Checkout" --project shop   # scoped to one project; --cross (default) covers every project
houston dashboards create --name "Copy" --config @dash.json  # a drizzle-cube dashboard config: file, inline or - for stdin
houston dashboards update <id> --name "…" --cross --config @dash.json  # date filters and dateRanges are dropped: the window is the time
houston dashboards delete <id>                               # Houston’s own can’t be deleted (409, exit 4)
houston dashboards reset overview                            # Houston overview back to how houston ships it
houston notebooks list|get|create|update|delete              # the same, for notebooks
houston notebook ask "Which routes fail most?" --since 6h     # the notebook agent: its text, queries and charts, streamed
houston notebook ask "And by version?" --notebook <id>        # continues a notebook (its scope, conversation) and saves it
```

`notebook ask` (also `notebooks ask`) sends one question to the notebook agent and prints its answer as it arrives:
its text, each query it runs (with the row count or the error) and the charts and notes it adds. It reads every
project unless `--project` (or the notebook's scope with `--notebook`; the two don't go together), within
`--since` / `--from` / `--to` (default the last 24 hours, at most 30 days). Without `--notebook` nothing is saved;
with it the question, the answer and the new blocks are written back to the notebook, so they show in the browser.
`--json` prints the agent's events as NDJSON. Questions are rate-limited per user (429, exit 5), apart from `ask`; an agent
error ends with exit 5.

Dashboards and notebooks are shared: everyone can open, edit and delete any of them; the owner only splits the list
into Mine and Others. A project one shows that project only; a cross-project one covers all of them.

## Issues

```sh
houston issues list                                          # open, seen in the last 24 h, in production
houston issues list --status all --env '*' --since 7d
houston issues list --all-projects                           # every project's
houston issues get <id>                                      # latest message and stack, versions, counts, sample traces
houston issues resolve <id>
houston issues ignore <id>                                   # for good; still counted
houston issues reopen <id>
houston issues alerts                                        # the project's alert settings
houston issues alerts --channel <id> --env production        # only the flags given change
houston issues alerts --no-channel                           # off
```

An issue is an error grouped over its occurrences ([what makes one](sending-data.md#errors)), kept apart by service and
environment. Counts are estimates.

- `list` shows the issues seen in the window (`--since`, or `--from` / `--to`; at most 30 days), latest first.
  `--status` is `open` (default), `resolved`, `ignored` or `all`; `--limit` 50 by default, at most 200. Without `--env` it shows
  `production` when the project has it, else every environment; `--env '*'` is every one and `--env ''` the issues sent
  without one. The line on stderr says what was applied, and whether the project is full (5,000 issues: new ones are
  not recorded) or issues are off on the server. With `--all-projects` and no `--env`, each project shows its own default
  environment (`filters.env` is null under `--json`), and the full projects are named.
- Flags: `new` (first seen in the window), `regressed` (open again after it was resolved) and `still occurring in
  <version>` (resolved, seen since in a version it was known in).
- A resolved issue reopens by itself when it is seen in a version it wasn't seen in before, or without a version.
- `alerts` sets the channels (`--channel <id...>`, `--no-channel`), whether new error logs without an exception count
  too (`--logs`, `--no-logs`; exceptions only by default) and the environment (`--env`, `--all-envs`). Without channels
  alerts are off. What is sent, and when: [sending-data.md](sending-data.md#alerts-on-issues). Channel ids:
  `houston channels list`; `--details` (admins) says how many monitors and projects' issue alerts use each.
- Counts are kept for 30 days, issues until they haven't been seen for 90.
- `list` and `get` take `--url`.

## Saved queries, monitors and channels

```sh
houston saved save "5xx" spans 'http_status>=500' --since 1h
houston saved run 5xx
houston monitors test --signal spans 'kind=SERVER' --agg error_ratio --by service --threshold 0.02   # saves nothing
houston monitors create --name "Server errors" --signal spans 'kind=SERVER' --agg error_ratio --by service \
  --threshold 0.02 --window 5m --channel <id>                 # --window and --every default to 5m
houston monitors list --all-projects                         # every project's
houston monitors edit <id> --threshold 0.05                   # only the flags given change
houston monitors mute <id> --for 2h
houston monitors series <id> --hours 6                       # per window, for the groups the monitor checks
houston channels create --name ops --email ops@example.com    # admin
houston channels create --name alerts --echo https://echo.example.com --echo-key "$ECHO_KEY" --echo-channel alerts
```

A channel is `--email`, `--slack` or `--echo`. For Echo, make an app there (Settings → Apps) and give its key; `--echo-channel` can
be left out when the app has one channel. An alert is one card in Echo, kept up to date until it resolves. `channels edit`
changes only what is given, but a new `--echo` address needs its `--echo-key` again.

## Sending test data

```sh
HOUSTON_INGEST_KEY=hs_… houston send logs "hello from the cli" --service my-svc --severity WARN --attr build=42
houston send events order.placed --service my-svc --attr user.id=u1 --attr order.total=42.5
houston send spans --service my-svc --name "GET /checkout" --duration 320ms --status error --http-status 503
houston send metrics queue.depth 17 --service my-svc
```

`send` posts one OTLP/JSON record to `/v1/*` with an ingest key (`houston keys create <name>` makes one; admins only).
The record shows up in `houston tail` at once, which makes it a quick end-to-end check of a project and key.

## Recording deploys

```sh
houston deploy --service shop-api --env production                     # deployment.finished, status succeeded
houston deploy --service shop-api --env production --status failed     # the same event, at ERROR
houston deploy --service shop-api --started                            # deployment.started, before it
```

`deploy` sends one event for the service that was deployed, with an ingest key (`HOUSTON_INGEST_KEY` or `--key`) and no
sign-in; the server is `HOUSTON_URL`, `--url` or the profile's. `--service-version` sets `service.version`; in GitHub
Actions it defaults to the commit, and the repository, ref, commit, workflow and run link are added from the
environment (never who ran it). `--message` and `--attr k=v` add to it. `--json` prints
`{ sent, name, service, version, env, status, ts }`. The GitHub Action that wraps it: `docs/sending-data.md` → Deploys.

### The key, straight into GitHub

```sh
houston keys create shop-deploys --project shop --github                            # the current folder's repository
houston keys create shop-deploys --project shop --github --repo acme/shop --github-env production
```

`--github` (admins) creates an ingest key and stores it as the Actions secret `HOUSTON_INGEST_KEY` (`--secret` renames
it) with your signed-in [`gh`](https://cli.github.com). The key is never printed, nor passed as an argument. It checks
the repository first and refuses to replace a secret that exists unless you pass `--force`; if the secret can't be set,
the new key is revoked. `--json` prints `{ key: { id, name, … }, github: { repo, secret, environment, replaced } }`, without
the key.

## Output and exit codes

Human output is plain-text tables. Colour marks severity, status and monitor state only, and it's off when the output
isn't a terminal or `NO_COLOR` is set. `--json` prints the API's JSON unchanged (NDJSON for `tail`), and errors go to
stderr as `{ error, exitCode, body }`.

| Exit | Meaning |
| --- | --- |
| 0 | ok |
| 1 | error |
| 2 | not signed in (or the token was revoked or expired): `houston login` |
| 3 | not found (an admin route answers 404 to non-admins too) |
| 4 | invalid input: a bad filter, flag or query (400, 409, 422) |
| 5 | unavailable: network, 5xx (Basin not configured, timeouts), 429 |

## The agent skill

`skills/houston/SKILL.md` teaches a coding agent to use the CLI: signing in, choosing a project, the filter syntax,
`--json` and narrow windows, the search lag, recipes and what not to do. Install it for Claude Code:

```sh
houston skill install          # writes ~/.claude/skills/houston/SKILL.md
houston skill show             # prints it
```

Or copy `skills/houston/SKILL.md` into `~/.claude/skills/houston/` (all projects) or `.claude/skills/houston/` (one
repo).

## For contributors

- The CLI is `cli/` (the `@rocketflare/houston` package, a workspace). `npm run build` bundles it, with the `shared/`
  code it uses, into `cli/dist/cli.js`. `node cli/dist/cli.js` runs it, and so does `npm run cli -- <args>`.
- **Every API route ships with its CLI command and its MCP tool in the same change.** `cli/src/routes.ts` maps each route (method + path,
  as Hono registers it) to its command. A few browser-only routes (OAuth, the magic-link, `login` confirm and app consent pages)
  are listed in `NO_COMMAND` with the reason. `cli/src/parity.test.ts` reads the real app's routes and fails on a route
  that isn't mapped, an entry for a route that's gone, or a command that doesn't exist. `cli/src/tools.ts` maps each command to
  its tool, or says why it has none, and the test also fails on a command, tool, flag or argument that only one side has. `npm run cli:parity` runs the
  same check in about 0.3 s, and the repo's Claude Code hook (`.claude/settings.json`) runs it after every edit
  under `worker/` or `cli/src/`.

## Releasing

The CLI is published to npm by GitHub Actions (`.github/workflows/publish-cli.yml`), never from a laptop: don't run
`npm publish` locally.

1. Bump the version: `npm version patch` (or `minor`) in `cli/`, or `npm version patch --workspace cli` from the repo
   root, which also updates `package-lock.json`.
2. Set `CLI_VERSION` in `actions/deploy/deploy.sh` (a test checks it) and the tag in the examples of
   `docs/sending-data.md` and `skills/houston/SKILL.md` to the new version. Commit the bump.
3. Tag and push: `git tag -a cli-v0.1.5 -m "cli 0.1.5" && git push origin cli-v0.1.5` (the tag is `cli-v` + the new version).

The workflow runs on `cli-v*` tags (or by hand, with `workflow_dispatch`) in the GitHub environment `npm`. It stops if
the tag doesn't match `cli/package.json`'s version, then runs `npm ci`, `npm test` and `npx tsc -b`, and publishes with
`npm publish --access public`. It uses npm trusted publishing (OIDC): no npm token is stored, and npm adds provenance
itself.

**Versioning.** Semver. A change to the shape of `--json` output or to an exit code is at least a minor bump: scripts
and agents depend on both. Release whenever anything under `cli/src/` changes, or the `shared/` code the CLI bundles
(filters, the query AST, URL state, waterfall, formatting).

**One-time setup.** On npmjs.com, the package's trusted publisher is GitHub Actions with organisation
`rocketflare-dev`, repository `houston`, workflow `publish-cli.yml` and environment `npm`; the repository needs an
environment named `npm`.
