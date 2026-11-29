# worker/lib/tail/

The live tail's pure logic. The object is `worker/tail-do.ts` (class `Tail`), the route `worker/tail.ts`, the matcher
`shared/query/match.ts`, the client `src/lib/tail.ts` + `shared/tail.ts`, the CLI `cli/src/commands/tail.ts`.

## Files
- `ring.ts`: a `Ring` per signal, 5 min / 5000 rows / 4 MB JSON (`RING_LIMITS`); rows kept as object + JSON without
  `project_id`; `snapshot()` in ~1 MB chunks.
- `hub.ts`: `Hub`, the sockets and their filters over the rings, one `Outbox` each. A new filter replays up to
  `REPLAY_MAX` (1000) matching buffered rows.
- `protocol.ts`: `Outbox` (`OUTBOX_LIMITS`: frames ≤ 250 rows / 256 KB, ≤ 4 unacked, hold ≤ 2000 rows / 2 MB, then
  `lagging` once and the oldest dropped and reported) and the frames. Client: `{type:'filter', seq, query}`
  (`querySchema`; logs or spans; no agg), `{type:'ack', n}`, text `ping`; ≤ 64 KB each. Server: `ready` (seq,
  replayed), `rows` (seq, n, signal, rows oldest first), `lagging` (on), `dropped` (count, total), `error`.
- `gate.ts`: `planTail` (when the object should be "on") and `forwardToTail` (ingest's side).

## The object (`worker/tail-do.ts`)
- One per project (`TAIL.getByName(projectId)`), hibernatable WebSockets, ≤ 50 sockets. Each socket's filter and
  session hash live in its attachment (storage `filter:<id>` when > 2 KB). Matches are flushed every 200 ms.
- Rings are saved to storage (`ring:<signal>:<i>`) whenever the object settles (a first socket, the 30 s alarm, the
  last close) and reloaded in the constructor. The alarm also closes sockets silent > 75 s (clients ping every 25 s,
  answered by the runtime without waking the object) or whose session ended (close 4401).

## The gate (`tail_state.tail_until`, migration 0006)
The object sets now + 90 s on the first socket and at every alarm. When the last socket closes it lingers
`TAIL_LINGER_MS` (5 min; end saved as storage `linger`): `tail_until` = the linger's end and the alarm keeps running
(saving the rings), so a quick return starts with context; when the linger ends `tail_until` = 0, rings saved, no
alarm. Ingest (`forwardToTail`) reads the gate at most every 10 s per isolate and project, then sends the request's
sent rows (logs and spans, never metrics) in one RPC in `waitUntil`; errors are logged.

## The route (`worker/tail.ts`)
`GET /api/tail?project=`: session or token 401, foreign `Origin` 403, project 400/404, 426 without an upgrade. It adds
`x-tail-project` and `x-tail-session` (the session hash, or `tok:<token_hash>` for a CLI token; the object rechecks
those in `sessions` / `cli_tokens`) and hands the request to the object. A token upgrade skips the `Origin` check.

## Testing
Unit tests per file (`ring.test.ts`, `hub.test.ts`, `protocol.test.ts`, `gate.test.ts`, all with injected `now`).
Route tests (`worker/lib/tail-routes.test.ts`) use `fakeTail`; vitest aliases `cloudflare:workers` to
`worker/lib/test-cloudflare-workers.ts`. Filter semantics must match the compiler: add a fixture to
`shared/query/match.fixtures.ts` for any new op.
