import type { RenderResult } from '../render/renderer.js';

/**
 * Statuses worth remembering. A 5xx or a timed-out capture is transient and must
 * be retried, never replayed; these are the answers a crawler should keep getting.
 */
const CACHEABLE_STATUS = new Set([200, 203, 301, 302, 307, 308, 404, 410]);

export interface CacheStats {
  entries: number;
  bytes: number;
  maxBytes: number;
  hits: number;
  misses: number;
}

interface Entry {
  result: RenderResult;
  expiresAt: number;
  bytes: number;
}

/**
 * In-memory render cache with single-flight.
 *
 * Bounded by bytes, not entries: one page can be 2 KB or 2 MB. Least recently
 * used entries go first (a Map iterates in insertion order and a hit re-inserts).
 * Identical requests that arrive while a render is running share that render
 * instead of each opening a browser context — the usual shape of a crawler burst.
 * A restart empties it.
 */
export class RenderCache {
  private readonly entries = new Map<string, Entry>();
  private readonly inflight = new Map<string, Promise<RenderResult>>();
  private bytes = 0;
  private hits = 0;
  private misses = 0;
  private readonly maxBytes: number;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(maxBytes: number, ttlMs: number, now: () => number = Date.now) {
    this.maxBytes = maxBytes;
    this.ttlMs = ttlMs;
    this.now = now;
  }

  /**
   * Serve `key` from cache, join a render already running for it, or start one.
   * Resolves with the result and whether it came from cache.
   */
  async get(
    key: string,
    renderFn: () => Promise<RenderResult>,
  ): Promise<{ result: RenderResult; hit: boolean }> {
    const entry = this.entries.get(key);
    if (entry && entry.expiresAt > this.now()) {
      this.entries.delete(key);
      this.entries.set(key, entry);
      this.hits++;
      return { result: entry.result, hit: true };
    }
    if (entry) {
      this.remove(key);
    }

    this.misses++;
    let pending = this.inflight.get(key);
    if (!pending) {
      pending = renderFn().then(result => {
        this.store(key, result);
        return result;
      });
      const clear = (): void => {
        this.inflight.delete(key);
      };
      pending.then(clear, clear);
      this.inflight.set(key, pending);
    }
    return { result: await pending, hit: false };
  }

  stats(): CacheStats {
    return {
      entries: this.entries.size,
      bytes: this.bytes,
      maxBytes: this.maxBytes,
      hits: this.hits,
      misses: this.misses,
    };
  }

  private store(key: string, result: RenderResult): void {
    if (this.maxBytes === 0 || result.timedOut || !CACHEABLE_STATUS.has(result.statusCode)) {
      return;
    }
    // Rough but monotonic: the HTML dominates; headers and bookkeeping are small.
    const bytes = Buffer.byteLength(result.html) + 512;
    if (bytes > this.maxBytes) {
      return;
    }
    this.remove(key);
    this.entries.set(key, { result, expiresAt: this.now() + this.ttlMs, bytes });
    this.bytes += bytes;
    for (const [oldest, old] of this.entries) {
      if (this.bytes <= this.maxBytes) {
        break;
      }
      this.entries.delete(oldest);
      this.bytes -= old.bytes;
    }
  }

  private remove(key: string): void {
    const entry = this.entries.get(key);
    if (entry) {
      this.entries.delete(key);
      this.bytes -= entry.bytes;
    }
  }
}
