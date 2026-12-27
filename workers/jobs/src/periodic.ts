// Work the five-minute cron does less often than it fires. The period it last finished is kept in
// event_cursors, so nothing depends on one particular run: a run that never happened, or failed, is
// made up for by the next one five minutes later.
import { first, run } from '@swarm/db';

interface Periodic {
  /** The row's name in event_cursors. */
  name: string;
  everyMs: number;
  /** Where in the period it starts, in UTC (for a daily job, the time of day). */
  offsetMs?: number;
}

/**
 * Runs `work` until it has finished once in the period `now` is in. It returns whether there is
 * more to do: then the next run goes on, so a backlog clears at the cron's own pace.
 */
export async function oncePer(
  db: D1Database,
  job: Periodic,
  now: number,
  work: () => Promise<boolean>,
): Promise<void> {
  const period = Math.floor((now - (job.offsetMs ?? 0)) / job.everyMs);
  const done = await first<{ value: number }>(
    db,
    'SELECT value FROM event_cursors WHERE name = ?1',
    job.name,
  );
  if (done && done.value >= period) return;
  if (await work()) return;
  await run(
    db,
    `INSERT INTO event_cursors (name, value, updated_at) VALUES (?1, ?2, ?3)
     ON CONFLICT (name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    job.name,
    period,
    now,
  );
}
