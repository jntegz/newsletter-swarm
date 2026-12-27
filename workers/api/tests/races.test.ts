// Two requests at the same moment, and requests that fail half way: neither may leave a workspace,
// a Member or a send in a state nobody asked for. The database is made to run the other request
// just before this one's own write, which is the moment a real race happens.
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import type { Dispatch, MemberDetail } from '@swarm/domain';
import { appendAudit, verifyAuditChain } from '@swarm/db';
import { newId } from '@swarm/domain';
import { beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import type { ApiEnv } from '../src/env';
import { addField, addMember, data, seedDelivery } from './audience-helpers';
import {
  ORIGIN,
  call,
  createChannel,
  json,
  seatAs,
  signIn,
  uniqueEmail,
  type Session,
} from './helpers';
import { connectAccount, enableFlag, levelBody } from './money-helpers';
import { createKey, setPlan } from './v2-helpers';

/** A request answered with some of the bindings replaced. */
async function requestWith(
  bindings: Partial<Record<keyof ApiEnv, unknown>>,
  method: string,
  path: string,
  s: Session,
  body?: unknown,
): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await createApp().fetch(
    new Request(`http://localhost${path}`, {
      method,
      headers: { origin: ORIGIN, cookie: s.cookie, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    { ...env, ...bindings },
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
}

/** The database, with `before` run once ahead of the first write whose SQL matches `at`. */
function databaseWith(at: RegExp, before: () => Promise<unknown>) {
  let ran = false;
  const gate = async () => {
    if (ran) return;
    ran = true;
    await before();
  };
  const originals = new Map<object, { statement: D1PreparedStatement; matches: boolean }>();
  const wrap = (statement: D1PreparedStatement, matches: boolean): D1PreparedStatement => {
    const run =
      (name: 'first' | 'all' | 'run' | 'raw') =>
      async (...args: unknown[]) => {
        if (matches) await gate();
        return (statement[name] as (...a: unknown[]) => Promise<unknown>)(...args);
      };
    const wrapped = {
      bind: (...values: unknown[]) => wrap(statement.bind(...values), matches),
      first: run('first'),
      all: run('all'),
      run: run('run'),
      raw: run('raw'),
    };
    originals.set(wrapped, { statement, matches });
    return wrapped as unknown as D1PreparedStatement;
  };
  const db = {
    prepare: (sql: string) => wrap(env.DB.prepare(sql), at.test(sql)),
    batch: async (statements: D1PreparedStatement[]) => {
      const known = statements.map((s) => originals.get(s)!);
      if (known.some((s) => s.matches)) await gate();
      return env.DB.batch(known.map((s) => s.statement));
    },
  };
  return { DB: db as unknown as D1Database, ran: () => ran };
}

const seatId = async (workspaceId: string, s: Session) =>
  (await env.DB.prepare('SELECT id FROM seats WHERE workspace_id = ?1 AND operator_id = ?2')
    .bind(workspaceId, s.me.operator.id)
    .first<{ id: string }>())!.id;

const owners = async (workspaceId: string) =>
  (await env.DB.prepare(
    "SELECT count(*) AS n FROM seats WHERE workspace_id = ?1 AND role = 'owner'",
  )
    .bind(workspaceId)
    .first<{ n: number }>())!.n;

describe('two owners at once', () => {
  async function team() {
    const first = await signIn();
    const second = await seatAs(first.workspaceId, 'owner');
    const path = async (s: Session) =>
      `/api/v1/workspaces/${first.workspaceId}/seats/${await seatId(first.workspaceId, s)}`;
    return { first, second, workspaceId: first.workspaceId, path };
  }

  it('removing each other leaves one of them, and the stopped removal revokes nothing', async () => {
    const { first, second, workspaceId, path } = await team();
    await setPlan(workspaceId, 'pro');
    const key = await createKey(first, { scopes: ['members:read'] });
    const [removeFirst, removeSecond] = [await path(first), await path(second)];

    // The second owner's removal of the first is about to write when the first removes them.
    const racing = databaseWith(/^DELETE FROM seats WHERE id/, async () => {
      expect((await call('DELETE', removeSecond, { cookie: first.cookie })).status).toBe(204);
    });
    const late = await requestWith({ DB: racing.DB }, 'DELETE', removeFirst, second);
    expect(racing.ran()).toBe(true);
    expect(late.status, await late.clone().text()).toBe(409);

    expect(await owners(workspaceId)).toBe(1);
    const kept = await env.DB.prepare('SELECT revoked_at FROM api_keys WHERE id = ?1')
      .bind(key.key.id)
      .first<{ revoked_at: number | null }>();
    expect(kept?.revoked_at).toBeNull();
  });

  it('demoting each other leaves one of them', async () => {
    const { first, second, workspaceId, path } = await team();
    const [demoteFirst, demoteSecond] = [await path(first), await path(second)];
    const racing = databaseWith(/^\s*UPDATE seats SET role/, async () => {
      const res = await call('PATCH', demoteSecond, {
        cookie: first.cookie,
        body: { role: 'editor' },
      });
      expect(res.status, await res.clone().text()).toBe(200);
    });
    const late = await requestWith({ DB: racing.DB }, 'PATCH', demoteFirst, second, {
      role: 'editor',
    });
    expect(racing.ran()).toBe(true);
    expect(late.status, await late.clone().text()).toBe(409);
    expect(await owners(workspaceId)).toBe(1);
  });
});

describe('a second email to people who didn’t open', () => {
  let owner: Session;
  let channelId: string;

  beforeAll(async () => {
    owner = await signIn();
    channelId = (await createChannel(owner)).id;
    await enableFlag('resend_unopens', owner.workspaceId, channelId);
  });

  async function sentBroadcast(): Promise<string> {
    const member = await addMember(owner, channelId);
    const { broadcastId } = await seedDelivery(
      owner.workspaceId,
      channelId,
      member.id,
      member.email,
      1000,
    );
    await env.DB.prepare(
      `UPDATE dispatches SET content_json = ?1
        WHERE id = (SELECT dispatch_id FROM broadcasts WHERE id = ?2)`,
    )
      .bind(JSON.stringify({ type: 'doc', content: [] }), broadcastId)
      .run();
    return broadcastId;
  }

  const draftsOf = async (broadcastId: string) =>
    (
      await env.DB.prepare(
        `SELECT id, audience_json, web_visibility FROM dispatches
          WHERE json_extract(audience_json, '$.unopenedOf') = ?1`,
      )
        .bind(broadcastId)
        .all<{ id: string; audience_json: string; web_visibility: string }>()
    ).results;

  it('two clicks at once make one draft, and both get it', async () => {
    const broadcastId = await sentBroadcast();
    const path = `/api/v1/broadcasts/${broadcastId}/resend-unopened`;
    let other = '';
    const racing = databaseWith(/^INSERT INTO dispatches/, async () => {
      const res = await call('POST', path, { cookie: owner.cookie });
      other = (await data<{ dispatchId: string }>(res)).dispatchId;
    });
    const late = await data<{ dispatchId: string }>(
      await requestWith({ DB: racing.DB }, 'POST', path, owner),
    );
    expect(racing.ran()).toBe(true);
    expect(late.dispatchId).toBe(other);
    expect(await draftsOf(broadcastId)).toHaveLength(1);
  });

  it('never exists as a draft for the whole list, even when the request dies after it', async () => {
    const broadcastId = await sentBroadcast();
    const before = await env.DB.prepare('SELECT count(*) AS n FROM dispatches').first<{
      n: number;
    }>();
    const dying = databaseWith(/dispatch_revisions/, () => Promise.reject(new Error('lost')));
    const res = await requestWith(
      { DB: dying.DB },
      'POST',
      `/api/v1/broadcasts/${broadcastId}/resend-unopened`,
      owner,
    );
    expect(res.status).toBe(500);
    const after = await env.DB.prepare('SELECT count(*) AS n FROM dispatches').first<{
      n: number;
    }>();
    const drafts = await draftsOf(broadcastId);
    // Whatever was written is already narrowed and off the website.
    expect(after!.n - before!.n).toBe(drafts.length);
    expect(drafts.map((d) => d.web_visibility)).toEqual(['hidden']);

    const again = await data<{ dispatchId: string }>(
      await call('POST', `/api/v1/broadcasts/${broadcastId}/resend-unopened`, {
        cookie: owner.cookie,
      }),
    );
    expect(again.dispatchId).toBe(drafts[0]!.id);
    const draft = await data<Dispatch>(
      await call('GET', `/api/v1/dispatches/${again.dispatchId}`, { cookie: owner.cookie }),
    );
    expect(draft.unopenedOf).toBe(broadcastId);
  });
});

describe('changing a subscriber', () => {
  let owner: Session;
  let channelId: string;

  beforeAll(async () => {
    owner = await signIn();
    channelId = (await createChannel(owner)).id;
    await addField(owner, channelId, { key: 'seats', label: 'Seats', type: 'number' });
  });

  const read = async (id: string) =>
    data<MemberDetail>(await call('GET', `/api/v1/members/${id}`, { cookie: owner.cookie }));
  const eventsOf = async (id: string) =>
    (
      await env.DB.prepare(
        'SELECT type FROM member_events WHERE channel_id = ?1 AND member_id = ?2',
      )
        .bind(channelId, id)
        .all<{ type: string }>()
    ).results.map((r) => r.type);

  it('a refused field leaves the status as it was', async () => {
    const member = await addMember(owner, channelId);
    const res = await call('PATCH', `/api/v1/members/${member.id}`, {
      cookie: owner.cookie,
      body: { status: 'unsubscribed', fields: { seats: 'not a number' } },
    });
    expect(res.status, await res.clone().text()).toBe(400);
    expect((await read(member.id)).status).toBe('active');

    const good = await call('PATCH', `/api/v1/members/${member.id}`, {
      cookie: owner.cookie,
      body: { status: 'unsubscribed', fields: { seats: 4 } },
    });
    expect(good.status, await good.clone().text()).toBe(200);
    expect(await read(member.id)).toMatchObject({ status: 'unsubscribed', fields: { seats: 4 } });
  });

  it('a status that moved meanwhile answers 409 and changes nothing', async () => {
    const member = await addMember(owner, channelId);
    const racing = databaseWith(/^UPDATE members SET status/, () =>
      env.DB.prepare("UPDATE members SET status = 'complained' WHERE id = ?1")
        .bind(member.id)
        .run(),
    );
    const res = await requestWith(
      { DB: racing.DB },
      'PATCH',
      `/api/v1/members/${member.id}`,
      owner,
      { status: 'unsubscribed', fields: { seats: 9 } },
    );
    expect(racing.ran()).toBe(true);
    expect(res.status, await res.clone().text()).toBe(409);
    const after = await read(member.id);
    expect(after.status).toBe('complained');
    expect(after.fields?.seats ?? null).toBeNull();
    expect(await eventsOf(member.id)).not.toContain('member.unsubscribed');
  });

  it('how they agreed is kept even when the rest of the request fails', async () => {
    const email = uniqueEmail('consent');
    const dying = databaseWith(/INSERT INTO audit_events/, () => Promise.reject(new Error('lost')));
    const res = await requestWith(
      { DB: dying.DB },
      'POST',
      `/api/v1/channels/${channelId}/members`,
      owner,
      { email, consent: true },
    );
    expect(dying.ran()).toBe(true);
    expect(res.status).toBe(500);
    const row = await env.DB.prepare(
      `SELECT m.id, (SELECT count(*) FROM member_consents c WHERE c.member_id = m.id) AS consents
         FROM members m WHERE m.channel_id = ?1 AND m.email = ?2`,
    )
      .bind(channelId, email)
      .first<{ id: string; consents: number }>();
    expect(row?.consents).toBe(1);
  });
});

describe('the audit log', () => {
  it('takes many entries at once and stays intact', async () => {
    const owner = await signIn();
    const entries = 24;
    const results = await Promise.allSettled(
      Array.from({ length: entries }, (_, i) =>
        appendAudit(env.DB, {
          workspaceId: owner.workspaceId,
          actorId: owner.me.operator.id,
          action: 'member.updated',
          targetType: 'member',
          targetId: newId('member'),
          metadata: { i },
        }),
      ),
    );
    expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
    const written = await env.DB.prepare(
      "SELECT count(*) AS n FROM audit_events WHERE workspace_id = ?1 AND action = 'member.updated'",
    )
      .bind(owner.workspaceId)
      .first<{ n: number }>();
    expect(written?.n).toBe(entries);
    expect((await verifyAuditChain(env.DB, owner.workspaceId)).ok).toBe(true);
  });
});

describe('telling pledgers', () => {
  let owner: Session;

  beforeAll(async () => {
    owner = await signIn();
  });

  async function pledgers(count: number) {
    const channelId = (await createChannel(owner)).id;
    await enableFlag('pledges', owner.workspaceId, channelId);
    await connectAccount(owner, channelId);
    await data(
      await call('POST', `/api/v1/channels/${channelId}/levels`, {
        cookie: owner.cookie,
        body: levelBody(),
      }),
      201,
    );
    const emails: string[] = [];
    for (let i = 0; i < count; i++) {
      const email = uniqueEmail('pledger');
      const member = await addMember(owner, channelId, { email });
      emails.push(email);
      await env.DB.prepare(
        `INSERT INTO pledges (id, channel_id, member_id, interval, currency, amount, created_at)
         VALUES (?1, ?2, ?3, 'month', 'usd', 700, ?4)`,
      )
        .bind(newId('pledge'), channelId, member.id, Date.now())
        .run();
    }
    return { channelId, emails, path: `/api/v1/channels/${channelId}/pledges/notify` };
  }

  /** The dev mailbox, counting pledge emails and failing for one address. */
  function mailbox(failFor: string | null = null) {
    const sent: string[] = [];
    return {
      sent,
      DEV_MAILBOX: new Proxy(env.DEV_MAILBOX, {
        get(target, name) {
          if (name !== 'put') {
            const value = Reflect.get(target, name) as unknown;
            return typeof value === 'function' ? value.bind(target) : value;
          }
          return async (key: string, value: string, options?: R2PutOptions) => {
            const text = String(value);
            if (failFor && text.includes(failFor)) throw new Error('mail is down');
            if (text.includes('"pledge"') && !key.includes('latest')) sent.push(text);
            return target.put(key, value, options);
          };
        },
      }),
    };
  }

  const statuses = async (channelId: string) =>
    (
      await env.DB.prepare('SELECT status FROM pledges WHERE channel_id = ?1 ORDER BY id')
        .bind(channelId)
        .all<{ status: string }>()
    ).results.map((r) => r.status);

  it('two clicks at once email each person once', async () => {
    const { channelId, emails, path } = await pledgers(3);
    const box = mailbox();
    const answers = await Promise.all([
      requestWith({ DEV_MAILBOX: box.DEV_MAILBOX }, 'POST', path, owner),
      requestWith({ DEV_MAILBOX: box.DEV_MAILBOX }, 'POST', path, owner),
    ]);
    const counts = await Promise.all(
      answers.map(async (res) => {
        expect(res.status, await res.clone().text()).toBe(200);
        return (await json<{ data: { emailed: number } }>(res)).data.emailed;
      }),
    );
    expect(counts[0]! + counts[1]!).toBe(emails.length);
    for (const email of emails) {
      expect(
        box.sent.filter((text) => text.includes(email)),
        email,
      ).toHaveLength(1);
    }
    expect(await statuses(channelId)).toEqual(['notified', 'notified', 'notified']);
  });

  it('an email that couldn’t go out puts that pledge back for next time', async () => {
    const { channelId, emails, path } = await pledgers(2);
    const failing = mailbox(emails[1]);
    const res = await requestWith({ DEV_MAILBOX: failing.DEV_MAILBOX }, 'POST', path, owner);
    expect(res.status).toBe(500);
    expect((await statuses(channelId)).sort()).toEqual(['notified', 'open']);

    const again = await data<{ emailed: number }>(
      await call('POST', path, { cookie: owner.cookie }),
    );
    expect(again.emailed).toBe(1);
    expect(await statuses(channelId)).toEqual(['notified', 'notified']);
  });
});
