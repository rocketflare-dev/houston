import { expect, it } from 'vitest'
import { migrate, migratedDb } from '../test-d1'

it('0018 rebuilds channels and loses nobody’s alerts', () => {
  const db = migratedDb('0018')
  db.exec(`
    INSERT INTO users (id, email, created_at) VALUES ('u1', 'a@example.com', 0);
    INSERT INTO projects (id, name, slug, created_at) VALUES ('p1', 'One', 'one', 0);
    INSERT INTO channels VALUES ('c1', 'Ops', 'email', '{"to":["a@example.com"]}', 'u1', 1, 2), ('c2', 'Chat', 'slack', '{"url":"x"}', NULL, 3, 4);
    INSERT INTO monitors (id, project_id, name, query_json, agg_fn, op, threshold, window_ms, interval_ms, created_at, updated_at) VALUES ('m1', 'p1', 'M', '{}', 'count', 'gt', 1, 60000, 60000, 0, 0);
    INSERT INTO monitor_state (monitor_id, state, since, next_eval_at) VALUES ('m1', 'ok', 0, 0);
    INSERT INTO monitor_channels VALUES ('m1', 'c1'), ('m1', 'c2');
    INSERT INTO issue_channels VALUES ('p1', 'c1'), ('p1', 'c2');
  `)
  const all = (t: string) => db.prepare(`SELECT * FROM ${t} ORDER BY 1, 2`).all()
  const tables = ['channels', 'monitor_channels', 'issue_channels', 'monitors']
  const before = tables.map(all)
  migrate(db, '0018')
  expect(tables.map(all)).toEqual(before)
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  expect(db.prepare("SELECT name FROM sqlite_master WHERE name LIKE '%_copy' OR name LIKE '%_new'").all()).toEqual([])
  const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('monitor_channels_channel', 'issue_channels_channel')").all()
  expect(indexes).toHaveLength(2)

  // what refers to a channel still goes with it, and the new kind is taken
  db.exec("DELETE FROM channels WHERE id = 'c1'; INSERT INTO channels VALUES ('c3', 'Echo', 'echo', '{}', NULL, 0, 0)")
  expect(all('monitor_channels')).toEqual([{ monitor_id: 'm1', channel_id: 'c2' }])
  expect(all('issue_channels')).toEqual([{ project_id: 'p1', channel_id: 'c2' }])
  expect(() => db.exec("INSERT INTO channels VALUES ('c4', 'X', 'pager', '{}', NULL, 0, 0)")).toThrow(/CHECK/)
})
