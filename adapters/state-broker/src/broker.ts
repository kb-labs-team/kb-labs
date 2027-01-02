const DEFAULT_HTTP_TIMEOUT_MS = 5_000;
const DEFAULT_MEMORY_MAX_ENTRIES = 10_000;

interface Entry {
  value: unknown;
  expiresAt?: number;
}

export interface Broker {
  get<T>(key: string): Promise<T | null>;
  set<T>(key: string, value: T, ttl?: number): Promise<void>;
  delete(key: string): Promise<void>;
  clear(pattern?: string): Promise<void>;
  setIfNotExists<T>(key: string, value: T, ttl?: number): Promise<boolean>;
  zadd(key: string, score: number, member: string): Promise<void>;
  zrangebyscore(key: string, min: number, max: number): Promise<string[]>;
  zrem(key: string, member: string): Promise<void>;
  zremrangebyscore(key: string, min: number, max: number): Promise<number>;
}

interface BrokerOptions {
  url?: string;
  secret?: string;
  timeoutMs?: number;
  maxEntries?: number;
}

export function createBroker(options: BrokerOptions): Broker {
  const secret = options.secret ?? process.env.KB_STATE_DAEMON_SECRET;
  return options.url
    ? new HttpBroker(options.url, secret, options.timeoutMs)
    : new MemoryBroker(options.maxEntries);
}

class MemoryBroker implements Broker {
  private readonly entries = new Map<string, Entry>();
  private readonly sortedSets = new Map<string, Map<string, number>>();
  private readonly maxEntries: number;

  constructor(maxEntries = DEFAULT_MEMORY_MAX_ENTRIES) {
    this.maxEntries =
      typeof maxEntries === "number" && Number.isFinite(maxEntries) && maxEntries > 0
        ? Math.floor(maxEntries)
        : DEFAULT_MEMORY_MAX_ENTRIES;
  }

  async get<T>(key: string): Promise<T | null> {
    const entry = this.entries.get(key);
    if (!entry || this.expired(key, entry)) {return null;}
    return structuredClone(entry.value) as T;
  }

  async set<T>(key: string, value: T, ttl?: number): Promise<void> {
    this.writeEntry(key, value, ttl, Date.now());
  }

  private writeEntry<T>(key: string, value: T, ttl: number | undefined, now: number): void {
    this.sweepExpired(now);
    const cloned = structuredClone(value);
    if (this.entries.has(key)) {
      this.entries.delete(key);
    }
    while (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) {break;}
      this.entries.delete(oldestKey);
    }
    this.entries.set(key, {
      value: cloned,
      expiresAt: ttl === undefined ? undefined : now + ttl,
    });
  }

  async delete(key: string): Promise<void> {
    this.entries.delete(key);
    this.sortedSets.delete(key);
  }

  async clear(pattern = "*"): Promise<void> {
    const prefix = pattern.endsWith("*") ? pattern.slice(0, -1) : pattern;
    for (const key of this.entries.keys()) {if (key.startsWith(prefix)) {this.entries.delete(key);}}
    for (const key of this.sortedSets.keys()) {if (key.startsWith(prefix)) {this.sortedSets.delete(key);}}
  }

  async setIfNotExists<T>(key: string, value: T, ttl?: number): Promise<boolean> {
    const now = Date.now();
    const existing = this.entries.get(key);
    if (existing && !this.expired(key, existing, now)) {return false;}
    this.writeEntry(key, value, ttl, now);
    return true;
  }

  async zadd(key: string, score: number, member: string): Promise<void> {
    let set = this.sortedSets.get(key);
    if (!set) { set = new Map(); this.sortedSets.set(key, set); }
    set.set(member, score);
  }

  async zrangebyscore(key: string, min: number, max: number): Promise<string[]> {
    return [...(this.sortedSets.get(key)?.entries() ?? [])]
      .filter(([, score]) => score >= min && score <= max)
      .sort((a, b) => a[1] - b[1])
      .map(([member]) => member);
  }

  async zrem(key: string, member: string): Promise<void> { this.sortedSets.get(key)?.delete(member); }

  async zremrangebyscore(key: string, min: number, max: number): Promise<number> {
    const set = this.sortedSets.get(key);
    if (!set) {return 0;}
    let removed = 0;
    for (const [member, score] of [...set.entries()]) {
      if (score >= min && score <= max) {
        set.delete(member);
        removed++;
      }
    }
    if (set.size === 0) {this.sortedSets.delete(key);}
    return removed;
  }

  private expired(key: string, entry: Entry, now = Date.now()): boolean {
    if (entry.expiresAt === undefined || entry.expiresAt > now) {return false;}
    this.entries.delete(key);
    return true;
  }

  private sweepExpired(now = Date.now()): void {
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt !== undefined && entry.expiresAt <= now) {
        this.entries.delete(key);
      }
    }
  }
}

class HttpBroker implements Broker {
  private readonly timeoutMs: number;

  constructor(
    private readonly baseUrl: string,
    private readonly secret?: string,
    timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
  ) {
    this.timeoutMs =
      typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
        ? timeoutMs
        : DEFAULT_HTTP_TIMEOUT_MS;
  }

  async get<T>(key: string): Promise<T | null> {
    if (isLegacyShareTokenCacheKey(key)) {
      const response = await this.postByKey("lookup", { key });
      if (response.status === 404) {
        throw new Error("State broker opaque-key lookup is unavailable; upgrade the State Daemon before resolving legacy share tokens");
      }
      return this.read<T | null>(response);
    }
    const response = await this.fetchWithTimeout(this.path(key), { headers: this.headers() });
    if (response.status === 404) {return null;}
    return this.read<T | null>(response);
  }

  async set<T>(key: string, value: T, ttl?: number): Promise<void> {
    const wireTtl = ttl === undefined ? null : ttl;
    if (isLegacyShareTokenCacheKey(key)) {
      await this.read(await this.postByKey("store", { key, value, ttl: wireTtl }));
      return;
    }
    await this.read(await this.fetchWithTimeout(this.path(key), { method: "PUT", headers: this.headers({ "content-type": "application/json" }), body: JSON.stringify({ value, ttl: wireTtl }) }));
  }

  async delete(key: string): Promise<void> {
    if (isLegacyShareTokenCacheKey(key)) {
      await this.read(await this.postByKey("remove", { key }));
      return;
    }
    await this.read(await this.fetchWithTimeout(this.path(key), { method: "DELETE", headers: this.headers() }));
  }

  async clear(pattern = "*"): Promise<void> {
    await this.read(await this.fetchWithTimeout(`${this.baseUrl}/state/clear?pattern=${encodeURIComponent(pattern)}`, { method: "POST", headers: this.headers() }));
  }

  async setIfNotExists<T>(key: string, value: T, ttl?: number): Promise<boolean> {
    const wireTtl = ttl === undefined ? null : ttl;
    if (isLegacyShareTokenCacheKey(key)) {
      const response = await this.postByKey("put-if-absent", { key, value, ttl: wireTtl });
      if (response.status === 409) {return false;}
      await this.read(response);
      return true;
    }
    const response = await this.fetchWithTimeout(`${this.path(key)}/if-absent`, { method: "PUT", headers: this.headers({ "content-type": "application/json" }), body: JSON.stringify({ value, ttl: wireTtl }) });
    if (response.status === 409) {return false;}
    await this.read(response);
    return true;
  }

  async zadd(key: string, score: number, member: string): Promise<void> { await this.zset(key, "PUT", { score, member }); }
  async zrem(key: string, member: string): Promise<void> { await this.zset(key, "DELETE", { member }); }

  async zremrangebyscore(key: string, min: number, max: number): Promise<number> {
    const response = await this.fetchWithTimeout(
      `${this.path(key)}/range?min=${encodeURIComponent(String(min))}&max=${encodeURIComponent(String(max))}`,
      { method: "DELETE", headers: this.headers() },
    );
    const body = await this.read<{ removed?: number } | null>(response);
    return typeof body?.removed === "number" ? body.removed : 0;
  }

  async zrangebyscore(key: string, min: number, max: number): Promise<string[]> {
    return (await this.read<string[] | null>(await this.fetchWithTimeout(`${this.path(key)}/range?min=${min}&max=${max}`, { headers: this.headers() }))) ?? [];
  }

  private async zset(key: string, method: "PUT" | "DELETE", body: unknown): Promise<void> {
    await this.read(await this.fetchWithTimeout(`${this.path(key)}/zset`, { method, headers: this.headers({ "content-type": "application/json" }), body: JSON.stringify(body) }));
  }

  private fetchWithTimeout(input: string, init: RequestInit = {}): Promise<Response> {
    return fetch(input, {
      ...init,
      signal: init.signal ?? AbortSignal.timeout(this.timeoutMs),
    });
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    const result: Record<string, string> = { ...extra };
    if (this.secret) {
      result["x-state-secret"] = this.secret;
    }
    return result;
  }

  private path(key: string): string { return `${this.baseUrl}/state/${encodeURIComponent(key)}`; }

  private postByKey(operation: string, payload: unknown): Promise<Response> {
    return this.fetchWithTimeout(`${this.baseUrl}/state/${operation}`, {
      method: "POST",
      headers: this.headers({ "content-type": "application/json" }),
      body: JSON.stringify(payload),
    });
  }

  private async read<T>(response: Response): Promise<T> {
    if (!response.ok && response.status !== 204) {throw new Error(`State broker HTTP ${response.status}: ${await response.text()}`);}
    if (response.status === 204) {return null as T;}
    return (await response.json()) as T;
  }
}

function isLegacyShareTokenCacheKey(key: string): boolean {
  const marker = "registry:sharetoken:";
  const markerAt = key.lastIndexOf(marker);
  if (markerAt < 0) { return false; }
  const suffix = key.slice(markerAt + marker.length);
  return !/^sha256:[a-f0-9]{64}$/i.test(suffix);
}
