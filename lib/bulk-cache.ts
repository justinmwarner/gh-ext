/**
 * The large things worth keeping: diffs and file contents, compressed, under a
 * budget, oldest-used out first.
 *
 * Everything this extension caches lives in `storage.session`, which Chrome
 * caps at ten megabytes for the whole area — shared with the decrypted token
 * and the review-tab registry, and with every pull request reviewed since the
 * browser opened. Nothing used to manage that. A diff was written as JSON at
 * full size and kept until the browser closed, so a large pull request either
 * did not fit at all or filled the area, and from then on every write was
 * refused: the next pull request's diff, its head pointer, even its thread
 * list. The cache warned into a log nobody reads and the extension quietly
 * re-downloaded everything on every visit. Reopening a review on a commit it
 * had already read was the case it existed for, and the case it stopped
 * serving first.
 *
 * So the big values come here instead:
 *
 * - **Compressed.** gzip, then base64 because storage holds strings. Source
 *   text shrinks by four to eight times, so the base64 inflation still leaves
 *   a diff at a fraction of its size.
 * - **Budgeted.** A fixed share of the area, so the small slots and the vault
 *   always have room beside it. A value that would not fit the budget on its
 *   own is not written, rather than evicting everything else to make room for
 *   one pull request that will be re-read from GitHub anyway.
 * - **Least recently used goes first.** Every read stamps the entry, so the
 *   review open in the next tab outlives one looked at this morning.
 *
 * Only immutable values belong here — a diff between two commits, a file at a
 * commit. There is no expiry, because nothing here can go stale.
 *
 * Pure, over the same injected `KeyValueStore` the rest of the cache uses.
 * `CompressionStream` is a web platform API, not a DOM one, and exists in the
 * service worker and in Node alike.
 */

import { decodeBase64, encodeBase64 } from './github/binary-blobs';
import type { KeyValueStore } from './review/drafts';

/** Where each value lives in the store. Namespaced so a sweep can tell them apart. */
export const BULK_ENTRY_PREFIX = 'bulk:';

/** The one key holding the sizes and last-use stamps of everything else here. */
export const BULK_INDEX_KEY = 'bulk-index';

export type BulkLookup<T> = { hit: true; value: T } | { hit: false };

const MISS: BulkLookup<never> = { hit: false };

interface IndexEntry {
  /** Bytes this entry costs the storage area, key included. */
  b: number;
  /** When it was last read or written, epoch milliseconds. */
  u: number;
}

export interface BulkCacheOptions {
  /** The most this cache may hold, in bytes as the storage area counts them. */
  budgetBytes: number;
  /** Injected for tests. Defaults to `Date.now`. */
  now?: () => number;
}

async function pipe(bytes: Uint8Array, stream: GenericTransformStream): Promise<Uint8Array> {
  const piped = new Blob([bytes as BlobPart]).stream().pipeThrough(stream);
  return new Uint8Array(await new Response(piped).arrayBuffer());
}

/** Text to gzip to base64. */
export async function compress(text: string): Promise<string> {
  return encodeBase64(await pipe(new TextEncoder().encode(text), new CompressionStream('gzip')));
}

/** The inverse of {@link compress}. Rejects on anything it did not write. */
export async function decompress(packed: string): Promise<string> {
  return new TextDecoder().decode(
    await pipe(decodeBase64(packed), new DecompressionStream('gzip')),
  );
}

/** What an entry costs the area: the key and the stored string, both ASCII. */
const costOf = (key: string, packed: string): number =>
  BULK_ENTRY_PREFIX.length + key.length + packed.length;

function readIndex(raw: string | null): Map<string, IndexEntry> {
  const index = new Map<string, IndexEntry>();
  if (raw === null) return index;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return index;
  }
  if (typeof parsed !== 'object' || parsed === null) return index;
  for (const [key, entry] of Object.entries(parsed as Record<string, unknown>)) {
    const candidate = entry as Partial<IndexEntry> | null;
    if (typeof candidate?.b === 'number' && typeof candidate.u === 'number') {
      index.set(key, { b: candidate.b, u: candidate.u });
    }
  }
  return index;
}

export class BulkCache {
  private readonly now: () => number;
  private index: Map<string, IndexEntry> | null = null;
  /** Every change to the index goes through here, one at a time. */
  private queue: Promise<unknown> = Promise.resolve();
  /** Bumped by {@link reset}, so a write begun before a wipe is not made after it. */
  private epoch = 0;

  constructor(
    private readonly store: KeyValueStore,
    private readonly options: BulkCacheOptions,
  ) {
    this.now = options.now ?? Date.now;
  }

  /**
   * Run `op` after every other change has finished.
   *
   * The index is read, changed and written back, and two of those interleaved
   * lose one of the changes — which here means an entry the index has
   * forgotten, holding its bytes against the quota forever.
   */
  private exclusive<T>(op: () => Promise<T>): Promise<T> {
    const run = this.queue.then(op, op);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * The index, read once per worker and reconciled with what is really there.
   *
   * The worker can be stopped between writing an entry and recording it, and
   * between forgetting one and removing it. Either leaves the two out of step:
   * an entry nobody will ever evict, or a record of bytes that are not there.
   * Both are repaired here, on the first use after a restart.
   */
  private async loaded(): Promise<Map<string, IndexEntry>> {
    if (this.index !== null) return this.index;

    const [raw, keys] = await Promise.all([this.store.get(BULK_INDEX_KEY), this.store.keys()]);
    const recorded = readIndex(raw);
    const present = new Set(
      keys.filter((key) => key.startsWith(BULK_ENTRY_PREFIX)).map((key) =>
        key.slice(BULK_ENTRY_PREFIX.length),
      ),
    );

    const index = new Map<string, IndexEntry>();
    for (const [key, entry] of recorded) {
      if (present.has(key)) index.set(key, entry);
    }
    const orphans = [...present].filter((key) => !index.has(key));
    await Promise.allSettled(orphans.map((key) => this.store.remove(BULK_ENTRY_PREFIX + key)));

    this.index = index;
    if (orphans.length > 0 || index.size !== recorded.size) await this.save(index);
    return index;
  }

  private async save(index: Map<string, IndexEntry>): Promise<void> {
    await this.store.set(BULK_INDEX_KEY, JSON.stringify(Object.fromEntries(index)));
  }

  /** Bytes held now. For tests and for the diagnostics a reviewer can read. */
  async size(): Promise<number> {
    return this.exclusive(async () => {
      let total = 0;
      for (const entry of (await this.loaded()).values()) total += entry.b;
      return total;
    });
  }

  async get<T>(key: string): Promise<BulkLookup<T>> {
    // Read and inflated outside the queue: a large diff takes a moment to
    // decompress, and nothing about reading needs the index to hold still.
    const packed = await this.store.get(BULK_ENTRY_PREFIX + key);
    if (packed === null) return MISS;

    let value: T;
    try {
      value = JSON.parse(await decompress(packed)) as T;
    } catch {
      // Not something this wrote, or written in part. Dropped rather than left
      // to fail the same way on every visit.
      await this.remove(key);
      return MISS;
    }

    const epoch = this.epoch;
    await this.exclusive(async () => {
      if (epoch !== this.epoch) return;
      const entry = (await this.loaded()).get(key);
      if (entry === undefined) return;
      entry.u = this.now();
      await this.save(this.index ?? new Map());
    }).catch(() => {
      // A stamp that could not be saved costs this entry a little of its
      // standing in the eviction order, and nothing else.
    });

    return { hit: true, value };
  }

  /**
   * Keep a value, making room by forgetting the least recently used.
   *
   * Resolves false when it was not kept: larger than the budget, or than the
   * caller's own ceiling for it, or refused by the storage area. Never
   * rejects — a cache write is not something a read may fail over.
   */
  async set(key: string, value: unknown, maxBytes = Number.POSITIVE_INFINITY): Promise<boolean> {
    const epoch = this.epoch;
    let packed: string;
    try {
      packed = await compress(JSON.stringify(value));
    } catch {
      return false;
    }

    const cost = costOf(key, packed);
    if (cost > Math.min(this.options.budgetBytes, maxBytes)) return false;

    return this.exclusive(async () => {
      if (epoch !== this.epoch) return false;
      const index = await this.loaded();

      let total = 0;
      for (const [held, entry] of index) if (held !== key) total += entry.b;

      // Oldest use first. The entry being replaced is not a candidate: its
      // bytes are already left out of the total above.
      const byAge = [...index.entries()]
        .filter(([held]) => held !== key)
        .sort(([, a], [, b]) => a.u - b.u);
      const evicted: string[] = [];
      for (const [held, entry] of byAge) {
        if (total + cost <= this.options.budgetBytes) break;
        evicted.push(held);
        total -= entry.b;
      }

      for (const held of evicted) index.delete(held);
      await Promise.allSettled(evicted.map((held) => this.store.remove(BULK_ENTRY_PREFIX + held)));

      const previous = index.get(key);
      try {
        await this.store.set(BULK_ENTRY_PREFIX + key, packed);
      } catch {
        // Over the area's quota for reasons outside this budget — the small
        // slots have grown. A refused write leaves whatever was there before,
        // so the index goes on describing that; what was evicted is still
        // gone, and the index says so too.
        if (previous === undefined) index.delete(key);
        await this.save(index).catch(() => {});
        return false;
      }

      index.set(key, { b: cost, u: this.now() });
      await this.save(index).catch(() => {});
      return true;
    }).catch(() => false);
  }

  async remove(key: string): Promise<void> {
    await this.removeWhere((held) => held === key);
  }

  /** Forget every entry whose key passes `test`. */
  async removeWhere(test: (key: string) => boolean): Promise<void> {
    await this.exclusive(async () => {
      const index = await this.loaded();
      const doomed = [...index.keys()].filter(test);
      if (doomed.length === 0) return;
      for (const key of doomed) index.delete(key);
      await Promise.allSettled(doomed.map((key) => this.store.remove(BULK_ENTRY_PREFIX + key)));
      await this.save(index);
    });
  }

  /**
   * Forget what this instance believes about the store.
   *
   * For after the store was wiped from outside — the token changed, and
   * `forgetCachedReads` took everything. The index is read again on next use,
   * and a write that was compressing when the wipe happened is not made: its
   * value was read with the token that is gone.
   */
  reset(): void {
    this.index = null;
    this.epoch += 1;
  }
}
