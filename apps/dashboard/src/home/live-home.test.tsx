// What Home reads: figures for its chart from one overview read, not a count per send, and nothing
// again and again for sends that are over.
import '../testing/dom';
import type { BroadcastStats, DispatchSummary } from '@swarm/domain';
import { act } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CH, CHANNEL, fakeApi, hex, openPage } from '../testing/app';
import { useLiveHome } from './useLiveHome';

const broadcastId = (n: number) => `br_${hex(n)}`;
const day = (n: number) => `2026-11-${String(n).padStart(2, '0')}T09:00:00.000Z`;
/** Eight sends, the newest first. */
const NUMBERS = [8, 7, 6, 5, 4, 3, 2, 1];

const posts = NUMBERS.map((n) => ({
  id: `dp_${hex(n)}`,
  channelId: CH,
  kind: 'broadcast',
  status: 'sent',
  subject: `Issue ${n}`,
  latestBroadcastId: broadcastId(n),
  sentAt: day(n),
  updatedAt: day(n),
})) as unknown as DispatchSummary[];

const overview = {
  members: { active: 100, joinedLast30Days: 0, leftLast30Days: 0 },
  broadcasts: NUMBERS.map((n) => ({
    id: broadcastId(n),
    dispatchId: `dp_${hex(n)}`,
    subject: `Issue ${n}`,
    status: 'sent',
    createdAt: day(n),
    completedAt: day(n),
    recipientCount: 100,
    delivered: 100,
    humanOpens: 40 + n,
    humanClicks: n,
    openRate: (40 + n) / 100,
    clickRate: n / 100,
  })),
};

const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

function Probe() {
  const { model } = useLiveHome(CHANNEL);
  if (!model) return <p>Loading</p>;
  return (
    <p>
      {model.sends.map((s) => `${s.name}: ${s.open.toFixed(0)}% ${s.click.toFixed(0)}%`).join(', ')}
      {` | bounced ${model.lastSend?.bounced}`}
    </p>
  );
}

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('draws the last sends from the overview and counts only the last one in full', async () => {
  const calls = fakeApi(({ path }) => {
    if (path.includes('/dispatches')) return posts;
    if (path.endsWith('/overview')) return overview;
    if (path.endsWith('/members/counts')) return { active: 100, pending: 0 };
    if (path.endsWith('/stats')) {
      return {
        delivered: 100,
        sent: 103,
        openRate: 0.48,
        humanClicks: 8,
        bounced: 3,
      } as Partial<BroadcastStats>;
    }
    if (path.includes('/broadcasts/')) return { id: broadcastId(8), status: 'sent' };
    if (/(sending-domains|ramps|sender-identities)$/.test(path)) return [];
    return undefined;
  });
  const page = await openPage(<Probe />);
  await pass(1000);
  expect(page.text()).toContain(
    [1, 2, 3, 4, 5, 6, 7, 8].map((n) => `Issue ${n}: ${40 + n}% ${n}%`).join(', ') + ' | bounced 3',
  );
  expect(calls.filter((c) => c.path.endsWith('/stats')).map((c) => c.path)).toEqual([
    `/api/v1/broadcasts/${broadcastId(8)}/stats`,
  ]);

  // An open Home with nothing going out asks for nothing more.
  const before = calls.length;
  await pass(30 * 60_000);
  expect(calls.slice(before)).toEqual([]);
  await page.unmount();
});
