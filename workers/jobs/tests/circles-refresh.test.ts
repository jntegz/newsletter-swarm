// How a segment refresh writes: only the difference, once, whatever happens while it runs. What the
// rules mean is tested in circles.test.ts.
import { env } from 'cloudflare:test';
import { newId, type CircleRule, type FlowGraph } from '@swarm/domain';
import {
  CIRCLE_STUCK_AFTER_MS,
  compileCircle,
  enqueueChannelCircleRefresh,
  enrollFromEvents,
  recordMemberEvents,
  type JobMessage,
  type MemberEventInput,
} from '@swarm/engine';
import { beforeEach, describe, expect, it } from 'vitest';
import { costOf } from '../../../scripts/lib/d1-meter';
import { refreshCircle, refreshDueCircles } from '../src/handlers/circles';
import { maintainMembers } from '../src/handlers/maintenance';
import { prng, randomRule, seedWorld } from './circle-reference';
import { harness, publishFlow, publishVersion } from './flows-helpers';
import { addMember, jobsEnv, one, seedChannel } from './helpers';

const ACTIVE: CircleRule = { field: 'status', cmp: 'eq', value: 'active' };

type Seed = { workspaceId: string; channelId: string };

async function addCircle(seed: Seed, rule: CircleRule = ACTIVE): Promise<string> {
  const id = newId('circle');
  await env.DB.prepare(
    `INSERT INTO circles (id, workspace_id, channel_id, name, rule_json, generation, status, created_at, updated_at)
     VALUES (?1, ?2, ?3, 'Test', ?4, 1, 'pending', 0, 0)`,
  )
    .bind(id, seed.workspaceId, seed.channelId, JSON.stringify(rule))
    .run();
  return id;
}

const ids = async (sql: string, ...params: unknown[]) =>
  (
    await env.DB.prepare(sql)
      .bind(...params)
      .all<{ id: string }>()
  ).results.map((row) => row.id);
const members = (circleId: string) =>
  ids('SELECT member_id AS id FROM circle_members WHERE circle_id = ?1 ORDER BY 1', circleId);
const events = (circleId: string, type: string) =>
  ids(
    `SELECT member_id AS id FROM member_events
      WHERE type = ?2 AND json_extract(payload_json, '$.circleId') = ?1 ORDER BY 1`,
    circleId,
    type,
  );
const state = (circleId: string) =>
  one<{ status: string; member_count: number; evaluated_at: number }>(
    'SELECT status, member_count, evaluated_at FROM circles WHERE id = ?1',
    circleId,
  );
const setStatus = (memberId: string, status: string) =>
  env.DB.prepare('UPDATE members SET status = ?2 WHERE id = ?1').bind(memberId, status).run();

/** env.DB, running `meanwhile` once just before the refresh writes its difference. */
function dbWith(meanwhile: () => Promise<unknown>): D1Database {
  let done = false;
  return new Proxy(env.DB, {
    get(target, key) {
      const value = Reflect.get(target, key) as unknown;
      if (key === 'batch') {
        return async (statements: D1PreparedStatement[]) => {
          if (!done) {
            done = true;
            await meanwhile();
          }
          return target.batch(statements);
        };
      }
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/** A refreshed segment of active subscribers: `stays` and `leaves` in it, `joins` about to be. */
async function settled() {
  const seed = await seedChannel();
  const add = (name: string, status: 'active' | 'paused') =>
    addMember(seed.channelId, `${name}-${crypto.randomUUID()}@example.org`, { status });
  const [stays, leaves, joins] = [
    await add('stays', 'active'),
    await add('leaves', 'active'),
    await add('joins', 'paused'),
  ];
  const circleId = await addCircle(seed);
  const jobs = jobsEnv().env;
  await refreshCircle(jobs, circleId, 1, 1_000);
  expect(await events(circleId, 'circle_entered')).toEqual([]);
  await setStatus(leaves, 'paused');
  await setStatus(joins, 'active');
  return { ...seed, circleId, stays, leaves, joins, jobs };
}

describe('a segment refresh', () => {
  it('ends where the rule says, with one event for each who joined or left, over random rules', async () => {
    const rng = prng(20270105);
    const world = await seedWorld(rng, 60);
    const jobs = jobsEnv().env;
    const statuses = ['active', 'paused', 'unsubscribed', 'pending'];
    let changes = 0;
    for (let i = 0; i < 60; i++) {
      const random = randomRule(rng, world, 18, 20);
      // Whatever the random part says, a new status or name can move someone in or out.
      const rule: CircleRule = {
        op: 'or',
        children: [
          { op: 'and', children: [ACTIVE, random] },
          {
            op: 'and',
            children: [
              { field: 'first_name', cmp: 'eq', value: 'Ada' },
              { op: 'not', children: [random] },
            ],
          },
        ],
      };
      const circleId = await addCircle(world, rule);
      await refreshCircle(jobs, circleId, 1, world.now);
      const before = await members(circleId);
      await env.DB.batch(
        world.members
          .filter(() => rng.next() < 0.3)
          .flatMap((m) => [
            env.DB.prepare('UPDATE members SET status = ?2, first_name = ?3 WHERE id = ?1').bind(
              m.id,
              statuses[Math.floor(rng.next() * 4)],
              rng.next() < 0.5 ? 'Ada' : null,
            ),
            env.DB.prepare('DELETE FROM member_tags WHERE member_id = ?1').bind(m.id),
          ]),
      );
      await refreshCircle(jobs, circleId, 1, world.now + 1);
      const compiled = await compileCircle(env.DB, rule, world.channelId, world.now + 1);
      const want = await ids(
        `SELECT m.id FROM members m WHERE m.channel_id = ?2 AND (${compiled.where}) ORDER BY 1`,
        ...compiled.params,
        world.channelId,
      );
      const label = JSON.stringify(rule);
      expect(await members(circleId), label).toEqual(want);
      const joined = want.filter((id) => !before.includes(id));
      const left = before.filter((id) => !want.includes(id));
      expect(await events(circleId, 'circle_entered'), label).toEqual(joined);
      expect(await events(circleId, 'circle_exited'), label).toEqual(left);
      expect((await state(circleId))!.member_count, label).toBe(want.length);
      changes += joined.length + left.length;
    }
    expect(changes).toBeGreaterThan(200);
  });

  it('runs the rule once and writes nobody when nothing changed', async () => {
    const { jobs, circleId } = await settled();
    await refreshCircle(jobs, circleId, 1, 2_000);
    const before = await members(circleId);
    const cost = await costOf(env.DB, (db) =>
      refreshCircle({ ...jobs, DB: db }, circleId, 1, 3_000),
    );
    // The segment's own row twice: when it starts and when it ends.
    expect(cost.rowsWritten).toBe(2);
    expect(await members(circleId)).toEqual(before);
    expect(await state(circleId)).toMatchObject({ status: 'ready', evaluated_at: 3_000 });
  });

  it.each([
    ['later', 2_500],
    // Two messages of one batch start in the same millisecond.
    ['in the same millisecond', 2_000],
  ])(
    'applies a difference once when another refresh that started %s overtakes it',
    async (_, at) => {
      const { jobs, circleId, stays, leaves, joins } = await settled();
      const db = dbWith(async () => {
        // `stays` goes too, after the slow refresh has read and before the quick one does.
        await setStatus(stays, 'paused');
        await refreshCircle(jobs, circleId, 1, at);
      });
      await refreshCircle({ ...jobs, DB: db }, circleId, 1, 2_000);
      expect(await members(circleId)).toEqual([joins]);
      expect(await events(circleId, 'circle_entered')).toEqual([joins]);
      expect(await events(circleId, 'circle_exited')).toEqual([leaves, stays].sort());
      expect(await state(circleId)).toMatchObject({ status: 'ready', member_count: 1 });
    },
  );

  it('does not bring back someone the overtaking refresh took out', async () => {
    const { jobs, circleId, stays, joins } = await settled();
    const db = dbWith(async () => {
      await setStatus(joins, 'paused');
      await refreshCircle(jobs, circleId, 1, 2_500);
    });
    await refreshCircle({ ...jobs, DB: db }, circleId, 1, 2_000);
    expect(await members(circleId)).toEqual([stays]);
    expect(await events(circleId, 'circle_entered')).toEqual([]);
  });

  it('changes nothing when the rule changed or the segment was deleted since it read', async () => {
    for (const change of ['generation = 2', 'deleted_at = 1']) {
      const { jobs, circleId } = await settled();
      const before = await members(circleId);
      const db = dbWith(() =>
        env.DB.prepare(`UPDATE circles SET ${change} WHERE id = ?1`).bind(circleId).run(),
      );
      await refreshCircle({ ...jobs, DB: db }, circleId, 1, 2_000);
      expect(await members(circleId)).toEqual(before);
      expect(await events(circleId, 'circle_entered')).toEqual([]);
      expect((await state(circleId))!.evaluated_at).toBe(1_000);
    }
  });

  it('stays pending for the refresh of a change that arrived while it ran', async () => {
    const { jobs, circleId, channelId, stays, joins } = await settled();
    const sent: unknown[] = [];
    const queue = { send: async (message: unknown) => void sent.push(message) };
    const db = dbWith(async () => {
      await setStatus(joins, 'paused');
      await enqueueChannelCircleRefresh(env.DB, queue, channelId);
    });
    await refreshCircle({ ...jobs, DB: db }, circleId, 1, 2_000);
    expect((await state(circleId))!.status).toBe('pending');
    expect(sent).toEqual([{ type: 'circle_refresh', circleId, generation: 1 }]);
    await refreshCircle(jobs, circleId, 1, 3_000);
    expect(await members(circleId)).toEqual([stays]);
    expect((await state(circleId))!.status).toBe('ready');
  });

  it('leaves out someone erased since it read', async () => {
    const { jobs, circleId, stays, leaves, joins } = await settled();
    const db = dbWith(() =>
      env.DB.prepare('DELETE FROM members WHERE id IN (?1, ?2)').bind(joins, leaves).run(),
    );
    await refreshCircle({ ...jobs, DB: db }, circleId, 1, 2_000);
    expect(await members(circleId)).toEqual([stays]);
    expect(await events(circleId, 'circle_entered')).toEqual([]);
    expect(await events(circleId, 'circle_exited')).toEqual([]);
  });

  it('counts who is really there after a subscriber was deleted', async () => {
    const { jobs, circleId, stays } = await settled();
    await refreshCircle(jobs, circleId, 1, 2_000);
    expect((await state(circleId))!.member_count).toBe(2);
    await env.DB.prepare('DELETE FROM members WHERE id = ?1').bind(stays).run();
    await refreshCircle(jobs, circleId, 1, 3_000);
    expect((await state(circleId))!.member_count).toBe(1);
  });

  it('applies a difference too large to write by id in one transaction, events included', async () => {
    const { jobs, circleId, channelId, leaves } = await settled();
    const MANY = 6_000;
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
       INSERT INTO members (id, channel_id, email, status, created_at, updated_at)
       SELECT 'mb_' || ?3 || printf('%024d', i), ?2, 'b' || i || '@example.org', 'active', 0, 0 FROM n`,
    )
      .bind(MANY, channelId, crypto.randomUUID().replace(/-/g, '').slice(0, 8))
      .run();
    await refreshCircle(jobs, circleId, 1, 2_000);
    expect((await state(circleId))!.member_count).toBe(MANY + 2);
    expect(await events(circleId, 'circle_entered')).toHaveLength(MANY + 1);
    expect(await events(circleId, 'circle_exited')).toEqual([leaves]);
    // And the other way.
    await env.DB.prepare(
      `UPDATE members SET status = 'paused' WHERE channel_id = ?1 AND created_at = 0`,
    )
      .bind(channelId)
      .run();
    await refreshCircle(jobs, circleId, 1, 3_000);
    expect((await state(circleId))!.member_count).toBe(2);
    expect(await events(circleId, 'circle_exited')).toHaveLength(MANY + 1);
  });
});

describe('changes heard of through the event log', () => {
  const AT = Date.UTC(2034, 0, 1);
  // One message drains 200 events, and the tests above leave more than that.
  beforeEach(() => env.DB.prepare('UPDATE member_events SET processed_at = 1').run());
  const refreshes = (messages: { message: JobMessage }[]) =>
    messages.flatMap(({ message }) =>
      message.type === 'circle_refresh' ? [message.circleId] : [],
    );

  type HeardEvent = MemberEventInput extends infer E
    ? E extends MemberEventInput
      ? Pick<E, 'type' | 'payload'>
      : never
    : never;

  /** A Channel with a Circle last evaluated at `evaluatedAt`, and one event of a Member. */
  async function heard(event: HeardEvent, evaluatedAt = AT - 60 * 60_000) {
    const seed = await seedChannel();
    const circleId = await addCircle(seed);
    await env.DB.prepare("UPDATE circles SET status = 'ready', evaluated_at = ?2 WHERE id = ?1")
      .bind(circleId, evaluatedAt)
      .run();
    const memberId = await addMember(seed.channelId, `heard-${crypto.randomUUID()}@example.org`);
    await recordMemberEvents(env.DB, [{ ...event, memberId } as MemberEventInput], AT);
    const h = harness(AT + 60_000);
    await enrollFromEvents(h.env, h.clock.now);
    return { circleId, queued: refreshes(h.jobs.items) };
  }

  it('queues the segments, with no live automation needed', async () => {
    // A poll's answer that fills a profile field, and a gift claimed on the website.
    const field = { fieldId: 'fd_x', key: 'city' };
    for (const event of [
      { type: 'field_changed', payload: field },
      { type: 'member_joined', payload: { source: 'gift', status: 'active' } },
      { type: 'level_purchased', payload: { levelId: 'lv_x' } },
    ] as HeardEvent[]) {
      const { circleId, queued } = await heard(event);
      expect(queued, event.type).toEqual([circleId]);
      expect(await state(circleId)).toMatchObject({ status: 'pending' });
    }
  });

  it('does nothing for a click, or for a segment evaluated since', async () => {
    const click = { type: 'link_clicked', payload: { url: 'https://example.com' } } as never;
    expect((await heard(click)).queued).toEqual([]);
    const joined = {
      type: 'member_joined',
      payload: { source: 'form', status: 'active' },
    } as const;
    expect((await heard(joined, AT + 30_000)).queued).toEqual([]);
    // The event's time is taken before its write: right after it, an evaluation may have missed it.
    expect((await heard(joined, AT + 5_000)).queued).toHaveLength(1);
  });

  it('asks once however many events a Channel has, and also when a page fails', async () => {
    const seed = await seedChannel();
    const circleId = await addCircle(seed);
    await env.DB.prepare("UPDATE circles SET status = 'ready', evaluated_at = 1 WHERE id = ?1")
      .bind(circleId)
      .run();
    const memberId = await addMember(seed.channelId, `many-${crypto.randomUUID()}@example.org`);
    const joined = {
      type: 'member_joined',
      memberId,
      payload: { source: 'form', status: 'active' },
    } as const;
    await recordMemberEvents(
      env.DB,
      Array.from({ length: 60 }, () => joined),
      AT,
    );
    const h = harness(AT + 60_000);
    let updates = 0;
    let stamps = 0;
    const db = {
      prepare: (sql: string) => {
        if (/UPDATE circles SET status = 'pending'/.test(sql)) updates++;
        // The second page's events can't be stamped.
        if (/UPDATE member_events SET processed_at/.test(sql) && ++stamps === 2)
          throw new Error('boom');
        return env.DB.prepare(sql);
      },
      batch: (statements: D1PreparedStatement[]) => env.DB.batch(statements),
    } as unknown as D1Database;
    await expect(enrollFromEvents({ ...h.env, DB: db }, h.clock.now)).rejects.toThrow('boom');
    expect(updates).toBe(1);
    expect(refreshes(h.jobs.items)).toEqual([circleId]);
  });

  it('follows a pause that ended', async () => {
    const seed = await seedChannel();
    const circleId = await addCircle(seed);
    const memberId = await addMember(seed.channelId, `paused-${crypto.randomUUID()}@example.org`);
    const { env: jobs, queue } = jobsEnv();
    await refreshCircle(jobs, circleId, 1, AT);
    await env.DB.prepare("UPDATE members SET status = 'paused', paused_until = ?2 WHERE id = ?1")
      .bind(memberId, AT)
      .run();
    await maintainMembers(jobs, AT + 1);
    expect(queue.items.filter((m) => m.type === 'circle_refresh')).toContainEqual({
      type: 'circle_refresh',
      circleId,
      generation: 1,
    });
  });
});

describe('the wait after a change', () => {
  const node = (id: string, type: string, config: unknown) => ({ id, type, config });
  const graph = (config: unknown, ...more: unknown[]) =>
    ({ nodes: [node('start', 'trigger', config), ...more], edges: [] }) as unknown as FlowGraph;
  const delays = async (channelId: string) => {
    const sent = new Map<string, number | undefined>();
    const queue = {
      send: async (message: JobMessage, options?: { delaySeconds?: number }) =>
        void sent.set((message as { circleId: string }).circleId, options?.delaySeconds),
    };
    await enqueueChannelCircleRefresh(env.DB, queue, channelId);
    return sent;
  };

  it('is five minutes, and short for segments a live automation waits on', async () => {
    const seed = await seedChannel();
    const [inner, left, asked, older, paused, unused] = [
      await addCircle(seed),
      await addCircle(seed),
      await addCircle(seed),
      await addCircle(seed),
      await addCircle(seed),
      await addCircle(seed),
    ];
    // Built on another segment, which has to be right first.
    const outer = await addCircle(seed, { field: 'circle', cmp: 'eq', value: inner });
    await publishFlow(seed, graph({ event: 'circle_entered', circleId: outer }));
    await publishFlow(seed, graph({ event: 'circle_exited', circleId: left }));
    await publishFlow(
      seed,
      graph(
        { event: 'member_joined' },
        node('ask', 'branch', { rule: { field: 'circle', cmp: 'eq', value: asked } }),
      ),
    );
    await publishFlow(seed, graph({ event: 'circle_entered', circleId: paused }), {
      status: 'paused',
    });
    // Version 1 asked about `older`; one person is still going through it.
    const moved = await publishFlow(
      seed,
      graph(
        { event: 'member_joined' },
        node('ask', 'branch', { rule: { field: 'circle', cmp: 'eq', value: older } }),
      ),
    );
    await publishVersion(seed, moved.flowId, 2, graph({ event: 'member_joined' }));
    await env.DB.prepare('UPDATE flows SET live_version = 2 WHERE id = ?1')
      .bind(moved.flowId)
      .run();
    const memberId = await addMember(seed.channelId, `on-v1-${crypto.randomUUID()}@example.org`);
    const runId = newId('flowRun');
    await env.DB.prepare(
      `INSERT INTO flow_runs (id, flow_id, version, channel_id, member_id, status, started_at, updated_at)
       VALUES (?1, ?2, 1, ?3, ?4, 'waiting', 0, 0)`,
    )
      .bind(runId, moved.flowId, seed.channelId, memberId)
      .run();
    await env.DB.prepare("UPDATE circles SET status = 'ready' WHERE channel_id = ?1")
      .bind(seed.channelId)
      .run();
    expect(await delays(seed.channelId)).toEqual(
      new Map([
        [inner, 30],
        [outer, 30],
        [left, 30],
        [asked, 30],
        [older, 30],
        [paused, 300],
        [unused, 300],
      ]),
    );

    // Everyone has left the old version: nothing live asks about `older` any more.
    await env.DB.batch([
      env.DB.prepare("UPDATE flow_runs SET status = 'completed' WHERE id = ?1").bind(runId),
      env.DB.prepare("UPDATE circles SET status = 'ready' WHERE channel_id = ?1").bind(
        seed.channelId,
      ),
    ]);
    expect((await delays(seed.channelId)).get(older)).toBe(300);
  });

  it('never makes a waiting segment look stuck', async () => {
    const seed = await seedChannel();
    const circleId = await addCircle(seed);
    const { env: jobs, queue } = jobsEnv();
    const at = Date.UTC(2035, 0, 1);
    await refreshCircle(jobs, circleId, 1, at);
    await enqueueChannelCircleRefresh(env.DB, queue, seed.channelId, { now: at });
    queue.items.length = 0;
    // The message comes after five minutes; give the queue as long again.
    await refreshDueCircles(jobs, at + 10 * 60_000);
    expect(queue.items.filter((m) => 'circleId' in m && m.circleId === circleId)).toEqual([]);
    expect(300 * 1000 * 2).toBeLessThan(CIRCLE_STUCK_AFTER_MS);
  });
});
