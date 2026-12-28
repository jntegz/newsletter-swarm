import { env, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';

const limiter = (name: string) => env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName(name));
const MINUTE = 60_000;
// Aligned to a window boundary so the arithmetic below is exact.
const T0 = 1_800_000_000_000 - (1_800_000_000_000 % MINUTE);

describe('RateLimiter', () => {
  it('allows up to the limit in a window, then refuses with a retry time', async () => {
    const stub = limiter('burst');
    const results = [];
    for (let i = 0; i < 4; i++) results.push(await stub.hit(3, MINUTE, T0 + i * 1000));
    expect(results.map((r) => r.allowed)).toEqual([true, true, true, false]);
    expect(results[2]!.remaining).toBe(0);
    expect(results[3]!.retryAfterSeconds).toBeGreaterThan(0);
    expect(results[3]!.retryAfterSeconds).toBeLessThanOrEqual(60);
  });

  it('slides: hits from the previous window count by how much they still overlap', async () => {
    const stub = limiter('slide');
    for (let i = 0; i < 4; i++) expect((await stub.hit(4, MINUTE, T0 + i)).allowed).toBe(true);
    // A quarter into the next window, 3 of the previous 4 hits still count: one more fits.
    expect((await stub.hit(4, MINUTE, T0 + MINUTE + MINUTE / 4)).allowed).toBe(true);
    expect((await stub.hit(4, MINUTE, T0 + MINUTE + MINUTE / 4 + 1)).allowed).toBe(false);
    // Three quarters in, only one previous hit still counts.
    expect((await stub.hit(4, MINUTE, T0 + MINUTE + (3 * MINUTE) / 4)).allowed).toBe(true);
    // Two windows later everything has expired.
    const later = T0 + 3 * MINUTE;
    for (let i = 0; i < 4; i++) expect((await stub.hit(4, MINUTE, later + i)).allowed).toBe(true);
  });

  it('keeps keys apart', async () => {
    expect((await limiter('a').hit(1, MINUTE, T0)).allowed).toBe(true);
    expect((await limiter('a').hit(1, MINUTE, T0 + 1)).allowed).toBe(false);
    expect((await limiter('b').hit(1, MINUTE, T0 + 1)).allowed).toBe(true);
  });

  it('forgets a key when its alarm fires after both windows', async () => {
    const stub = limiter('forget');
    const past = Date.now() - 3 * MINUTE;
    await stub.hit(1, MINUTE, past);
    expect((await stub.hit(1, MINUTE, past)).allowed).toBe(false);
    // Already due, so it may have run by itself.
    await runDurableObjectAlarm(stub);
    await vi.waitFor(() =>
      runInDurableObject(stub, async (_, state) => {
        expect(await state.storage.get('w')).toBeUndefined();
        expect(await state.storage.getAlarm()).toBeNull();
      }),
    );
    expect((await stub.hit(1, MINUTE, past)).allowed).toBe(true);
  });

  it('keeps a key that is still in use when an earlier alarm fires, and sets the next one', async () => {
    const stub = limiter('early-alarm');
    const now = Date.now();
    await stub.hit(1, MINUTE, now);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect((await stub.hit(1, MINUTE, now)).allowed).toBe(false);
    await runInDurableObject(stub, async (_, state) => {
      expect(await state.storage.getAlarm()).toBe(now - (now % MINUTE) + 2 * MINUTE);
    });
  });

  it('regression: a refused hit that opens a window does not make the alarm forget the count', async () => {
    const stub = limiter('refused-first');
    // A day, so the window can't end while the test runs.
    const DAY = 24 * 60 * MINUTE;
    const start = Date.now() - (Date.now() % DAY);
    expect((await stub.hit(1, DAY, start - 1)).allowed).toBe(true);
    expect((await stub.hit(1, DAY, start)).allowed).toBe(false);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect((await stub.hit(1, DAY, start + 1)).allowed).toBe(false);
  });

  it('sets one alarm, not one per hit', async () => {
    const stub = limiter('alarms');
    const alarm = () => runInDurableObject(stub, (_, state) => state.storage.getAlarm());
    await stub.hit(10, MINUTE, T0);
    const first = await alarm();
    // The next window's hits would have moved it.
    await stub.hit(10, MINUTE, T0 + MINUTE + 1);
    expect(await alarm()).toBe(first);
  });
});
