-- What a mail service answers late, or more than once (docs/architecture.md "Capture",
-- docs/deliverability.md "Bounces").

-- A confirmation the mail service hasn't answered for: until when an answer can still come. Nobody
-- sends another one before that; after it the try counts as failed and the 15-minute cron sends it
-- again. NULL for every other request.
ALTER TABLE confirm_requests ADD COLUMN unanswered_until INTEGER;
CREATE INDEX confirm_requests_unanswered ON confirm_requests (unanswered_until)
  WHERE unanswered_until IS NOT NULL;

-- When a Direct Send was first reported delivered, as deliveries.delivered_at: the status alone
-- loses it once the email bounces. A 'delivered' row from before this has it in updated_at.
ALTER TABLE direct_sends ADD COLUMN delivered_at INTEGER;
