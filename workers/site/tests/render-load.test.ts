// What drawing one post loads: its own text, and titles for everything around it. The menu, the
// series box and the sign-up form are on every page, so what they read is read on every render.
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { defaultCaptureFormConfig, newId } from '@swarm/domain';
import { expect, it } from 'vitest';
import { app } from '../src/index';
import { BROWSER_UA, nextIp, seedChannel } from './helpers';

const LONG = 40_000;
const text = (words: string) =>
  JSON.stringify({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: words }] }],
  });

/** `db` with the SQL sent and the size of what came back written down. */
function recorder(db: D1Database) {
  const sent: string[] = [];
  const loaded = { bytes: 0 };
  const inner = new WeakMap<object, D1PreparedStatement>();
  const wrap = (statement: D1PreparedStatement): D1PreparedStatement => {
    const all = async () => {
      const result = await statement.all();
      loaded.bytes += JSON.stringify(result.results).length;
      return result;
    };
    const wrapped = {
      bind: (...values: unknown[]) => wrap(statement.bind(...values)),
      all,
      run: () => statement.run(),
      first: async () => (await all()).results[0] ?? null,
    } as unknown as D1PreparedStatement;
    inner.set(wrapped, statement);
    return wrapped;
  };
  return {
    sent,
    loaded,
    db: {
      prepare: (sql: string) => {
        sent.push(sql);
        return wrap(db.prepare(sql));
      },
      batch: (statements: D1PreparedStatement[]) =>
        db.batch(statements.map((statement) => inner.get(statement)!)),
    } as unknown as D1Database,
  };
}

it('loads one post, not the text of every page in the menu and every part of its series', async () => {
  const ch = await seedChannel({});
  const now = Date.now();
  const seriesId = newId('series');
  const formId = newId('captureForm');
  const config = JSON.stringify(defaultCaptureFormConfig());
  const statements = [
    env.DB.prepare('UPDATE channels SET settings_json = ?1 WHERE id = ?2').bind(
      JSON.stringify({ signupPath: 'name' }),
      ch.channelId,
    ),
    ...['post_series', 'signup_paths'].map((key) =>
      env.DB.prepare(
        `INSERT INTO feature_flags (id, key, scope, scope_id, enabled, updated_at)
         VALUES (?1, ?2, 'channel', ?3, 1, 0)`,
      ).bind(`ff_${crypto.randomUUID().replace(/-/g, '')}`, key, ch.channelId),
    ),
    env.DB.prepare(
      `INSERT INTO capture_forms (id, workspace_id, channel_id, name, status, draft_config_json,
         published_config_json, version, published_at, created_at, updated_at)
       VALUES (?1, ?2, ?3, 'Site', 'published', ?4, ?4, 1, ?5, 0, 0)`,
    ).bind(formId, ch.workspaceId, ch.channelId, config, now),
    env.DB.prepare(
      `INSERT INTO series (id, channel_id, name, slug, created_at, updated_at)
       VALUES (?1, ?2, 'Foxes', 'foxes', 0, 0)`,
    ).bind(seriesId, ch.channelId),
  ];
  for (let i = 1; i <= 4; i++) {
    const id = newId('dispatch', now + i);
    statements.push(
      env.DB.prepare(
        `INSERT INTO dispatches (id, channel_id, subject, content_json, status, created_at, updated_at, web_visibility, web_published_at)
         VALUES (?1, ?2, ?3, ?4, 'sent', ?5, ?5, 'public', ?5)`,
      ).bind(
        id,
        ch.channelId,
        `Part ${i}`,
        text(i === 2 ? 'Short.' : 'fox '.repeat(LONG / 4)),
        now,
      ),
      env.DB.prepare(
        'INSERT INTO dispatch_slugs (channel_id, slug, dispatch_id, is_current, created_at) VALUES (?1, ?2, ?3, 1, 0)',
      ).bind(ch.channelId, `part-${i}`, id),
      env.DB.prepare(
        'INSERT INTO series_dispatches (series_id, dispatch_id, position) VALUES (?1, ?2, ?3)',
      ).bind(seriesId, id, i),
      env.DB.prepare(
        `INSERT INTO site_pages (id, channel_id, slug, title, content_json, status, in_nav, position, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 0, 0)`,
      ).bind(
        `pg_${crypto.randomUUID().replace(/-/g, '')}`,
        ch.channelId,
        `page-${i}`,
        `Page ${i}`,
        text('page '.repeat(LONG / 5)),
        i === 3 ? 'draft' : 'published',
        i === 4 ? 0 : 1,
        10 - i,
      ),
    );
  }
  await env.DB.batch(statements);

  const recorded = recorder(env.DB);
  const ctx = createExecutionContext();
  const res = await app.fetch(
    new Request(`${ch.origin}/p/part-2`, {
      headers: { 'user-agent': BROWSER_UA, 'cf-connecting-ip': nextIp() },
    }),
    { ...env, DB: recorded.db },
    ctx,
  );
  const html = await res.text();
  await waitOnExecutionContext(ctx);

  // Everything is still there: the series box, the menu in the publisher's order, the form.
  expect(res.status).toBe(200);
  expect(html).toContain('Part 2 of 4 in <a href="/series/foxes">Foxes</a>');
  expect(html).toMatch(/href="\/p\/part-3" rel="next">/);
  const menu = /<nav class="sw-nav"[^>]*>(.*?)<\/nav>/.exec(html)![1]!;
  expect([...menu.matchAll(/>([^<]+)<\/a>/g)].map((m) => m[1])).toEqual([
    'Archive',
    'About',
    'Page 2',
    'Page 1',
  ]);
  expect(html).toContain(`/v1/${formId}/subscribe`);

  expect(recorded.loaded.bytes).toBeLessThan(LONG / 4);
  // The flags are read once for the whole page, the form's included.
  expect(recorded.sent.filter((sql) => sql.includes('FROM feature_flags'))).toHaveLength(1);

  // The sitemap lists every published page, by address only.
  const map = recorder(env.DB);
  const sitemap = await app.fetch(
    new Request(`${ch.origin}/sitemap-pages.xml`),
    { ...env, DB: map.db },
    createExecutionContext(),
  );
  const xml = await sitemap.text();
  expect(xml).toContain('/page-4</loc>');
  expect(xml).not.toContain('/page-3</loc>');
  expect(map.loaded.bytes).toBeLessThan(LONG / 4);
});
