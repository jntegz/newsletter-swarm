// How long the edge keeps each page, and what browsers and caches in front of the worker are told
// (src/edge/cache.ts). A post and a custom page stay for an hour, because everything on them
// changes together with cache_version; a page with something that changes by itself, 5 minutes.
import { env } from 'cloudflare:test';
import { newId } from '@swarm/domain';
import { beforeEach, describe, expect, it } from 'vitest';
import { createSite, mountSite } from '../src/index';
import {
  BROWSER_UA,
  addMember,
  call,
  nextIp,
  seedChannel,
  sessionCookie,
  type SeededChannel,
} from './helpers';

interface Stored {
  body: string;
  status: number;
  headers: Headers;
}

/** An edge cache the test can look into. Keys are the synthetic URLs of edgeCacheKey. */
const store = new Map<string, Stored>();
const cache = {
  match: async (key: string) => {
    const entry = store.get(key);
    return entry && new Response(entry.body, entry);
  },
  put: async (key: string, res: Response) => {
    store.set(key, {
      body: await res.text(),
      status: res.status,
      headers: new Headers(res.headers),
    });
  },
} as unknown as Cache;
const site = createSite((app) => mountSite(app), { cache: () => cache });

const uuid = () => crypto.randomUUID().replace(/-/g, '');
const para = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] });

async function enable(ch: SeededChannel, key: string, enabled = 1) {
  await env.DB.prepare(
    `INSERT INTO feature_flags (id, key, scope, scope_id, enabled, updated_at) VALUES (?1, ?2, 'channel', ?3, ?4, 0)
     ON CONFLICT (key, scope, ifnull(scope_id, '')) DO UPDATE SET enabled = excluded.enabled`,
  )
    .bind(`ff_${uuid()}`, key, ch.channelId, enabled)
    .run();
  await env.CACHE.delete(`flags:v1:${ch.workspaceId}:${ch.channelId}`);
}

async function post(
  ch: SeededChannel,
  slug: string,
  content: unknown[],
  visibility = 'public',
): Promise<void> {
  const id = newId('dispatch');
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO dispatches (id, channel_id, subject, content_json, status, created_at, updated_at, web_visibility, web_published_at)
       VALUES (?1, ?2, ?3, ?4, 'sent', 0, ?5, ?6, ?5)`,
    ).bind(
      id,
      ch.channelId,
      slug,
      JSON.stringify({ type: 'doc', content }),
      Date.now(),
      visibility,
    ),
    env.DB.prepare(
      'INSERT INTO dispatch_slugs (channel_id, slug, dispatch_id, is_current, created_at) VALUES (?1, ?2, ?3, 1, 0)',
    ).bind(ch.channelId, slug, id),
  ]);
}

const view = (ch: SeededChannel, path: string, headers: Record<string, string> = {}) =>
  call(site, `${ch.origin}${path}`, {
    headers: { 'user-agent': BROWSER_UA, 'cf-connecting-ip': nextIp(), ...headers },
  });

/** Seconds the edge keeps what it stored for this path; null when it stored nothing. */
function kept(path: string): number | null {
  for (const [key, entry] of store) {
    if (key.endsWith(path)) {
      return Number(/max-age=(\d+)/.exec(entry.headers.get('cache-control')!)![1]);
    }
  }
  return null;
}

beforeEach(() => store.clear());

describe('how long the edge keeps a page', () => {
  it('keeps posts and custom pages for an hour and tells everyone else 5 minutes', async () => {
    const ch = await seedChannel({});
    await post(ch, 'open', [para('Hello.')]);
    await post(ch, 'members', [para('Free.'), { type: 'gate' }, para('Secret.')], 'members');
    await env.DB.prepare(
      `INSERT INTO site_pages (id, channel_id, slug, title, content_json, status, created_at, updated_at)
       VALUES (?1, ?2, 'colophon', 'Colophon', ?3, 'published', 0, 0)`,
    )
      .bind(`pg_${uuid()}`, ch.channelId, JSON.stringify({ type: 'doc', content: [para('Ink.')] }))
      .run();

    for (const path of ['/p/open', '/p/members', '/colophon']) {
      for (const state of ['miss', 'hit']) {
        const res = await view(ch, path);
        expect(res.headers.get('x-swarm-cache'), path).toBe(state);
        expect(res.headers.get('cache-control'), path).toBe('public, max-age=0, s-maxage=300');
        // What a reader sees depends on being signed in.
        expect(res.headers.get('vary'), path).toBe('Cookie');
        const internal = [...res.headers.keys()].filter((name) => name.startsWith('x-swarm-'));
        expect(internal, path).toEqual(['x-swarm-cache']);
      }
      expect(kept(path), path).toBe(3600);
    }

    // A signed-in reader's copy stays as long, and only at the edge.
    const memberId = await addMember(ch.channelId, `m-${uuid()}@example.org`);
    const cookie = await sessionCookie(ch.channelId, memberId);
    store.clear();
    const member = await view(ch, '/p/members', { cookie });
    expect(await member.text()).toContain('Secret.');
    expect(member.headers.get('cache-control')).toBe('private, no-cache');
    expect(member.headers.get('vary')).toBeNull();
    expect(kept('/member/p/members')).toBe(3600);
  });

  it('keeps pages that change by themselves for 5 minutes', async () => {
    const ch = await seedChannel({});
    await enable(ch, 'paywall_coupon');
    const poll = { type: 'askPoll', attrs: { askId: `ask_${uuid()}`, questionId: `aq_${uuid()}` } };
    await post(ch, 'polled', [para('Vote.'), poll]);
    await post(ch, 'paid', [para('Free.'), { type: 'gate' }, para('Secret.')], 'paid');
    // The Gate's coupon isn't shown yet: it may be, or run out, at any time.
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO coupons (id, channel_id, code, percent_off, duration, status, expires_at,
           stripe_coupon_id, stripe_promotion_code_id, created_at)
         VALUES (?1, ?2, 'SPRING', 20, 'once', 'active', ?3, 'co_x', 'promo_x', 0)`,
      ).bind('cp_' + ch.channelId.slice(3), ch.channelId, Date.now() + 60_000),
      env.DB.prepare(
        `INSERT INTO gate_settings (channel_id, meter_limit, meter_period, meter_mode, design_json, gate_coupon_id, updated_at)
         VALUES (?1, 0, 'month', 'hard', '{}', ?2, 0)`,
      ).bind(ch.channelId, 'cp_' + ch.channelId.slice(3)),
    ]);
    const paths = ['/', '/archive', '/archive?sort=top', '/about', '/subscribe', '/feed'];
    for (const path of ['/p/polled', '/p/paid', ...paths]) {
      expect((await view(ch, path)).status, path).toBe(200);
      expect(kept(path), path).toBe(300);
      store.clear();
    }
  });

  it('forgets quickly that an address had no page', async () => {
    const ch = await seedChannel({});
    const res = await view(ch, '/p/not-yet');
    expect(res.status).toBe(404);
    expect(res.headers.get('cache-control')).toBe('public, max-age=0, s-maxage=60');
    expect(store.size).toBe(0);
  });
});

describe('a feature switched on or off for the install', () => {
  /** Makes the stored page look `minutes` older. */
  function age(path: string, minutes: number) {
    for (const [key, entry] of store) {
      if (!key.endsWith(path)) continue;
      for (const name of ['x-swarm-checked-at', 'x-swarm-ends-at']) {
        entry.headers.set(name, String(Number(entry.headers.get(name)) - minutes * 60_000));
      }
    }
  }
  it('shows on a page kept for an hour within minutes, without a cache_version bump', async () => {
    const ch = await seedChannel({});
    await enable(ch, 'site_prev_next_nav');
    await post(ch, 'first', [para('One.')]);
    await post(ch, 'second', [para('Two.')]);
    const drawn = await (await view(ch, '/p/first')).text();
    expect(drawn).toContain('/p/second');

    // Nothing changed: the same copy goes on, to the same end, and isn't asked about again.
    age('/p/first', 6);
    expect((await view(ch, '/p/first')).headers.get('x-swarm-cache')).toBe('hit');
    expect(kept('/p/first')).toBeGreaterThan(53 * 60);
    expect(kept('/p/first')).toBeLessThanOrEqual(54 * 60);

    await enable(ch, 'site_prev_next_nav', 0);
    expect((await view(ch, '/p/first')).headers.get('x-swarm-cache')).toBe('hit');
    age('/p/first', 6);
    const redrawn = await view(ch, '/p/first');
    expect(redrawn.headers.get('x-swarm-cache')).toBe('miss');
    expect(await redrawn.text()).not.toContain('/p/second');
    expect(kept('/p/first')).toBe(3600);
    expect((await view(ch, '/p/first')).headers.get('x-swarm-cache')).toBe('hit');
  });
});
