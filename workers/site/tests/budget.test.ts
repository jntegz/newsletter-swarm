// Resource budget: what one page view costs D1, answered from the edge cache or rendered.
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { newId } from '@swarm/domain';
import { expect, it } from 'vitest';
import { costOf } from '../../../scripts/lib/d1-meter';
import { app } from '../src/index';
import { nextIp, seedChannel } from './helpers';

const POSTS = 40;
const DAYS = 10;

async function seedPosts(channelId: string) {
  const now = Date.now();
  const db = env.DB;
  const body = JSON.stringify({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Hello there.' }] }],
  });
  for (let i = 0; i < POSTS; i++) {
    const id = newId('dispatch', now + i);
    await db.batch([
      db
        .prepare(
          `INSERT INTO dispatches (id, channel_id, subject, content_json, status, created_at, updated_at, web_visibility, web_published_at)
           VALUES (?1, ?2, ?3, ?4, 'sent', ?5, ?5, 'public', ?6)`,
        )
        .bind(id, channelId, `Post ${i}`, body, now, now - i * 60_000),
      db
        .prepare(
          'INSERT INTO dispatch_slugs (channel_id, slug, dispatch_id, is_current, created_at) VALUES (?1, ?2, ?3, 1, 0)',
        )
        .bind(channelId, `post-${i}`, id),
      ...Array.from({ length: DAYS }, (_, day) =>
        db
          .prepare(
            `INSERT INTO site_page_views_daily (channel_id, day, path, source, device, country, views, visitors)
             VALUES (?1, ?2, ?3, 'direct', 'desktop', 'US', ?4, 1)`,
          )
          .bind(channelId, `2026-01-${String(day + 1).padStart(2, '0')}`, `/p/post-${i}`, i + 1),
      ),
    ]);
  }
}

const view = (url: string, ip = nextIp()) =>
  costOf(env.DB, async (db) => {
    const ctx = createExecutionContext();
    const res = await app.fetch(
      new Request(url, {
        headers: {
          'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) Chrome/130.0 Safari/537.36',
          'cf-connecting-ip': ip,
        },
      }),
      { ...env, DB: db },
      ctx,
    );
    expect(res.status).toBe(200);
    await res.text();
    await waitOnExecutionContext(ctx);
  });

/**
 * [round trips, rows read, rows written], as measured. The first view is also the visitor's first of
 * the day, which costs one trip and four rows more; a hit is the Channel (with its redirect and Bot
 * Rules) and the view's own count. Every miss reads the feature switches here; deployed, that is once
 * in 30 seconds per isolate (cachedFlags).
 */
const HIT = [2, 9, 1] as const;
const MISS: Record<string, readonly [number, number, number]> = {
  '/': [7, 68, 5],
  '/p/post-3': [7, 13, 2],
  '/archive': [6, 97, 2],
  '/archive?sort=top': [6, 1097, 1],
};

it('keeps page views within their D1 budget', async () => {
  const { channelId, origin } = await seedChannel({});
  await seedPosts(channelId);
  const ip = nextIp();
  for (const [path, miss] of Object.entries(MISS)) {
    for (const [state, budget] of [
      ['miss', miss],
      ['hit', HIT],
    ] as const) {
      const cost = await view(`${origin}${path}`, ip);
      const said = `${path} (${state}) cost ${JSON.stringify(cost)}`;
      expect(cost.trips, `${said}: round trips`).toBeLessThanOrEqual(budget[0]);
      expect(cost.rowsRead, `${said}: rows read`).toBeLessThanOrEqual(budget[1]);
      expect(cost.rowsWritten, `${said}: rows written`).toBeLessThanOrEqual(budget[2]);
    }
  }
});
