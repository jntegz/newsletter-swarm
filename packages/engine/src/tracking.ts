/**
 * Recording clicks and opens. Called from the track worker inside waitUntil. Nothing is recorded
 * for a delivery its person asked not to have tracked, whose publication has that kind of tracking
 * off now, or that no longer belongs to anyone (see tracking-choices.ts).
 */
import { ipPrefix } from '@swarm/db';
import { classifyClick, classifyOpen, uaFamily, type RequestSignals } from './classify';
import { mayBeUnrecorded } from './codes';
import { first, newIdFor } from './db';
import { recordableSql } from './tracking-choices';

export interface TrackSignals extends RequestSignals {
  ip: string | null;
}

export interface FollowedLink {
  url: string;
  /** Null: the send worker hasn't recorded this Delivery yet, so there is nothing to count on. */
  delivery: { broadcastId: string; sentAt: number } | null;
}

/**
 * Where a tracked link followed on `host` leads. Null when the Delivery and the link don't belong
 * to the same Broadcast, or the host doesn't serve it: a publication's verified link domain only
 * serves its own Deliveries, so one workspace's token can't make another publication's branded
 * domain redirect to a site it chose. Any other host (the install's shared link host) serves
 * every Delivery.
 *
 * Someone can follow a link before their Delivery is recorded. The token is signed, so its link id
 * is enough to send them where they were going.
 */
export async function followLink(
  db: D1Database,
  token: { deliveryId: string; linkTargetId: string },
  host: string,
  now = Date.now(),
): Promise<FollowedLink | null> {
  const name = host.toLowerCase().split(':')[0] ?? '';
  const verified = `SELECT 1 FROM sending_domains WHERE domain = ?3 AND kind = 'link' AND status = 'verified'`;
  const served = (channel: string) =>
    `(NOT EXISTS (${verified}) OR EXISTS (${verified} AND channel_id = ${channel}))`;
  const link = await first<{ url: string; broadcastId: string; sentAt: number }>(
    db,
    `SELECT l.url, d.broadcast_id AS broadcastId, d.sent_at AS sentAt
       FROM deliveries d JOIN link_targets l ON l.broadcast_id = d.broadcast_id
      WHERE d.id = ?1 AND l.id = ?2 AND ${served('d.channel_id')}`,
    token.deliveryId,
    token.linkTargetId,
    name,
  );
  if (link) {
    return { url: link.url, delivery: { broadcastId: link.broadcastId, sentAt: link.sentAt } };
  }
  if (!mayBeUnrecorded(token.deliveryId, now)) return null;
  const early = await first<{ url: string }>(
    db,
    `SELECT l.url FROM link_targets l JOIN broadcasts b ON b.id = l.broadcast_id
      WHERE l.id = ?2 AND NOT EXISTS (SELECT 1 FROM deliveries WHERE id = ?1)
        AND ${served('b.channel_id')}`,
    token.deliveryId,
    token.linkTargetId,
    name,
  );
  return early && { url: early.url, delivery: null };
}

/**
 * Stored hits per Delivery: a tracked link or pixel can be replayed for as long as its token is
 * valid, so what one token can write is bounded. After the cap a hit still redirects (or returns
 * the pixel) but stores nothing new; the Delivery's first-seen times are already set. Repeat-click
 * counts in reports therefore stop at the cap.
 */
export const MAX_CLICK_ROWS_PER_LINK = 20;
export const MAX_OPEN_ROWS_PER_DELIVERY = 20;

/**
 * Records a click. The classification's "another click on this Delivery in the last second" rule
 * is decided inside the insert, so concurrent hits can't all pass it, and the human flags and the
 * Flow event follow the stored row. A Delivery and link produce at most one link_clicked event, so
 * replaying a link can't wake a Flow wait again or inflate engagement. Whether the click may be
 * recorded at all is part of the insert too, so all of it is one trip to the database. Returns the
 * stored classification, or null when nothing was stored.
 */
export async function recordClick(
  db: D1Database,
  target: { deliveryId: string; linkTargetId: string; broadcastId: string; sentAt: number },
  signals: TrackSignals,
  now = Date.now(),
): Promise<string | null> {
  // Everything except the rate rule, which the insert applies against the stored clicks.
  const candidate = classifyClick(signals, {
    sentAt: target.sentAt,
    now,
    clicksInLastSecond: 0,
  });
  const id = newIdFor('click', now);
  // Whether the row just inserted (its id is bound as `param`) is a human click.
  const storedHuman = (param: string) =>
    `EXISTS (SELECT 1 FROM clicks WHERE id = ${param} AND classification = 'human')`;
  const results = await db.batch<{ classification: string }>([
    db
      .prepare(
        `INSERT INTO clicks (id, delivery_id, broadcast_id, link_target_id, classification, ua_family, ip_prefix, asn, created_at)
         SELECT ?1, ?2, ?3, ?4,
                CASE WHEN ?5 = 'human' AND EXISTS (
                       SELECT 1 FROM clicks WHERE delivery_id = ?2 AND created_at > ?9 - 1000)
                     THEN 'scanner' ELSE ?5 END,
                ?6, ?7, ?8, ?9
          WHERE ${recordableSql('click', '?2')}
            AND (SELECT count(*) FROM clicks WHERE delivery_id = ?2 AND link_target_id = ?4) < ?10`,
      )
      .bind(
        id,
        target.deliveryId,
        target.broadcastId,
        target.linkTargetId,
        candidate,
        uaFamily(signals.userAgent),
        ipPrefix(signals.ip),
        signals.asn,
        now,
        MAX_CLICK_ROWS_PER_LINK,
      ),
    // Flow trigger link_clicked (Phase 6): the first human click on this Delivery and link only;
    // the Member comes from the Delivery.
    db
      .prepare(
        `INSERT INTO member_events (channel_id, member_id, type, payload_json, created_at)
         SELECT d.channel_id, d.member_id, 'link_clicked',
                json_object('url', l.url, 'dispatchId', b.dispatch_id, 'broadcastId', b.id,
                            'linkTargetId', l.id), ?3
           FROM deliveries d JOIN broadcasts b ON b.id = d.broadcast_id
           JOIN link_targets l ON l.id = ?2 AND l.broadcast_id = b.id
          WHERE d.id = ?1 AND d.member_id IS NOT NULL AND ${storedHuman('?4')}
            AND NOT EXISTS (SELECT 1 FROM clicks c WHERE c.delivery_id = ?1 AND c.link_target_id = ?2
                              AND c.classification = 'human' AND c.id <> ?4)`,
      )
      .bind(target.deliveryId, target.linkTargetId, now, id),
    db
      .prepare(
        `UPDATE deliveries SET clicked_at = coalesce(clicked_at, ?1),
                human_clicked_at = CASE WHEN ${storedHuman('?2')} THEN coalesce(human_clicked_at, ?1) ELSE human_clicked_at END,
                human_opened_at = CASE WHEN ${storedHuman('?2')} THEN coalesce(human_opened_at, ?1) ELSE human_opened_at END,
                opened_at = CASE WHEN ${storedHuman('?2')} THEN coalesce(opened_at, ?1) ELSE opened_at END
          WHERE id = ?3 AND EXISTS (SELECT 1 FROM clicks WHERE id = ?2)
            AND (clicked_at IS NULL OR (human_clicked_at IS NULL AND ${storedHuman('?2')}))`,
      )
      // A human click implies the message was opened, even when images were blocked.
      .bind(now, id, target.deliveryId),
    db.prepare('SELECT classification FROM clicks WHERE id = ?1').bind(id),
  ]);
  return results.at(-1)?.results[0]?.classification ?? null;
}

/**
 * Records an open. Like recordClick, whether it may be recorded is decided inside the statements.
 * Returns the classification, or null when nothing may be recorded for this Delivery.
 */
export async function recordOpen(
  db: D1Database,
  deliveryId: string,
  signals: TrackSignals,
  now = Date.now(),
): Promise<string | null> {
  const classification = classifyOpen(signals);
  const human = classification === 'human';
  const results = await db.batch<{ recordable: number }>([
    // email_opened (Phase 6) wakes Flow waits: the first human open of a Flow email only. It runs
    // before the Delivery update below, which sets human_opened_at.
    ...(human
      ? [
          db
            .prepare(
              `INSERT INTO member_events (channel_id, member_id, type, payload_json, created_at)
               SELECT d.channel_id, d.member_id, 'email_opened',
                      json_object('dispatchId', b.dispatch_id, 'broadcastId', b.id), ?2
                 FROM deliveries d JOIN broadcasts b ON b.id = d.broadcast_id AND b.kind = 'flow'
                WHERE d.id = ?1 AND d.human_opened_at IS NULL AND ${recordableSql('open', '?1')}`,
            )
            .bind(deliveryId, now),
        ]
      : []),
    // At most MAX_OPEN_ROWS_PER_DELIVERY rows, whatever their classification.
    db
      .prepare(
        `INSERT INTO opens (id, delivery_id, broadcast_id, classification, ua_family, ip_prefix, asn, created_at)
         SELECT ?1, d.id, d.broadcast_id, ?3, ?4, ?5, ?6, ?7
           FROM deliveries d
          WHERE d.id = ?2 AND ${recordableSql('open', '?2')}
            AND (SELECT count(*) FROM opens WHERE delivery_id = ?2) < ?8`,
      )
      .bind(
        newIdFor('open', now),
        deliveryId,
        classification,
        uaFamily(signals.userAgent),
        ipPrefix(signals.ip),
        signals.asn,
        now,
        MAX_OPEN_ROWS_PER_DELIVERY,
      ),
    db
      .prepare(
        `UPDATE deliveries SET opened_at = coalesce(opened_at, ?1),
                human_opened_at = CASE WHEN ?2 THEN coalesce(human_opened_at, ?1) ELSE human_opened_at END
          WHERE id = ?3 AND (opened_at IS NULL OR (?2 AND human_opened_at IS NULL))
            AND ${recordableSql('open', '?3')}`,
      )
      .bind(now, human ? 1 : 0, deliveryId),
    db.prepare(`SELECT ${recordableSql('open', '?1')} AS recordable`).bind(deliveryId),
  ]);
  return results.at(-1)?.results[0]?.recordable ? classification : null;
}
