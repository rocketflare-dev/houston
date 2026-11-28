// One-off Basin SQL query, printed with timing and scan metrics.
// Usage: node --experimental-strip-types scripts/spike/q.ts "SELECT COUNT(*) FROM houston.logs_v1"
import { sql } from './basin.ts'

const query = process.argv[2]
if (!query) throw new Error('usage: q.ts "<SQL>"')
console.log(JSON.stringify(await sql(query), null, 1))
