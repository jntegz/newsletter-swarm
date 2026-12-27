// Pages load their code when they are first opened. A release replaces those files, so a tab that
// was open before it can't load a page it has not shown yet: the page then reloads the tab once,
// which brings the new version at the same address.
import { createElement, type ComponentProps } from 'react';

/** A page whose code could not be loaded: a release removed it, or the network dropped. */
export class PageLoadError extends Error {
  override name = 'PageLoadError';
  constructor(cause: unknown) {
    super('The code for this page could not be loaded.', { cause });
  }
}

/**
 * A component loaded on first use, with `preload()` for the router. A failure is thrown where the
 * component is drawn, so the page's own error page (RouteError) deals with it. Pointing at a link
 * loads its page early; a failure there shows nothing and reloads nothing.
 *
 * Not the router's own lazyRouteComponent: that one reloads by itself when a file is missing, even
 * with no connection, and React logs an error in development each time it suspends.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- any module, whatever it exports
export function lazyPage<M extends Record<string, any>, K extends keyof M>(
  load: () => Promise<M>,
  name: K,
) {
  let loading: Promise<void> | undefined;
  let loaded: M[K] | undefined;
  let failure: PageLoadError | undefined;
  const preload = () => {
    failure = undefined;
    loading ??= load()
      .then(
        (module) => {
          loaded = module[name];
          // Nothing left to wait for, so the router draws the page at once from now on.
          delete page.preload;
        },
        (cause: unknown) => {
          failure = new PageLoadError(cause);
        },
      )
      .finally(() => (loading = undefined));
    return loading;
  };
  // Typed as the page itself, which has the same props.
  const page = Object.assign(
    function LazyPage(props: ComponentProps<M[K]>) {
      if (failure) throw failure;
      // Suspense waits for a promise that is thrown.
      if (!loaded) throw preload();
      return createElement(loaded, props);
    },
    { preload },
  ) as unknown as M[K] & { preload?: () => Promise<void> };
  return page;
}

const RELOADED_KEY = 'swarm:reloaded-for-page';
/** One reload in this time. If that didn't bring the page, another won't, and the page says so. */
const RELOAD_AGAIN_AFTER_MS = 60_000;

/**
 * Reloads the tab for a page whose code is gone, at most once a minute. The browser asks first, as
 * for any reload, when something isn't saved. Returns whether it reloads.
 */
export function reloadForNewVersion(now = Date.now()): boolean {
  // Without a connection the reload would trade the app for the browser's own error page.
  if (navigator.onLine === false) return false;
  try {
    const last = Number(window.sessionStorage.getItem(RELOADED_KEY));
    if (last && now - last < RELOAD_AGAIN_AFTER_MS) return false;
    window.sessionStorage.setItem(RELOADED_KEY, String(now));
  } catch {
    // Storage is blocked, so nothing would stop a second reload. The page offers one instead.
    return false;
  }
  window.location.reload();
  return true;
}
