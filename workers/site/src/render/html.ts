// Small helpers shared by every site template: escaping, dates, URLs and response headers.
import { escapeHtml } from '@swarm/mail';
import type { SiteChannel, SiteContext } from '../context';
import { EDGE_TTL_HEADER } from '../edge/cache';

export const h = escapeHtml;

/** XML text and attribute escaping (feeds and sitemaps). */
export function x(value: string): string {
  return (
    value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;')
      // Characters XML 1.0 does not allow at all.
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')
  );
}

const DEFAULT_ACCENT = '#6c4cf1';

/** The Channel's accent colour when it is a valid #rrggbb, else Swarm indigo. */
export function accentOf(channel: SiteChannel): string {
  const accent = channel.branding.accentColor;
  return accent && /^#[0-9a-f]{6}$/i.test(accent) ? accent.toLowerCase() : DEFAULT_ACCENT;
}

const DATE = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeZone: 'UTC' });

/** A `<time>` element for a millisecond timestamp. */
export function time(ms: number): string {
  return `<time datetime="${new Date(ms).toISOString()}">${h(DATE.format(new Date(ms)))}</time>`;
}

/** An absolute URL on the Channel's canonical origin. */
export const absolute = (channel: SiteChannel, path: string) => `${channel.origin}${path}`;

/** Dispatch pages live at /p/<slug>. */
export const dispatchPath = (slug: string) => `/p/${encodeURIComponent(slug)}`;

/**
 * How long the edge keeps a page that changes only together with the Channel's cache_version (posts
 * and custom pages; edge/cache.ts, EDGE_TTL_HEADER).
 */
const STEADY_EDGE_TTL_SECONDS = 3600;

/**
 * Cache headers for the edge layer.
 *
 * - 'public': the same bytes for every anonymous reader. A cache in front of the worker may keep it
 *   for 5 minutes, and a browser asks again each time. Neither may show an old copy meanwhile
 *   (stale-while-revalidate): neither knows when the publisher changed the page, and a reader who
 *   just signed in would be shown the Gate again.
 * - 'reader': depends on the reader class (a gated Dispatch read by a Member). Browsers and other
 *   shared caches must not keep it; the edge may, under its per-class cache key.
 * - 'private': never cached anywhere (gated content served to a verified crawler).
 *
 * `x-swarm-cacheable: 1` tells the edge middleware the response may go in its cache; `cache-tag`
 * lets it purge everything for a Channel (and a Dispatch) at once. `steady`: nothing on the page
 * changes by itself, so the edge may keep it longer.
 */
export type Cacheability = 'public' | 'reader' | 'private';

export function cacheHeaders(
  c: SiteContext,
  kind: Cacheability,
  tags: string[] = [],
  steady = false,
): Record<string, string> {
  if (kind === 'private') return { 'cache-control': 'private, no-store' };
  const channel = c.get('channel');
  return {
    'cache-control': kind === 'public' ? 'public, max-age=0, s-maxage=300' : 'private, no-cache',
    'x-swarm-cacheable': '1',
    ...(steady ? { [EDGE_TTL_HEADER]: String(STEADY_EDGE_TTL_SECONDS) } : {}),
    'cache-tag': [channel.id, ...tags].join(','),
  };
}
