# worker/lib/monitors/

Monitors: a threshold on an aggregate, per group, checked by the cron. The model (spec, steps, evaluation) is pure in
`shared/monitors.ts`; the editor's draft (thresholds as typed, in their unit) and its conversions to and from a spec in
`shared/monitor-draft.ts`; here are `measure.ts` (what a monitor measures: `measure`, `dryRun`, `series`), `run.ts`
(the cron), `store.ts` (D1), `channels.ts` (channel validation, masking) and
`notify.ts` (messages, sending; issue alerts share its `deliver`, `emailFrame` and escaping). Routes: `worker/monitors.ts`. UI: `src/pages/Monitor*.tsx`, `Channels.tsx`,
`src/components/MonitorParts.tsx`.

## Spec (`monitorSpecSchema`)
Logs or spans, filters, search, agg (any AST fn), optional single `groupBy` (each value alerts on its own; the worst
`MAX_GROUPS` 20 by value are checked), op gt|gte|lt|lte, threshold, optional `recovery` (hysteresis), `windowMs` from
`WINDOWS` (1m–24h, histogram bucket sizes), `intervalMs` from `INTERVALS` (a new monitor, in the form and the CLI:
`DEFAULT_WINDOW_MS` and `DEFAULT_INTERVAL_MS`, both 5 min), optional `renotifyMs`, enabled, ≤ 10
channelIds. Validated through `querySchema`, fields canonicalised.

## States (per group)
- Reminders and the hold count whole minutes (`elapsed`): runs are never equally late in their minute.
- ok → firing (one alert) → resolved (a notice) → ok after `RESOLVED_HOLD_MS` (15 min). No value → `no_data` (a notice
  only if an alert is open; the alert stays open). An open alert holds until the value passes `recovery ?? threshold`.
- Counts and sums over nothing are 0; other fns are no data. A known group missing from a result steps with 0 / no
  data unless the result was cut at 20. Groups that would be ok are forgotten, and `no_data` ones after 24 h. First
  seen ok is not an event.
- Muted: states and events move, nothing is sent. A failed query sets the monitor (not its groups) to `error`: nothing
  flaps or re-alerts, and recovery is silent unless a group changes. Editing what a monitor measures resets its groups.

## The cron (`run.ts`)
Due = enabled and `next_eval_at <= now`, oldest first, ≤ 200 per run (`MAX_PER_RUN`), 15 at a time (`CONCURRENCY`), no
new start after 40 s (`BUDGET_MS`); each is
claimed (`next_eval_at` moved to the next interval boundary, `monitor_state.claim` + 1) before it runs. An edit moves
`claim` on too, and every write of an evaluation is conditional on still holding the latest one (`HELD`), so a run
overtaken while its query was out (by an edit, a disable or a later run) saves and sends nothing. The mute is read after
the query. Window `[to − window, to)`, `to` = the
minute − `EVAL_LAG_MS` (3 min, the one freshness constant). Basin cost goes to `query_stats` (`monitor`,
`monitor_series`). Notices of one evaluation go out as one message per channel in `waitUntil`: email via Resend (no
key: logged as `[dev] monitor email …`), Slack via the incoming webhook (10 s timeout). Messages (`formatNotices`)
link to the Explorer over the window and to the monitor, never a secret. New and edited monitors are due at once.
`alert_events` older than 90 days and `query_stats` older than 30 days (`pruneQueryStats`) are pruned once an hour. Dev: trigger the cron with the `curl` in the root `CLAUDE.md`.

## Measuring (`measure.ts`)
Everything Basin is asked about a monitor comes from one spec → query, `specQuery` (`shared/monitors.ts`: the worst
`MAX_GROUPS` by value when grouped). `measure` runs it over the evaluation window (the cron); `dryRun` is Test now
(measure + evaluate, nothing saved); `series` is the charts (`compileSeries`): the same aggregate per window over the
last `hours` (`SERIES_HOURS`, ≤ `MAX_SERIES_BUCKETS` 360 windows, `seriesRange`), buckets starting at the range start so
each is a window the monitor evaluates, and one series per group that `measure`'s query returns for the latest window
(its SQL is the series query's CTE; one query). So the chart shows exactly the groups the next evaluation checks. Routes
parse, authorise and call these.

## API (session; `?project=` on each, `*` on the list only; any signed-in user edits monitors)
`GET|POST /api/monitors` (by name; items carry `project`; `?project=*` lists every project's), `GET|PUT|DELETE /api/monitors/:id`, `POST /:id/mute` `{forMs?}` (absent = until unmuted),
`/:id/unmute`, `POST /:id/test` (evaluates now, saves nothing), `GET /:id/events?limit=&before=`,
`GET /:id/series?hours=1|3|6|12|24` (buckets = the window, ≤ 360, the evaluated groups only); for unsaved specs `POST /api/monitors/test` and
`/series` `{spec, hours}`. Channels (`email` | `slack`, shared by all projects): `GET /api/channels` for everyone (name,
kind, a summary); admins `/api/admin/channels[/:id[/test]]`. Slack URLs must be `https://hooks.slack.com/services/…`
and are write-only (reads show `hooks.slack.com/…/••••abcd`; a PUT without a url keeps it). Admins also see what uses a
channel: `monitors` and `issueProjects` (projects whose issue alerts go there).

## Tables (`0007_monitors.sql`)
`channels` (name, kind, config_json), `monitors` (project, name, query_json {signal, filters, search}, agg_fn /
agg_field, group_by, op, threshold, recovery, window_ms, interval_ms, renotify_ms, enabled, muted_until),
`monitor_channels`, `monitor_state` (one per monitor: summary state, since, last_value, last eval and window,
next_eval_at, claim (`0016`), errors in a row, last_error), `monitor_groups` (per group, `''` when ungrouped: state, since, value,
open, notified_at, seen_at), `alert_events` (state changes per group; group null = the monitor's own error; value,
threshold, window, notice sent).

## Specs (`spec/`, `npm run spec`)
`monitor_cron.spock` (overlapping runs, edits, mutes; proved for any number), `monitor_group.spock` (`step` over time),
`monitor_cut.spock` (a known gap: an alert whose group a full result of `MAX_GROUPS` leaves out stays open while that
lasts, even if it is healthy). `spec.test.ts` drives the real cron and checks what D1 held with `spock trace` (skipped on GitHub: spock only runs locally). A change
to the states, the claim or the cron changes its spec and that test too.

## Testing
`shared/monitors.test.ts` (spec, scheduling, step, evaluate: pure, injected `now`), `shared/monitor-draft.test.ts`
(draft ↔ spec round trips, threshold units), `measure.test.ts` (series groups = measure's, window maths), `notify.test.ts`,
`worker/lib/monitor-routes.test.ts` (routes and a cron run against `fakeBasin`).
