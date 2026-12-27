/**
 * HostCallDispatcher — routes capability calls to connected Host Agents.
 *
 * Lifecycle:
 *   1. When agent connects → registerConnection(hostId, namespaceId, ws)
 *   2. When adapter needs a file → call(namespaceId, hostId, adapter, method, args)
 *      → sends { type:'call', requestId, ... } over WS
 *      → returns Promise<unknown> that resolves when chunk+result arrive
 *   3. When agent sends chunk/result/error → handleInbound(requestId, msg)
 *   4. When agent disconnects → removeConnection(hostId, namespaceId)
 */

import { randomUUID } from 'node:crypto';
import { ErrorEnvelopeError, isErrorEnvelope } from '@kb-labs/core-platform';
import { deserialize } from '@kb-labs/core-platform/serializable';
import type { SerializableValue } from '@kb-labs/core-platform/serializable';

/** Minimal socket interface — satisfied by @fastify/websocket WebSocket */
export interface IAgentSocket {
  send(data: string): void;
  close?(code?: number, reason?: string): void;
}

export interface RegisterConnectionOptions {
  /** Optional single project binding for project-scoped execution routing (`R2-H7`). */
  readonly projectId?: string;
  /** Optional multi-project bindings for project-scoped execution routing (`R3-H4`). */
  readonly projectIds?: readonly string[];
}

export type ProjectHostLookupResult =
  | { readonly ok: true; readonly hostId: string }
  | { readonly ok: false; readonly reason: 'no_project_host' };

interface HostConnectionMetadata {
  readonly projectIds: ReadonlySet<string>;
}

interface PendingCall {
  chunks: unknown[];
  resolve: (data: unknown) => void;
  reject: (err: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
}

const CALL_TIMEOUT_MS = 30_000;

export class HostCallDispatcher {
  /** namespaceId → hostId → socket */
  private connections = new Map<string, Map<string, IAgentSocket>>();
  /** namespaceId → hostId → metadata (e.g. optional projectId binding) */
  private hostMetadata = new Map<string, Map<string, HostConnectionMetadata>>();
  /** namespaceId → capability → Set<hostId> */
  private capabilityIndex = new Map<string, Map<string, Set<string>>>();
  /** namespaceId → Set<hostId> marked as draining */
  private drainingHosts = new Map<string, Set<string>>();
  /** requestId → pending call */
  private pending = new Map<string, PendingCall>();

  registerConnection(
    hostId: string,
    namespaceId: string,
    ws: IAgentSocket,
    capabilities: string[] = [],
    options?: RegisterConnectionOptions,
  ): void {
    if (!this.connections.has(namespaceId)) {
      this.connections.set(namespaceId, new Map());
    }
    this.connections.get(namespaceId)!.set(hostId, ws);

    if (!this.hostMetadata.has(namespaceId)) {
      this.hostMetadata.set(namespaceId, new Map());
    }
    const projectIds = new Set<string>();
    if (typeof options?.projectId === 'string' && options.projectId.trim() !== '') {
      projectIds.add(options.projectId.trim());
    }
    if (Array.isArray(options?.projectIds)) {
      for (const id of options.projectIds) {
        if (typeof id === 'string' && id.trim() !== '') {
          projectIds.add(id.trim());
        }
      }
    }
    this.hostMetadata.get(namespaceId)!.set(hostId, { projectIds });

    // Index capabilities for routing
    if (capabilities.length > 0) {
      if (!this.capabilityIndex.has(namespaceId)) {
        this.capabilityIndex.set(namespaceId, new Map());
      }
      const nsIdx = this.capabilityIndex.get(namespaceId)!;
      for (const cap of capabilities) {
        if (!nsIdx.has(cap)) { nsIdx.set(cap, new Set()); }
        nsIdx.get(cap)!.add(hostId);
      }
    }
  }

  removeConnection(hostId: string, namespaceId: string): void {
    this.connections.get(namespaceId)?.delete(hostId);
    this.hostMetadata.get(namespaceId)?.delete(hostId);
    // Do NOT delete administrative draining state on disconnect;
    // only explicit setDraining(hostId, namespaceId, false) clears it.

    // Clean up capability index
    const nsIdx = this.capabilityIndex.get(namespaceId);
    if (nsIdx) {
      for (const hosts of nsIdx.values()) {
        hosts.delete(hostId);
      }
    }
  }

  /** Close any active host WebSocket, remove routing metadata, and clear draining state. */
  disconnectHost(
    hostId: string,
    namespaceId: string,
    code = 1008,
    reason = 'Host deregistered',
  ): boolean {
    const socket = this.connections.get(namespaceId)?.get(hostId);
    this.removeConnection(hostId, namespaceId);
    this.setDraining(hostId, namespaceId, false);
    if (!socket) {
      return false;
    }
    try {
      socket.close?.(code, reason);
    } catch {
      // Ignore close errors on already-closing sockets
    }
    return true;
  }

  /** Mark or unmark a host as draining so new calls are no longer routed to it. */
  setDraining(hostId: string, namespaceId: string, draining: boolean): void {
    if (draining) {
      let nsDraining = this.drainingHosts.get(namespaceId);
      if (!nsDraining) {
        nsDraining = new Set();
        this.drainingHosts.set(namespaceId, nsDraining);
      }
      nsDraining.add(hostId);
    } else {
      this.drainingHosts.get(namespaceId)?.delete(hostId);
    }
  }

  /** Check whether a host is currently draining in a namespace. */
  isDraining(hostId: string, namespaceId: string): boolean {
    return this.drainingHosts.get(namespaceId)?.has(hostId) ?? false;
  }

  /** Replace the project assignments for a connected host. */
  updateProjectAssignments(
    hostId: string,
    namespaceId: string,
    projectIds: readonly string[],
  ): void {
    const normalized = new Set<string>();
    for (const id of projectIds) {
      if (typeof id === 'string' && id.trim() !== '') {
        normalized.add(id.trim());
      }
    }
    let nsMeta = this.hostMetadata.get(namespaceId);
    if (!nsMeta) {
      nsMeta = new Map();
      this.hostMetadata.set(namespaceId, nsMeta);
    }
    nsMeta.set(hostId, { projectIds: normalized });
  }

  /**
   * Send a capability call to a specific host and await the result.
   * Collects all chunks, resolves with the last chunk data on result.
   */
  async call(
    namespaceId: string,
    hostId: string,
    adapter: string,
    method: string,
    args: unknown[],
  ): Promise<unknown> {
    const socket = this.connections.get(namespaceId)?.get(hostId);
    if (!socket) {
      throw new Error(`Host not connected: ${hostId} (namespace: ${namespaceId})`);
    }

    const requestId = randomUUID();

    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`Call timed out: ${adapter}.${method} (requestId: ${requestId})`));
      }, CALL_TIMEOUT_MS);

      this.pending.set(requestId, { chunks: [], resolve, reject, timer });

      socket.send(JSON.stringify({
        type: 'call',
        requestId,
        adapter,
        method,
        args,
        trace: { traceId: randomUUID(), spanId: randomUUID() },
      }));
    });
  }

  /** Called by ws-handler when agent sends chunk/result/error */
  handleInbound(msg: { type: string; requestId?: string; data?: unknown; error?: unknown }): void {
    const requestId = msg.requestId;
    if (!requestId) { return; }

    const pending = this.pending.get(requestId);
    if (!pending) { return; }

    if (msg.type === 'chunk') {
      pending.chunks.push(msg.data);
    } else if (msg.type === 'result') {
      clearTimeout(pending.timer);
      this.pending.delete(requestId);
      // Return last chunk data (or all chunks if multiple)
      const result = pending.chunks.length === 1
        ? pending.chunks[0]
        : pending.chunks.length > 1
          ? pending.chunks
          : undefined;
      pending.resolve(result);
    } else if (msg.type === 'error') {
      clearTimeout(pending.timer);
      this.pending.delete(requestId);
      const error = msg.error;
      if (isErrorEnvelope(error)) {
        pending.reject(new ErrorEnvelopeError(error));
      } else {
        pending.reject(deserialize(error as SerializableValue));
      }
    }
  }

  /** How many hosts are connected in a namespace */
  connectedCount(namespaceId: string): number {
    return this.connections.get(namespaceId)?.size ?? 0;
  }

  /** Find first connected non-draining hostId in namespace (for single-agent setups) */
  firstHost(namespaceId: string): string | undefined {
    const ns = this.connections.get(namespaceId);
    if (!ns) { return undefined; }
    for (const hostId of ns.keys()) {
      if (!this.isDraining(hostId, namespaceId)) {
        return hostId;
      }
    }
    return undefined;
  }

  /**
   * Find first connected non-draining hostId that has a specific capability.
   * Returns undefined if no eligible host with that capability is connected.
   *
   * TODO: Add round-robin balancing when multiple hosts with the same capability exist.
   */
  firstHostWithCapability(namespaceId: string, capability: string): string | undefined {
    const nsIdx = this.capabilityIndex.get(namespaceId);
    if (!nsIdx) { return undefined; }
    const hosts = nsIdx.get(capability);
    if (!hosts) { return undefined; }
    // Return first hostId that is still connected and not draining
    for (const hostId of hosts) {
      if (
        this.connections.get(namespaceId)?.has(hostId) &&
        !this.isDraining(hostId, namespaceId)
      ) {
        return hostId;
      }
    }
    return undefined;
  }

  /**
   * Resolve a connected host for `(namespaceId, projectId, capability)` fail-closed (`R2-H7`).
   *
   * - Prefers a connected host declaring the exact matching `projectId`.
   * - When `options?.requireExplicitProjectMatch === true`, NEVER falls back to an unscoped
   *   host — only returns a host whose `meta.projectIds` explicitly includes `projectId`.
   * - Otherwise, if ANY connected host in `namespaceId` with `capability` declares a `projectId`
   *   and none matches `projectId`, returns `{ ok: false, reason: 'no_project_host' }`
   *   (never routes project A onto project B's host).
   * - Falls back to an unscoped host only when `requireExplicitProjectMatch !== true` and no
   *   host in `namespaceId` with `capability` declares a `projectId` restriction.
   */
  firstHostForProject(
    namespaceId: string,
    projectId: string,
    capability: string,
    options?: { requireExplicitProjectMatch?: boolean },
  ): ProjectHostLookupResult {
    const normalizedProjectId = projectId.trim();
    if (!normalizedProjectId) {
      return { ok: false, reason: 'no_project_host' };
    }
    const nsIdx = this.capabilityIndex.get(namespaceId);
    const nsConns = this.connections.get(namespaceId);
    if (!nsIdx || !nsConns) {
      return { ok: false, reason: 'no_project_host' };
    }
    const hosts = nsIdx.get(capability);
    if (!hosts) {
      return { ok: false, reason: 'no_project_host' };
    }

    const nsMeta = this.hostMetadata.get(namespaceId);
    let hasProjectScopedHost = false;
    const unscopedHosts: string[] = [];

    for (const hostId of hosts) {
      if (!nsConns.has(hostId) || this.isDraining(hostId, namespaceId)) {
        continue;
      }
      const meta = nsMeta?.get(hostId);
      if (meta && meta.projectIds.size > 0) {
        hasProjectScopedHost = true;
        if (meta.projectIds.has(normalizedProjectId)) {
          return { ok: true, hostId };
        }
      } else {
        unscopedHosts.push(hostId);
      }
    }

    if (options?.requireExplicitProjectMatch === true) {
      return { ok: false, reason: 'no_project_host' };
    }
    if (hasProjectScopedHost || unscopedHosts.length !== 1) {
      return { ok: false, reason: 'no_project_host' };
    }
    return { ok: true, hostId: unscopedHosts[0]! };
  }
}

/** Singleton dispatcher shared across all WS connections */
export const globalDispatcher = new HostCallDispatcher();
