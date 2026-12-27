import { all } from '@swarm/db';
import { FLAG_KEYS, isFlagKey, type FlagKey } from './registry';

export * from './platform';
export * from './registry';

type FlagScopeKind = 'platform' | 'workspace' | 'channel';

export interface FlagOverride {
  key: string;
  scope: FlagScopeKind;
  scopeId: string | null;
  enabled: boolean;
}

export interface FlagContext {
  workspaceId?: string | undefined;
  channelId?: string | undefined;
}

interface FlagStore {
  /** Overrides for the platform plus the given workspace and channel. */
  load(context: FlagContext): Promise<FlagOverride[]>;
}

export type FlagValues = Record<FlagKey, boolean>;

const PRECEDENCE: Record<FlagScopeKind, number> = { platform: 0, workspace: 1, channel: 2 };

/**
 * Every flag defaults to off. Overrides apply in order platform → workspace → channel,
 * so the most specific scope wins. Overrides for unknown (dropped) keys are ignored.
 */
export function resolveFlags(overrides: readonly FlagOverride[], context: FlagContext): FlagValues {
  const values = Object.fromEntries(FLAG_KEYS.map((key) => [key, false])) as FlagValues;
  const applicable = overrides
    .filter((o) => isFlagKey(o.key))
    .filter(
      (o) =>
        o.scope === 'platform' ||
        (o.scope === 'workspace' && o.scopeId === context.workspaceId) ||
        (o.scope === 'channel' && o.scopeId === context.channelId),
    )
    .sort((a, b) => PRECEDENCE[a.scope] - PRECEDENCE[b.scope]);
  for (const override of applicable) values[override.key as FlagKey] = override.enabled;
  return values;
}

export class FlagService {
  constructor(private readonly store: FlagStore) {}

  async all(context: FlagContext = {}): Promise<FlagValues> {
    return resolveFlags(await this.store.load(context), context);
  }

  async enabled(key: FlagKey, context: FlagContext = {}): Promise<boolean> {
    return (await this.all(context))[key];
  }
}

/** How long a changed flag can take to reach a running Worker. */
export const FLAG_CACHE_MS = 30_000;

/** Overrides kept in a Worker's own memory for FLAG_CACHE_MS. */
export class FlagCache {
  private readonly entries = new Map<string, { overrides: FlagOverride[]; until: number }>();

  constructor(private readonly limit = 1000) {}

  get(key: string, now = Date.now()): FlagOverride[] | null {
    const entry = this.entries.get(key);
    return entry && entry.until > now ? entry.overrides : null;
  }

  set(key: string, overrides: FlagOverride[], now = Date.now()): void {
    if (this.entries.size >= this.limit) this.entries.clear();
    this.entries.set(key, { overrides, until: now + FLAG_CACHE_MS });
  }
}

const isolateCache = new FlagCache();

/**
 * Flags for a Worker's requests. Deployed Workers keep what they read for FLAG_CACHE_MS, each in
 * its own memory; in development and tests every read is fresh, so a switch applies at once.
 */
export function cachedFlags(env: { DB: D1Database; ENVIRONMENT: string }): FlagService {
  const deployed = env.ENVIRONMENT !== 'development' && env.ENVIRONMENT !== 'test';
  return new FlagService(new D1FlagStore(env.DB, deployed ? isolateCache : undefined));
}

/** D1-backed store, reading through `cache` when it has one. */
export class D1FlagStore implements FlagStore {
  constructor(
    private readonly db: D1Database,
    private readonly cache?: FlagCache,
  ) {}

  async load(context: FlagContext): Promise<FlagOverride[]> {
    const cacheKey = `${context.workspaceId ?? '-'}:${context.channelId ?? '-'}`;
    const cached = this.cache?.get(cacheKey);
    if (cached) return cached;

    // Nearly every page and API call starts here, so a moment of D1 failure gets another try.
    const rows = await all<{
      key: string;
      scope: FlagScopeKind;
      scopeId: string | null;
      enabled: number;
    }>(
      this.db,
      `SELECT key, scope, scope_id AS scopeId, enabled FROM feature_flags
       WHERE scope = 'platform'
          OR (scope = 'workspace' AND scope_id = ?1)
          OR (scope = 'channel' AND scope_id = ?2)`,
      context.workspaceId ?? null,
      context.channelId ?? null,
    );

    const overrides = rows.map((row) => ({ ...row, enabled: row.enabled === 1 }));
    this.cache?.set(cacheKey, overrides);
    return overrides;
  }
}
