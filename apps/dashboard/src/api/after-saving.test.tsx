// What is read again after a save or an action on a post: the pre-send checks, which count the
// whole audience, only every few seconds; and of a publication's pages only what posts change.
import '../testing/dom';
import type { UpdateDispatch } from '@swarm/domain';
import { useQuery } from '@tanstack/react-query';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CH, fakeApi, hex, openPage, testClient, type Call } from '../testing/app';
import { feedSourcesQuery } from './feeds';
import { seriesListQuery } from './growth';
import { memberCountsQuery } from './members';
import { mediaQuery } from './queries';
import {
  calendarQuery,
  channelOverviewQuery,
  dispatchQuery,
  dispatchesQuery,
  postCountsQuery,
  postListQuery,
  preflightQuery,
  rampsQuery,
  sendersQuery,
  useSaveDispatch,
  useSchedule,
  useSendNow,
} from './send';
import { authorsQuery, siteSectionsQuery, siteSettingsQuery } from './site';

const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const post = (id: string) => ({ id, channelId: CH, updatedAt: '2026-12-01T12:00:00.000Z' });

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('the pre-send checks after a save', () => {
  const checks = (calls: Call[]) => calls.filter((c) => c.path.endsWith('/preflight')).length;

  async function openChecks(id: string) {
    const calls = fakeApi((call) => (call.path.endsWith('/preflight') ? {} : post(id)));
    let save: (input: UpdateDispatch) => void = () => undefined;
    function Post() {
      const { mutate } = useSaveDispatch(id);
      save = mutate;
      useQuery(preflightQuery(id));
      return null;
    }
    const page = await openPage(<Post />);
    await pass(10);
    expect(checks(calls)).toBe(1);
    return { page, calls, save: (input: UpdateDispatch) => act(async () => save(input)) };
  }
  const text = { content: { type: 'doc', content: [] } } as unknown as UpdateDispatch;

  it('are read at most every 5 seconds while someone types, and once after the last save', async () => {
    const { page, calls, save } = await openChecks(`di_${hex(11)}`);
    for (let second = 0; second < 12; second += 1) {
      await save(text);
      await pass(1000);
    }
    // At once for the first save, then at 5 and at 10 seconds.
    expect(checks(calls)).toBe(1 + 3);
    await pass(5000);
    expect(checks(calls)).toBe(1 + 4);
    await pass(60_000);
    expect(checks(calls)).toBe(1 + 4);
    await page.unmount();
  });

  it('are read at once when the save changes who gets the post', async () => {
    const { page, calls, save } = await openChecks(`di_${hex(12)}`);
    await save(text);
    await pass(500);
    await save(text);
    await pass(500);
    expect(checks(calls)).toBe(2);
    await save({ audience: { include: [], exclude: [] } });
    await pass(10);
    expect(checks(calls)).toBe(3);
    // That covers the text saved before it too.
    await pass(10_000);
    expect(checks(calls)).toBe(3);
    await page.unmount();
  });
});

describe('an action on a post', () => {
  const ID = `di_${hex(13)}`;
  const OTHER = `ch_${hex(14)}`;
  const day = '2026-12-01';
  const changed = [
    dispatchesQuery(CH),
    postListQuery(CH, {} as never),
    postCountsQuery(CH, {} as never),
    calendarQuery(CH, day, day),
    channelOverviewQuery(CH),
    rampsQuery(CH),
    seriesListQuery(CH),
    feedSourcesQuery(CH),
    siteSectionsQuery(CH),
    authorsQuery(CH),
  ].map((query) => query.queryKey as readonly unknown[]);
  const untouched = [
    memberCountsQuery(CH),
    mediaQuery(CH),
    sendersQuery(CH),
    siteSettingsQuery(CH),
    dispatchesQuery(OTHER),
  ].map((query) => query.queryKey as readonly unknown[]);

  async function run(cached: boolean, action: 'send' | 'schedule') {
    fakeApi(() => (action === 'send' ? { broadcastId: `br_${hex(1)}` } : post(ID)));
    const client = testClient();
    for (const key of [...changed, ...untouched]) client.setQueryData(key, []);
    if (cached) client.setQueryData(dispatchQuery(ID).queryKey, post(ID) as never);
    let press = () => undefined as void;
    function Post() {
      const send = useSendNow(ID);
      const schedule = useSchedule(ID);
      press = () => (action === 'send' ? send.mutate(undefined) : schedule.mutate(day));
      return null;
    }
    const page = await openPage(<Post />, { client });
    await act(async () => press());
    await pass(10);
    const stale = (key: readonly unknown[]) => client.getQueryState(key)?.isInvalidated;
    const result = { changed: changed.map(stale), untouched: untouched.map(stale) };
    await page.unmount();
    return result;
  }

  it('has everything that shows posts read again, and nothing else', async () => {
    const { changed, untouched } = await run(true, 'send');
    expect(changed).toEqual(changed.map(() => true));
    expect(untouched).toEqual(untouched.map(() => false));
  });

  it('finds the publication in the answer when the post was never opened (the calendar)', async () => {
    const { changed, untouched } = await run(false, 'schedule');
    expect(changed).toEqual(changed.map(() => true));
    expect(untouched).toEqual(untouched.map(() => false));
  });
});
