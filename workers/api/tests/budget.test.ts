// Resource budget: what one Direct Send costs D1 on a day with many before it, and what a
// dashboard request costs before its handler does any work of its own.
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { newId } from '@swarm/domain';
import { beforeAll, expect, it } from 'vitest';
import { costOf, overBudget } from '../../../scripts/lib/d1-meter';
import { createApp as createApi } from '../src/app';
import { addMember } from './audience-helpers';
import { call, createChannel, ORIGIN, signIn, type Session } from './helpers';
import { data } from './money-helpers';
import { connect, createApp, setPlan } from './oauth-helpers';

const EARLIER = 500;
const api = createApi();
let owner: Session;
let channelId: string;

const request = (path: string, init: RequestInit & { headers?: Record<string, string> }) =>
  costOf(env.DB, async (db) => {
    const ctx = createExecutionContext();
    const res = await api.fetch(
      new Request(`http://localhost${path}`, init),
      { ...env, DB: db },
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(res.status, await res.clone().text()).toBeLessThan(300);
  });

beforeAll(async () => {
  owner = await signIn();
  await setPlan(owner.workspaceId, 'pro');
  channelId = (await createChannel(owner)).id;
});

it('keeps a Direct Send within its D1 budget however many came before it that day', async () => {
  const clientId = (await createApp(owner, { scopes: ['sends:write'] })).app.clientId;
  const token = (await connect(owner, clientId, 'sends:write')).access_token;
  const member = await addMember(owner, channelId);
  const template = await data<{ id: string }>(
    await call('POST', `/api/v1/workspaces/${owner.workspaceId}/templates`, {
      cookie: owner.cookie,
      body: {
        name: 'Receipt',
        subject: 'Hello',
        content: {
          type: 'doc',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Hi' }] }],
        },
      },
    }),
    201,
  );
  const send = () =>
    request(`/v2/channels/${channelId}/sends`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        kind: 'one_off',
        to: { memberId: member.id },
        templateId: template.id,
      }),
    });
  expect(overBudget(await send(), { trips: 13, rowsRead: 20, rowsWritten: 10 })).toEqual([]);
  const now = Date.now();
  await env.DB.batch(
    Array.from({ length: EARLIER }, () =>
      env.DB.prepare(
        `INSERT INTO direct_sends (id, workspace_id, channel_id, kind, status, created_at, updated_at)
         VALUES (?1, ?2, ?3, 'one_off', 'sent', ?4, ?4)`,
      ).bind(newId('directSend'), owner.workspaceId, channelId, now),
    ),
  );
  // The earlier ones are not counted again.
  expect(overBudget(await send(), { trips: 12, rowsRead: 20, rowsWritten: 10 })).toEqual([]);
});

it('keeps the fixed cost of a dashboard request within its D1 budget', async () => {
  const dispatch = await data<{ id: string }>(
    await call('POST', `/api/v1/channels/${channelId}/dispatches`, {
      cookie: owner.cookie,
      body: { subject: 'Issue 1' },
    }),
    201,
  );
  const headers = { cookie: owner.cookie };
  await request(`/api/v1/dispatches/${dispatch.id}`, { headers });
  // Session, tenancy once, the post, its publication and the flags (kept for 30 seconds once
  // deployed, read every time here).
  expect(
    overBudget(await request(`/api/v1/dispatches/${dispatch.id}`, { headers }), {
      trips: 7,
      rowsRead: 15,
      rowsWritten: 0,
    }),
  ).toEqual([]);
  const save = (text: string) =>
    request(`/api/v1/dispatches/${dispatch.id}`, {
      method: 'PATCH',
      headers: { ...headers, 'content-type': 'application/json', origin: ORIGIN },
      body: JSON.stringify({
        content: {
          type: 'doc',
          content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
        },
      }),
    });
  await save('First words');
  // The email is rendered once, for the save and its answer.
  expect(overBudget(await save('More words'), { trips: 12, rowsRead: 28, rowsWritten: 4 })).toEqual(
    [],
  );
});
