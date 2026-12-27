/**
 * The payments side of the jobs worker's 5-minute cron:
 * - entitlements whose grant ran out (grace expired, comp or gift ended, a Stripe period that
 *   passed without a renewal webhook) are recomputed, which drops or replaces the access;
 * - comp and gift rows past current_period_end become 'ended' (reason 'expired');
 * - unclaimed Gift Passes past claim_by expire;
 * - Gift Pass reminders, once each (when mail is given): the holder of a claimed pass a week before
 *   its access ends, unless they keep access another way; an unclaimed pass's recipient (or buyer)
 *   a fortnight before claim_by, with a second claim link. A row is marked before its mail goes
 *   out, and unmarked when sending throws, so a reminder is never sent twice and a failed one is
 *   retried by the next run;
 * - scheduled level prices whose effective_at passed become active, retiring the previous active
 *   price of the same level and interval, and the publication's pages show the new price;
 * - with existing = 'migrate', subscriptions on the old price move to the new one on Stripe with
 *   proration_behavior 'none', so the new amount applies from the next renewal. With 'grandfather'
 *   they stay where they are. Moving reads what is still on an old price, so one that failed, or
 *   didn't fit in a run, is moved by a later run.
 * Every step works in bounded batches; what doesn't fit is picked up by the next run.
 */
import { recomputeEntitlement } from './entitlements';
import { all, first, run } from './db';
import { bumpCacheStatement } from './hostnames';
import type { PaymentsMail } from './payments';
import {
  GIFT_CLAIM_REMINDER_DAYS,
  GIFT_EXPIRY_REMINDER_DAYS,
  hashGiftClaimToken,
  newGiftClaimToken,
  sendGiftClaimReminder,
  sendGiftExpiryReminder,
} from './payments-mail';
import { DAY_MS, idOf, isSubscription, str } from './payments-sync';
import type { StripeApi } from './stripe';

const BATCH = 200;
/** Subscriptions moved to a new price per run: two Stripe calls and at most two queries each. */
const PRICE_MOVES_PER_RUN = 100;
/** A subscription that couldn't be moved waits this long, so it doesn't take every run's places. */
const PRICE_MOVE_RETRY_MS = 60 * 60 * 1000;

export interface PaymentsLifecycleResult {
  recomputed: number;
  ended: number;
  giftsExpired: number;
  giftExpiryReminders: number;
  giftClaimReminders: number;
  reminderFailures: number;
  pricesPromoted: number;
  migrated: number;
  migrationFailures: number;
}

/**
 * `stripe` is null when payments are off: price migrations on Stripe are then skipped. Without
 * `mail` no Gift Pass reminders go out (and none are marked sent).
 */
export async function runPaymentsLifecycle(
  db: D1Database,
  stripe: StripeApi | null,
  now: number,
  mail: PaymentsMail | null = null,
): Promise<PaymentsLifecycleResult> {
  const result: PaymentsLifecycleResult = {
    recomputed: 0,
    ended: 0,
    giftsExpired: 0,
    giftExpiryReminders: 0,
    giftClaimReminders: 0,
    reminderFailures: 0,
    pricesPromoted: 0,
    migrated: 0,
    migrationFailures: 0,
  };
  const touched = new Map<string, string>();

  // Comp and gift grants that reached their end.
  const ended = await all<{ channel_id: string; member_id: string }>(
    db,
    `UPDATE member_subscriptions SET status = 'ended', revoked_at = ?1, revoke_reason = 'expired', updated_at = ?1
      WHERE id IN (SELECT id FROM member_subscriptions
                    WHERE source IN ('comp', 'gift') AND status = 'active' AND revoked_at IS NULL
                      AND current_period_end IS NOT NULL AND current_period_end <= ?1
                    LIMIT ?2)
     RETURNING channel_id, member_id`,
    now,
    BATCH,
  );
  result.ended = ended.length;
  for (const row of ended) touched.set(row.member_id, row.channel_id);

  // PayPal stops billing the moment a subscription is canceled and sends nothing when the paid
  // period runs out, so access ends here.
  const paypalEnded = await all<{ channel_id: string; member_id: string }>(
    db,
    `UPDATE member_subscriptions SET status = 'canceled', revoked_at = ?1, revoke_reason = 'canceled', updated_at = ?1
      WHERE id IN (SELECT id FROM member_subscriptions
                    WHERE paypal_subscription_id IS NOT NULL AND cancel_at IS NOT NULL AND cancel_at <= ?1
                      AND status <> 'canceled' AND revoked_at IS NULL
                    LIMIT ?2)
     RETURNING channel_id, member_id`,
    now,
    BATCH,
  );
  result.ended += paypalEnded.length;
  for (const row of paypalEnded) touched.set(row.member_id, row.channel_id);

  // Cached entitlements that have run out: grace that expired, a period with no renewal. Only
  // Members with subscription rows: Phase 4 entitlements without one are left alone.
  const expired = await all<{ channel_id: string; member_id: string }>(
    db,
    `SELECT e.channel_id, e.member_id FROM member_entitlements e
      WHERE e.kind = 'paid' AND e.expires_at IS NOT NULL AND e.expires_at <= ?1
        AND EXISTS (SELECT 1 FROM member_subscriptions s WHERE s.member_id = e.member_id)
      LIMIT ?2`,
    now,
    BATCH,
  );
  for (const row of expired) touched.set(row.member_id, row.channel_id);

  if (mail) {
    const reminders = await remindGiftPasses(db, mail, now);
    result.giftExpiryReminders = reminders.expiry;
    result.giftClaimReminders = reminders.claim;
    result.reminderFailures = reminders.failed;
  }

  // Unclaimed Gift Passes past their claim window.
  const gifts = await run(
    db,
    `UPDATE gift_passes SET status = 'expired'
      WHERE id IN (SELECT id FROM gift_passes WHERE status = 'paid' AND claim_by IS NOT NULL
                     AND claim_by <= ?1 LIMIT ?2)`,
    now,
    BATCH,
  );
  result.giftsExpired = gifts.meta.changes ?? 0;

  // Scheduled prices that are due.
  const due = await all<{ id: string; level_id: string; channel_id: string; interval: string }>(
    db,
    `SELECT id, level_id, channel_id, interval
       FROM level_prices WHERE status = 'scheduled' AND effective_at <= ?1
      ORDER BY effective_at LIMIT 50`,
    now,
  );
  for (const price of due) {
    // Retire first: one active price per level and interval is a unique index. A change that was
    // canceled since the read above retires nothing.
    await db.batch([
      db
        .prepare(
          `UPDATE level_prices SET status = 'retired', retired_at = ?1
            WHERE level_id = ?2 AND interval = ?3 AND status = 'active' AND id <> ?4
              AND EXISTS (SELECT 1 FROM level_prices n WHERE n.id = ?4 AND n.status = 'scheduled')`,
        )
        .bind(now, price.level_id, price.interval, price.id),
      db
        .prepare(`UPDATE level_prices SET status = 'active' WHERE id = ?1 AND status = 'scheduled'`)
        .bind(price.id),
      // The plans page and every page with a paywall show the price.
      bumpCacheStatement(db, price.channel_id, now),
    ]);
    result.pricesPromoted += 1;
  }

  if (stripe) {
    const moves = await moveToNewPrices(db, stripe, now);
    result.migrated = moves.migrated;
    result.migrationFailures = moves.failed;
  }

  for (const [memberId, channelId] of touched) {
    await recomputeEntitlement(db, channelId, memberId, now);
    // A grant whose end has passed can still be the best one (a Stripe period with no renewal
    // webhook): it grants nothing, so the cache row goes and isn't picked up again.
    await run(
      db,
      `DELETE FROM member_entitlements
        WHERE member_id = ?1 AND kind = 'paid' AND expires_at IS NOT NULL AND expires_at <= ?2`,
      memberId,
      now,
    );
    result.recomputed += 1;
  }
  return result;
}

async function remindGiftPasses(
  db: D1Database,
  mail: PaymentsMail,
  now: number,
): Promise<{ expiry: number; claim: number; failed: number }> {
  const out = { expiry: 0, claim: 0, failed: 0 };
  const deps = { db, mail };

  // Claimed passes whose access ends within the week. Marking is the claim on the row.
  const ending = await all<{
    id: string;
    channel_id: string;
    member_id: string;
    level_id: string | null;
    current_period_end: number;
  }>(
    db,
    `UPDATE member_subscriptions SET expiry_reminded_at = ?1
      WHERE id IN (SELECT id FROM member_subscriptions
                    WHERE source = 'gift' AND status = 'active' AND revoked_at IS NULL
                      AND expiry_reminded_at IS NULL
                      AND current_period_end > ?1 AND current_period_end <= ?2
                    LIMIT ?3)
     RETURNING id, channel_id, member_id, level_id, current_period_end`,
    now,
    now + GIFT_EXPIRY_REMINDER_DAYS * DAY_MS,
    BATCH,
  );
  for (const row of ending) {
    // A Member who pays, or holds a grant that outlasts this one, keeps reading: no reminder.
    const covered = await first(
      db,
      `SELECT 1 FROM member_subscriptions
        WHERE member_id = ?1 AND channel_id = ?2 AND id <> ?3 AND revoked_at IS NULL
          AND ((source = 'stripe' AND status IN ('trialing', 'active', 'past_due'))
            OR (source = 'lifetime' AND status = 'lifetime')
            OR (source IN ('comp', 'gift') AND status = 'active'
                AND (current_period_end IS NULL OR current_period_end > ?4)))`,
      row.member_id,
      row.channel_id,
      row.id,
      row.current_period_end,
    );
    if (covered) continue;
    try {
      const sent = await sendGiftExpiryReminder(deps, {
        channelId: row.channel_id,
        memberId: row.member_id,
        levelId: row.level_id,
        endsAt: row.current_period_end,
      });
      if (sent) out.expiry += 1;
    } catch {
      out.failed += 1;
      await run(
        db,
        'UPDATE member_subscriptions SET expiry_reminded_at = NULL WHERE id = ?1',
        row.id,
      );
    }
  }

  // Unclaimed passes whose claim window closes within the fortnight.
  const waiting = await all<{
    id: string;
    channel_id: string;
    level_id: string | null;
    months: number;
    purchaser_email: string;
    recipient_email: string | null;
    claim_by: number;
  }>(
    db,
    `SELECT id, channel_id, level_id, months, purchaser_email, recipient_email, claim_by
       FROM gift_passes
      WHERE status = 'paid' AND claim_reminded_at IS NULL AND claim_by > ?1 AND claim_by <= ?2
      ORDER BY claim_by LIMIT ?3`,
    now,
    now + GIFT_CLAIM_REMINDER_DAYS * DAY_MS,
    BATCH,
  );
  for (const pass of waiting) {
    const token = newGiftClaimToken();
    const marked = await first(
      db,
      `UPDATE gift_passes SET claim_reminded_at = ?1, reminder_token_hash = ?2
        WHERE id = ?3 AND status = 'paid' AND claim_reminded_at IS NULL RETURNING id`,
      now,
      await hashGiftClaimToken(token),
      pass.id,
    );
    if (!marked) continue;
    const to = pass.recipient_email ?? pass.purchaser_email;
    // An erased buyer's address is scrubbed: there is nobody to remind.
    if (!to.includes('@')) continue;
    try {
      const sent = await sendGiftClaimReminder(deps, {
        channelId: pass.channel_id,
        to,
        toRecipient: pass.recipient_email !== null,
        purchaserEmail: pass.purchaser_email,
        months: pass.months,
        levelId: pass.level_id,
        token,
        claimBy: pass.claim_by,
      });
      if (sent) out.claim += 1;
    } catch {
      out.failed += 1;
      await run(
        db,
        `UPDATE gift_passes SET claim_reminded_at = NULL, reminder_token_hash = NULL
          WHERE id = ?1 AND status = 'paid'`,
        pass.id,
      );
    }
  }
  return out;
}

interface PriceMove {
  id: string;
  channel_id: string;
  stripe_subscription_id: string;
  stripe_account_id: string;
  level_id: string;
  interval: string;
  from_price_id: string;
  from_stripe_price_id: string | null;
  to_price_id: string;
  to_stripe_price_id: string;
  amount: number;
  currency: string;
}

/**
 * Subscriptions still on a retired price that a 'migrate' change should have taken to the price
 * that is active now. `replaced` walks back from the active price: a scheduled price replaced the
 * one that was retired when it took effect, and the walk goes on only while each change on the way
 * said 'migrate'. So a price replaced twice goes straight to the newest one, and it stops at a
 * change that let people keep their price: one with 'grandfather', or one made at once
 * (effective_at NULL), which never moves anybody whatever `existing` says. A price that was only
 * taken off sale has no replacement either.
 *
 * Least recently touched first, one publication's in turn with the others'. A failed one is
 * touched when it is tried, then waits PRICE_MOVE_RETRY_MS.
 */
async function pendingPriceMoves(db: D1Database, now: number): Promise<PriceMove[]> {
  return all<PriceMove>(
    db,
    `WITH RECURSIVE replaced (id, level_id, interval, effective_at, retired_at, moves, to_id) AS (
       SELECT id, level_id, interval, effective_at, NULL, 1, id FROM level_prices
        WHERE status = 'active' AND existing = 'migrate' AND effective_at IS NOT NULL
          AND stripe_price_id IS NOT NULL
       UNION
       SELECT p.id, p.level_id, p.interval, p.effective_at, p.retired_at,
              p.existing = 'migrate' AND p.effective_at IS NOT NULL, r.to_id
         FROM replaced r
         JOIN level_prices p ON p.level_id = r.level_id AND p.interval = r.interval
          AND p.status = 'retired' AND p.retired_at >= r.effective_at
          AND (r.retired_at IS NULL OR p.retired_at < r.retired_at)
        WHERE r.moves = 1
          AND NOT EXISTS (SELECT 1 FROM level_prices x
                           WHERE x.level_id = p.level_id AND x.interval = p.interval
                             AND x.effective_at IS NULL AND x.created_at = p.retired_at)
     )
     SELECT id, channel_id, stripe_subscription_id, stripe_account_id, level_id, interval,
            from_price_id, from_stripe_price_id, to_price_id, to_stripe_price_id, amount, currency
       FROM (
         SELECT s.id, s.channel_id, s.stripe_subscription_id, a.stripe_account_id,
                r.level_id, r.interval, f.id AS from_price_id,
                f.stripe_price_id AS from_stripe_price_id, t.id AS to_price_id,
                t.stripe_price_id AS to_stripe_price_id, t.amount, t.currency, s.updated_at,
                row_number() OVER (PARTITION BY s.channel_id ORDER BY s.updated_at, s.id) AS turn
           FROM replaced r
           JOIN level_prices f ON f.id = r.id
           JOIN level_prices t ON t.id = r.to_id
           JOIN member_subscriptions s ON s.price_id = r.id AND s.channel_id = f.channel_id
            AND s.source = 'stripe' AND s.revoked_at IS NULL
           JOIN stripe_accounts a ON a.channel_id = s.channel_id AND a.status = 'connected'
          WHERE r.id <> r.to_id AND s.stripe_subscription_id IS NOT NULL
            AND s.status IN ('active', 'trialing', 'past_due')
            AND (s.updated_at < r.retired_at OR s.updated_at <= ?1))
      ORDER BY turn, updated_at, id LIMIT ?2`,
    now - PRICE_MOVE_RETRY_MS,
    PRICE_MOVES_PER_RUN,
  );
}

async function moveToNewPrices(
  db: D1Database,
  stripe: StripeApi,
  now: number,
): Promise<{ migrated: number; failed: number }> {
  const out = { migrated: 0, failed: 0 };
  for (const row of await pendingPriceMoves(db, now)) {
    // A webhook or the subscriber may have changed the plan since the read: that one is newer. The
    // level stays the same, so what the Member may read does too.
    const record = (price: { id: string; amount: number; currency: string }) =>
      run(
        db,
        `UPDATE member_subscriptions SET price_id = ?1, amount = ?2, currency = ?3, updated_at = ?4
          WHERE id = ?5 AND channel_id = ?6 AND price_id = ?7`,
        price.id,
        price.amount,
        price.currency,
        now,
        row.id,
        row.channel_id,
        row.from_price_id,
      );
    const target = { id: row.to_price_id, amount: row.amount, currency: row.currency };
    const tried = () =>
      run(db, 'UPDATE member_subscriptions SET updated_at = ?1 WHERE id = ?2', now, row.id);
    try {
      const path = `/v1/subscriptions/${encodeURIComponent(row.stripe_subscription_id)}`;
      const options = { account: row.stripe_account_id };
      const sub = await stripe.request<Record<string, unknown>>('GET', path, {}, options);
      const item = isSubscription(sub) ? (sub.items as { data: unknown[] }).data[0] : null;
      const itemId = str(item, 'id');
      if (!itemId) {
        out.failed += 1;
        await tried();
        continue;
      }
      // Ended on Stripe and the webhook is still to come: there is nothing left to move.
      if (sub.status === 'canceled' || sub.status === 'incomplete_expired') {
        await tried();
        continue;
      }
      const current = idOf(item, 'price');
      if (current !== row.to_stripe_price_id) {
        if (current !== row.from_stripe_price_id) {
          // Not on the price this row names. One of ours for the same level and interval: only the
          // row is behind, and a later run goes on from there. Any other price was chosen on
          // Stripe, so it stays. An unknown one is the old price itself when that was pay what you
          // want, which has no Stripe Price of its own.
          const known = current
            ? await first<{ id: string; amount: number; currency: string; same: number }>(
                db,
                `SELECT id, amount, currency, level_id = ?3 AND interval = ?4 AS same
                   FROM level_prices WHERE channel_id = ?1 AND stripe_price_id = ?2`,
                row.channel_id,
                current,
                row.level_id,
                row.interval,
              )
            : null;
          if (known || row.from_stripe_price_id !== null) {
            await (known?.same ? record(known) : tried());
            continue;
          }
        }
        await stripe.request(
          'POST',
          path,
          { items: [{ id: itemId, price: row.to_stripe_price_id }], proration_behavior: 'none' },
          {
            ...options,
            // Stripe repeats a stored answer, errors included, for the same key, so a later try
            // needs its own. The read above keeps a try after a success from changing anything.
            idempotencyKey: `migrate:${row.stripe_subscription_id}:${row.to_price_id}:${Math.floor(now / PRICE_MOVE_RETRY_MS)}`,
          },
        );
      }
      await record(target);
      out.migrated += 1;
    } catch {
      out.failed += 1;
      await tried();
    }
  }
  return out;
}
