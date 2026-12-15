import { createHash, timingSafeEqual } from 'node:crypto';

/** Fixed-window counter per key (IP). In-memory: fine for one instance. */
export default class RateLimiter {
  #hits = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  /** True while the key has used up its allowance for this window. */
  blocked(key: string) {
    const entry = this.#hits.get(key);
    return !!entry && entry.resetAt >= Date.now() && entry.count >= this.limit;
  }

  /** Counts a hit; returns false once the key is over its limit. */
  hit(key: string) {
    const now = Date.now();
    if (this.#hits.size > 10_000) {
      for (const [k, v] of this.#hits)
        if (v.resetAt < now) this.#hits.delete(k);
    }
    const entry = this.#hits.get(key);
    if (!entry || entry.resetAt < now) {
      this.#hits.set(key, { count: 1, resetAt: now + this.windowMs });
      return true;
    }
    entry.count += 1;
    return entry.count <= this.limit;
  }
}

const sha256 = (s: string) =>
  new Uint8Array(createHash('sha256').update(s).digest());

/** Constant-time password check. */
export const passwordMatches = (given: unknown, expected: string) =>
  typeof given === 'string' && timingSafeEqual(sha256(given), sha256(expected));
