// How often the dashboard asks again about something it follows.

const MINUTE = 60_000;

/**
 * The next look at something that waits until `until` (null when a person must act): nothing moves
 * before then, so once a minute, and just after the moment itself when that comes sooner. What is
 * due but hasn't moved yet is looked at quickly for one minute, then slowly again.
 */
export function waitingInterval(until: string | null, now = Date.now()): number {
  const left = until ? Date.parse(until) - now : Infinity;
  return Math.abs(left) < MINUTE ? Math.max(4000, left + 1000) : MINUTE;
}

/**
 * How long to wait before connecting again after the `failures`th failure in a row (from 1):
 * doubles from 2 seconds up to a minute. Half of it is random, so the tabs that lost the same
 * server don't all come back at the same moment.
 */
export function reconnectDelay(failures: number, random = Math.random()): number {
  const full = Math.min(MINUTE, 1000 * 2 ** failures);
  return full / 2 + (full / 2) * random;
}
