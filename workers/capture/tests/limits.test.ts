// The rate limits of the public endpoints (guard.ts): a caller who is refused, or who never passed
// the challenge, can't use up a limit that belongs to a form or to someone else's address, and an
// IPv6 caller is counted by the /64 their connection is given.
import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import {
  addMember,
  call,
  mailTo,
  nextIp,
  ORIGIN,
  seedChannel,
  seedForm,
  submitJson,
  uniqueEmail,
} from './helpers';
import { turnstile } from './turnstile';

/** How many hits a form has had this window. Reading it counts as one more. */
async function formHits(formId: string): Promise<number> {
  const stub = env.RATE_LIMITER.get(
    env.RATE_LIMITER.idFromName(`subscribeForm:${formId}`),
  ) as unknown as { hit(limit: number, windowMs: number): Promise<{ remaining: number }> };
  return 600 - (await stub.hit(600, 600_000)).remaining - 1;
}

describe('a form’s shared limit', () => {
  it('isn’t used up by one caller past their own', async () => {
    const { id } = await seedForm(await seedChannel());
    const ip = nextIp();
    const statuses = [];
    for (let i = 0; i < 14; i++) {
      statuses.push((await submitJson(id, { email: uniqueEmail() }, { ip })).status);
    }
    expect(statuses.filter((status) => status === 200)).toHaveLength(10);
    expect(statuses.filter((status) => status === 429)).toHaveLength(4);
    expect(await formHits(id)).toBe(10);
  });

  it('isn’t used up by posts that never passed the challenge', async () => {
    const { id } = await seedForm(await seedChannel());
    turnstile.pass = false;
    for (let i = 0; i < 5; i++) {
      expect((await submitJson(id, { email: uniqueEmail() })).status).toBe(403);
    }
    expect(await formHits(id)).toBe(0);
  });
});

describe('the limit on links to one address', () => {
  const ask = (email: string, ip = nextIp()) =>
    call('/m', {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: ORIGIN,
        'cf-connecting-ip': ip,
      },
      body: new URLSearchParams({ email, 'cf-turnstile-response': 'token' }).toString(),
    });

  it('can’t be used up by someone else without passing the challenge', async () => {
    const { channelId } = await seedChannel();
    const email = uniqueEmail();
    await addMember(channelId, email, 'active');
    turnstile.pass = false;
    for (let i = 0; i < 5; i++) expect((await ask(email)).status).toBe(403);
    turnstile.pass = true;
    expect((await ask(email)).status).toBe(200);
    expect(await mailTo(email)).toHaveLength(1);
  });

  it('can’t be used up by a caller who is already refused', async () => {
    const { channelId } = await seedChannel();
    const email = uniqueEmail();
    await addMember(channelId, email, 'active');
    const ip = nextIp();
    for (let i = 0; i < 5; i++) await ask(uniqueEmail(), ip);
    for (let i = 0; i < 4; i++) expect((await ask(email, ip)).status).toBe(429);
    expect((await ask(email)).status).toBe(200);
  });
});

describe('IPv6 callers', () => {
  it('share one limit across their /64', async () => {
    const { id } = await seedForm(await seedChannel());
    const from = (ip: string) => submitJson(id, { email: uniqueEmail() }, { ip });
    const statuses = [];
    for (let i = 1; i <= 11; i++) {
      statuses.push((await from(`2001:db8:77:1::${i.toString(16)}`)).status);
    }
    expect(statuses.slice(0, 10).every((status) => status === 200)).toBe(true);
    expect(statuses[10]).toBe(429);
    expect((await from('2001:db8:77:2::1')).status).toBe(200);
  });
});
