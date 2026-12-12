import { throttleKey, type KeyValueStore } from "@emergency/shared";

// Brute-force protection for one account (by email), kept in the shared store so it holds across
// every replica of the auth service. After MAX_FAILURES wrong passwords in a row the account is
// locked for LOCK_MS; a success clears the counter. Unknown emails are counted exactly the same
// way, so the response never reveals whether an account exists.

export interface ThrottleRecord {
  failures: number;
  lastFailureAt: number;
  lockedUntil: number;
}

export interface ThrottleOptions {
  maxFailures: number;
  lockMs: number;
  // Failures older than this no longer count.
  windowMs: number;
  now: () => number;
}

export class LoginThrottle {
  constructor(
    private readonly store: KeyValueStore,
    private readonly options: ThrottleOptions,
  ) {}

  // Milliseconds the caller must wait, or 0 when it may try.
  async lockedFor(email: string): Promise<number> {
    const record = await this.store.get<ThrottleRecord>(throttleKey(email));
    return record ? Math.max(0, record.lockedUntil - this.options.now()) : 0;
  }

  async recordFailure(email: string): Promise<void> {
    const { maxFailures, lockMs, windowMs, now } = this.options;
    for (let attempt = 0; attempt < 5; attempt++) {
      const current = await this.store.getWithVersion<ThrottleRecord>(throttleKey(email));
      const t = now();
      const previous = current && t - current.value.lastFailureAt <= windowMs ? current.value.failures : 0;
      const failures = previous + 1;
      const next: ThrottleRecord = {
        failures,
        lastFailureAt: t,
        lockedUntil: failures >= maxFailures ? t + lockMs : (current?.value.lockedUntil ?? 0),
      };
      if (await this.store.cas(throttleKey(email), current?.version ?? null, next)) return;
    }
  }

  async clear(email: string): Promise<void> {
    const current = await this.store.getWithVersion<ThrottleRecord>(throttleKey(email));
    if (current && current.value.failures > 0) {
      await this.store.cas(throttleKey(email), current.version, { failures: 0, lastFailureAt: 0, lockedUntil: 0 });
    }
  }
}

// Per-address limit on the sign-in endpoints (fixed window, in memory: it only has to blunt a flood
// from one source; the per-account lock above is the shared, exact protection).
export class IpLimiter {
  private hits = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly max: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  // True when this call is allowed.
  take(ip: string): boolean {
    const t = this.now();
    if (this.hits.size > 10_000) for (const [k, v] of this.hits) if (v.resetAt <= t) this.hits.delete(k);
    const entry = this.hits.get(ip);
    if (!entry || entry.resetAt <= t) {
      this.hits.set(ip, { count: 1, resetAt: t + this.windowMs });
      return true;
    }
    entry.count++;
    return entry.count <= this.max;
  }

  retryAfterSeconds(ip: string): number {
    const entry = this.hits.get(ip);
    return entry ? Math.max(1, Math.ceil((entry.resetAt - this.now()) / 1000)) : 1;
  }
}
