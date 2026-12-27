// Resource budget: what one provider event costs D1. Every email sent brings at least one.
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { newId } from '@swarm/domain';
import { svixSignature } from '@swarm/engine';
import { expect, it } from 'vitest';
import { costOf, overBudget } from '../../../scripts/lib/d1-meter';
import { app } from '../src/index';

async function seedDelivery() {
  const now = Date.now();
  const id = {
    workspace: newId('workspace'),
    channel: newId('channel'),
    member: newId('member'),
    dispatch: newId('dispatch'),
    broadcast: newId('broadcast'),
    delivery: newId('delivery'),
  };
  const email = `reader-${crypto.randomUUID().slice(0, 8)}@example.org`;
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
        'INSERT INTO members (id, channel_id, email, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4)',
      )
      .bind(id.member, id.channel, email, now),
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
        `INSERT INTO deliveries (id, broadcast_id, channel_id, member_id, email, provider_message_id, status, sent_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'sent', ?7)`,
      )
      .bind(id.delivery, id.broadcast, id.channel, id.member, email, crypto.randomUUID(), now),
  ]);
  return { ...id, email };
}

it('keeps a delivered event within its D1 budget', async () => {
  const seeded = await seedDelivery();
  const body = JSON.stringify({
    type: 'email.delivered',
    created_at: new Date().toISOString(),
    data: {
      email_id: crypto.randomUUID(),
      to: [seeded.email],
      tags: { delivery: seeded.delivery },
    },
  });
  const id = `msg_${crypto.randomUUID()}`;
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = await svixSignature(env.RESEND_WEBHOOK_SECRET, id, timestamp, body);
  const cost = await costOf(env.DB, async (db) => {
    const ctx = createExecutionContext();
    const res = await app.fetch(
      new Request('https://events.swarm.test/resend', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'svix-id': id,
          'svix-timestamp': timestamp,
          'svix-signature': `v1,${signature}`,
        },
        body,
      }),
      { ...env, DB: db },
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(await res.json()).toMatchObject({ data: { handled: true, kind: 'delivery' } });
  });
  expect(overBudget(cost, { trips: 2, rowsRead: 6, rowsWritten: 2 })).toEqual([]);
});
