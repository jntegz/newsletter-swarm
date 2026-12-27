// Resource budget: what one open and one click cost D1.
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { newId } from '@swarm/domain';
import { trackToken } from '@swarm/engine';
import { parseKeyring } from '@swarm/tokens';
import { expect, it } from 'vitest';
import { costOf, overBudget } from '../../../scripts/lib/d1-meter';
import { app } from '../src/index';

const trackKeys = parseKeyring(env.TRACK_KEYS);
const chrome =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';

async function seed() {
  const now = Date.now();
  const id = {
    workspace: newId('workspace'),
    channel: newId('channel'),
    member: newId('member'),
    dispatch: newId('dispatch'),
    broadcast: newId('broadcast'),
    delivery: newId('delivery'),
    link: newId('linkTarget'),
  };
  const db = env.DB;
  await db.batch([
    db
      .prepare("INSERT INTO workspaces (id, name, created_at, updated_at) VALUES (?1, 'W', ?2, ?2)")
      .bind(id.workspace, now),
    db
      .prepare(
        `INSERT INTO channels (id, workspace_id, slug, name, created_at, updated_at) VALUES (?1, ?2, ?3, 'Field Notes', ?4, ?4)`,
      )
      .bind(id.channel, id.workspace, `ch-${crypto.randomUUID().slice(0, 8)}`, now),
    db
      .prepare(
        "INSERT INTO members (id, channel_id, email, created_at, updated_at) VALUES (?1, ?2, 'reader@example.org', ?3, ?3)",
      )
      .bind(id.member, id.channel, now),
    db
      .prepare(
        `INSERT INTO dispatches (id, channel_id, subject, content_json, status, created_at, updated_at) VALUES (?1, ?2, 'S', '{"type":"doc","content":[]}', 'sent', ?3, ?3)`,
      )
      .bind(id.dispatch, id.channel, now),
    db
      .prepare(
        `INSERT INTO broadcasts (id, dispatch_id, channel_id, workspace_id, status, subject, preheader, html, text, from_name, from_address, track_opens, created_at, last_progress_at)
         VALUES (?1, ?2, ?3, ?4, 'sent', 'S', '', '', '', 'F', 'f@mail.swarm.test', 1, ?5, ?5)`,
      )
      .bind(id.broadcast, id.dispatch, id.channel, id.workspace, now),
    db
      .prepare(
        `INSERT INTO link_targets (id, broadcast_id, url, position) VALUES (?1, ?2, 'https://essay.example/read', 0)`,
      )
      .bind(id.link, id.broadcast),
    db
      .prepare(
        `INSERT INTO deliveries (id, broadcast_id, channel_id, member_id, email, status, sent_at) VALUES (?1, ?2, ?3, ?4, 'reader@example.org', 'sent', ?5)`,
      )
      .bind(id.delivery, id.broadcast, id.channel, id.member, now - 60_000),
  ]);
  return id;
}

const visit = (path: string) =>
  costOf(env.DB, async (db) => {
    const ctx = createExecutionContext();
    const res = await app.fetch(
      new Request(`https://link.swarm.test${path}`, {
        redirect: 'manual',
        headers: { 'user-agent': chrome, 'cf-connecting-ip': '203.0.113.77' },
      }),
      { ...env, DB: db },
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBeLessThan(400);
  });

it('keeps opens and clicks within their D1 budget', async () => {
  const id = await seed();
  const open = `/o/${await trackToken(trackKeys, { d: id.delivery })}`;
  const click = `/c/${await trackToken(trackKeys, { d: id.delivery, l: id.link })}`;
  expect(overBudget(await visit(open), { trips: 1, rowsRead: 22, rowsWritten: 8 })).toEqual([]);
  expect(overBudget(await visit(open), { trips: 1, rowsRead: 22, rowsWritten: 5 })).toEqual([]);
  expect(overBudget(await visit(click), { trips: 2, rowsRead: 24, rowsWritten: 12 })).toEqual([]);
  expect(overBudget(await visit(click), { trips: 2, rowsRead: 20, rowsWritten: 5 })).toEqual([]);
});
