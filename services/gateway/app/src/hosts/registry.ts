import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { ICache } from '@kb-labs/core-platform';
import type {
  HostDescriptor,
  HostRegistration,
  IHostStore,
  NodeHardwarePassport,
} from '@kb-labs/gateway-contracts';

export interface HostRegisterResult {
  descriptor: HostDescriptor;
  machineToken: string;
}

export interface HostEnrollmentRecord {
  namespaceId: string;
  createdBy: string;
  createdAt: number;
  expiresAt: number;
  projectIds?: string[];
}

export interface HostEnrollmentResult {
  token: string;
  namespaceId: string;
  expiresAt: number;
}

const DEFAULT_ENROLLMENT_TTL_MS = 15 * 60 * 1000;
const MAX_ENROLLMENT_TTL_MS = 24 * 60 * 60 * 1000;
const HOST_TOKEN_PREFIX = 'kbl_host_';
const ENROLLMENT_TOKEN_PREFIX = 'kbl_enroll_';

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * Host Registry — coordinates cache (hot) and store (cold) layers.
 *
 * - Cache: online/offline status, connections, heartbeat (transient)
 * - Store: host descriptors, tokens (durable, survives restarts)
 *
 * Write path: store.save() + cache.set()
 * Read path: cache.get() ?? store.get() → cache warm
 */
const DEFAULT_RECONNECT_GRACE_MS = 10_000;

function normalizeProjectIds(projectId?: string, projectIds?: readonly string[]): string[] {
  const out = new Set<string>();
  if (typeof projectId === 'string' && projectId.trim() !== '') {
    out.add(projectId.trim());
  }
  if (Array.isArray(projectIds)) {
    for (const entry of projectIds) {
      if (typeof entry === 'string' && entry.trim() !== '') {
        out.add(entry.trim());
      }
    }
  }
  return [...out];
}

export class HostRegistry {
  private readonly graceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly enrollmentLocks = new Set<string>();
  private readonly reconnectGraceMs: number;

  constructor(
    private readonly cache: ICache,
    private readonly store?: IHostStore,
    options?: { reconnectGraceMs?: number },
  ) {
    this.reconnectGraceMs = options?.reconnectGraceMs ?? DEFAULT_RECONNECT_GRACE_MS;
  }

  /**
   * Restore hosts from persistent store into cache on startup.
   * All restored hosts start as offline — live status comes from WS connections.
   *
   * Also resets any stale online/reconnecting hosts in cache to offline,
   * since no WebSocket connections survive a Gateway restart.
   */
  async restore(): Promise<number> {
    // 1. Reset stale hosts in cache (covers Redis cache surviving restarts)
    await this.resetStaleHosts();

    // 2. Restore from store if available
    if (!this.store) {return 0;}
    const hosts = await this.store.listAll();
    for (const host of hosts) {
      const offline = { ...host, status: 'offline' as const, connections: [] as string[] };
      const cacheKey = this.hostKey(host.namespaceId, host.hostId);
      await this.cache.set(cacheKey, offline);
      await this.store.save(offline);
      await this.addToIndex(host.namespaceId, host.hostId);
    }
    return hosts.length;
  }

  /**
   * Reset all hosts in cache to offline.
   * Called on startup — no WS connections exist yet, so nothing should be online.
   * Uses namespace index maintained in cache to discover all namespaces.
   */
  private async resetStaleHosts(): Promise<void> {
    const namespaces = await this.cache.get<string[]>('host:namespaces') ?? ['default'];
    for (const ns of namespaces) {
      const hostIds = await this.cache.get<string[]>(`host:index:${ns}`) ?? [];
      for (const hostId of hostIds) {
        const host = await this.cache.get<HostDescriptor>(this.hostKey(ns, hostId));
        if (host && (host.status === 'online' || host.status === 'reconnecting')) {
          await this.cache.set(this.hostKey(ns, hostId), {
            ...host, status: 'offline', connections: [],
          });
        }
      }
    }
  }

  async register(reg: HostRegistration): Promise<HostRegisterResult> {
    const hostId = `host_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
    const machineToken = `${HOST_TOKEN_PREFIX}${randomBytes(24).toString('base64url')}`;
    const now = Date.now();
    const trimmedProjectId =
      typeof reg.projectId === 'string' && reg.projectId.trim() !== ''
        ? reg.projectId.trim()
        : undefined;
    const normalizedProjectIds = normalizeProjectIds(reg.projectId, reg.projectIds);

    const descriptor: HostDescriptor = {
      hostId,
      name: reg.name,
      namespaceId: reg.namespaceId,
      capabilities: reg.capabilities,
      status: 'offline',
      lastSeen: now,
      connections: [],
      hostType: reg.hostType,
      ...(trimmedProjectId ? { projectId: trimmedProjectId } : {}),
      ...(normalizedProjectIds.length > 0 ? { projectIds: normalizedProjectIds } : {}),
      ...(reg.hardware !== undefined ? { hardware: reg.hardware } : {}),
      ...(reg.drainingAt !== undefined ? { drainingAt: reg.drainingAt } : {}),
      ...(reg.leaseEpoch !== undefined ? { leaseEpoch: reg.leaseEpoch } : {}),
      createdAt: now,
      updatedAt: now,
    };

    // Persist to store (durable)
    if (this.store) {
      await this.store.save(descriptor);
      await this.store.saveToken(machineToken, hostId, reg.namespaceId);
    }

    // Write to cache (hot)
    await this.cache.set(this.hostKey(reg.namespaceId, hostId), descriptor);
    const tokenCacheKey = this.tokenKey(machineToken);
    await this.cache.set(tokenCacheKey, {
      hostId,
      namespaceId: reg.namespaceId,
      kind: 'host-runner' as const,
    });
    await this.trackHostTokenCacheKey(reg.namespaceId, hostId, tokenCacheKey);
    await this.addToIndex(reg.namespaceId, hostId);

    return { descriptor, machineToken };
  }

  async createEnrollmentToken(input: {
    namespaceId: string;
    createdBy: string;
    ttlMs?: number;
    projectIds?: readonly string[];
  }): Promise<HostEnrollmentResult> {
    const now = Date.now();
    const rawTtl = input.ttlMs ?? DEFAULT_ENROLLMENT_TTL_MS;
    const effectiveTtlMs = Math.min(Math.max(1, rawTtl), MAX_ENROLLMENT_TTL_MS);
    const expiresAt = now + effectiveTtlMs;
    const token = `${ENROLLMENT_TOKEN_PREFIX}${randomBytes(24).toString('base64url')}`;
    const normalizedProjectIds = normalizeProjectIds(undefined, input.projectIds);
    const record: HostEnrollmentRecord = {
      namespaceId: input.namespaceId,
      createdBy: input.createdBy,
      createdAt: now,
      expiresAt,
      ...(normalizedProjectIds.length > 0 ? { projectIds: normalizedProjectIds } : {}),
    };
    await this.cache.set(this.enrollmentKey(token), record, effectiveTtlMs);
    return { token, namespaceId: input.namespaceId, expiresAt };
  }

  async consumeEnrollmentToken(
    token: string,
    expectedNamespaceId?: string,
  ): Promise<HostEnrollmentRecord | null> {
    if (!token.startsWith(ENROLLMENT_TOKEN_PREFIX)) {return null;}
    const key = this.enrollmentKey(token);
    if (this.enrollmentLocks.has(key)) {return null;}
    this.enrollmentLocks.add(key);
    try {
      const record = await this.cache.get<HostEnrollmentRecord>(key);
      if (!record || record.expiresAt <= Date.now()) {
        if (record) {
          await this.cache.delete(key);
        }
        return null;
      }
      if (expectedNamespaceId !== undefined && record.namespaceId !== expectedNamespaceId) {
        return null;
      }
      const remainingTtlMs = Math.max(1000, record.expiresAt - Date.now());
      if (typeof this.cache.setIfNotExists === 'function') {
        const claimed = await this.cache.setIfNotExists(`${key}:used`, true, remainingTtlMs);
        if (!claimed) {
          return null;
        }
      }
      await this.cache.delete(key);
      return record;
    } finally {
      this.enrollmentLocks.delete(key);
    }
  }

  async setOnline(hostId: string, namespaceId: string, connectionId: string): Promise<void> {
    const host = await this.getFromCache(hostId, namespaceId);
    if (!host) {return;}

    // Cancel grace timer if reconnecting
    const graceKey = `${namespaceId}:${hostId}`;
    const graceTimer = this.graceTimers.get(graceKey);
    if (graceTimer) {
      clearTimeout(graceTimer);
      this.graceTimers.delete(graceKey);
    }

    const preserveDraining = host.drainingAt !== undefined || host.status === 'draining';
    const updated = {
      ...host,
      status: preserveDraining ? ('draining' as const) : ('online' as const),
      lastSeen: Date.now(),
      connections: [connectionId],
    };
    await this.cache.set(this.hostKey(namespaceId, hostId), updated);
    if (this.store) {await this.store.save(updated);}
  }

  async setOffline(hostId: string, namespaceId: string, connectionId: string): Promise<void> {
    const host = await this.getFromCache(hostId, namespaceId);
    if (!host) {return;}
    const connections = host.connections.filter((c) => c !== connectionId);

    if (connections.length > 0) {
      // Other connections still active — stay online
      await this.cache.set(this.hostKey(namespaceId, hostId), {
        ...host, status: 'online', lastSeen: Date.now(), connections,
      });
      return;
    }

    // Last connection gone — enter grace period (reconnecting)
    const reconnecting = {
      ...host, status: 'reconnecting' as const, lastSeen: Date.now(), connections: [] as string[],
    };
    await this.cache.set(this.hostKey(namespaceId, hostId), reconnecting);
    if (this.store) {await this.store.save(reconnecting);}

    // Cancel any existing grace timer for this host
    const graceKey = `${namespaceId}:${hostId}`;
    const existing = this.graceTimers.get(graceKey);
    if (existing) {clearTimeout(existing);}

    // After grace period, mark truly offline
    this.graceTimers.set(graceKey, setTimeout(async () => {
      this.graceTimers.delete(graceKey);
      const current = await this.getFromCache(hostId, namespaceId);
      if (current?.status === 'reconnecting') {
        const offline = { ...current, status: 'offline' as const, lastSeen: Date.now() };
        await this.cache.set(this.hostKey(namespaceId, hostId), offline);
        if (this.store) {await this.store.save(offline);}
      }
    }, this.reconnectGraceMs));
  }

  async heartbeat(hostId: string, namespaceId: string): Promise<void> {
    const host = await this.getFromCache(hostId, namespaceId);
    if (!host) {return;}
    await this.cache.set(this.hostKey(namespaceId, hostId), { ...host, lastSeen: Date.now() });
  }

  async get(hostId: string, namespaceId: string): Promise<HostDescriptor | null> {
    // Try cache first (hot)
    const cached = await this.cache.get<HostDescriptor>(this.hostKey(namespaceId, hostId));
    if (cached) {return cached;}

    // Fall through to store (cold)
    if (!this.store) {return null;}
    const stored = await this.store.get(hostId, namespaceId);
    if (!stored) {return null;}

    // Warm cache
    await this.cache.set(this.hostKey(namespaceId, hostId), { ...stored, status: 'offline', connections: [] });
    await this.addToIndex(namespaceId, hostId);
    return { ...stored, status: 'offline', connections: [] };
  }

  async resolveToken(token: string): Promise<{ hostId: string; namespaceId: string } | null> {
    // Try hashed cache key first
    const hashedKey = this.tokenKey(token);
    const cached = await this.cache.get<{ hostId: string; namespaceId: string }>(hashedKey);
    if (cached) {return cached;}

    // Fallback: migrate legacy plaintext cache key on read
    const legacyKey = this.legacyPlainTokenKey(token);
    const legacyCached = await this.cache.get<{ hostId: string; namespaceId: string }>(legacyKey);
    if (legacyCached) {
      await this.cache.set(hashedKey, legacyCached);
      await this.trackHostTokenCacheKey(legacyCached.namespaceId, legacyCached.hostId, hashedKey);
      await this.cache.delete(legacyKey);
      return legacyCached;
    }

    // Fall through to store
    if (!this.store) {return null;}
    const stored = await this.store.resolveToken(token);
    if (!stored) {return null;}

    // Warm hashed cache key and track it for deregister eviction
    await this.cache.set(hashedKey, { ...stored, kind: 'host-runner' as const });
    await this.trackHostTokenCacheKey(stored.namespaceId, stored.hostId, hashedKey);
    return stored;
  }

  async list(namespaceId: string): Promise<HostDescriptor[]> {
    // Use store as authoritative source if available
    if (this.store) {
      const persisted = await this.store.list(namespaceId);
      // Enrich with live status from cache
      return Promise.all(
        persisted.map(async (host) => {
          const cached = await this.cache.get<HostDescriptor>(this.hostKey(namespaceId, host.hostId));
          return cached ?? { ...host, status: 'offline' as const, connections: [] };
        }),
      );
    }

    // Fallback: cache-only (no store)
    const indexKey = `host:index:${namespaceId}`;
    const hostIds = (await this.cache.get<string[]>(indexKey)) ?? [];
    const results = await Promise.all(
      hostIds.map((id) => this.cache.get<HostDescriptor>(this.hostKey(namespaceId, id))),
    );
    return results.filter((h): h is HostDescriptor => h !== null);
  }

  async deregister(hostId: string, namespaceId: string): Promise<boolean> {
    const graceKey = `${namespaceId}:${hostId}`;
    const timer = this.graceTimers.get(graceKey);
    if (timer) {
      clearTimeout(timer);
      this.graceTimers.delete(graceKey);
    }

    if (this.store) {
      const deleted = await this.store.delete(hostId, namespaceId);
      await this.evictHostTokenCacheKeys(namespaceId, hostId);
      await this.cache.delete(this.hostKey(namespaceId, hostId));
      await this.removeFromIndex(namespaceId, hostId);
      return deleted;
    }
    // No persistent store — cache is the source of truth.
    const exists = !!(await this.cache.get<HostDescriptor>(this.hostKey(namespaceId, hostId)));
    await this.evictHostTokenCacheKeys(namespaceId, hostId);
    await this.cache.delete(this.hostKey(namespaceId, hostId));
    await this.removeFromIndex(namespaceId, hostId);
    return exists;
  }

  async setProjectAssignments(
    hostId: string,
    namespaceId: string,
    projectIds: readonly string[],
  ): Promise<HostDescriptor | null> {
    const host = await this.get(hostId, namespaceId);
    if (!host) {
      return null;
    }
    const normalized = normalizeProjectIds(undefined, projectIds);
    const { projectId: _prevProjectId, ...rest } = host;
    const updated: HostDescriptor = {
      ...rest,
      projectIds: normalized,
      updatedAt: Date.now(),
    };
    if (this.store) {
      await this.store.save(updated);
    }
    await this.cache.set(this.hostKey(namespaceId, hostId), updated);
    return updated;
  }

  async setDraining(
    hostId: string,
    namespaceId: string,
    draining: boolean,
    leaseEpoch?: number,
  ): Promise<HostDescriptor | null> {
    const host = await this.get(hostId, namespaceId);
    if (!host) {
      return null;
    }
    const now = Date.now();
    const { drainingAt: _prevDrainingAt, ...rest } = host;
    const updated: HostDescriptor = draining
      ? {
          ...rest,
          status: 'draining',
          drainingAt: now,
          ...(leaseEpoch !== undefined ? { leaseEpoch } : {}),
          updatedAt: now,
        }
      : {
          ...rest,
          status: host.connections.length > 0 ? 'online' : 'offline',
          ...(leaseEpoch !== undefined ? { leaseEpoch } : {}),
          updatedAt: now,
        };
    if (this.store) {
      await this.store.save(updated);
    }
    await this.cache.set(this.hostKey(namespaceId, hostId), updated);
    return updated;
  }

  async updateHardware(
    hostId: string,
    namespaceId: string,
    hardware: NodeHardwarePassport,
  ): Promise<HostDescriptor | null> {
    const host = await this.get(hostId, namespaceId);
    if (!host) {
      return null;
    }
    const updated: HostDescriptor = {
      ...host,
      hardware,
      updatedAt: Date.now(),
    };
    if (this.store) {
      await this.store.save(updated);
    }
    await this.cache.set(this.hostKey(namespaceId, hostId), updated);
    return updated;
  }

  async ensureRegistered(
    hostId: string,
    namespaceId: string,
    name: string,
    capabilities: HostDescriptor['capabilities'] = [],
    projectIds?: string[],
    extra?: {
      hardware?: NodeHardwarePassport;
      drainingAt?: number;
      leaseEpoch?: number;
    },
  ): Promise<void> {
    const normalizedProjectIds = normalizeProjectIds(undefined, projectIds);
    const existing = await this.get(hostId, namespaceId);
    if (existing) {
      const capabilitiesChanged =
        capabilities.length > 0 &&
        JSON.stringify(existing.capabilities) !== JSON.stringify(capabilities);
      const hardwareChanged =
        extra?.hardware !== undefined &&
        JSON.stringify(existing.hardware) !== JSON.stringify(extra.hardware);
      const drainingChanged =
        extra?.drainingAt !== undefined && existing.drainingAt !== extra.drainingAt;
      const leaseEpochChanged =
        extra?.leaseEpoch !== undefined && existing.leaseEpoch !== extra.leaseEpoch;
      if (capabilitiesChanged || hardwareChanged || drainingChanged || leaseEpochChanged) {
        const updated: HostDescriptor = {
          ...existing,
          ...(capabilitiesChanged ? { capabilities } : {}),
          ...(extra?.hardware !== undefined ? { hardware: extra.hardware } : {}),
          ...(extra?.drainingAt !== undefined ? { drainingAt: extra.drainingAt } : {}),
          ...(extra?.leaseEpoch !== undefined ? { leaseEpoch: extra.leaseEpoch } : {}),
          updatedAt: Date.now(),
        };
        if (this.store) {await this.store.save(updated);}
        await this.cache.set(this.hostKey(namespaceId, hostId), updated);
      }
      return;
    }

    const now = Date.now();
    const descriptor: HostDescriptor = {
      hostId,
      name,
      namespaceId,
      capabilities,
      status: 'offline',
      lastSeen: now,
      connections: [],
      ...(normalizedProjectIds.length > 0 ? { projectIds: normalizedProjectIds } : {}),
      ...(extra?.hardware !== undefined ? { hardware: extra.hardware } : {}),
      ...(extra?.drainingAt !== undefined ? { drainingAt: extra.drainingAt } : {}),
      ...(extra?.leaseEpoch !== undefined ? { leaseEpoch: extra.leaseEpoch } : {}),
      createdAt: now,
      updatedAt: now,
    };

    if (this.store) {await this.store.save(descriptor);}
    await this.cache.set(this.hostKey(namespaceId, hostId), descriptor);
    await this.addToIndex(namespaceId, hostId);
  }

  // ── Private helpers ──────────────────────────────────────────────

  private hostKey(namespaceId: string, hostId: string): string {
    return `host:registry:${namespaceId}:${hostId}`;
  }

  private tokenKey(token: string): string {
    return `host:token:${sha256Hex(token)}`;
  }

  private legacyPlainTokenKey(token: string): string {
    return `host:token:${token}`;
  }

  private hostTokenKeysIndex(namespaceId: string, hostId: string): string {
    return `host:token-keys:${namespaceId}:${hostId}`;
  }

  private async trackHostTokenCacheKey(namespaceId: string, hostId: string, cacheKey: string): Promise<void> {
    const indexKey = this.hostTokenKeysIndex(namespaceId, hostId);
    const keys = (await this.cache.get<string[]>(indexKey)) ?? [];
    if (!keys.includes(cacheKey)) {
      await this.cache.set(indexKey, [...keys, cacheKey]);
    }
  }

  private async evictHostTokenCacheKeys(namespaceId: string, hostId: string): Promise<void> {
    const indexKey = this.hostTokenKeysIndex(namespaceId, hostId);
    const keys = (await this.cache.get<string[]>(indexKey)) ?? [];
    for (const key of keys) {
      await this.cache.delete(key);
    }
    await this.cache.delete(indexKey);
  }

  private enrollmentKey(token: string): string {
    return `host:enrollment:${sha256Hex(token)}`;
  }

  private async getFromCache(hostId: string, namespaceId: string): Promise<HostDescriptor | null> {
    return this.cache.get<HostDescriptor>(this.hostKey(namespaceId, hostId));
  }

  private async addToIndex(namespaceId: string, hostId: string): Promise<void> {
    const indexKey = `host:index:${namespaceId}`;
    const hostIds = (await this.cache.get<string[]>(indexKey)) ?? [];
    if (!hostIds.includes(hostId)) {
      await this.cache.set(indexKey, [...hostIds, hostId]);
    }
    // Track namespace for resetStaleHosts()
    const nsKey = 'host:namespaces';
    const namespaces = (await this.cache.get<string[]>(nsKey)) ?? [];
    if (!namespaces.includes(namespaceId)) {
      await this.cache.set(nsKey, [...namespaces, namespaceId]);
    }
  }

  private async removeFromIndex(namespaceId: string, hostId: string): Promise<void> {
    const indexKey = `host:index:${namespaceId}`;
    const hostIds = (await this.cache.get<string[]>(indexKey)) ?? [];
    await this.cache.set(indexKey, hostIds.filter((id) => id !== hostId));
  }
}
