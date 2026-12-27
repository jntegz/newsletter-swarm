// Redirects, evaluated before rendering: the Channel's own (site_redirects, exact path match), then
// trailing-slash normalisation ("/about/" → "/about"). Only GET and HEAD are redirected, and the
// platform's /_swarm routes are never shadowed. The Channel's own is read with the Channel itself
// (tenant.ts), so a page view asks the database once.

interface RedirectTarget {
  location: string;
  status: 301 | 302 | 307 | 308;
}

/** The Channel's redirect for a requested path, as tenant.ts reads it. */
export interface RedirectRow {
  to: string;
  status: number;
}

/** The paths to look a redirect up by: as requested first, then without extra slashes. */
export interface RedirectPaths {
  path: string;
  trimmed: string;
}

const STATUSES = new Set([301, 302, 307, 308]);

/** A redirect target must be a same-site path or an https URL. */
function safeTarget(to: string): string | null {
  // Browsers strip tabs and newlines from a Location before parsing it, so "/<tab>/evil.example"
  // would turn protocol-relative; refuse control characters, whitespace and backslashes.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\s\\]/.test(to)) return null;
  if (to.startsWith('/') && !to.startsWith('//')) return to;
  try {
    const url = new URL(to);
    return url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
}

/** The paths this request could be redirected by, or null when it never is. */
export function redirectPaths(method: string, url: URL): RedirectPaths | null {
  if (method !== 'GET' && method !== 'HEAD') return null;
  const path = url.pathname;
  if (path === '/_swarm' || path.startsWith('/_swarm/') || path.length > 512) return null;

  // Collapsing leading slashes too means a normalised Location can never be protocol-relative
  // ("//evil.example/" must not become "//evil.example").
  return { path, trimmed: `/${path.replace(/^\/+/, '').replace(/\/+$/, '')}` };
}

/** Where this request goes instead: by the Channel's own redirect `row`, then by its slashes. */
export function redirectFor(
  row: RedirectRow | null,
  method: string,
  url: URL,
): RedirectTarget | null {
  const paths = redirectPaths(method, url);
  if (!paths) return null;
  const { path, trimmed } = paths;
  if (row) {
    const target = safeTarget(row.to);
    if (target && STATUSES.has(row.status)) {
      // Carry the query string over to a path target that has none of its own.
      const location =
        target.startsWith('/') && !target.includes('?') && url.search
          ? `${target}${url.search}`
          : target;
      if (location !== `${path}${url.search}`) {
        return { location, status: row.status as RedirectTarget['status'] };
      }
    }
  }
  if (trimmed !== path) return { location: `${trimmed}${url.search}`, status: 301 };
  return null;
}
