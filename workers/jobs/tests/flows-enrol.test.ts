// What draining the member event log costs, and what happens when it can't finish: a burst of
// clicks stays under D1's 1,000 queries per invocation, and a page that fails keeps what it did.
import { env } from 'cloudflare:test';
import { FlowGraphSchema, newId, type FlowGraph } from '@swarm/domain';
import { enrollFromEvents, recordMemberEvents } from '@swarm/engine';
import { describe, expect, it } from 'vitest';
import { dispatchId, harness, makeTag, publishFlow, runsOf } from './flows-helpers';
import { count, recordingDb, seedChannel } from './helpers';

const D1_QUERIES_PER_INVOCATION = 1000;

const link = (i: number) => `https://example.com/read/${i}`;
const short = (i: number) => `https://go.example/${i}`;

const flow = (trigger: Record<string, unknown>, end: Record<string, unknown>): FlowGraph =>
  FlowGraphSchema.parse({
    schema: 1,
    nodes: [
      { id: 'trigger', type: 'trigger', config: trigger },
      { id: 'end', ...end },
    ],
    edges: [{ from: 'trigger', to: 'end' }],
  });

/** `size` active Members of a new Channel, who each clicked a link of their own once. */
async function clicks(size: number, broadcastId = 'bc_x') {
  const seed = await seedChannel();
  const now = Date.now();
  const members = Array.from({ length: size }, () => newId('member', now));
  await env.DB.batch(
    members.map((id) =>
      env.DB.prepare(
        `INSERT INTO members (id, channel_id, email, status, created_at, updated_at)
         VALUES (?1, ?2, ?3, 'active', ?4, ?4)`,
      ).bind(id, seed.channelId, `${id}@example.com`, now),
    ),
  );
  await recordMemberEvents(
    env.DB,
    members.map((memberId, i) => ({
      type: 'link_clicked' as const,
      memberId,
      payload: { url: short(i), dispatchId: 'dp_x', broadcastId, linkTargetId: 'lt_x' },
    })),
    now,
  );
  return { seed, members, now };
}

const unprocessed = (channelId: string) =>
  count(
    'SELECT count(*) AS n FROM member_events WHERE channel_id = ?1 AND processed_at IS NULL',
    channelId,
  );

describe('draining a burst of clicks', () => {
  it('stays under the query limit when every click wakes a run, starts one and misses others', async () => {
    const { seed, members, now } = await clicks(200);
    const h = harness(now);
    const tag = await makeTag(seed.channelId);
    // Each click matches three Flows: one starts, one is refused by its filter, one already ran.
    const end = { type: 'add_tag', config: { tagId: tag } };
    const starts = await publishFlow(seed, flow({ event: 'link_clicked' }, end));
    const filtered = await publishFlow(
      seed,
      flow(
        { event: 'link_clicked', filter: { field: 'tag', cmp: 'eq', value: 'nobody-has-this' } },
        end,
      ),
    );
    const ran = await publishFlow(seed, flow({ event: 'link_clicked' }, end));
    // And wakes a run that waits for that Member's own link, named by its destination.
    const waits = await publishFlow(
      seed,
      FlowGraphSchema.parse({
        schema: 1,
        nodes: [
          { id: 'trigger', type: 'trigger', config: { event: 'api_event', name: 'never' } },
          { id: 'mail', type: 'send_email', config: { dispatchId: dispatchId() } },
          {
            id: 'wait',
            type: 'wait_for_event',
            config: { event: 'click', sendNodeId: 'mail', timeoutHours: 48 },
          },
          { id: 'yes', type: 'add_tag', config: { tagId: tag } },
          { id: 'no', type: 'exit', config: {} },
        ],
        edges: [
          { from: 'trigger', to: 'mail' },
          { from: 'mail', to: 'wait' },
          { from: 'wait', to: 'yes', label: 'default' },
          { from: 'wait', to: 'no', label: 'timeout' },
        ],
      }),
    );
    const appId = newId('appConnection');
    await env.DB.prepare(
      `INSERT INTO app_connections (id, workspace_id, app, base_url, key_enc, last4, slug_format, created_at, updated_at)
       VALUES (?1, ?2, 'shorthop', 'https://go.example', 'x', '0000', 'random', ?3, ?3)`,
    )
      .bind(appId, seed.workspaceId, now)
      .run();
    await env.DB.batch(
      members.flatMap((memberId, i) => {
        const waiting = newId('flowRun', now);
        return [
          env.DB.prepare(
            `INSERT INTO app_short_links (connection_id, post_id, url, short_url, created_at)
             VALUES (?1, 'dp_x', ?2, ?3, ?4)`,
          ).bind(appId, link(i), short(i), now),
          env.DB.prepare(
            `INSERT INTO flow_runs (id, flow_id, version, channel_id, member_id, status, started_at, ended_at, updated_at)
             VALUES (?1, ?2, 1, ?3, ?4, 'completed', ?5, ?5, ?5)`,
          ).bind(newId('flowRun', now), ran.flowId, seed.channelId, memberId, now - 86_400_000),
          env.DB.prepare(
            `INSERT INTO flow_runs (id, flow_id, version, channel_id, member_id, status, current_node_id, next_at, wait_json, started_at, updated_at)
             VALUES (?1, ?2, 1, ?3, ?4, 'waiting', 'wait', ?5, ?6, ?7, ?7)`,
          ).bind(
            waiting,
            waits.flowId,
            seed.channelId,
            memberId,
            now + 86_400_000,
            JSON.stringify({
              node: 'wait',
              event: 'click',
              broadcastId: 'bc_x',
              url: link(i),
              until: now + 86_400_000,
            }),
            now,
          ),
          env.DB.prepare(
            `INSERT INTO flow_run_steps (run_id, node_id, attempt, flow_id, version, status, started_at)
             VALUES (?1, 'wait', 1, ?2, 1, 'pending', ?3)`,
          ).bind(waiting, waits.flowId, now),
        ];
      }),
    );

    let left = await unprocessed(seed.channelId);
    expect(left).toBe(200);
    while (left > 0) {
      const { db, prepared } = recordingDb();
      await enrollFromEvents({ ...h.env, DB: db }, now);
      // Room for the other messages of the same queue batch too.
      expect(prepared.length).toBeLessThan(D1_QUERIES_PER_INVOCATION * 0.7);
      const rest = await unprocessed(seed.channelId);
      expect(rest).toBeLessThan(left);
      left = rest;
      // Whatever is left has a message coming for it.
      if (left) expect(h.jobs.items.some((item) => item.message.type === 'flow_events')).toBe(true);
    }

    expect(await runsOf(starts.flowId)).toHaveLength(200);
    expect(await runsOf(filtered.flowId)).toHaveLength(0);
    expect(await runsOf(ran.flowId)).toHaveLength(200);
    const woken = await runsOf(waits.flowId);
    expect(woken.every((run) => run.current_node_id === 'yes')).toBe(true);
    expect(
      await env.DB.prepare(
        `SELECT flow_id, reason, count(*) AS n FROM flow_enrol_decisions
          WHERE flow_id IN (?1, ?2, ?3) GROUP BY flow_id, reason ORDER BY reason`,
      )
        .bind(starts.flowId, filtered.flowId, ran.flowId)
        .all()
        .then((r) => r.results),
    ).toEqual([
      { flow_id: ran.flowId, reason: 'already_ran_version', n: 200 },
      { flow_id: filtered.flowId, reason: 'filter_miss', n: 200 },
    ]);
  });

  it('looks a link up once however many people clicked it', async () => {
    const { seed, members, now } = await clicks(40);
    await env.DB.prepare(
      `UPDATE member_events SET payload_json = json_set(payload_json, '$.url', 'https://example.com/one')
        WHERE channel_id = ?1`,
    )
      .bind(seed.channelId)
      .run();
    const h = harness(now);
    const tag = await makeTag(seed.channelId);
    const started = await publishFlow(
      seed,
      flow({ event: 'link_clicked' }, { type: 'add_tag', config: { tagId: tag } }),
    );
    const { db, prepared } = recordingDb();
    await enrollFromEvents({ ...h.env, DB: db }, now);
    expect(await runsOf(started.flowId)).toHaveLength(members.length);
    expect(prepared.filter((sql) => sql.includes('FROM app_short_links'))).toHaveLength(1);
    expect(prepared.filter((sql) => sql.includes('wait_json IS NOT NULL'))).toHaveLength(1);
  });
});

describe('a page that fails partway', () => {
  it('stamps what it handled, fails, and starts every run exactly once on the retry', async () => {
    const { seed, members, now } = await clicks(10);
    const h = harness(now);
    const tag = await makeTag(seed.channelId);
    const published = await publishFlow(
      seed,
      flow({ event: 'link_clicked' }, { type: 'add_tag', config: { tagId: tag } }),
    );
    let starts = 0;
    const { db: recording } = recordingDb();
    const failing = new Proxy(recording, {
      get(target, key) {
        const value = Reflect.get(target, key) as unknown;
        if (key === 'prepare') {
          return (sql: string) => {
            if (sql.includes('INSERT INTO flow_runs') && ++starts === 4) {
              throw new Error('D1_ERROR: boom');
            }
            return target.prepare(sql);
          };
        }
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    await expect(enrollFromEvents({ ...h.env, DB: failing }, now)).rejects.toThrow('boom');
    expect(await runsOf(published.flowId)).toHaveLength(3);
    expect(await unprocessed(seed.channelId)).toBe(7);

    await enrollFromEvents(h.env, now);
    expect(await unprocessed(seed.channelId)).toBe(0);
    const runs = await runsOf(published.flowId);
    expect(runs.map((run) => run.member_id).sort()).toEqual([...members].sort());
  });
});
