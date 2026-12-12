export class StoreUnavailableError extends Error {}

export interface VersionedValue<T> {
  value: T;
  version: number;
}

export interface ListEntry<T> {
  key: string;
  value: T;
  version: number;
}

export interface KeyValueStore {
  get<T>(key: string): Promise<T | undefined>;
  getWithVersion<T>(key: string): Promise<VersionedValue<T> | undefined>;
  put(key: string, value: unknown): Promise<void>;
  // Compare-and-set: writes only if the key is still at `expectedVersion`
  // (null means "must not exist yet"). Returns false when someone else changed it first.
  cas(key: string, expectedVersion: number | null, value: unknown): Promise<boolean>;
  list<T>(prefix: string): Promise<Array<ListEntry<T>>>;
  // Removes a key (a tombstone in the real store). Resolves to false when it did not exist.
  delete(key: string): Promise<boolean>;
}

export class UpdateConflictError extends Error {}

// Read-modify-write that is safe against concurrent writers: retries on CAS conflicts.
// `change` returns the new value, or the same object to leave the record untouched.
// Resolves to undefined when the key does not exist.
export async function updateRecord<T>(
  store: KeyValueStore,
  key: string,
  change: (current: T) => T,
  attempts = 10,
): Promise<T | undefined> {
  for (let i = 0; i < attempts; i++) {
    const current = await store.getWithVersion<T>(key);
    if (!current) return undefined;
    const next = change(current.value);
    if (next === current.value) return next;
    if (await store.cas(key, current.version, next)) return next;
  }
  throw new UpdateConflictError(`could not update ${key}: too many concurrent changes`);
}

// Talks to the coordinator over HTTP. Services never see storage nodes directly.
//
// Takes one URL or several (an array, or a comma-separated string), one per coordinator. Only the
// elected leader serves /internal; the others answer 503 with x-coordinator-role: follower. The
// store remembers which coordinator worked last and, when it is unreachable or turns out to be a
// follower, tries the others in turn, so a new leader is found without any configuration change.
export class CoordinatorStore implements KeyValueStore {
  private readonly urls: string[];
  private current = 0;

  constructor(baseUrl: string | string[]) {
    this.urls = (Array.isArray(baseUrl) ? baseUrl : baseUrl.split(","))
      .map((u) => u.trim().replace(/\/$/, ""))
      .filter(Boolean);
    if (this.urls.length === 0) throw new Error("CoordinatorStore needs at least one URL");
  }

  private async send(path: string, init?: RequestInit): Promise<Response> {
    let lastError = "no coordinator answered";
    for (let i = 0; i < this.urls.length; i++) {
      const index = (this.current + i) % this.urls.length;
      const url = this.urls[index];
      try {
        const res = await fetch(`${url}${path}`, { ...init, signal: AbortSignal.timeout(3000) });
        if (res.status === 503 && res.headers.get("x-coordinator-role") === "follower") {
          lastError = `${url} is not the leader`;
          continue;
        }
        this.current = index;
        return res;
      } catch (err) {
        lastError = `${url} unreachable: ${String(err)}`;
      }
    }
    throw new StoreUnavailableError(`no coordinator leader available (${lastError})`);
  }

  async getWithVersion<T>(key: string): Promise<VersionedValue<T> | undefined> {
    const res = await this.send(`/internal/data/${encodeURIComponent(key)}`);
    if (res.status === 404) return undefined;
    if (!res.ok) throw new StoreUnavailableError(`GET ${key} failed with ${res.status}`);
    return { value: (await res.json()) as T, version: Number(res.headers.get("x-version") ?? 0) };
  }

  async get<T>(key: string): Promise<T | undefined> {
    return (await this.getWithVersion<T>(key))?.value;
  }

  async put(key: string, value: unknown): Promise<void> {
    const res = await this.send(`/internal/data/${encodeURIComponent(key)}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(value),
    });
    if (!res.ok) throw new StoreUnavailableError(`PUT ${key} failed with ${res.status}`);
  }

  async cas(key: string, expectedVersion: number | null, value: unknown): Promise<boolean> {
    const res = await this.send(`/internal/cas/${encodeURIComponent(key)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ expectedVersion, value }),
    });
    if (res.status === 409) return false;
    if (!res.ok) throw new StoreUnavailableError(`CAS ${key} failed with ${res.status}`);
    return true;
  }

  async delete(key: string): Promise<boolean> {
    const res = await this.send(`/internal/data/${encodeURIComponent(key)}`, { method: "DELETE" });
    if (res.status === 404) return false;
    if (!res.ok) throw new StoreUnavailableError(`DELETE ${key} failed with ${res.status}`);
    return true;
  }

  async list<T>(prefix: string): Promise<Array<ListEntry<T>>> {
    const res = await this.send(`/internal/list?prefix=${encodeURIComponent(prefix)}`);
    if (!res.ok) throw new StoreUnavailableError(`LIST ${prefix} failed with ${res.status}`);
    return (await res.json()) as Array<ListEntry<T>>;
  }

  // Cluster health as reported by the coordinator (used by the status page). Followers answer
  // /health too, but only the leader's view of the storage nodes is current, so look for it.
  async health(): Promise<unknown> {
    let fallback: unknown;
    for (let i = 0; i < this.urls.length; i++) {
      const index = (this.current + i) % this.urls.length;
      try {
        const res = await fetch(`${this.urls[index]}/health`, { signal: AbortSignal.timeout(3000) });
        const body = (await res.json()) as { leader?: boolean };
        if (body.leader !== false) {
          this.current = index;
          return body;
        }
        fallback ??= body;
      } catch {
        // try the next coordinator
      }
    }
    if (fallback !== undefined) return fallback;
    throw new StoreUnavailableError("no coordinator reachable for health");
  }
}

// In-memory store for unit tests. Operations are atomic, like the coordinator's.
export class MemoryStore implements KeyValueStore {
  private data = new Map<string, VersionedValue<unknown>>();
  private counter = 0;

  async getWithVersion<T>(key: string): Promise<VersionedValue<T> | undefined> {
    const entry = this.data.get(key);
    return entry ? { value: structuredClone(entry.value) as T, version: entry.version } : undefined;
  }

  async get<T>(key: string): Promise<T | undefined> {
    return (await this.getWithVersion<T>(key))?.value;
  }

  async put(key: string, value: unknown): Promise<void> {
    this.data.set(key, { value: structuredClone(value), version: ++this.counter });
  }

  async cas(key: string, expectedVersion: number | null, value: unknown): Promise<boolean> {
    const current = this.data.get(key)?.version ?? null;
    if (current !== expectedVersion) return false;
    this.data.set(key, { value: structuredClone(value), version: ++this.counter });
    return true;
  }

  async delete(key: string): Promise<boolean> {
    return this.data.delete(key);
  }

  async list<T>(prefix: string): Promise<Array<ListEntry<T>>> {
    return [...this.data.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, e]) => ({ key, value: structuredClone(e.value) as T, version: e.version }));
  }
}
