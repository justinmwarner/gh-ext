import { describe, expect, it } from 'vitest';
import {
  BULK_ENTRY_PREFIX,
  BULK_INDEX_KEY,
  BulkCache,
  compress,
  decompress,
} from './bulk-cache';
import { PrCache, forgetCachedReads } from './cache';
import type { KeyValueStore } from './review/drafts';

/** A store in a Map, with a quota it can be told to enforce. */
function memoryStore(quota = Number.POSITIVE_INFINITY) {
  const map = new Map<string, string>();
  const used = () => [...map].reduce((sum, [k, v]) => sum + k.length + v.length, 0);
  const store: KeyValueStore & { raw: Map<string, string> } = {
    raw: map,
    get: async (k) => map.get(k) ?? null,
    set: async (k, v) => {
      const before = map.get(k);
      const growth = k.length + v.length - (before === undefined ? 0 : k.length + before.length);
      if (used() + growth > quota) throw new Error('Session storage quota bytes exceeded');
      map.set(k, v);
    },
    remove: async (k) => {
      map.delete(k);
    },
    keys: async () => [...map.keys()],
  };
  return store;
}

function clock(start = 1_000) {
  let t = start;
  return {
    now: () => t,
    advance: (ms = 1) => {
      t += ms;
    },
  };
}

/** Text that compresses about as badly as text can: no two lines alike. */
const noise = (length: number, seed = 1): string => {
  let x = seed;
  let out = '';
  while (out.length < length) {
    x = (x * 1103515245 + 12345) % 2 ** 31;
    out += x.toString(36);
  }
  return out.slice(0, length);
};

describe('compress', () => {
  it('round-trips text, including text that is not ASCII', async () => {
    const text = 'diff --git a/é.ts b/é.ts\n+const x = "✓";\n'.repeat(50);
    expect(await decompress(await compress(text))).toBe(text);
  });

  it('makes a diff much smaller than it was', async () => {
    // A patch repeats itself — the same identifiers, the same indentation —
    // and that is what makes keeping one affordable at all.
    const patch = Array.from(
      { length: 2000 },
      (_, i) => `+  const value${i} = compute(input, options);`,
    ).join('\n');
    const packed = await compress(patch);
    expect(packed.length).toBeLessThan(patch.length / 4);
  });

  it('rejects what it did not write', async () => {
    await expect(decompress('bm90IGd6aXA=')).rejects.toThrow();
  });
});

describe('BulkCache', () => {
  it('gives back what it was given', async () => {
    const cache = new BulkCache(memoryStore(), { budgetBytes: 1_000_000 });
    const value = { source: 'unified', files: [{ path: 'a.ts', patch: '@@ -1 +1 @@' }] };

    expect(await cache.set('diff:x', value)).toBe(true);
    expect(await cache.get('diff:x')).toEqual({ hit: true, value });
    expect(await cache.get('diff:y')).toEqual({ hit: false });
  });

  it('keeps a stored null apart from a miss', async () => {
    const cache = new BulkCache(memoryStore(), { budgetBytes: 1_000_000 });
    await cache.set('k', null);
    expect(await cache.get('k')).toEqual({ hit: true, value: null });
  });

  it('stores compressed, under its own prefix', async () => {
    const store = memoryStore();
    const cache = new BulkCache(store, { budgetBytes: 1_000_000 });
    const big = { text: 'x'.repeat(100_000) };

    await cache.set('k', big);

    const stored = store.raw.get(`${BULK_ENTRY_PREFIX}k`) ?? '';
    expect(stored.length).toBeGreaterThan(0);
    expect(stored.length).toBeLessThan(10_000);
    expect(store.raw.has(BULK_INDEX_KEY)).toBe(true);
  });

  it('forgets the least recently used to stay inside the budget', async () => {
    const time = clock();
    const store = memoryStore();
    // Room for two entries and not three, measured rather than guessed.
    const each = (await compress(JSON.stringify(noise(9_000, 1)))).length + 'bulk:three'.length;
    const budget = Math.floor(each * 2.5);
    const cache = new BulkCache(store, { budgetBytes: budget, now: time.now });

    await cache.set('one', noise(9_000, 1));
    time.advance();
    await cache.set('two', noise(9_000, 2));
    time.advance();
    // Reading `one` makes `two` the oldest use.
    expect((await cache.get('one')).hit).toBe(true);
    time.advance();
    await cache.set('three', noise(9_000, 3));

    expect((await cache.get('one')).hit).toBe(true);
    expect((await cache.get('two')).hit).toBe(false);
    expect((await cache.get('three')).hit).toBe(true);
    expect(await cache.size()).toBeLessThanOrEqual(budget);
    expect(store.raw.has(`${BULK_ENTRY_PREFIX}two`)).toBe(false);
  });

  it('declines a value larger than the whole budget, and keeps the rest', async () => {
    // Evicting everything to make room for one pull request that will not fit
    // would cost every other review its cache for nothing.
    const cache = new BulkCache(memoryStore(), { budgetBytes: 20_000 });
    await cache.set('small', 'hello');

    expect(await cache.set('huge', noise(50_000))).toBe(false);
    expect((await cache.get('small')).hit).toBe(true);
    expect((await cache.get('huge')).hit).toBe(false);
  });

  it('declines a value over the caller’s own ceiling', async () => {
    const cache = new BulkCache(memoryStore(), { budgetBytes: 1_000_000 });
    expect(await cache.set('image', noise(20_000), 5_000)).toBe(false);
    expect((await cache.get('image')).hit).toBe(false);
  });

  it('reports a write the storage area refused, rather than throwing', async () => {
    // The budget is a share of the area; the rest can still fill up.
    const store = memoryStore(2_000);
    const cache = new BulkCache(store, { budgetBytes: 1_000_000 });

    expect(await cache.set('k', noise(10_000))).toBe(false);
    expect((await cache.get('k')).hit).toBe(false);
    expect(await cache.size()).toBe(0);
  });

  it('survives a restart, and repairs what a stopped worker left behind', async () => {
    const store = memoryStore();
    const first = new BulkCache(store, { budgetBytes: 1_000_000 });
    await first.set('kept', 'a');
    await first.set('lost', 'b');

    // An entry written and never recorded, and a record whose entry is gone.
    store.raw.set(`${BULK_ENTRY_PREFIX}orphan`, await compress('"c"'));
    store.raw.delete(`${BULK_ENTRY_PREFIX}lost`);

    const second = new BulkCache(store, { budgetBytes: 1_000_000 });
    expect(await second.get('kept')).toEqual({ hit: true, value: 'a' });
    expect(await second.get('lost')).toEqual({ hit: false });
    await second.size();
    expect(store.raw.has(`${BULK_ENTRY_PREFIX}orphan`)).toBe(false);
    expect(Object.keys(JSON.parse(store.raw.get(BULK_INDEX_KEY) ?? '{}'))).toEqual(['kept']);
  });

  it('drops an entry it cannot read instead of failing on it every time', async () => {
    const store = memoryStore();
    const cache = new BulkCache(store, { budgetBytes: 1_000_000 });
    await cache.set('k', 'v');
    store.raw.set(`${BULK_ENTRY_PREFIX}k`, 'not base64 gzip');

    expect(await cache.get('k')).toEqual({ hit: false });
    expect(store.raw.has(`${BULK_ENTRY_PREFIX}k`)).toBe(false);
  });

  it('does not write, after a reset, what it was compressing before it', async () => {
    // The token changed mid-write. What was being compressed was read with
    // the token that is gone, and the sweep has already run.
    const store = memoryStore();
    const cache = new BulkCache(store, { budgetBytes: 1_000_000 });

    const pending = cache.set('k', noise(50_000));
    cache.reset();
    await forgetCachedReads(store);

    expect(await pending).toBe(false);
    expect(store.raw.size).toBe(0);
  });

  it('removes by test, and the index follows', async () => {
    const cache = new BulkCache(memoryStore(), { budgetBytes: 1_000_000 });
    await cache.set('diff:a@1', 1);
    await cache.set('diff:a@2', 2);
    await cache.set('diff:b@1', 3);

    await cache.removeWhere((key) => key.startsWith('diff:a@'));

    expect((await cache.get('diff:a@1')).hit).toBe(false);
    expect((await cache.get('diff:b@1')).hit).toBe(true);
  });
});

describe('PrCache over a BulkCache', () => {
  const pr = { owner: 'octo', repo: 'repo', number: 7 };
  const at = (headSha: string) => ({ ...pr, headSha });

  it('keeps the diff compressed in the bulk cache, and the rest where it was', async () => {
    const store = memoryStore();
    const cache = new PrCache(store, { bulk: new BulkCache(store, { budgetBytes: 1_000_000 }) });
    const diff = { source: 'unified', files: [{ path: 'a.ts', patch: 'x'.repeat(50_000) }] };

    await cache.set('diff', at('h1'), diff);
    await cache.set('threads', at('h1'), []);

    expect(await cache.get('diff', at('h1'))).toEqual({ hit: true, value: diff });
    expect(store.raw.has('diff:octo/repo/7@h1')).toBe(false);
    expect(store.raw.has(`${BULK_ENTRY_PREFIX}diff:octo/repo/7@h1`)).toBe(true);
    expect(store.raw.has('threads:octo/repo/7@h1')).toBe(true);
  });

  it('sweeps a superseded commit’s diff out of the bulk cache too', async () => {
    const store = memoryStore();
    const cache = new PrCache(store, { bulk: new BulkCache(store, { budgetBytes: 1_000_000 }) });
    await cache.set('diff', at('old'), { files: [] });
    await cache.set('diff', at('new'), { files: [] });

    await cache.forgetOtherCommits(pr, 'new');

    expect((await cache.get('diff', at('old'))).hit).toBe(false);
    expect((await cache.get('diff', at('new'))).hit).toBe(true);
  });

  it('still finds the diff when the mutable slots have expired', async () => {
    // The case the cache is for: the review reopened a few minutes later, on
    // the same commit. Threads and viewed states are read again; the diff is
    // not.
    const time = clock();
    const store = memoryStore();
    const cache = new PrCache(store, {
      now: time.now,
      ttlMs: 60_000,
      bulk: new BulkCache(store, { budgetBytes: 1_000_000, now: time.now }),
    });
    await cache.set('diff', at('h1'), { files: [] });
    await cache.set('threads', at('h1'), []);

    time.advance(10 * 60_000);

    expect((await cache.get('threads', at('h1'))).hit).toBe(false);
    expect((await cache.get('diff', at('h1'))).hit).toBe(true);
  });
});
