// What a taken dashboard session can't do on its own: give an app standing access, change where an
// app sends people, or point a publication's money at another account. Each needs a factor of the
// operator's own, just proved (docs/security.md "Standing feeds" and "Payment accounts").
import { env } from 'cloudflare:test';
import type { PayPalStatus, PaymentsStatus } from '@swarm/domain';
import { DevMailbox } from '@swarm/mail';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { sha256Hex } from '../src/lib/crypto';
import { usePayPalFetchForTests } from '../src/routes/paypal';
import {
  call,
  createChannel,
  freshFactor,
  json,
  seatAs,
  signIn,
  uniqueEmail,
  type Session,
} from './helpers';
import { data, enableFlag, freshStripe } from './money-helpers';
import { REDIRECT, authorizeQuery, createApp, pkce, setPlan } from './oauth-helpers';

let owner: Session;
/** The other owner, who hears about changes the first one makes. */
let partner: Session;
let channelId: string;

beforeAll(async () => {
  freshStripe();
  owner = await signIn();
  await setPlan(owner.workspaceId, 'scale');
  channelId = (await createChannel(owner)).id;
  partner = await seatAs(owner.workspaceId, 'owner', uniqueEmail('partner'));
  await enableFlag('stripe_own_key', owner.workspaceId, channelId);
  await enableFlag('paypal_memberships', owner.workspaceId, channelId);
});

afterEach(() => usePayPalFetchForTests(null));

/** Leaves the operator's factor in place, proved `method` at `at`. */
async function proved(s: Session, method: 'totp' | 'sso', at: number): Promise<Session> {
  await freshFactor(s);
  const hash = await sha256Hex(s.cookie.split('=')[1] as string);
  await env.DB.prepare(
    'UPDATE sessions SET mfa_method = ?1, mfa_verified_at = ?2 WHERE token_hash = ?3',
  )
    .bind(method, at, hash)
    .run();
  return s;
}

const longAgo = () => Date.now() - 60 * 60_000;

/** `request` is refused without the check, for each way a session can lack it. */
async function needsFreshFactor(s: Session, request: () => Promise<Response>) {
  for (const [method, at] of [
    ['totp', longAgo()],
    // An identity provider's word is not a factor of the operator's own.
    ['sso', Date.now()],
  ] as const) {
    await proved(s, method, at);
    const res = await request();
    expect(res.status, `${method}: ${await res.clone().text()}`).toBe(403);
    expect(await res.json()).toMatchObject({
      error: { details: [{ path: 'secondFactor', message: 'step_up_required' }] },
    });
  }
}

const mailsTo = async (s: Session, category: string) =>
  (await new DevMailbox(env.DEV_MAILBOX).list({ to: s.email, limit: 50 })).filter(
    (m) => m.category === category,
  );

describe('OAuth apps', () => {
  const appsPath = (id = '') => `/api/v1/workspaces/${owner.workspaceId}/oauth-apps${id}`;
  const appBody = {
    name: 'Sync tool',
    clientType: 'confidential',
    redirectUris: [REDIRECT],
    scopes: ['members:read'],
  };

  it('an operator with no factor at all can’t register or allow one', async () => {
    const admin = await seatAs(owner.workspaceId, 'admin');
    const res = await call('POST', appsPath(), { cookie: admin.cookie, body: appBody });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      error: { details: [{ path: 'secondFactor', message: 'factor_required' }] },
    });
  });

  it('registering one needs the check', async () => {
    const create = () => call('POST', appsPath(), { cookie: owner.cookie, body: appBody });
    await needsFreshFactor(owner, create);
    await freshFactor(owner);
    expect((await create()).status).toBe(201);
  });

  it('new redirect URIs, new scopes and a new secret need it; a new name doesn’t', async () => {
    const { app } = await createApp(owner, {
      scopes: ['members:read'],
      clientType: 'confidential',
    });
    const patch = (body: unknown) =>
      call('PATCH', appsPath(`/${app.id}`), { cookie: owner.cookie, body });
    const rotate = () =>
      call('POST', appsPath(`/${app.id}/rotate-secret`), { cookie: owner.cookie });

    await needsFreshFactor(owner, () => patch({ redirectUris: ['https://evil.example/cb'] }));
    await needsFreshFactor(owner, () => patch({ scopes: ['members:read', 'members:write'] }));
    await needsFreshFactor(owner, rotate);
    const unchanged = await env.DB.prepare(
      'SELECT redirect_uris_json AS uris, scopes_json AS scopes FROM oauth_apps WHERE id = ?1',
    )
      .bind(app.id)
      .first<{ uris: string; scopes: string }>();
    expect(unchanged).toEqual({
      uris: JSON.stringify([REDIRECT]),
      scopes: JSON.stringify(['members:read']),
    });

    // The form sends everything it shows: only a real change asks.
    expect(
      (await patch({ name: 'Renamed', redirectUris: [REDIRECT], scopes: ['members:read'] })).status,
    ).toBe(200);
    await freshFactor(owner);
    expect((await patch({ redirectUris: ['https://app.example/other'] })).status).toBe(200);
    expect((await rotate()).status).toBe(200);
  });

  it('allowing one needs it, and makes no grant without it; denying and revoking don’t', async () => {
    const { app } = await createApp(owner, { scopes: ['members:read'] });
    const { challenge } = pkce();
    const query = authorizeQuery({
      clientId: app.clientId,
      scope: 'members:read',
      challenge: await challenge(),
    });
    const decide = (decision: 'allow' | 'deny') =>
      call('POST', '/api/v1/oauth/consent', {
        cookie: owner.cookie,
        body: { ...query, decision, workspaceId: owner.workspaceId },
      });
    const grants = async () =>
      (await env.DB.prepare('SELECT count(*) AS n FROM oauth_grants WHERE app_id = ?1')
        .bind(app.id)
        .first<{ n: number }>())!.n;

    await needsFreshFactor(owner, () => decide('allow'));
    expect(await grants()).toBe(0);
    expect((await decide('deny')).status).toBe(200);

    await freshFactor(owner);
    expect((await decide('allow')).status).toBe(200);
    expect(await grants()).toBe(1);

    await proved(owner, 'totp', longAgo());
    expect((await call('DELETE', appsPath(`/${app.id}`), { cookie: owner.cookie })).status).toBe(
      204,
    );
  });
});

describe('payment accounts', () => {
  const base = () => `/api/v1/channels/${channelId}/payments`;
  const as = (method: string, path: string, body?: unknown) => () =>
    call(method, `${base()}${path}`, {
      cookie: owner.cookie,
      ...(body === undefined ? {} : { body }),
    });
  const status = async () =>
    data<PaymentsStatus>(await call('GET', base(), { cookie: owner.cookie }));

  it('Stripe Connect: starting and disconnecting need it, and the other owner is told', async () => {
    const start = as('POST', '/connect');
    await needsFreshFactor(owner, start);
    await freshFactor(owner);
    const { url } = await data<{ url: string }>(await start());
    // Stripe sends them back later than the check lasts: the signed state carries it.
    await proved(owner, 'totp', longAgo());
    const account = `acct_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const back = await call(
      'GET',
      `/api/v1/payments/connect/callback?${new URLSearchParams({
        code: `dev_${account}`,
        state: new URL(url).searchParams.get('state')!,
      })}`,
      { cookie: owner.cookie },
    );
    expect(back.headers.get('location')).toContain('connected=1');

    await needsFreshFactor(owner, as('POST', '/disconnect'));
    expect((await status()).connected).toBe(true);
    await freshFactor(owner);
    await data(await as('POST', '/disconnect')());

    const told = await mailsTo(partner, 'payment_account_changed');
    expect(told.map((m) => m.subject).sort()).toEqual([
      'Payment account connected: Field Notes',
      'Payment account disconnected: Field Notes',
    ]);
    for (const mail of told) {
      expect(mail.text).toContain(account);
      expect(mail.text).toContain(owner.email);
    }
    expect(await mailsTo(owner, 'payment_account_changed')).toEqual([]);
  });

  it('a restricted Stripe key needs it', async () => {
    const save = as('PUT', '/stripe-key', { apiKey: 'rk_test_0123456789abcd' });
    await needsFreshFactor(owner, save);
    expect((await status()).connected).toBe(false);
    const before = (await mailsTo(partner, 'payment_account_changed')).length;
    await freshFactor(owner);
    await data(await save());
    expect(await mailsTo(partner, 'payment_account_changed')).toHaveLength(before + 1);
    await data(await as('POST', '/disconnect')());
  });

  it('PayPal: connecting and disconnecting need it, and the other owner is told', async () => {
    let asked = 0;
    usePayPalFetchForTests((async (input: RequestInfo | URL) => {
      asked++;
      return new URL(String(input)).pathname === '/v1/oauth2/token'
        ? Response.json({ access_token: 'token', expires_in: 32400 })
        : Response.json({ id: 'wh_1' });
    }) as typeof fetch);
    const connect = as('PUT', '/paypal', {
      mode: 'sandbox',
      clientId: 'paypal_client_id_1',
      secret: 'paypal_secret_abcd',
    });
    const connected = async () =>
      (await json<{ data: PayPalStatus }>(await as('GET', '/paypal')())).data.connected;
    const before = (await mailsTo(partner, 'payment_account_changed')).length;

    await needsFreshFactor(owner, connect);
    expect(asked).toBe(0);
    await freshFactor(owner);
    await data(await connect());
    expect(await connected()).toBe(true);

    await needsFreshFactor(owner, as('DELETE', '/paypal'));
    expect(await connected()).toBe(true);
    await freshFactor(owner);
    await data(await as('DELETE', '/paypal')());
    expect(await connected()).toBe(false);
    expect(await mailsTo(partner, 'payment_account_changed')).toHaveLength(before + 2);
  });
});
