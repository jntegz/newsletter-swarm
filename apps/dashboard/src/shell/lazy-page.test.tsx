// A tab open since before a release: a page it hasn't loaded yet is gone from the server. The tab
// reloads once for it, never twice in a row, and never for a page that was only pointed at.
import '../testing/dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from '@tanstack/react-router';
import { QueryClientProvider } from '@tanstack/react-query';
import { Suspense, act, startTransition, useState, type ReactNode } from 'react';
import { later, testClient } from '../testing/app';
import { click, mount, settle } from '../testing/mount';
import { RouteError } from './RouteError';
import { lazyPage, reloadForNewVersion } from './lazyPage';

const reload = vi.fn();
const online = (value: boolean) => vi.stubGlobal('navigator', { onLine: value });
const gone = () =>
  Promise.reject<{ Page: () => null }>(
    new TypeError('Failed to fetch dynamically imported module: /assets/Page-old.js'),
  );

beforeEach(() => {
  reload.mockClear();
  sessionStorage.clear();
  window.location.reload = reload;
  online(true);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('reloading for a new version', () => {
  it('happens once, and again only after a minute', () => {
    expect(reloadForNewVersion(1_000_000)).toBe(true);
    expect(reloadForNewVersion(1_001_000)).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(reloadForNewVersion(1_061_000)).toBe(true);
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it('does not happen offline, or when nothing would stop a second one', () => {
    online(false);
    expect(reloadForNewVersion()).toBe(false);
    online(true);
    vi.spyOn(sessionStorage, 'setItem').mockImplementation(() => {
      throw new Error('Storage is blocked');
    });
    expect(reloadForNewVersion()).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });
});

it('is waited for when the router moves to it, without React reporting an error', async () => {
  const load = later<{ Part: () => ReactNode }>();
  const Part = lazyPage(() => load.promise, 'Part');
  let show = () => {};
  function Shell() {
    const [shown, setShown] = useState(false);
    // A transition, as the router's own moves are: what is on screen stays until the next is ready.
    show = () => startTransition(() => setShown(true));
    return <Suspense fallback="Loading">{shown ? <Part /> : 'Before'}</Suspense>;
  }
  const page = await mount(<Shell />);
  await act(async () => show());
  expect(page.text()).toBe('Before');
  await act(async () => load.arrive({ Part: () => 'Loaded' }));
  await settle();
  expect(page.text()).toBe('Loaded');
  expect(console.error).not.toHaveBeenCalled();
  await page.unmount();
});

describe('a page whose code is gone', () => {
  async function openApp(load: () => Promise<{ Page: () => unknown }>) {
    const Page = lazyPage(load as typeof gone, 'Page');
    const root = createRootRoute({ component: Outlet });
    const home = createRoute({ getParentRoute: () => root, path: '/', component: () => 'Home' });
    const next = createRoute({ getParentRoute: () => root, path: '/next', component: Page });
    const router = createRouter({
      routeTree: root.addChildren([home, next]),
      history: createMemoryHistory({ initialEntries: ['/'] }),
      defaultErrorComponent: RouteError,
    });
    const page = await mount(
      <QueryClientProvider client={testClient()}>
        <RouterProvider router={router as never} />
      </QueryClientProvider>,
    );
    const go = async (to: string) => {
      await act(() => router.navigate({ to: to as never }));
      await settle();
    };
    return { page, go, router };
  }

  it('reloads the tab once, then says the page didn’t load', async () => {
    const { page, go } = await openApp(gone);
    await go('/next');
    expect(reload).toHaveBeenCalledTimes(1);
    await go('/');
    await go('/next');
    expect(reload).toHaveBeenCalledTimes(1);
    expect(page.text()).toContain('This page didn’t load');
    // Asked for by hand, it always reloads.
    await click(page.button('Try again'));
    expect(reload).toHaveBeenCalledTimes(2);
    await page.unmount();
  });

  it('does nothing for a link that was only pointed at', async () => {
    const { page, router } = await openApp(gone);
    await act(() => router.preloadRoute({ to: '/next' as never }));
    await settle();
    expect(reload).not.toHaveBeenCalled();
    expect(page.text()).toBe('Home');
    await page.unmount();
  });

  it('does not reload for a page that loads and then fails', async () => {
    const { page, go } = await openApp(() =>
      Promise.resolve({
        Page: () => {
          throw new Error('from is undefined');
        },
      }),
    );
    await go('/next');
    expect(page.text()).toContain('This page didn’t load');
    expect(reload).not.toHaveBeenCalled();
    await page.unmount();
  });
});
