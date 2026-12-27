import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { DAILY_CRON, MINUTE_CRON } from '../src/crons';
import worker, { runScheduled } from '../src/index';
import { jobsEnv, seedChannel } from './helpers';

/** env.DB, except that a statement whose SQL contains `failing` throws; records what it ran. */
function failingDb(failing: string) {
  const prepared: string[] = [];
  const db = new Proxy(env.DB, {
    get(target, key) {
      const value = Reflect.get(target, key) as unknown;
      if (key === 'prepare') {
        return (sql: string) => {
          if (sql.includes(failing)) throw new Error('D1_ERROR: boom');
          prepared.push(sql);
          return target.prepare(sql);
        };
      }
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { db, prepared };
}

// Each failing string is the first statement of that step.
describe('a cron step that throws', () => {
  it.each([
    ['sweepFlows', 'FROM member_events WHERE processed_at IS NULL'],
    ['runChampions', "FROM referrals WHERE status = 'pending'"],
    ['decideHoldBacks', 'FROM split_tests WHERE status'],
  ])('does not stop the minute cron when it is %s, and still fails the run', async (_, failing) => {
    const { db, prepared } = failingDb(failing);
    await expect(
      runScheduled({ ...jobsEnv().env, DB: db }, MINUTE_CRON, Date.now()),
    ).rejects.toThrow(/^Cron steps failed: /);
    // The last step: Reputation Ramp pause notices.
    expect(prepared.some((sql) => sql.includes('FROM reputation_ramps r'))).toBe(true);
  });

  it.each([
    ['pruneSiteEdge', 'DELETE FROM site_visitors'],
    ['maintainPlatform', 'DELETE FROM api_idempotency'],
    ['pruneAgentLog', 'UPDATE agent_approvals SET body_json = NULL'],
  ])('does not stop the daily cron when it is %s, and still fails the run', async (_, failing) => {
    const { db, prepared } = failingDb(failing);
    const run = runScheduled({ ...jobsEnv().env, DB: db }, DAILY_CRON, Date.now());
    await expect(run).rejects.toBeInstanceOf(AggregateError);
    await expect(run).rejects.toThrow(/^Cron steps failed: /);
    // The last step: old feed items.
    expect(prepared.some((sql) => sql.includes('DELETE FROM feed_items'))).toBe(true);
  });
});

describe('the five-minute cron', () => {
  const FIVE_MINUTES = '*/5 * * * *';
  // Each run gets a day of its own, so the work done once a day is due in every one.
  let day = Date.UTC(2026, 0, 1, 14);
  const nextDay = () => (day += 86_400_000);

  it.each([
    ['runPaymentsLifecycle', "UPDATE member_subscriptions SET status = 'ended'"],
    ['maintainMembers', 'FROM export_jobs WHERE expires_at'],
    ['pruneMemberSendHours', 'DELETE FROM member_send_hours'],
    ['sunsetInactiveMembers', "'$.sunsetDays'"],
    ['refreshDueCircles', 'UPDATE circles'],
    ['runExportDestinations', 'FROM export_destinations f'],
    ['verifyAuditChains', 'EXISTS (SELECT 1 FROM audit_events a'],
  ])('finishes every other step when %s throws, and still fails the run', async (_, failing) => {
    const { db, prepared } = failingDb(failing);
    const others = [
      'FROM level_prices WHERE status',
      'UPDATE import_jobs SET status',
      'FROM export_destinations f',
      // The second chain, read only after the first one is done: a run that rejected at the first
      // failure would be over by then.
      'EXISTS (SELECT 1 FROM agent_actions a',
    ].filter((sql) => {
      // What comes after the failure within the same step doesn't run.
      if (failing.includes('member_subscriptions')) return !sql.includes('level_prices');
      if (failing.includes('export_jobs')) return !sql.includes('import_jobs');
      if (failing.includes('audit_events')) return !sql.includes('agent_actions');
      return sql !== failing;
    });
    const run = runScheduled({ ...jobsEnv().env, DB: db }, FIVE_MINUTES, nextDay());
    await expect(run).rejects.toBeInstanceOf(AggregateError);
    await expect(run).rejects.toThrow(/^Cron steps failed: [a-z ]+\.$/);
    for (const sql of others)
      expect(
        prepared.some((s) => s.includes(sql)),
        sql,
      ).toBe(true);
  });

  it.each([
    ['reduceDepartedMembers', 'left_member_retention_months'],
    [
      'anonymiseExpiredEngagement',
      'w.engagement_retention_months AS months\n       FROM channels c JOIN workspaces w ON w.id = c.workspace_id ORDER BY',
    ],
  ])('only warns when %s fails, as before', async (_, failing) => {
    const { db } = failingDb(failing);
    await runScheduled({ ...jobsEnv().env, DB: db }, FIVE_MINUTES, nextDay());
  });
});

describe('work done less often than the cron fires', () => {
  const FIVE_MINUTES = '*/5 * * * *';
  const MIN = 60_000;
  const HISTORY = 'DELETE FROM bounce_events';
  const READERS = "'$.sunsetDays'";
  const DEPARTED = 'left_member_retention_months';
  const runAt = async (at: number, failing = 'no such statement') => {
    const { db, prepared } = failingDb(failing);
    await runScheduled({ ...jobsEnv().env, DB: db }, FIVE_MINUTES, at).catch(() => undefined);
    return (marker: string) => prepared.some((sql) => sql.includes(marker));
  };

  it('reads the history limit once an hour, inactive readers and old departures once a day', async () => {
    const start = Date.UTC(2027, 0, 5, 14);
    const first = await runAt(start);
    expect(first(HISTORY)).toBe(true);
    expect(first(READERS)).toBe(true);
    expect(first(DEPARTED)).toBe(true);
    const next = await runAt(start + 5 * MIN);
    expect(next(HISTORY)).toBe(false);
    expect(next(READERS)).toBe(false);
    expect(next(DEPARTED)).toBe(false);

    const hourLater = await runAt(start + 60 * MIN);
    expect(hourLater(HISTORY)).toBe(true);
    expect(hourLater(READERS)).toBe(false);
    expect(hourLater(DEPARTED)).toBe(false);
    // A new UTC day is not yet a new period: that starts at 14:00.
    expect((await runAt(start + 11 * 60 * MIN))(READERS)).toBe(false);
  });

  it('makes up for a run that never happened or failed', async () => {
    const day = Date.UTC(2027, 1, 5, 14);
    await runAt(day);
    // Nothing ran at 14:00 the next day; the first run after it does the day's work.
    expect((await runAt(day + 24 * 60 * MIN + 35 * MIN, READERS))(HISTORY)).toBe(true);
    // That one failed, so the next one tries again.
    expect((await runAt(day + 24 * 60 * MIN + 40 * MIN))(READERS)).toBe(true);
    expect((await runAt(day + 24 * 60 * MIN + 45 * MIN))(READERS)).toBe(false);
  });

  it('goes on every five minutes while there is a backlog', async () => {
    const at = Date.UTC(2027, 2, 5, 14);
    const { workspaceId } = await seedChannel();
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2500)
       INSERT INTO soft_bounces (workspace_id, email, created_at)
       SELECT ?1, 'b' || i || '@example.org', 0 FROM n`,
    )
      .bind(workspaceId)
      .run();
    const left = async () =>
      (await env.DB.prepare('SELECT count(*) AS n FROM soft_bounces').first<{ n: number }>())?.n;
    await runAt(at);
    expect(await left()).toBe(500);
    await runAt(at + 5 * MIN);
    expect(await left()).toBe(0);
    // One more pass finds nothing, and the hour is done.
    expect((await runAt(at + 10 * MIN))(HISTORY)).toBe(true);
    expect((await runAt(at + 15 * MIN))(HISTORY)).toBe(false);
  });
});

describe('the scheduled handler', () => {
  it.each([
    // A retry would run every step again, and the next minute comes soon anyway.
    ['the minute cron', MINUTE_CRON, 'FROM member_events WHERE processed_at IS NULL', 1],
    // The daily housekeeping wouldn't run again for a day, so it keeps the platform's retry.
    ['the daily cron', DAILY_CRON, 'DELETE FROM site_visitors', 0],
  ])(
    'asks the platform not to retry a failed run of %s only when the next firing is soon',
    async (_, cron, failing, calls) => {
      const { db } = failingDb(failing);
      let noRetry = 0;
      const controller = {
        cron,
        scheduledTime: Date.now(),
        noRetry: () => {
          noRetry++;
        },
      } as ScheduledController;
      const work: Promise<unknown>[] = [];
      const ctx = {
        waitUntil: (promise: Promise<unknown>) => work.push(promise),
        passThroughOnException: () => undefined,
      } as unknown as ExecutionContext;
      await worker.scheduled(controller, { ...env, DB: db }, ctx);
      expect(work).toHaveLength(1);
      // The run still fails, so it shows as failed.
      await expect(work[0]).rejects.toThrow(/^Cron steps failed: /);
      expect(noRetry).toBe(calls);
    },
  );
});
