// The cron's side of issues, every minute beside the monitors: notices, and once an hour the pruning. Neither stops the
// other. Runs with ISSUES=off too: what is recorded is still announced once, and still ages out.
import { hourly } from '../monitors/run'
import { sendIssueNotices } from './notify'
import { pruneIssues } from './prune'

export async function runIssues(env: Env, now = Date.now()): Promise<void> {
  await Promise.all([
    sendIssueNotices(env).catch((e) => console.error('issue notices', e)),
    hourly(now) &&
      pruneIssues(env.DB, now)
        .then((n) => (n.buckets || n.issues || n.versions) && console.log(`issues pruned: ${JSON.stringify(n)}`))
        .catch((e) => console.error('issues prune', e)),
  ])
}
