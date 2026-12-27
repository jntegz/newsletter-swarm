// The minute cron's hold-back decisions (holdback.ts decideHoldBacks). What a decision does to a
// Broadcast is tested in the send worker; this is about one that fails not stopping the rest.
import { env } from 'cloudflare:test';
import { newId } from '@swarm/domain';
import { decideHoldBacks } from '@swarm/engine';
import { expect, it } from 'vitest';
import { one, seedChannel } from './helpers';

/** env.DB, except that a statement given `value` throws. */
function dbFailingFor(value: string): D1Database {
  return new Proxy(env.DB, {
    get(target, key) {
      const member = Reflect.get(target, key) as unknown;
      if (key !== 'prepare') return typeof member === 'function' ? member.bind(target) : member;
      return (sql: string) => {
        const statement = target.prepare(sql);
        return {
          bind: (...values: unknown[]) => {
            if (values.includes(value)) throw new Error('D1_ERROR: boom');
            return statement.bind(...values);
          },
        };
      };
    },
  });
}

it('decides every other due test and sample when one fails, and still reports the failure', async () => {
  const { channelId } = await seedChannel();
  const due = 1_000;
  const dispatch = async () => {
    const id = newId('dispatch');
    await env.DB.prepare(
      `INSERT INTO dispatches (id, channel_id, subject, content_json, status, created_at, updated_at)
       VALUES (?1, ?2, 'Post', '{}', 'sent', 0, 0)`,
    )
      .bind(id, channelId)
      .run();
    return id;
  };
  // Their Broadcasts are gone, so a decision cancels them: the shortest one there is.
  const splitTest = async (decideAt: number) => {
    const id = newId('splitTest');
    await env.DB.prepare(
      `INSERT INTO split_tests (id, channel_id, dispatch_id, variable, test_percent, metric,
         window_minutes, status, decide_at, created_at, updated_at)
       VALUES (?1, ?2, ?3, 'subject', 20, 'opens', 60, 'testing', ?4, 0, 0)`,
    )
      .bind(id, channelId, await dispatch(), decideAt)
      .run();
    return id;
  };
  const failing = await splitTest(due);
  const behind = await splitTest(due + 1);
  const sample = newId('cohortSample');
  await env.DB.prepare(
    `INSERT INTO cohort_samples (id, channel_id, dispatch_id, sample_percent, window_minutes,
       max_bounce_rate, max_complaint_rate, max_unsubscribe_rate, status, decide_at, created_at, updated_at)
     VALUES (?1, ?2, ?3, 10, 60, 0.05, 0.001, 0.02, 'sampling', ?4, 0, 0)`,
  )
    .bind(sample, channelId, await dispatch(), due)
    .run();

  const queue = { send: async () => undefined };
  await expect(
    decideHoldBacks({ DB: dbFailingFor(failing), SEND_QUEUE: queue }, due + 10),
  ).rejects.toThrow(`Not decided: ${failing} (D1_ERROR: boom)`);
  const status = async (table: string, id: string) =>
    (await one<{ status: string }>(`SELECT status FROM ${table} WHERE id = ?1`, id))!.status;
  expect(await status('split_tests', behind)).toBe('canceled');
  expect(await status('cohort_samples', sample)).toBe('canceled');
  // The one that failed stays due, and goes through once the cause is gone.
  expect(await status('split_tests', failing)).toBe('testing');
  await decideHoldBacks({ DB: env.DB, SEND_QUEUE: queue }, due + 10);
  expect(await status('split_tests', failing)).toBe('canceled');
});
