// A session's state is read from its row on every request: revoking it, or replacing its token,
// applies on the next one, and nothing about it is kept anywhere that could outlive it
// (docs/security.md "Sessions").
import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { call, json, seatAs, signIn, type Session } from './helpers';

/** Uses the session, so anything that kept a copy of it would have one. */
async function used(session: Session): Promise<Session> {
  expect((await call('GET', '/api/v1/auth/session', { cookie: session.cookie })).status).toBe(200);
  expect((await env.CACHE.list()).keys.filter((key) => key.name.startsWith('sess'))).toEqual([]);
  return session;
}

async function refused(session: Session) {
  const own = await call('GET', '/api/v1/auth/session', { cookie: session.cookie });
  expect(own.status).toBe(401);
  expect(JSON.stringify(await own.json())).not.toContain(session.email);
  const workspace = await call('GET', `/api/v1/workspaces/${session.workspaceId}/seats`, {
    cookie: session.cookie,
  });
  expect(workspace.status).toBe(401);
}

describe('a session that ended', () => {
  it('sign out everywhere: the other sessions stop on their next request', async () => {
    const victim = await used(await signIn());
    const other = { ...victim, cookie: (await signIn(victim.email)).cookie };
    const out = await call('POST', '/api/v1/auth/sessions/sign-out-everywhere', {
      cookie: other.cookie,
      body: { keepCurrent: true },
    });
    expect(out.status).toBe(200);
    await refused(victim);
    // The session that was kept goes on working.
    expect((await call('GET', '/api/v1/auth/session', { cookie: other.cookie })).status).toBe(200);
  });

  it('removing one device stops it on its next request', async () => {
    const victim = await used(await signIn());
    const other = { ...victim, cookie: (await signIn(victim.email)).cookie };
    const list = await call('GET', '/api/v1/auth/sessions', { cookie: other.cookie });
    const sessions = (await json<{ data: { id: string; current: boolean }[] }>(list)).data;
    const target = sessions.find((s) => !s.current);
    expect(target).toBeTruthy();
    const removed = await call('DELETE', `/api/v1/auth/sessions/${target!.id}`, {
      cookie: other.cookie,
    });
    expect(removed.status).toBe(204);
    await refused(victim);
  });

  it("a teammate's role change ends their old token", async () => {
    const owner = await signIn();
    const teammate = await used(await seatAs(owner.workspaceId, 'editor'));
    const seats = await call('GET', `/api/v1/workspaces/${owner.workspaceId}/seats`, {
      cookie: owner.cookie,
    });
    const seat = (
      await json<{ data: { id: string; operator: { id: string } }[] }>(seats)
    ).data.find((s) => s.operator.id === teammate.me.operator.id);
    const changed = await call(
      'PATCH',
      `/api/v1/workspaces/${owner.workspaceId}/seats/${seat!.id}`,
      { cookie: owner.cookie, body: { role: 'viewer' } },
    );
    expect(changed.status, await changed.clone().text()).toBe(200);
    await refused(teammate);
  });
});
