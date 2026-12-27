// What the dashboard asks for again and how often: quickly while something moves, slowly while it
// waits, never once it is over. And the live socket of a send, which comes back after a drop
// without hammering the server.
import '../testing/dom';
import type { BroadcastReport } from '@swarm/domain';
import { QueryObserver, focusManager, type QueryObserverOptions } from '@tanstack/react-query';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeApi, hex, openPage, testClient } from '../testing/app';
import { circleQuery, circlesQuery } from './circles';
import { flowRunQuery } from './flows';
import { reconnectDelay, waitingInterval } from './polling';
import {
  broadcastOnHomeQuery,
  broadcastQuery,
  broadcastStatsQuery,
  finishedStatsQuery,
  useLiveBroadcast,
} from './send';

const ID = `br_${hex(5)}`;
const NOW = Date.parse('2026-12-01T12:00:00Z');
const at = (ms: number) => new Date(NOW + ms).toISOString();
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => {
  vi.useFakeTimers({
    now: NOW,
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  focusManager.setFocused(undefined);
});

/** How many times `query` asks in `ms`, after its first answer, with `data` as every answer. */
async function asked(query: object, data: unknown, ms: number) {
  const calls = fakeApi(() => data);
  const observer = new QueryObserver(testClient(), query as QueryObserverOptions);
  const stop = observer.subscribe(() => {});
  await pass(0);
  const first = calls.length;
  await pass(ms);
  stop();
  return calls.length - first;
}

const report = (patch: Partial<BroadcastReport>) => ({ id: ID, status: 'sending', ...patch });
const wait = (until: string | null) =>
  ({ reason: 'daily', since: at(0), until, left: 10, detail: null }) as never;

describe('the interval for something that waits', () => {
  it('is a minute, or less when the moment comes sooner', () => {
    expect(waitingInterval(null, NOW)).toBe(60_000);
    expect(waitingInterval(at(3_600_000), NOW)).toBe(60_000);
    expect(waitingInterval(at(20_000), NOW)).toBe(21_000);
  });

  it('is quick for a minute after the moment, then slow again', () => {
    expect(waitingInterval(at(-10_000), NOW)).toBe(4000);
    expect(waitingInterval(at(-90_000), NOW)).toBe(60_000);
  });
});

describe('following a segment that is being evaluated', () => {
  const circle = (status: string, since: number) => ({
    id: 'cr_1',
    status,
    updatedAt: new Date(Date.now() - since).toISOString(),
  });

  it('asks quickly for a minute, then slowly while the refresh waits for more changes', async () => {
    expect(await asked(circleQuery('cr_1'), circle('pending', 0), 10_100)).toBe(5);
    expect(await asked(circleQuery('cr_1'), circle('pending', 90_000), 61_000)).toBe(2);
    const list = (since: number) => ({ items: [circle('pending', since)], nextCursor: null });
    expect(await asked(circlesQuery('ch_1', null), list(0), 10_100)).toBe(2);
    expect(await asked(circlesQuery('ch_1', null), list(90_000), 61_000)).toBe(2);
  });

  it('stops once it is ready', async () => {
    expect(await asked(circleQuery('cr_1'), circle('ready', 0), 61_000)).toBe(0);
  });
});

describe('following a send', () => {
  it('asks quickly while emails go out, about once a minute while it waits for a limit', async () => {
    expect(await asked(broadcastQuery(ID), report({ waiting: null }), 10_100)).toBe(5);
    const waiting = report({ waiting: wait(at(3_600_000)) });
    expect(await asked(broadcastQuery(ID), waiting, 50_000)).toBe(0);
    expect(await asked(broadcastQuery(ID), waiting, 130_000)).toBe(2);
  });

  it('looks right after the time a wait ends', async () => {
    const waiting = report({ waiting: wait(at(20_000)) });
    expect(await asked(broadcastQuery(ID), waiting, 22_000)).toBe(1);
  });

  it('stops once the send is over, on Home too', async () => {
    const sent = report({ status: 'sent', waiting: null });
    expect(await asked(broadcastQuery(ID), sent, 300_000)).toBe(0);
    expect(await asked(broadcastOnHomeQuery(ID), sent, 300_000)).toBe(0);
    expect(await asked(broadcastOnHomeQuery(ID), report({ waiting: null }), 130_000)).toBe(2);
  });

  it('counts a finished send’s figures slowly on its report, and never again on Home', async () => {
    expect(await asked(broadcastStatsQuery(ID, true), {}, 10_100)).toBe(2);
    expect(await asked(broadcastStatsQuery(ID, false), {}, 130_000)).toBe(2);
    expect(await asked(finishedStatsQuery(ID), {}, 600_000)).toBe(0);
  });

  it('does not count them once more for a switch between tabs', async () => {
    const calls = fakeApi(() => ({}));
    const client = testClient();
    client.mount();
    const observer = new QueryObserver(client, broadcastStatsQuery(ID, false));
    const stop = observer.subscribe(() => {});
    await pass(20_000);
    focusManager.setFocused(false);
    focusManager.setFocused(true);
    await pass(100);
    expect(calls).toHaveLength(1);
    stop();
    client.unmount();
  });
});

describe('following an automation run', () => {
  const run = (status: string, nextAt: string | null) => ({ status, nextAt });

  it('asks quickly while it runs, slowly while it waits, never once it ended', async () => {
    const query = flowRunQuery(`fl_${hex(6)}`, `run_${hex(7)}`);
    expect(await asked(query, run('running', null), 12_100)).toBe(3);
    expect(await asked(query, run('waiting', at(86_400_000)), 50_000)).toBe(0);
    expect(await asked(query, run('completed', null), 300_000)).toBe(0);
  });
});

describe('the live socket of a send', () => {
  class FakeSocket {
    static all: FakeSocket[] = [];
    onopen: (() => void) | null = null;
    onclose: ((event: { code: number }) => void) | null = null;
    onmessage: ((event: { data: string }) => void) | null = null;
    closed = false;
    constructor(readonly url: string) {
      FakeSocket.all.push(this);
    }
    close() {
      this.closed = true;
    }
    drop(code: number) {
      this.onclose?.({ code });
    }
  }
  const latest = () => FakeSocket.all[FakeSocket.all.length - 1]!;

  function Follow({ live = true }: { live?: boolean }) {
    return <p>{useLiveBroadcast(ID, live) ? 'live' : 'polling'}</p>;
  }

  async function follow(live = true) {
    fakeApi(() => ({}));
    FakeSocket.all = [];
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.spyOn(Math, 'random').mockReturnValue(1);
    const page = await openPage(<Follow live={live} />);
    return page;
  }
  afterEach(() => void vi.restoreAllMocks());

  it('comes back after a dropped connection', async () => {
    const page = await follow();
    await act(async () => latest().onopen?.());
    await pass(60_000);
    expect(page.text()).toContain('live');
    await act(async () => latest().drop(1006));
    await pass(100);
    expect(page.text()).toContain('polling');
    await pass(1800);
    expect(FakeSocket.all).toHaveLength(1);
    await pass(200);
    expect(FakeSocket.all).toHaveLength(2);
    await act(async () => latest().onopen?.());
    await pass(10);
    expect(page.text()).toContain('live');
    await page.unmount();
  });

  it('waits longer after each failure, a minute at most', async () => {
    const page = await follow();
    for (const wait of [2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000]) {
      const before = FakeSocket.all.length;
      await act(async () => latest().drop(1006));
      await pass(wait - 100);
      expect(FakeSocket.all).toHaveLength(before);
      await pass(200);
      expect(FakeSocket.all).toHaveLength(before + 1);
    }
    await page.unmount();
  });

  it('counts a socket that opens and drops at once as a failure', async () => {
    const page = await follow();
    for (const wait of [2000, 4000]) {
      const before = FakeSocket.all.length;
      await act(async () => latest().onopen?.());
      await act(async () => latest().drop(1011));
      await pass(wait - 100);
      expect(FakeSocket.all).toHaveLength(before);
      await pass(200);
      expect(FakeSocket.all).toHaveLength(before + 1);
    }
    await page.unmount();
  });

  it('goes back in a second later when the server checks access again', async () => {
    const page = await follow();
    await act(async () => latest().onopen?.());
    await pass(300_000);
    await act(async () => latest().drop(4001));
    await pass(1100);
    expect(FakeSocket.all).toHaveLength(2);
    await page.unmount();
  });

  it('stops when the page closes, and never starts for a send that is over', async () => {
    const page = await follow();
    await act(async () => latest().drop(1006));
    await page.unmount();
    await pass(120_000);
    expect(FakeSocket.all).toHaveLength(1);

    const over = await follow(false);
    await pass(120_000);
    expect(FakeSocket.all).toHaveLength(0);
    await over.unmount();
  });

  it('spreads the tabs that lost the same server', () => {
    expect(reconnectDelay(1, 0)).toBe(1000);
    expect(reconnectDelay(1, 1)).toBe(2000);
    expect(reconnectDelay(20, 0)).toBe(30_000);
    expect(reconnectDelay(20, 1)).toBe(60_000);
  });
});
