// Resource budget: what an idle run of each cron costs D1, and a segment refresh that changes nothing.
import { env } from 'cloudflare:test';
import { newId } from '@swarm/domain';
import { expect, it } from 'vitest';
import { costOf } from '../../../scripts/lib/d1-meter';
import { DAILY_CRON, MINUTE_CRON } from '../src/crons';
import { refreshCircle } from '../src/handlers/circles';
import { runScheduled } from '../src/index';
import { jobsEnv, seedChannel } from './helpers';

const MEMBERS = 10_000;

it('keeps an idle run of each cron within its D1 budget', async () => {
  const jobs = jobsEnv().env;
  // An hour at which the daily passes may run, so that the first run does them all.
  const now = new Date().setUTCHours(15, 10, 0, 0);
  for (const [cron, budget] of [
    [MINUTE_CRON, { trips: 34, rowsRead: 51, rowsWritten: 1 }],
    ['*/5 * * * *', { trips: 31, rowsRead: 64, rowsWritten: 0 }],
    [DAILY_CRON, { trips: 29, rowsRead: 52, rowsWritten: 0 }],
  ] as const) {
    // The first run writes cursors and heartbeats; the second is what every later one costs.
    await runScheduled(jobs, cron, now);
    const cost = await costOf(env.DB, (db) =>
      runScheduled({ ...jobs, DB: db }, cron, now + 60_000),
    );
    expect(cost.trips, `${cron} trips`).toBeLessThanOrEqual(budget.trips);
    expect(cost.rowsRead, `${cron} rows read`).toBeLessThanOrEqual(budget.rowsRead);
    expect(cost.rowsWritten, `${cron} rows written`).toBeLessThanOrEqual(budget.rowsWritten);
  }
});

it('keeps a segment refresh that changes nothing within its D1 budget', async () => {
  const jobs = jobsEnv().env;
  const { channelId, workspaceId } = await seedChannel();
  const now = Date.now();
  const circleId = newId('circle');
  await env.DB.batch([
    env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
       INSERT INTO members (id, channel_id, email, status, created_at, updated_at)
       SELECT 'mb_' || ?3 || printf('%024d', i), ?2, 'b' || i || '@example.org',
              CASE WHEN i % 2 = 0 THEN 'active' ELSE 'unsubscribed' END, ?4, ?4 FROM n`,
    ).bind(MEMBERS, channelId, crypto.randomUUID().replace(/-/g, '').slice(0, 8), now),
    env.DB.prepare(
      `INSERT INTO circles (id, workspace_id, channel_id, name, rule_json, generation, status, created_at, updated_at)
       VALUES (?1, ?2, ?3, 'Active', '{"field":"status","cmp":"eq","value":"active"}', 1, 'pending', ?4, ?4)`,
    ).bind(circleId, workspaceId, channelId, now),
  ]);
  await refreshCircle(jobs, circleId, 1, now);
  const cost = await costOf(env.DB, (db) =>
    refreshCircle({ ...jobs, DB: db }, circleId, 1, now + 60_000),
  );
  const row = await env.DB.prepare('SELECT member_count FROM circles WHERE id = ?1')
    .bind(circleId)
    .first<{ member_count: number }>();
  expect(row?.member_count).toBe(MEMBERS / 2);
  // Every Member is read for the rule and every one in the Circle once more, by index.
  expect(cost.trips).toBeLessThanOrEqual(3);
  expect(cost.rowsRead).toBeLessThanOrEqual(1.5 * MEMBERS + 6);
  expect(cost.rowsWritten).toBeLessThanOrEqual(2);
});
