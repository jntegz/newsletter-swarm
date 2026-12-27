// Tenant resolution: which Channel a request is for, from its Host header only. Every page view
// starts here, a cache hit too, so the one statement also brings what the edge needs next: the
// Channel's redirect for the requested path (edge/redirects.ts) and the crawlers a custom Bot Rules
// policy blocks (edge/bots.ts). Nothing here is cached: a paused Channel, a new redirect or a new
// cache_version counts from the next request.
import { first } from '@swarm/db';
import { SECTION_ID_PATTERN, type SignupPath } from '@swarm/domain';
import { MAX_RUNNING_TESTS } from '@swarm/site-themes';
import type { SiteChannel } from './context';
import type { RedirectPaths, RedirectRow } from './edge/redirects';
import type { SiteEnv } from './env';

interface ChannelRow {
  id: string;
  workspace_id: string;
  slug: string;
  name: string;
  description: string | null;
  branding_json: string;
  layout: string | null;
  pinned_json: string | null;
  about_json: string | null;
  nav_json: string | null;
  seo_json: string | null;
  theme_json: string | null;
  ai_bots: string | null;
  expose_gated: number | null;
  prev_next_nav: number | null;
  cache_version: number | null;
  primary_host: string | null;
  settings_json: string;
  custom_css: string | null;
  design_version: number | null;
  design_tests: string | null;
  redirect: string | null;
  blocked_bots: string | null;
  /** The custom hostname's role; null on a platform address. */
  host_role: string | null;
}

/** ?2 and ?3 are the requested path as sent and without extra slashes; null when it can't redirect. */
const COLUMNS = `c.id, c.workspace_id, c.slug, c.name, c.description, c.branding_json, c.settings_json,
    s.layout, s.pinned_json, s.about_json, s.nav_json, s.seo_json, s.theme_json, s.ai_bots,
    s.expose_gated, s.prev_next_nav, s.cache_version, s.custom_css,
    (SELECT d.published_version FROM site_designs d
      WHERE d.channel_id = c.id AND d.published_json IS NOT NULL) AS design_version,
    (SELECT d.published_tests FROM site_designs d
      WHERE d.channel_id = c.id AND d.published_json IS NOT NULL) AS design_tests,
    (SELECT h.hostname FROM custom_hostnames h
      WHERE h.channel_id = c.id AND h.is_primary = 1 AND h.status = 'active' AND h.role = 'web') AS primary_host,
    (SELECT json_object('to', r.to_location, 'status', r.status_code) FROM site_redirects r
      WHERE r.channel_id = c.id AND r.from_path IN (?2, ?3)
      ORDER BY r.from_path = ?2 DESC LIMIT 1) AS redirect,
    CASE WHEN s.ai_bots = 'custom' THEN
      (SELECT json_group_array(b.agent) FROM bot_rules b
        WHERE b.channel_id = c.id AND b.action = 'block') END AS blocked_bots`;

const LIVE = `c.deleted_at IS NULL AND c.status = 'active'`;

const BY_SLUG = `SELECT ${COLUMNS}, NULL AS host_role
  FROM channels c LEFT JOIN site_settings s ON s.channel_id = c.id
 WHERE c.slug = ?1 AND ${LIVE}`;

const BY_HOSTNAME = `SELECT ${COLUMNS}, n.role AS host_role
  FROM custom_hostnames n JOIN channels c ON c.id = n.channel_id
  LEFT JOIN site_settings s ON s.channel_id = c.id
 WHERE n.hostname = ?1 AND n.status = 'active' AND ${LIVE}`;

type Resolution =
  | { kind: 'channel'; channel: SiteChannel; redirect: RedirectRow | null }
  /** A bare domain whose only job is to send visitors to the Channel's web hostname. */
  | { kind: 'redirect'; location: string }
  | { kind: 'unknown' };

function json<T>(value: string | null, fallback: T): T {
  if (!value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

/** The published design's running A/B tests, by section id: at most 3, each a valid id. */
function designTests(value: string | null): string[] {
  const list = json<unknown>(value, []);
  if (!Array.isArray(list)) return [];
  return [
    ...new Set(
      list.filter((id): id is string => typeof id === 'string' && SECTION_ID_PATTERN.test(id)),
    ),
  ]
    .sort()
    .slice(0, MAX_RUNNING_TESTS);
}

function toChannel(row: ChannelRow, env: SiteEnv, host: string): SiteChannel {
  const port = host.includes(':') ? `:${host.split(':')[1]}` : '';
  const platform = `${row.slug}.${env.PLATFORM_SITE_DOMAIN}${env.SITE_SCHEME === 'http' ? port : ''}`;
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    branding: json(row.branding_json, {}),
    origin: `${env.SITE_SCHEME}://${row.primary_host ?? platform}`,
    host,
    settings: {
      signupPath: json<{ signupPath?: SignupPath }>(row.settings_json, {}).signupPath ?? 'email',
      customCss: row.custom_css ?? '',
      layout: row.layout === 'newspaper' ? 'newspaper' : 'magazine',
      pinned: json(row.pinned_json, []),
      aboutJson: row.about_json ?? '{"type":"doc","content":[]}',
      nav: json(row.nav_json, []),
      seo: json(row.seo_json, {}),
      theme: json(row.theme_json, {}),
      aiBots: (row.ai_bots ?? 'unset') as SiteChannel['settings']['aiBots'],
      blockedBots: json(row.blocked_bots, []),
      exposeGated: row.expose_gated === 1,
      prevNextNav: row.prev_next_nav !== 0,
      cacheVersion: row.cache_version ?? 1,
      designVersion: row.design_version ?? null,
      designTests: designTests(row.design_tests),
    },
  };
}

/**
 * Resolves `host` (with any port) to a Channel:
 * - `<slug>.<PLATFORM_SITE_DOMAIN>` → that Channel, if it exists, isn't deleted and isn't paused;
 * - an active custom hostname with role 'web' → its Channel;
 * - an active 'apex_redirect' hostname → a redirect to the Channel's canonical origin;
 * - anything else → unknown (a 404 page, never another Channel's content).
 *
 * With `paths` (edge/redirects.ts, redirectPaths) it also says whether the Channel redirects them.
 */
export async function resolveHost(
  env: SiteEnv,
  rawHost: string,
  paths: RedirectPaths | null = null,
): Promise<Resolution> {
  const host = rawHost.toLowerCase();
  const name = host.split(':')[0] ?? '';
  const suffix = `.${env.PLATFORM_SITE_DOMAIN.toLowerCase()}`;
  const slug = name.endsWith(suffix) ? name.slice(0, -suffix.length) : null;
  if (slug !== null && !/^[a-z0-9-]{3,48}$/.test(slug)) return { kind: 'unknown' };
  const row = await first<ChannelRow>(
    env.DB,
    slug === null ? BY_HOSTNAME : BY_SLUG,
    slug ?? name,
    paths?.path ?? null,
    paths?.trimmed ?? null,
  );
  if (!row) return { kind: 'unknown' };
  const channel = toChannel(row, env, host);
  if (row.host_role === 'apex_redirect') return { kind: 'redirect', location: channel.origin };
  return { kind: 'channel', channel, redirect: json<RedirectRow | null>(row.redirect, null) };
}
