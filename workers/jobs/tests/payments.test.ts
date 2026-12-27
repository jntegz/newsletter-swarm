import { env } from 'cloudflare:test';
import { sha256Hex } from '@swarm/db';
import { newId } from '@swarm/domain';
import {
  DevStripe,
  entitledLevel,
  reconcilePayPal,
  recomputeEntitlement,
  runPaymentsLifecycle,
  type StripeParams,
  type StripeRequestOptions,
} from '@swarm/engine';
import { describe, expect, it } from 'vitest';
import { runScheduled } from '../src/index';
import { addMember, jobsEnv, planOf, seedChannel } from './helpers';

const DAY = 86_400_000;

describe('payments lifecycle (5-minute cron)', () => {
  it('downgrades an expired grace period and ends a comp grant', async () => {
    const { channelId } = await seedChannel();
    const now = Date.now();
    const levelId = newId('membershipLevel', now);
    await env.DB.prepare(
      `INSERT INTO membership_levels (id, channel_id, name, created_at, updated_at) VALUES (?1, ?2, 'Supporter', ?3, ?3)`,
    )
      .bind(levelId, channelId, now)
      .run();
    const graced = await addMember(channelId, `graced-${crypto.randomUUID()}@example.com`);
    const comped = await addMember(channelId, `comped-${crypto.randomUUID()}@example.com`);
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO member_subscriptions (id, channel_id, member_id, level_id, source, status, stripe_subscription_id,
                current_period_end, grace_until, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, 'stripe', 'past_due', ?5, ?6, ?7, ?8, ?8)`,
      ).bind(
        newId('memberSubscription', now),
        channelId,
        graced,
        levelId,
        `sub_${crypto.randomUUID().slice(0, 8)}`,
        now + 20 * DAY,
        now + DAY,
        now,
      ),
      env.DB.prepare(
        `INSERT INTO member_subscriptions (id, channel_id, member_id, level_id, source, status, current_period_end, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, 'comp', 'active', ?5, ?6, ?6)`,
      ).bind(newId('memberSubscription', now), channelId, comped, levelId, now + DAY, now),
    ]);
    for (const member of [graced, comped]) {
      await recomputeEntitlement(env.DB, channelId, member, now);
      expect(await entitledLevel(env.DB, channelId, member, now)).toBe(levelId);
    }

    const later = now + 2 * DAY;
    await runScheduled(jobsEnv().env, '*/5 * * * *', later);
    for (const member of [graced, comped]) {
      expect(await entitledLevel(env.DB, channelId, member, later)).toBeUndefined();
    }
    const comp = await env.DB.prepare(
      'SELECT status, revoke_reason FROM member_subscriptions WHERE member_id = ?1',
    )
      .bind(comped)
      .first();
    expect(comp).toEqual({ status: 'ended', revoke_reason: 'expired' });
  });
});

/** Mail the dev mailbox holds for an address. */
async function mailTo(to: string): Promise<{ category: string; subject: string; text: string }[]> {
  const listing = await env.DEV_MAILBOX.list({ prefix: 'mail/', include: ['customMetadata'] });
  const keys = listing.objects.filter((o) => o.customMetadata?.to === to).map((o) => o.key);
  return Promise.all(
    keys.map(async (key) =>
      (await env.DEV_MAILBOX.get(key))!.json<{ category: string; subject: string; text: string }>(),
    ),
  );
}

describe('Gift Pass reminders (5-minute cron)', () => {
  const email = (label: string) => `${label}-${crypto.randomUUID().slice(0, 8)}@example.com`;

  async function giftRow(channelId: string, memberId: string, endsAt: number, now: number) {
    const id = newId('memberSubscription', now);
    await env.DB.prepare(
      `INSERT INTO member_subscriptions (id, channel_id, member_id, source, status, current_period_end, created_at, updated_at)
       VALUES (?1, ?2, ?3, 'gift', 'active', ?4, ?5, ?5)`,
    )
      .bind(id, channelId, memberId, endsAt, now)
      .run();
    return id;
  }

  it('reminds a claimed pass a week before it ends, once, with a link to the plans page', async () => {
    const { channelId } = await seedChannel();
    const now = Date.now();
    const holder = email('holder');
    const memberId = await addMember(channelId, holder);
    await giftRow(channelId, memberId, now + 10 * DAY, now);
    // A pass whose holder also pays gets no reminder.
    const payer = email('payer');
    const payerId = await addMember(channelId, payer);
    await giftRow(channelId, payerId, now + 10 * DAY, now);
    await env.DB.prepare(
      `INSERT INTO member_subscriptions (id, channel_id, member_id, source, status, stripe_subscription_id, created_at, updated_at)
       VALUES (?1, ?2, ?3, 'stripe', 'active', ?4, ?5, ?5)`,
    )
      .bind(
        newId('memberSubscription', now),
        channelId,
        payerId,
        `sub_${crypto.randomUUID().slice(0, 8)}`,
        now,
      )
      .run();

    // Ten days out: too early.
    await runScheduled(jobsEnv().env, '*/5 * * * *', now);
    expect(await mailTo(holder)).toHaveLength(0);

    const later = now + 4 * DAY;
    await runScheduled(jobsEnv().env, '*/5 * * * *', later);
    await runScheduled(jobsEnv().env, '*/5 * * * *', later + 5 * 60_000);
    const sent = await mailTo(holder);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.category).toBe('gift_pass_reminder');
    expect(sent[0]?.subject).toContain('gift subscription ends soon');
    expect(sent[0]?.text).toMatch(/http:\/\/ch-[a-z0-9-]+\.site\.localhost\/subscribe/);
    expect(await mailTo(payer)).toHaveLength(0);
  });

  it('reminds an unclaimed pass a fortnight before claim_by with a second link', async () => {
    const { channelId } = await seedChannel();
    const now = Date.now();
    const recipient = email('friend');
    const giftId = newId('giftPass', now);
    const claimBy = now + 20 * DAY;
    await env.DB.prepare(
      `INSERT INTO gift_passes (id, channel_id, months, purchaser_email, recipient_email, claim_token_hash, status, claim_by, created_at)
       VALUES (?1, ?2, 3, 'giver@example.com', ?3, ?4, 'paid', ?5, ?6)`,
    )
      .bind(giftId, channelId, recipient, 'f'.repeat(64), claimBy, now)
      .run();
    // A buyer who left no recipient is reminded instead.
    const buyer = email('buyer');
    await env.DB.prepare(
      `INSERT INTO gift_passes (id, channel_id, months, purchaser_email, status, claim_by, created_at)
       VALUES (?1, ?2, 1, ?3, 'paid', ?4, ?5)`,
    )
      .bind(newId('giftPass', now), channelId, buyer, claimBy, now)
      .run();

    await runScheduled(jobsEnv().env, '*/5 * * * *', now);
    expect(await mailTo(recipient)).toHaveLength(0);

    const later = now + 7 * DAY;
    await runScheduled(jobsEnv().env, '*/5 * * * *', later);
    await runScheduled(jobsEnv().env, '*/5 * * * *', later + 5 * 60_000);
    const sent = await mailTo(recipient);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.subject).toContain('is waiting');
    const token = /\/_swarm\/gift\/([A-Za-z0-9_-]+)/.exec(sent[0]?.text ?? '')?.[1];
    expect(token).toBeTruthy();
    const row = await env.DB.prepare(
      'SELECT claim_token_hash, reminder_token_hash, claim_reminded_at FROM gift_passes WHERE id = ?1',
    )
      .bind(giftId)
      .first<{
        claim_token_hash: string;
        reminder_token_hash: string;
        claim_reminded_at: number;
      }>();
    // The first link's hash is kept; the reminder's is added.
    expect(row?.claim_token_hash).toBe('f'.repeat(64));
    expect(row?.reminder_token_hash).toBe(await sha256Hex(token!));
    expect(row?.claim_reminded_at).toBe(later);

    const toBuyer = await mailTo(buyer);
    expect(toBuyer).toHaveLength(1);
    expect(toBuyer[0]?.text).toContain("hasn't been claimed yet");
  });

  it('sends nothing, and marks nothing, without mail', async () => {
    const { channelId } = await seedChannel();
    const now = Date.now();
    const memberId = await addMember(channelId, email('quiet'));
    const id = await giftRow(channelId, memberId, now + 3 * DAY, now);
    await runPaymentsLifecycle(env.DB, null, now);
    const row = await env.DB.prepare(
      'SELECT expiry_reminded_at FROM member_subscriptions WHERE id = ?1',
    )
      .bind(id)
      .first<{ expiry_reminded_at: number | null }>();
    expect(row?.expiry_reminded_at).toBeNull();
  });
});

/** Stripe with the subscriptions a test put there: what each is on, and which refuse to change. */
class SubscriptionStripe extends DevStripe {
  readonly prices = new Map<string, string>();
  readonly refuses = new Set<string>();
  override async request<T>(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    params: StripeParams = {},
    options: StripeRequestOptions = {},
  ): Promise<T> {
    const id = /^\/v1\/subscriptions\/(sub_[A-Za-z0-9_]+)$/.exec(path)?.[1];
    if (!id) return super.request<T>(method, path, params, options);
    this.calls.push({ method, path, params, options });
    if (method === 'POST') {
      if (this.refuses.has(id)) throw new Error('Stripe answered 402');
      this.prices.set(id, (params.items as { price: string }[])[0]!.price);
    }
    return {
      id,
      status: 'active',
      items: { data: [{ id: `si_${id}`, price: { id: this.prices.get(id) } }] },
    } as T;
  }
  moves = () => this.calls.filter((call) => call.method === 'POST').length;
}

describe('scheduled price changes', () => {
  const MIN = 60_000;
  const rand = () => crypto.randomUUID().replace(/-/g, '').slice(0, 16);

  async function plan(now: number) {
    const { channelId, workspaceId } = await seedChannel();
    const levelId = newId('membershipLevel', now);
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO stripe_accounts (channel_id, workspace_id, stripe_account_id, charges_enabled, connected_at, updated_at)
         VALUES (?1, ?2, ?3, 1, ?4, ?4)`,
      ).bind(channelId, workspaceId, `acct_${rand()}`, now),
      env.DB.prepare(
        `INSERT INTO membership_levels (id, channel_id, name, created_at, updated_at) VALUES (?1, ?2, 'Supporter', ?3, ?3)`,
      ).bind(levelId, channelId, now),
    ]);
    const stripe = new SubscriptionStripe();
    /** As the API writes it: scheduled when `at` is given, active at once when it isn't. */
    const price = async (
      amount: number,
      options: { created?: number; at?: number; existing?: string } = {},
    ) => {
      const id = newId('levelPrice', now);
      await env.DB.prepare(
        `INSERT INTO level_prices (id, level_id, channel_id, interval, currency, amount, status, effective_at, existing, stripe_price_id, created_at)
         VALUES (?1, ?2, ?3, 'month', 'usd', ?4, ?5, ?6, ?7, ?8, ?9)`,
      )
        .bind(
          id,
          levelId,
          channelId,
          amount,
          options.at ? 'scheduled' : 'active',
          options.at ?? null,
          options.existing ?? 'grandfather',
          `price_${id}`,
          options.created ?? now,
        )
        .run();
      return id;
    };
    const subscriber = async (priceId: string) => {
      const memberId = await addMember(channelId, `sub-${rand()}@example.com`);
      const id = `sub_${rand()}`;
      await env.DB.prepare(
        `INSERT INTO member_subscriptions (id, channel_id, member_id, level_id, price_id, source, status, stripe_subscription_id,
                interval, currency, amount, current_period_end, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, 'stripe', 'active', ?6, 'month', 'usd', 500, ?7, ?8, ?8)`,
      )
        .bind(
          newId('memberSubscription', now),
          channelId,
          memberId,
          levelId,
          priceId,
          id,
          now + 30 * DAY,
          now,
        )
        .run();
      stripe.prices.set(id, `price_${priceId}`);
      return id;
    };
    const priceOf = async (id: string) =>
      (
        await env.DB.prepare(
          'SELECT price_id FROM member_subscriptions WHERE stripe_subscription_id = ?1',
        )
          .bind(id)
          .first<{ price_id: string }>()
      )?.price_id;
    const tick = (at: number) => runPaymentsLifecycle(env.DB, stripe, at);
    return { channelId, levelId, stripe, price, subscriber, priceOf, tick };
  }

  it('tries a subscription that failed to move again, an hour later', async () => {
    const now = Date.now();
    const p = await plan(now);
    const old = await p.price(500);
    const moves = await p.subscriber(old);
    const fails = await p.subscriber(old);
    const next = await p.price(700, { at: now + DAY, existing: 'migrate' });
    p.stripe.refuses.add(fails);

    const due = now + DAY + MIN;
    const first = await p.tick(due);
    expect(first).toMatchObject({ pricesPromoted: 1, migrated: 1, migrationFailures: 1 });
    expect(await p.priceOf(moves)).toBe(next);
    expect(await p.priceOf(fails)).toBe(old);

    // Not on every run: one that can never move would take a place in each.
    const tried = p.stripe.moves();
    await p.tick(due + 5 * MIN);
    expect(p.stripe.moves()).toBe(tried);

    p.stripe.refuses.clear();
    expect(await p.tick(due + 61 * MIN)).toMatchObject({ migrated: 1, migrationFailures: 0 });
    expect(await p.priceOf(fails)).toBe(next);
    expect(p.stripe.prices.get(fails)).toBe(`price_${next}`);
    // Stripe repeats a stored failure for the same idempotency key.
    const keys = p.stripe.calls
      .filter((call) => call.method === 'POST' && call.path.endsWith(fails))
      .map((call) => call.options.idempotencyKey);
    expect(new Set(keys).size).toBe(2);
    // Nothing is left to do.
    const calls = p.stripe.calls.length;
    await p.tick(due + 3 * DAY);
    expect(p.stripe.calls).toHaveLength(calls);
  });

  it('moves a bounded number per run and gives every publication a turn', async () => {
    const now = Date.now();
    const big = await plan(now);
    const old = await big.price(500);
    await big.price(700, { at: now + DAY, existing: 'migrate' });
    for (let i = 0; i < 101; i++) await big.subscriber(old);
    const small = await plan(now);
    const smallOld = await small.price(500);
    const smallNext = await small.price(700, { at: now + DAY, existing: 'migrate' });
    const one = await small.subscriber(smallOld);
    big.stripe.prices.set(one, `price_${smallOld}`);

    const first = await big.tick(now + DAY + MIN);
    expect(first.migrated).toBe(100);
    expect(await small.priceOf(one)).toBe(smallNext);
    expect((await big.tick(now + DAY + 6 * MIN)).migrated).toBe(2);
  });

  it('takes a subscription straight to the newest price when both changes moved people', async () => {
    const now = Date.now();
    const p = await plan(now);
    const old = await p.price(500);
    const left = await p.subscriber(old);
    p.stripe.refuses.add(left);
    const middle = await p.price(700, { at: now + DAY, existing: 'migrate' });
    await p.tick(now + DAY + MIN);
    const onMiddle = await p.subscriber(middle);
    const newest = await p.price(900, {
      created: now + 2 * DAY,
      at: now + 3 * DAY,
      existing: 'migrate',
    });
    p.stripe.refuses.clear();
    await p.tick(now + 3 * DAY + MIN);
    expect(await p.priceOf(left)).toBe(newest);
    expect(await p.priceOf(onMiddle)).toBe(newest);
  });

  it('leaves people alone whom a change on the way let keep their price', async () => {
    const now = Date.now();
    const p = await plan(now);
    // Kept by the first change, so the second one is not theirs.
    const old = await p.price(500);
    const kept = await p.subscriber(old);
    const middle = await p.price(700, { at: now + DAY });
    await p.tick(now + DAY + MIN);
    const onMiddle = await p.subscriber(middle);
    const newest = await p.price(900, {
      created: now + 2 * DAY,
      at: now + 3 * DAY,
      existing: 'migrate',
    });
    await p.tick(now + 3 * DAY + MIN);
    expect(await p.priceOf(kept)).toBe(old);
    expect(await p.priceOf(onMiddle)).toBe(newest);

    // Left behind by a change that moved people, then a later one let everybody keep theirs.
    const q = await plan(now);
    const first = await q.price(500);
    const behind = await q.subscriber(first);
    q.stripe.refuses.add(behind);
    await q.price(700, { at: now + DAY, existing: 'migrate' });
    await q.tick(now + DAY + MIN);
    await q.price(900, { created: now + 2 * DAY, at: now + 3 * DAY });
    q.stripe.refuses.clear();
    await q.tick(now + 3 * DAY + MIN);
    await q.tick(now + 4 * DAY);
    expect(await q.priceOf(behind)).toBe(first);
  });

  it('never moves people for a price that changed at once or was only taken off sale', async () => {
    const now = Date.now();
    const p = await plan(now);
    const old = await p.price(500);
    const kept = await p.subscriber(old);
    // POST /prices without effectiveAt: existing paying Members keep theirs, whatever it says.
    const retire = (id: string, at: number) =>
      env.DB.prepare(`UPDATE level_prices SET status = 'retired', retired_at = ?1 WHERE id = ?2`)
        .bind(at, id)
        .run();
    await retire(old, now + DAY);
    const atOnce = await p.price(700, { created: now + DAY, existing: 'migrate' });
    await p.tick(now + 2 * DAY);
    expect(await p.priceOf(kept)).toBe(old);

    // Taken off sale, and only later a scheduled price for the same interval.
    const onSecond = await p.subscriber(atOnce);
    await retire(atOnce, now + 3 * DAY);
    await p.price(900, { created: now + 4 * DAY, at: now + 5 * DAY, existing: 'migrate' });
    await p.tick(now + 5 * DAY + MIN);
    expect(await p.priceOf(kept)).toBe(old);
    expect(await p.priceOf(onSecond)).toBe(atOnce);
    expect(p.stripe.moves()).toBe(0);
  });

  it('respects a price already changed on Stripe', async () => {
    const now = Date.now();
    const p = await plan(now);
    const old = await p.price(500);
    const next = await p.price(700, { at: now + DAY, existing: 'migrate' });
    const elsewhere = await p.subscriber(old);
    p.stripe.prices.set(elsewhere, 'price_their_own_choice');
    // Moved by a run whose own write was lost.
    const moved = await p.subscriber(old);
    p.stripe.prices.set(moved, `price_${next}`);
    await p.tick(now + DAY + MIN);
    expect(p.stripe.moves()).toBe(0);
    expect(p.stripe.prices.get(elsewhere)).toBe('price_their_own_choice');
    expect(await p.priceOf(elsewhere)).toBe(old);
    expect(await p.priceOf(moved)).toBe(next);
  });

  it('shows the new price on cached pages, and keeps the old one when the change is canceled', async () => {
    const now = Date.now();
    const p = await plan(now);
    const old = await p.price(500);
    const next = await p.price(700, { at: now + DAY });
    const version = async () =>
      (
        await env.DB.prepare('SELECT cache_version AS v FROM site_settings WHERE channel_id = ?1')
          .bind(p.channelId)
          .first<{ v: number }>()
      )?.v ?? 1;
    const before = await version();
    await p.tick(now);
    expect(await version()).toBe(before);

    // The operator cancels it after the run has read it as due.
    const real = env.DB.batch.bind(env.DB);
    let canceled = false;
    const racing = new Proxy(env.DB, {
      get(target, key) {
        if (key === 'batch') {
          return async (statements: D1PreparedStatement[]) => {
            if (!canceled) {
              canceled = true;
              await env.DB.prepare(
                `UPDATE level_prices SET status = 'retired', retired_at = ?1 WHERE id = ?2`,
              )
                .bind(now + DAY, next)
                .run();
            }
            return real(statements);
          };
        }
        const value = Reflect.get(target, key) as unknown;
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    await runPaymentsLifecycle(racing, p.stripe, now + DAY + MIN);
    const status = async (id: string) =>
      (
        await env.DB.prepare('SELECT status FROM level_prices WHERE id = ?1')
          .bind(id)
          .first<{ status: string }>()
      )?.status;
    expect(canceled).toBe(true);
    expect(await status(old)).toBe('active');

    const again = await p.price(800, { created: now + 2 * DAY, at: now + 3 * DAY });
    const cached = await version();
    await p.tick(now + 3 * DAY + MIN);
    expect(await status(again)).toBe('active');
    expect(await version()).toBeGreaterThan(cached);
  });

  it('reads its five-minute work through indexes', async () => {
    const run = (db: D1Database) => runPaymentsLifecycle(db, new DevStripe(), Date.now());
    const moves = await planOf(run, 'WITH RECURSIVE replaced');
    expect(moves).toContain('member_subscriptions_by_price');
    expect(moves).not.toMatch(/SCAN (s|p|f|t)\b/);
    expect(await planOf(run, "source IN ('comp', 'gift') AND status = 'active'")).toContain(
      'member_subscriptions_grant_end',
    );
    expect(await planOf(run, "revoke_reason = 'canceled'")).toContain(
      'member_subscriptions_paypal_end',
    );
    expect(await planOf(run, 'FROM member_entitlements e')).toContain('member_entitlements_expiry');
  });
});

describe('unfinished PayPal events', () => {
  it('are counted through their own index', async () => {
    const plan = await planOf(
      (db) => reconcilePayPal(db, undefined, Date.now()),
      'count(*) AS n FROM paypal_events',
    );
    expect(plan).toContain('paypal_events_unfinished');
  });
});
