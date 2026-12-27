// Site pages are cached under site_settings.cache_version, posts and custom pages for an hour
// (workers/site/src/edge/cache.ts), so every change readers can see has to move it on.
import { env } from 'cloudflare:test';
import type { CaptureForm, Good, LevelPrice, MediaAsset, MembershipLevel } from '@swarm/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { useStripeForTests } from '../src/lib/levels';
import { call, createChannel, pngBytes, signIn, uploadForm, type Session } from './helpers';
import { connectAccount, data, enableFlag, freshStripe, levelBody } from './money-helpers';

let owner: Session;
let channelId: string;
let other: string;

async function version(id = channelId): Promise<number> {
  const row = await env.DB.prepare('SELECT cache_version FROM site_settings WHERE channel_id = ?1')
    .bind(id)
    .first<{ cache_version: number }>();
  return row?.cache_version ?? 1;
}

/** Makes a request and says how far it moved the cache version, here and on another publication. */
async function moved(method: string, path: string, body?: unknown) {
  const before = [await version(), await version(other)] as const;
  const res = await call(method, path, { cookie: owner.cookie, ...(body ? { body } : {}) });
  expect(res.status, `${method} ${path}`).toBeLessThan(300);
  expect(await version(other)).toBe(before[1]);
  return { res, by: (await version()) - before[0] };
}

beforeAll(async () => {
  owner = await signIn();
  channelId = (await createChannel(owner)).id;
  other = (await createChannel(owner)).id;
  await connectAccount(owner, channelId);
  await enableFlag('goods', owner.workspaceId, channelId);
  await enableFlag('smart_prompts', owner.workspaceId, channelId);
  freshStripe();
});
afterAll(() => useStripeForTests(undefined));

describe('the site cache moves on', () => {
  it('with every change to a paid plan and its prices', async () => {
    const levels = `/api/v1/channels/${channelId}/levels`;
    const created = await moved('POST', levels, levelBody());
    expect(created.by).toBe(1);
    const level = await data<MembershipLevel>(created.res, 201);
    const url = `${levels}/${level.id}`;
    expect((await moved('PATCH', url, { benefits: ['The archive'] })).by).toBe(1);
    const price = await moved('POST', `${url}/prices`, { interval: 'month', amount: 900 });
    expect(price.by).toBe(1);
    const { id } = await data<LevelPrice>(price.res, 201);
    expect((await moved('DELETE', `${url}/prices/${id}`)).by).toBe(1);
    // Retired already: nothing changed.
    expect((await moved('DELETE', `${url}/prices/${id}`)).by).toBe(0);
    expect((await moved('PATCH', url, { status: 'archived' })).by).toBe(1);
  });

  it('with a picture’s alt text, focal point or deletion', async () => {
    const upload = await call('POST', `/api/v1/channels/${channelId}/media`, {
      cookie: owner.cookie,
      form: uploadForm(pngBytes()),
    });
    const url = `/api/v1/media/${(await data<MediaAsset>(upload, 201)).id}`;
    expect((await moved('PATCH', url, { altText: 'A fox' })).by).toBe(1);
    expect((await moved('PATCH', url, { focalPoint: { x: 0.2, y: 0.4 } })).by).toBe(1);
    expect((await moved('DELETE', url)).by).toBe(1);
  });

  it('with a change to a product', async () => {
    const goods = `/api/v1/channels/${channelId}/goods`;
    const good = await data<Good>(
      await call('POST', goods, { cookie: owner.cookie, body: { name: 'Guide', slug: 'guide' } }),
      201,
    );
    expect((await moved('PATCH', `${goods}/${good.id}`, { name: 'The guide' })).by).toBe(1);
  });

  it('when a form is deleted or a Smart Prompt moves, not when a draft is saved', async () => {
    const forms = `/api/v1/channels/${channelId}/capture-forms`;
    const create = async (body: Record<string, unknown>) =>
      data<CaptureForm>(await call('POST', forms, { cookie: owner.cookie, body }), 201);
    const form = await create({ name: 'Site' });
    const url = `/api/v1/capture-forms/${form.id}`;
    expect((await moved('PATCH', url, { name: 'Site form' })).by).toBe(0);
    expect((await moved('DELETE', url)).by).toBe(1);

    const placement = { trigger: 'dispatch_end', readers: 'anonymous', cooldownDays: 7 };
    const prompt = await create({ name: 'Prompt', kind: 'prompt', placement });
    const promptUrl = `/api/v1/capture-forms/${prompt.id}`;
    expect((await moved('PATCH', promptUrl, { name: 'Renamed' })).by).toBe(0);
    const paths = { ...placement, paths: ['/p/*'] };
    expect((await moved('PATCH', promptUrl, { placement: paths })).by).toBe(1);
  });
});
