# worker/lib/issues/

Issues: errors grouped at ingest, their state in D1. What is an error, its fingerprint, title and id are pure in
`shared/issues/` (`extract.ts`, `fingerprint.ts`, `stack.ts`; the SPA can work out the same id); the routes' bodies, limits and
zod schemas in `shared/issues/api.ts`. Here: `record.ts` (ingest's side: hand-over, wait, flush), `held.ts` (what an
isolate holds between flushes, plain data), `store.ts` (D1: all but the pruning), and the cron's side, `run.ts` (every
minute): `notify.ts` (alerts) and `prune.ts`. Routes: `worker/issues.ts`. CLI:
`cli/src/commands/issues.ts`. Pages: `src/pages/Issues.tsx`, `Issue.tsx` (alert settings: `src/components/IssueAlerts.tsx`), with their pure half in
`shared/issues/view.ts` (links, filters, chart, a row's issue).

Grouping happens at ingest because Basin can't read a json column over 2,000 bytes, which most stacks pass. Nothing in
Basin changes for it, and errors stored before issues existed are not picked up.

## From a request to D1
1. `ingest.ts` calls `recordIssues` in `waitUntil` with the send's promise. It waits for the send; any failed batch, a
   metrics request or `ISSUES=off` means nothing is recorded. It never throws or rejects.
2. After a turn of the event loop (the response goes first): `extractOccurrences`, then `entriesOf` folds them to one entry
   per issue. Future times are clamped to now, occurrences over 30 days old skipped.
3. `held.add` merges the entries with the isolate's others for that project. The request that opens a window sleeps
   `HOLD_MS` (10 s) and flushes; the others are done.
4. The flush: `ISSUES_LIMIT`, the top `MAX_PER_FLUSH` (20) issues, exceptions before logs and then by count, one
   `db.batch`. No retry: what a failed flush, or an isolate that dies, held is lost. Counts are estimates.

**Requests share data, never I/O.** A binding call, timer or promise belongs to the request that made it; using it from
another throws. Keep `held.ts` free of them: no shared flush promise, no stored `env`. `waitUntil` work is cancelled 30 s
after the response, so a window over 5 s overdue is flushed by the next request that adds to it.

## What a flush writes
Rows written per issue, indexes included, as local D1 reports them (`meta.rows_written`):

| | issue + its index | version | hour | sample | total |
|---|---|---|---|---|---|
| repeated error | 2 | 1 | 1 | 1 (0 later in the same minute) | **5** (4) |
| first flush of an hour | 2 | 1 | 2 | 1 | 6 |
| reopened by a new version | 2 + 3 | 1 | 1 | 1 | 8 |
| new issue | 5 | 1 | 2 | 1 | 9 |

A flush holding several versions or hours of an issue adds a row or two for each, up to `MAX_VERSIONS_HELD` and
`MAX_HOURS_HELD` (3, the latest). So keep new indexes off columns that move with every flush; `last_seen` is in one.

| Bound | |
|---|---|
| `ISSUES_LIMIT` | 60 flushes a minute per project (per Cloudflare location): with 20 issues at 5 rows, 6,000 rows a minute. Past it the flush is dropped and logged |
| `MAX_ISSUES` | 5,000 per project. Checked only when a flush has an unknown id; known ones keep updating. Found full, an isolate skips new issues for 10 min without counting again. Two isolates at once can overshoot by a flush |
| `MAX_HELD`, `MAX_HELD_TOTAL` | 100 issues held per project, 1,000 per isolate; text of the latest occurrence only, copied so it doesn't keep the request's body alive |
| per issue | message 1,000 and stack 8,192 characters, 20 samples (a slot per minute, no text), 100 versions (the latest seen) |
| `ISSUES=off` | ingest writes no issues; reads, triage, pending alerts and pruning go on |

## Alerts (`notify.ts`)
One message per project, run and channel, sent with the monitors' `deliver`.
- **Rules:** new exceptions; new log-only issues with `include_logs`; regressions of either kind; all of it only in `env`
  when one is set. No channels = off. What the settings leave out is cleared unsent.
- **Message:** the first `MAX_SHOWN` (10), regressions first, then exceptions, then logs, each latest seen first; then
  "and N more" with a link to the list. Titles, service, env, version and culprit only, never the message or stack. All
  of it is untrusted: `oneLine` (no line breaks, control or bidi characters, cut), then escaped for HTML and Slack,
  whose blocks are `verbatim` so it makes no links or mentions by itself. A block per issue: Slack takes 3,000 characters in one.
- **Rounds, the claim:** `pending_notice` is set with the project's `issue_alerts.notice_round`, read in the same
  transaction. `claimNotices` reads the round (the first 10 and the totals) and moves the project to the next if it is
  still at that one, in one `db.batch`: of two overlapping runs only one moves it, and only that one sends. Then
  `clearNotices` clears the rounds that are over, `CLEAR_BATCH` × `CLEAR_MAX_BATCHES` (500 × 10) a run. A leftover belongs
  to a round that is over, so the next run clears it and never announces it.
- Turning alerts on (channels where there were none) starts a round too, so nothing recorded before is announced.
- A send that fails is logged, not retried. A project whose channels can't be read isn't claimed: it waits. At most
  `MAX_PROJECTS` (50) a run.

| A run, as local D1 counts it | rows read | written |
|---|---|---|
| nothing pending | 1 per project | 0 |
| one new issue | ~25 | 2 |
| 5,000 new in one project (a full one) | 45,000 | 5,001 |

## Pruning (`prune.ts`, hourly)
| | goes | per statement × per run | finds them by |
|---|---|---|---|
| `issue_buckets` | when the whole hour is over 30 days old | 5,000 × 20 | `issue_buckets_hour` |
| `issues`, with versions and samples | 90 days after `last_seen`, any status | 50 × 10 | `issues_project_status_seen`, per project and status |
| `issue_versions` | 90 days after `last_seen`, unless the issue is resolved | reads 5,000 × 4 | a walk by primary key, on from `app_state.issue_versions_pruned_to` |

- **Buckets keep up:** an hour that expires holds at most one row per issue, so 5,000 per project and hour (`MAX_ISSUES`),
  whatever the write cap lets in. 100,000 a run is 20 projects that are full and have every issue occur every hour;
  past that the table grows. The most a project can hold is 5,000 × 721 hours = 3.6M rows, about 380 MB at 105 bytes
  each (index included); 50 issues that never stop are 36,000 rows, 4 MB.
- **Cascades:** an issue takes at most 100 versions and 20 samples along, so a statement writes ≤ 6,050 rows and a run ≤
  60,500. One that still has buckets waits for theirs to go. A full project that goes quiet at once is gone in 10 runs. D1's
  `meta.changes` counts cascaded rows: `RETURNING` says how many issues went.
- **Versions** have no index on `last_seen` because each flush would pay for it. 20,000 rows a run go round a full
  project's 500,000 in about a day; `MAX_VERSIONS` bounds the table meanwhile.
- **What it means for regressions:** a resolved issue keeps its versions as long as it exists, so an old release that
  fails again after months leaves it resolved. A version pruned while the issue was open is forgotten: once resolved, the
  issue reopens for it. An issue that was pruned, ignored ones included, comes back as new.

## State rules (`store.ts`)
- `REGRESS` runs before the versions are inserted: a resolved issue reopens (`regressed_at`, `pending_notice =
  'regressed'`) when the flush has a version with an occurrence after `resolved_at` that isn't in `issue_versions`, or one
  without a version. Occurrences from before `resolved_at` never reopen it, but their versions are recorded, so are known
  afterwards. A known version leaves it resolved: `stillOccurring` in the API.
- Ignored issues only count: status and `pending_notice` never change.
- `first_seen` / `last_seen` are min / max; type, title, culprit, version, message and stack change only for an occurrence at least
  as late as the last one.
- `pending_notice` is set for every new issue, logs included, and every regression, whatever the alert settings; any
  change of status by hand clears it. So what is ignored or resolved before the cron runs isn't announced.

## Reads
`listIssues` takes a list of projects and is three queries (the page is one statement per project in a `db.batch`, each
`LIMIT limit + 1`, merged by `last_seen`: one `IN (…) ORDER BY` over them would sort every match): services, environments and the total from `issues_project_service_env` alone (one index
row per issue, so up to 5,000), the page from `issues_project_status_seen` (newest first, no sort for one status; filters
on service and env read the rows they skip), and its hourly buckets by primary key (≤ `limit` × hours). Lists never
select `message` or `stack`, which are the last columns so that SQLite needn't read past them. An hour's count is the
larger of logs and spans.

`issueOverview` (`GET /api/overview`) is the same services query, then per project a count and the latest new or regressed
ones (their counts and sparks by primary key, `withCounts`, as in the list); it reads every open issue seen in the 24 h. `shownWhere` is the one rule for which issues a project shows, the
default environment included: the list and these counts both use it.

## API (session; `?project=` on each, `*` on the list only; any signed-in user)
- `GET /api/issues?status=open|resolved|ignored|all&service=&env=&last=&limit=` (or `from`+`to`; default open, 24 h, 50,
  ≤ 200, ≤ 30 days): issues seen in the window. `env` left out = `production` when the project has it, else every one;
  `*` = every one; empty = sent without one. `filters` says what was applied. Items carry `project`. `?project=*` lists
  every project's, and without `env` applies each project's own default: `filters.env` is then null. `capacity.issues` is
  the total, `max` is per project, `full` means any is, and `fullProjects` has their slugs. 400 `invalid_status`,
  `invalid_service`, `invalid_env`, `invalid_limit`, `invalid_window`.
- `GET /api/issues/:id?last=`: message, stack, samples, versions, hourly buckets. `PATCH` `{status}`: 400
  `invalid_issue`. Another project's issue is a 404.
- `GET|PUT /api/issue-alerts` `{channelIds, includeLogs, env}`, replaced whole (`env: null` = every one; no channels =
  off): 400 `invalid_alerts`, `unknown_channel`.

## Testing
`notify.test.ts` (messages), `prune.test.ts`, `worker/lib/issue-notices.test.ts` (errors in, `scheduled` run, Slack faked).
`held.test.ts` (pure, times passed in), `worker/lib/issue-routes.test.ts` (OTLP in, D1 and the API). It also holds rows as the query,
trace and tail APIs return them to the id ingest gave ("View issue"). `testEnv()` resets the held data and
makes `timer.sleep` return at once; replace it to hold a flush.
