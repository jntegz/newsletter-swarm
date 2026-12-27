// The archive's "Top" order and what it costs. Views and opens are added up once for the whole
// publication (render/data.ts, SCORES); the order must stay what adding them up per post gave.
import { env } from 'cloudflare:test';
import { newId } from '@swarm/domain';
import { beforeAll, describe, expect, it } from 'vitest';
import { costOf } from '../../../scripts/lib/d1-meter';
import { parseSiteEnv } from '../src/env';
import { listDispatches } from '../src/render/data';
import { seedChannel, type SeededChannel } from './helpers';

const POSTS = 47;
const NOW = Date.UTC(2026, 5, 1);

/** The order as it was worked out before: one sum over the rollup and one count for each post. */
const PER_POST = `SELECT d.id FROM dispatches d
    JOIN dispatch_slugs s ON s.dispatch_id = d.id AND s.channel_id = d.channel_id AND s.is_current = 1
   WHERE d.channel_id = ?1 AND d.web_published_at IS NOT NULL AND d.web_visibility <> 'hidden'
   ORDER BY (SELECT COALESCE(SUM(v.views), 0) FROM site_page_views_daily v
              WHERE v.channel_id = d.channel_id AND v.path = '/p/' || s.slug)
          + (SELECT COUNT(*) FROM opens o JOIN broadcasts b ON b.id = o.broadcast_id
              WHERE b.dispatch_id = d.id AND o.classification = 'human') DESC,
            d.web_published_at DESC, d.id DESC`;

function views(channelId: string, day: number, path: string, source: string, count: number) {
  return env.DB.prepare(
    `INSERT INTO site_page_views_daily (channel_id, day, path, source, device, country, views, visitors)
     VALUES (?1, ?2, ?3, ?4, 'desktop', 'US', ?5, 1)`,
  ).bind(channelId, `2026-05-${String(day).padStart(2, '0')}`, path, source, count);
}

/** One Broadcast of a Dispatch, opened by `human` people and `machine` mail scanners. */
function broadcast(channel: SeededChannel, dispatchId: string, human: number, machine: number) {
  const broadcastId = newId('broadcast');
  const statements = [
    env.DB.prepare(
      `INSERT INTO broadcasts (id, dispatch_id, channel_id, workspace_id, status, subject, preheader, html, text,
         from_name, from_address, track_opens, created_at, last_progress_at)
       VALUES (?1, ?2, ?3, ?4, 'sent', 'S', '', '', '', 'F', 'f@example.com', 1, ?5, ?5)`,
    ).bind(broadcastId, dispatchId, channel.channelId, channel.workspaceId, NOW),
  ];
  for (let i = 0; i < human + machine; i++) {
    const deliveryId = newId('delivery');
    statements.push(
      env.DB.prepare(
        'INSERT INTO deliveries (id, broadcast_id, channel_id, email, sent_at) VALUES (?1, ?2, ?3, ?4, ?5)',
      ).bind(deliveryId, broadcastId, channel.channelId, `m${i}@example.org`, NOW),
      env.DB.prepare(
        'INSERT INTO opens (id, delivery_id, broadcast_id, classification, created_at) VALUES (?1, ?2, ?3, ?4, ?5)',
      ).bind(newId('open'), deliveryId, broadcastId, i < human ? 'human' : 'machine_open', NOW),
    );
  }
  return statements;
}

async function seed(): Promise<SeededChannel> {
  const channel = await seedChannel({});
  const statements: D1PreparedStatement[] = [];
  for (let i = 0; i < POSTS; i++) {
    const id = newId('dispatch', NOW + i);
    const slug = `post-${i}`;
    // Several posts share a publishing time, so ties go down to the id.
    const at = NOW - Math.floor(i / 3) * 60_000;
    statements.push(
      env.DB.prepare(
        `INSERT INTO dispatches (id, channel_id, subject, content_json, status, created_at, updated_at, web_visibility, web_published_at)
         VALUES (?1, ?2, ?3, '{}', 'sent', ?4, ?4, ?5, ?6)`,
      ).bind(
        id,
        channel.channelId,
        `Post ${i}`,
        NOW,
        i % 11 === 5 ? 'hidden' : 'public',
        i % 13 === 7 ? null : at,
      ),
      env.DB.prepare(
        'INSERT INTO dispatch_slugs (channel_id, slug, dispatch_id, is_current, created_at) VALUES (?1, ?2, ?3, 1, 0)',
      ).bind(channel.channelId, slug, id),
    );
    // Views on several days from several sources; every seventh post has none, and few distinct
    // totals, so many posts tie.
    if (i % 7 !== 0) {
      for (const [day, source] of [
        [1, 'direct'],
        [1, 'google.com'],
        [2, 'direct'],
      ] as const) {
        statements.push(views(channel.channelId, day, `/p/${slug}`, source, (i * 5) % 9));
      }
    }
    // An old address of the post, and pages that only look like it, don't count.
    if (i % 5 === 0) {
      statements.push(
        env.DB.prepare(
          'INSERT INTO dispatch_slugs (channel_id, slug, dispatch_id, is_current, created_at) VALUES (?1, ?2, ?3, 0, 0)',
        ).bind(channel.channelId, `old-${i}`, id),
        views(channel.channelId, 3, `/p/old-${i}`, 'direct', 500),
        views(channel.channelId, 3, `/p/${slug}/x`, 'direct', 500),
      );
    }
    if (i % 4 === 1) statements.push(...broadcast(channel, id, i % 6, 3));
    // A second Broadcast of the same post counts too.
    if (i % 8 === 1) statements.push(...broadcast(channel, id, 2, 0));
  }
  statements.push(
    views(channel.channelId, 1, '/', 'direct', 9000),
    views(channel.channelId, 1, '/p', 'direct', 9000),
    views(channel.channelId, 1, '/p0', 'direct', 9000),
  );
  await env.DB.batch(statements);
  return channel;
}

describe('the archive sorted by Top', () => {
  let channel: SeededChannel;
  const site = { ...parseSiteEnv(env) };
  beforeAll(async () => {
    channel = await seed();
    // Another publication with the same slugs: its views and opens are its own.
    await seed();
  });

  it('keeps the order that adding up each post on its own gave', async () => {
    const expected = (
      await env.DB.prepare(PER_POST).bind(channel.channelId).all<{ id: string }>()
    ).results.map((row) => row.id);
    expect(expected.length).toBeGreaterThan(30);

    const got: string[] = [];
    for (let page = 1; ; page++) {
      const { items, hasMore } = await listDispatches(site, channel.channelId, {
        sort: 'top',
        page,
      });
      got.push(...items.map((item) => item.id));
      if (!hasMore) break;
    }
    expect(got).toEqual(expected);
  });

  it('reads the view counts once, not once for each post', async () => {
    const rollup = await env.DB.prepare(
      'SELECT COUNT(*) AS n FROM site_page_views_daily WHERE channel_id = ?1',
    )
      .bind(channel.channelId)
      .first<number>('n');
    const cost = await costOf(env.DB, (db) =>
      listDispatches({ ...site, DB: db }, channel.channelId, { sort: 'top' }),
    );
    // Before: every row of the rollup for every post, about 45 times this.
    expect(cost.rowsRead).toBeLessThan(rollup! * 2 + POSTS * 20);
  });

  it('answers a page number no publication reaches without a query', async () => {
    for (const sort of ['new', 'top'] as const) {
      const cost = await costOf(env.DB, async (db) => {
        const found = await listDispatches({ ...site, DB: db }, channel.channelId, {
          sort,
          page: 9999,
        });
        expect(found).toEqual({ items: [], hasMore: false });
      });
      expect(cost.trips).toBe(0);
    }
    // And one just past the last post adds nothing up.
    const past = await costOf(env.DB, (db) =>
      listDispatches({ ...site, DB: db }, channel.channelId, { sort: 'top', page: 40 }),
    );
    expect(past.rowsRead).toBeLessThan(POSTS * 12);
  });
});
