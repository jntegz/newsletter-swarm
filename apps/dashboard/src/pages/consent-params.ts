// The app's request on the OAuth consent page, kept for this tab while the person signs in. The
// router reads it before the page's own code is loaded.
import type { AuthorizeParams } from '@swarm/domain';

const STORAGE_KEY = 'swarm:oauth-consent';

/** Keeps the request across sign-in, whose return path is too short for every request. */
export function stashConsentParams(params: AuthorizeParams): void {
  try {
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(params));
  } catch {
    // Storage can be blocked; the app then has to start again after sign-in.
  }
}

export function clearConsentParams(): void {
  try {
    window.sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // Nothing was stored.
  }
}

export function stashedConsentParams(): AuthorizeParams | null {
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as AuthorizeParams) : null;
  } catch {
    return null;
  }
}
