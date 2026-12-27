-- Indexes and one counter for work that used to re-read whole tables (docs/architecture.md).

-- direct_send_days: how many Direct Sends a workspace made each UTC day, counted as they are
-- recorded, so the plan's daily limit is one row to check instead of every send of the day. The
-- jobs worker's daily cron drops days that are over.
CREATE TABLE direct_send_days (
  workspace_id  TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  day           TEXT NOT NULL CHECK (length(day) = 10),
  sends         INTEGER NOT NULL CHECK (sends >= 0),
  PRIMARY KEY (workspace_id, day)
) WITHOUT ROWID;
-- Today's sends so far still count against today's limit.
INSERT INTO direct_send_days (workspace_id, day, sends)
  SELECT workspace_id, date('now'), count(*) FROM direct_sends
   WHERE created_at >= CAST(strftime('%s', 'now', 'start of day') AS INTEGER) * 1000
   GROUP BY workspace_id;

-- Champions: the minute cron looks at pending referrals only.
CREATE INDEX referrals_pending ON referrals (created_at) WHERE status = 'pending';

-- Payments lifecycle (every five minutes): comp and gift grants that ended, canceled PayPal
-- subscriptions whose paid period ran out, paid access that ran out, and subscriptions still on a
-- retired price.
CREATE INDEX member_subscriptions_grant_end ON member_subscriptions (current_period_end)
  WHERE source IN ('comp', 'gift') AND status = 'active' AND revoked_at IS NULL;
CREATE INDEX member_subscriptions_paypal_end ON member_subscriptions (cancel_at)
  WHERE paypal_subscription_id IS NOT NULL AND cancel_at IS NOT NULL AND revoked_at IS NULL;
CREATE INDEX member_subscriptions_by_price ON member_subscriptions (price_id)
  WHERE source = 'stripe' AND revoked_at IS NULL;
CREATE INDEX member_entitlements_expiry ON member_entitlements (expires_at)
  WHERE expires_at IS NOT NULL;
