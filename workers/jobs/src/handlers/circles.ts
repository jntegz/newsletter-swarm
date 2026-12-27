// Circle materialisation and scheduled re-evaluation.
//
// A refresh works out who joined and who left in one read, then writes only that difference in ONE
// db.batch, which D1 runs as a transaction: readers see the old membership or the new one, never a
// half-built Circle. Every statement is guarded on the Circle still being at the generation this
// message was queued for, so a refresh for a rule that has since changed (or a deleted Circle)
// changes nothing, and on nobody else having refreshed it since the read, so two refreshes that
// overlap can't apply a difference twice or undo each other. The first evaluation, a very large
// difference and a refresh that was overtaken do it all inside the transaction instead.
import { all, first, run } from '@swarm/db';
import {
  CIRCLE_STEADY_FIELDS,
  CIRCLE_STUCK_AFTER_MS,
  CircleRuleError,
  compileCircle,
  type CompiledCircle,
} from '@swarm/engine';
import type { JobsEnv } from '../env';

/** Circles are looked at this often, so "within the last N days" stays current. */
const CIRCLE_REFRESH_EVERY_MS = 60 * 60 * 1000;
/** At the latest after this long, also when nothing they read has changed. */
const STEADY_REFRESH_EVERY_MS = 24 * 60 * 60 * 1000;
/** A Member's updated_at is taken a little before the write that evaluations then see. */
const WRITE_SLACK_MS = 10_000;
/** Each lost refresh in a row doubles the wait before the next, up to 32 times (8 hours). */
const STUCK_BACKOFF_MAX_DOUBLINGS = 5;
const DUE_PER_RUN = 50;
/** One workspace fills at most this many of a run's places. */
const DUE_PER_WORKSPACE = 10;

/** The most Members a refresh writes by id; for more, the transaction works them out itself. */
const DIFFERENCE_MAX = 5_000;

interface CircleRow {
  channel_id: string;
  rule_json: string;
  evaluated_at: number | null;
}

interface Refresh {
  circleId: string;
  channelId: string;
  generation: number;
  compiled: CompiledCircle;
  now: number;
}

export async function refreshCircle(
  env: JobsEnv,
  circleId: string,
  generation: number,
  now = Date.now(),
): Promise<void> {
  const db = env.DB;
  // 'refreshing' before anything is read: a change from here on sets it back to pending and queues
  // another refresh. No row when it was deleted, or the rule changed after this message was
  // queued: a newer message will follow.
  const circle = await first<CircleRow>(
    db,
    `UPDATE circles SET status = 'refreshing', updated_at = ?1
      WHERE id = ?2 AND generation = ?3 AND deleted_at IS NULL
      RETURNING channel_id, rule_json, evaluated_at`,
    now,
    circleId,
    generation,
  );
  if (!circle) return;

  let compiled;
  try {
    compiled = await compileCircle(db, JSON.parse(circle.rule_json), circle.channel_id, now);
  } catch (error) {
    if (!(error instanceof CircleRuleError)) throw error;
    // A rule that no longer compiles (say, its profile field was deleted) won't on retry either.
    await run(
      db,
      `UPDATE circles SET status = 'failed', error = ?1, evaluated_at = ?2, updated_at = ?2,
              refresh_failures = 0
        WHERE id = ?3 AND generation = ?4`,
      error.message,
      now,
      circleId,
      generation,
    );
    return;
  }

  const refresh = { circleId, channelId: circle.channel_id, generation, compiled, now };
  // A Circle's first evaluation emits nothing: nobody "entered" a Circle that didn't exist yet.
  if (circle.evaluated_at === null) return replaceMembership(db, refresh, false);
  const difference = await readDifference(db, refresh);
  if (difference && (await applyDifference(db, refresh, circle.evaluated_at, difference))) return;
  await replaceMembership(db, refresh, true);
}

/**
 * Marks a refresh done, given SQL for the membership and for the time. evaluated_at also tells one
 * refresh from the next (applyDifference), so it always moves on. A change that arrived while this
 * ran set the status back to pending and queued another refresh; it stays pending for that one.
 */
const finished = (count: string, now: string) =>
  `UPDATE circles
      SET member_count = ${count}, evaluated_at = max(${now}, ifnull(evaluated_at + 1, ${now})),
          updated_at = ${now}, error = NULL, refresh_failures = 0,
          status = CASE status WHEN 'pending' THEN 'pending' ELSE 'ready' END`;

interface Difference {
  /** Members once it is applied. */
  count: number;
  /** JSON arrays of Member ids; null for nobody. */
  joined: string | null;
  left: string | null;
}

/** Who the rule adds and removes now, or null when that is more than is written by id. */
async function readDifference(db: D1Database, refresh: Refresh): Promise<Difference | null> {
  const { circleId, channelId, compiled } = refresh;
  let found: { matching: number; staying: number; members: number; joined: string } | null;
  try {
    // ?1 carries the rule's values (see compileCircle). One pass over the matches; the rule is
    // only run again below, when the numbers say someone left.
    found = await first(
      db,
      `SELECT count(*) AS matching, count(had.member_id) AS staying,
              (SELECT count(*) FROM circle_members WHERE circle_id = ?2) AS members,
              json_group_array(m.id) FILTER (WHERE had.member_id IS NULL) AS joined
         FROM members m
         LEFT JOIN circle_members had ON had.circle_id = ?2 AND had.member_id = m.id
        WHERE m.channel_id = ?3 AND (${compiled.where})`,
      ...compiled.params,
      circleId,
      channelId,
    );
  } catch (error) {
    // So many joined that their ids don't fit in one value (SQLITE_TOOBIG).
    if (/too ?big/i.test((error as Error)?.message ?? '')) return null;
    throw error;
  }
  if (!found) return null;
  const joined = found.matching - found.staying;
  const left = found.members - found.staying;
  if (joined > DIFFERENCE_MAX || left > DIFFERENCE_MAX) return null;
  const leaving = left
    ? await all<{ member_id: string }>(
        db,
        `SELECT member_id FROM circle_members
          WHERE circle_id = ?2 AND member_id NOT IN
                (SELECT m.id FROM members m WHERE m.channel_id = ?3 AND (${compiled.where}))
          LIMIT ${DIFFERENCE_MAX}`,
        ...compiled.params,
        circleId,
        channelId,
      )
    : [];
  return {
    count: found.members + joined - leaving.length,
    joined: joined ? found.joined : null,
    left: leaving.length ? JSON.stringify(leaving.map((row) => row.member_id)) : null,
  };
}

/**
 * Writes a difference read when the Circle was last evaluated at `readAt`, with the Flow triggers
 * (Phase 6) circle_exited / circle_entered just before the rows change. False when it changed
 * nothing: another refresh finished in between, or the rule changed.
 */
async function applyDifference(
  db: D1Database,
  { circleId, channelId, generation, now }: Refresh,
  readAt: number,
  { count, joined, left }: Difference,
): Promise<boolean> {
  const unchanged = `id = ?1 AND generation = ?2 AND deleted_at IS NULL AND evaluated_at = ?3`;
  const guard = `EXISTS (SELECT 1 FROM circles WHERE ${unchanged})`;
  const params = [circleId, generation, readAt];
  const statements: D1PreparedStatement[] = [];
  if (left) {
    statements.push(
      db
        .prepare(
          `INSERT INTO member_events (channel_id, member_id, type, payload_json, created_at)
           SELECT ?4, cm.member_id, 'circle_exited', json_object('circleId', ?1), ?5
             FROM circle_members cm
            WHERE cm.circle_id = ?1 AND cm.member_id IN (SELECT value FROM json_each(?6)) AND ${guard}`,
        )
        .bind(...params, channelId, now, left),
      db
        .prepare(
          `DELETE FROM circle_members
            WHERE circle_id = ?1 AND member_id IN (SELECT value FROM json_each(?4)) AND ${guard}`,
        )
        .bind(...params, left),
    );
  }
  if (joined) {
    // Through members: someone erased since the read is gone from there.
    statements.push(
      db
        .prepare(
          `INSERT INTO member_events (channel_id, member_id, type, payload_json, created_at)
           SELECT ?4, m.id, 'circle_entered', json_object('circleId', ?1), ?5 FROM members m
            WHERE m.id IN (SELECT value FROM json_each(?6)) AND ${guard}`,
        )
        .bind(...params, channelId, now, joined),
      db
        .prepare(
          `INSERT OR IGNORE INTO circle_members (circle_id, member_id, generation)
           SELECT ?1, m.id, ?2 FROM members m
            WHERE m.id IN (SELECT value FROM json_each(?4)) AND ${guard}`,
        )
        .bind(...params, joined),
    );
  }
  statements.push(
    db.prepare(`${finished('?4', '?5')} WHERE ${unchanged}`).bind(...params, count, now),
  );
  const results = await db.batch(statements);
  return (results.at(-1)?.meta.changes ?? 0) > 0;
}

/** Evaluates the rule and swaps the membership in one transaction, whatever the difference. */
async function replaceMembership(
  db: D1Database,
  { circleId, channelId, generation, compiled, now }: Refresh,
  emit: boolean,
): Promise<void> {
  // ?1 carries the rule's values (see compileCircle).
  const guard = `EXISTS (SELECT 1 FROM circles c WHERE c.id = ?2 AND c.generation = ?3 AND c.deleted_at IS NULL)`;
  const params = [...compiled.params, circleId, generation, channelId];
  // ?5 is now, ?6 is 1 when Flow triggers are emitted.
  await db.batch([
    db
      .prepare(
        `INSERT INTO member_events (channel_id, member_id, type, payload_json, created_at)
         SELECT ?4, cm.member_id, 'circle_exited', json_object('circleId', ?2), ?5 FROM circle_members cm
          WHERE cm.circle_id = ?2 AND ?6 = 1 AND ${guard}
            AND cm.member_id NOT IN (SELECT m.id FROM members m WHERE m.channel_id = ?4 AND (${compiled.where}))`,
      )
      .bind(...params, now, emit ? 1 : 0),
    db
      .prepare(
        `DELETE FROM circle_members
          WHERE circle_id = ?2 AND ${guard}
            AND member_id NOT IN (SELECT m.id FROM members m WHERE m.channel_id = ?4 AND (${compiled.where}))`,
      )
      .bind(...params),
    db
      .prepare(
        `INSERT INTO member_events (channel_id, member_id, type, payload_json, created_at)
         SELECT ?4, m.id, 'circle_entered', json_object('circleId', ?2), ?5 FROM members m
          WHERE m.channel_id = ?4 AND ?6 = 1 AND ${guard} AND (${compiled.where})
            AND NOT EXISTS (SELECT 1 FROM circle_members cm WHERE cm.circle_id = ?2 AND cm.member_id = m.id)`,
      )
      .bind(...params, now, emit ? 1 : 0),
    db
      .prepare(
        `INSERT OR IGNORE INTO circle_members (circle_id, member_id, generation)
         SELECT ?2, m.id, ?3 FROM members m
          WHERE m.channel_id = ?4 AND ${guard} AND (${compiled.where})`,
      )
      .bind(...params),
    db
      .prepare(
        `${finished('(SELECT count(*) FROM circle_members WHERE circle_id = ?1)', '?3')}
          WHERE id = ?1 AND generation = ?2 AND deleted_at IS NULL`,
      )
      .bind(circleId, generation, now),
  ]);
}

/**
 * Cron: queues Circles that haven't been evaluated recently, and any whose message was lost.
 * After an hour that is every Circle whose rule moves with time, reading or anything else that
 * doesn't queue a refresh by itself; one made only of CIRCLE_STEADY_FIELDS waits until a Member of
 * the Channel has changed since (a refresh was missed), or a day has passed. A lost refresh (the message failed or never ran) counts in refresh_failures and doubles the wait
 * before the next. Circles are taken by when the cron last looked at them (a lost one by when it
 * was last queued, not by its old evaluated_at), and one workspace fills at most
 * DUE_PER_WORKSPACE places, so Circles that keep failing can't hold every place in every run.
 */
export async function refreshDueCircles(env: JobsEnv, now: number): Promise<number> {
  const due = await all<{ id: string; generation: number }>(
    env.DB,
    `UPDATE circles
        SET refresh_failures = refresh_failures
              + CASE WHEN status IN ('pending', 'refreshing') THEN 1 ELSE 0 END,
            status = 'pending', updated_at = ?1
      WHERE id IN (
        SELECT id FROM (
          SELECT id, due_at,
                 row_number() OVER (PARTITION BY workspace_id ORDER BY due_at, id) AS n
            FROM (SELECT id, workspace_id,
                         CASE WHEN status IN ('pending', 'refreshing') THEN updated_at
                              ELSE ifnull(evaluated_at, 0) END AS due_at
                    FROM circles
                   WHERE deleted_at IS NULL
                     AND ((status IN ('ready', 'failed') AND ifnull(evaluated_at, 0) < ?1 - ?2
                           AND (ifnull(evaluated_at, 0) < ?1 - ?7
                             OR EXISTS (SELECT 1 FROM json_tree(rule_json) t
                                         WHERE (t.key = 'cmp' AND t.atom LIKE '%within_days')
                                            OR (t.key = 'field' AND t.atom NOT IN
                                                 (SELECT value FROM json_each(?8))))
                             OR EXISTS (SELECT 1 FROM members m
                                         WHERE m.channel_id = circles.channel_id
                                           AND m.updated_at > circles.evaluated_at - ?9)))
                       OR (status IN ('pending', 'refreshing')
                           AND updated_at < ?1 - ?3 * (1 << min(refresh_failures, ?6))))))
         WHERE n <= ?5 ORDER BY due_at, id LIMIT ?4)
      RETURNING id, generation`,
    now,
    CIRCLE_REFRESH_EVERY_MS,
    CIRCLE_STUCK_AFTER_MS,
    DUE_PER_RUN,
    DUE_PER_WORKSPACE,
    STUCK_BACKOFF_MAX_DOUBLINGS,
    STEADY_REFRESH_EVERY_MS,
    JSON.stringify(CIRCLE_STEADY_FIELDS),
    WRITE_SLACK_MS,
  );
  for (const circle of due) {
    await env.JOBS_QUEUE.send({
      type: 'circle_refresh',
      circleId: circle.id,
      generation: circle.generation,
    });
  }
  return due.length;
}
