// The person menu and the two switchers: signing out only looks done when it is, and none of them
// takes a page away from unsaved work without asking.
import './testing/dom';
import type { Channel } from '@swarm/domain';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppShell } from './AppShell';
import { keys } from './api/queries';
import { useUnsavedGuard } from './shell/unsaved';
import {
  CH,
  CHANNEL,
  ME,
  Refusal,
  WS,
  fakeApi,
  hex,
  openPage,
  testClient,
  type Call,
} from './testing/app';
import { click, settle } from './testing/mount';

const OTHER_WS = `ws_${hex(21)}`;
const OTHER_CH = `ch_${hex(22)}`;

function Page({ dirty }: { dirty: boolean }) {
  useUnsavedGuard(dirty);
  return <h1>A page</h1>;
}

async function openShell(logout: (call: Call) => unknown, { dirty = false } = {}) {
  localStorage.clear();
  const calls = fakeApi((call) => {
    if (call.path === '/api/v1/auth/logout') return logout(call);
    if (call.path === '/api/v1/auth/session') return ME;
    if (call.path.endsWith('/flags')) return { flags: {} };
    return [];
  });
  const client = testClient();
  client.setQueryData(keys.channels(WS), [
    CHANNEL,
    { ...CHANNEL, id: OTHER_CH, name: 'The Weekly', slug: 'weekly' } as Channel,
  ]);
  const page = await openPage(
    <AppShell>
      <Page dirty={dirty} />
    </AppShell>,
    { client, shell: true },
  );
  return { page, calls };
}

afterEach(() => vi.unstubAllGlobals());

const signOuts = (calls: Call[]) => calls.filter((call) => call.path.endsWith('/logout')).length;

describe('signing out', () => {
  it('goes to the sign-in page once the session has ended', async () => {
    const { page } = await openShell(() => ({}));
    await click(page.button('Sign out'));
    await settle();
    expect(page.at()).toBe('/sign-in');
    await page.unmount();
  });

  it('stays signed in and says so when it fails', async () => {
    const { page } = await openShell(() => new Refusal(503, 'unavailable', 'Try again shortly.'));
    await click(page.button('Sign out'));
    await settle();
    expect(page.at()).toBe('/here');
    const alert = page.container.all((el) => el.getAttribute('role') === 'alert')[0];
    expect(alert?.textContent).toBe('You’re still signed in. Try again shortly.');
    expect(page.button('Sign out').disabled).toBe(false);
    await page.unmount();
  });

  it('counts a session that had already ended as signed out', async () => {
    const { page } = await openShell(() => new Refusal(401, 'unauthorized', 'Sign in first.'));
    await click(page.button('Sign out'));
    await settle();
    expect(page.at()).toBe('/sign-in');
    await page.unmount();
  });

  it('asks about unsaved work before it ends the session', async () => {
    const { page, calls } = await openShell(() => ({}), { dirty: true });
    await click(page.button('Sign out'));
    await click(page.button('Stay on this page'));
    await settle();
    expect(signOuts(calls)).toBe(0);
    expect(page.at()).toBe('/here');
    await click(page.button('Sign out'));
    await click(page.button('Leave without saving'));
    await settle();
    expect(signOuts(calls)).toBe(1);
    expect(page.at()).toBe('/sign-in');
    await page.unmount();
  });
});

describe('switching with unsaved work', () => {
  it('keeps the publication when the person stays, and switches when they leave', async () => {
    const { page } = await openShell(() => ({}), { dirty: true });
    const weekly = () => page.buttons().find((b) => b.textContent.startsWith('The Weekly'))!;
    await click(weekly());
    await click(page.button('Stay on this page'));
    expect(localStorage.getItem('swarm:channel')).toBe(CH);
    await click(weekly());
    await click(page.button('Leave without saving'));
    await settle();
    expect(localStorage.getItem('swarm:channel')).toBe(OTHER_CH);
    await page.unmount();
  });

  it('keeps the workspace when the person stays', async () => {
    const two = {
      ...ME,
      workspaces: [...ME.workspaces, { ...ME.workspaces[0]!, id: OTHER_WS, name: 'Second Press' }],
    };
    const { page } = await openShell(() => ({}), { dirty: true });
    await settle();
    page.client.setQueryData(keys.me, two);
    await settle();
    await click(page.button('Second Press'));
    await click(page.button('Stay on this page'));
    expect(localStorage.getItem('swarm:workspace')).toBe(null);
    expect(page.at()).toBe('/here');
    await click(page.button('Second Press'));
    await click(page.button('Leave without saving'));
    await settle();
    expect(localStorage.getItem('swarm:workspace')).toBe(OTHER_WS);
    expect(page.at()).toBe('/');
    await page.unmount();
  });
});
