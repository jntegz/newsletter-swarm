import { describe, expect, it } from 'vitest';
import {
  D1FlagStore,
  FLAG_CACHE_MS,
  FLAG_KEYS,
  FLAG_REGISTRY,
  FlagCache,
  FlagService,
  cachedFlags,
  resolveFlags,
  type FlagOverride,
} from '../src/index';

const context = { workspaceId: 'ws_1', channelId: 'ch_1' };

describe('registry', () => {
  it('registers every flag as off with a phase and description', () => {
    expect(FLAG_KEYS.length).toBeGreaterThan(0);
    for (const key of FLAG_KEYS) {
      const definition = FLAG_REGISTRY[key];
      expect(definition.description.length).toBeGreaterThan(0);
      expect(definition.phase).toBeGreaterThanOrEqual(0);
    }
    expect(Object.values(resolveFlags([], {})).every((value) => value === false)).toBe(true);
  });

  it('does not register options that were dropped from the plan', () => {
    for (const dropped of [
      'pulse',
      'relay',
      'live',
      'reader_accounts',
      'ai_detection',
      'copilot_summaries',
    ]) {
      expect(FLAG_KEYS).not.toContain(dropped);
    }
  });
});

describe('resolveFlags', () => {
  it('applies the most specific scope last', () => {
    const overrides: FlagOverride[] = [
      { key: 'gift_passes', scope: 'channel', scopeId: 'ch_1', enabled: false },
      { key: 'gift_passes', scope: 'platform', scopeId: null, enabled: true },
      { key: 'gift_passes', scope: 'workspace', scopeId: 'ws_1', enabled: true },
    ];
    expect(resolveFlags(overrides, context).gift_passes).toBe(false);
  });

  it('ignores overrides for other workspaces and channels', () => {
    const overrides: FlagOverride[] = [
      { key: 'pledges', scope: 'workspace', scopeId: 'ws_other', enabled: true },
      { key: 'pledges', scope: 'channel', scopeId: 'ch_other', enabled: true },
    ];
    expect(resolveFlags(overrides, context).pledges).toBe(false);
  });

  it('ignores unknown keys', () => {
    const values = resolveFlags(
      [{ key: 'pulse', scope: 'platform', scopeId: null, enabled: true }],
      context,
    );
    expect('pulse' in values).toBe(false);
  });
});

/** A database holding one platform flag, counting how often it is asked. `failures` come first. */
function flagDatabase() {
  const state = { enabled: 1, reads: 0, failures: [] as string[] };
  const db = {
    prepare: () => ({
      bind: () => ({
        all: async () => {
          state.reads++;
          const failure = state.failures.shift();
          if (failure) throw new Error(failure);
          return {
            results: [
              { key: 'gift_passes', scope: 'platform', scopeId: null, enabled: state.enabled },
            ],
          };
        },
      }),
    }),
  } as unknown as D1Database;
  return { db, state };
}

describe('the flag cache', () => {
  it('asks the database once per scope until an entry is FLAG_CACHE_MS old', async () => {
    const cache = new FlagCache();
    const { db, state } = flagDatabase();
    const service = new FlagService(new D1FlagStore(db, cache));
    expect(await service.enabled('gift_passes', context)).toBe(true);
    expect(await service.enabled('gift_passes', context)).toBe(true);
    expect(state.reads).toBe(1);
    // Another publication has flags of its own.
    await service.enabled('gift_passes', { workspaceId: 'ws_1', channelId: 'ch_2' });
    expect(state.reads).toBe(2);

    const overrides = cache.get('ws_1:ch_1')!;
    const now = Date.now();
    cache.set('ws_1:ch_1', overrides, now);
    expect(cache.get('ws_1:ch_1', now + FLAG_CACHE_MS - 1)).toEqual(overrides);
    expect(cache.get('ws_1:ch_1', now + FLAG_CACHE_MS)).toBeNull();
  });

  it('reads the switches again when the database fails for a moment', async () => {
    const { db, state } = flagDatabase();
    state.failures = [
      'D1_ERROR: Failed to get session commit token: internal error; reference = x',
    ];
    const service = new FlagService(new D1FlagStore(db));
    expect(await service.enabled('gift_passes', context)).toBe(true);
    expect(state.reads).toBe(2);
    // A mistake in the query is no such moment.
    state.failures = ['D1_ERROR: no such table: feature_flags: SQLITE_ERROR'];
    await expect(service.enabled('gift_passes', context)).rejects.toThrow('no such table');
    expect(state.reads).toBe(3);
  });

  it('never grows past its limit', () => {
    const cache = new FlagCache(3);
    for (let i = 0; i < 10; i++) cache.set(`ws_${i}:-`, []);
    expect(cache.get('ws_9:-')).toEqual([]);
    expect(cache.get('ws_0:-')).toBeNull();
  });

  it('is for deployed Workers: development and tests see a switch at once', async () => {
    const local = flagDatabase();
    for (const ENVIRONMENT of ['development', 'test']) {
      local.state.enabled = 1;
      expect(await cachedFlags({ DB: local.db, ENVIRONMENT }).enabled('gift_passes')).toBe(true);
      local.state.enabled = 0;
      expect(await cachedFlags({ DB: local.db, ENVIRONMENT }).enabled('gift_passes')).toBe(false);
    }
    const deployed = flagDatabase();
    const production = { DB: deployed.db, ENVIRONMENT: 'production' };
    for (let i = 0; i < 5; i++) await cachedFlags(production).all(context);
    expect(deployed.state.reads).toBe(1);
  });
});

describe('FlagService', () => {
  it('reads through the store', async () => {
    const service = new FlagService({
      load: async () => [
        { key: 'founding_level', scope: 'platform', scopeId: null, enabled: true },
      ],
    });
    expect(await service.enabled('founding_level', context)).toBe(true);
    expect(await service.enabled('gift_passes', context)).toBe(false);
  });
});
