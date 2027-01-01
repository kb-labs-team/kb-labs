/**
 * @module @kb-labs/core-runtime/ipc
 * Unix Socket server for handling adapter calls from child processes.
 *
 * This server runs in the parent process (CLI bin) and listens for
 * adapter method calls from child processes (sandbox workers) via Unix sockets.
 *
 * Unix sockets provide 100-1000x better performance than process.send()
 * for large messages (>16KB), making them ideal for bulk operations.
 *
 * @example
 * ```typescript
 * import { UnixSocketServer } from '@kb-labs/core-runtime/ipc';
 * import { platform } from '@kb-labs/core-runtime';
 *
 * // In CLI bin after initPlatform()
 * const server = new UnixSocketServer(platform);
 * await server.start();
 *
 * // Server now handles all Unix socket adapter calls
 * ```
 */

import * as net from 'net';
import * as fs from 'fs';
import * as path from 'path';
import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import { isTransientEventTopic, withTransientEventBus } from '@kb-labs/core-platform';
import type { IPlatformAdapters } from '@kb-labs/core-platform';
import type { AdapterCall, AdapterResponse, SerializableError } from '@kb-labs/core-platform/serializable';
import { serialize, deserialize, IPC_PROTOCOL_VERSION, isEventBusSubscribe, isEventBusUnsubscribe } from '@kb-labs/core-platform/serializable';
import { BulkTransferHelper } from '../transport/bulk-transfer';
import { DEFAULT_SOCKET_PATH } from '../socket-path';
import { resolveIPCAdapter, resolveIPCMethod } from './adapter-route.js';
import { createLLMCallOptions } from './llm-delta-options.js';

export interface UnixSocketExecutionSession {
  platform: IPlatformAdapters;
  allowedAdapters: readonly string[];
  /** Transient events are host-local and do not pass through the persistent adapter. */
  allowTransientEvent?: (operation: 'publish' | 'subscribe', topic: string) => boolean;
}

export interface UnixSocketServerConfig {
  /** Path to Unix socket file (default: per-UID 0700 subdir under os.tmpdir()) */
  socketPath?: string;
  /** Optional auth token; when set, every IPC message must include matching context.authToken */
  authToken?: string;
  /** When true and no authToken is provided, generate a cryptographically random token */
  requireAuth?: boolean;
  /** Host-side allowlist of adapter identifiers that may be called or subscribed to. */
  allowedAdapters?: readonly string[];
  /**
   * When true, every IPC call/subscription/cancel must present a per-execution
   * session token registered via registerExecutionSession(), and calls are
   * dispatched against that session's governed platform and allowlist.
   */
  requireExecutionSession?: boolean;
}

const SHARED_TEMP_DIRS = new Set(['/tmp', '/var/tmp', '/private/tmp']);

function ensureSocketDir(socketPath: string): void {
  if (process.platform === 'win32') {
    return;
  }
  const dir = path.dirname(socketPath);
  if (SHARED_TEMP_DIRS.has(dir)) {
    return;
  }
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  fs.chmodSync(dir, 0o700);
}

function tokensMatch(expected: string, received: string | undefined): boolean {
  if (typeof received !== 'string' || received.length === 0) {
    return false;
  }
  const expectedDigest = createHash('sha256').update(expected, 'utf8').digest();
  const receivedDigest = createHash('sha256').update(received, 'utf8').digest();
  return timingSafeEqual(expectedDigest, receivedDigest);
}

/**
 * Unix Socket server for parent process.
 *
 * Responsibilities:
 * - Listen for adapter calls via Unix socket
 * - Validate and route calls to correct adapter
 * - Execute methods with deserialized arguments
 * - Serialize and send responses back
 * - Handle errors gracefully
 */
export class UnixSocketServer {
  private server: net.Server | null = null;
  private clients = new Set<net.Socket>();
  private readonly subscriptions = new Map<net.Socket, Map<string, () => void>>();
  private readonly inFlight = new Map<net.Socket, Map<string, AbortController>>();
  private readonly sessionSubscriptions = new WeakMap<UnixSocketExecutionSession, Set<() => void>>();
  private readonly executionSessions = new Map<string, UnixSocketExecutionSession>();
  private socketPath: string;
  private authToken?: string;
  private readonly allowedAdapters?: readonly string[];
  private readonly requireExecutionSession: boolean;
  private started = false;

  /**
   * Create a Unix Socket server.
   *
   * @param platform - Platform container with real adapters
   * @param config - Server configuration
   */
  constructor(
    private readonly platform: IPlatformAdapters,
    config: UnixSocketServerConfig = {}
  ) {
    this.socketPath = config.socketPath ?? DEFAULT_SOCKET_PATH;
    if (config.authToken) {
      this.authToken = config.authToken;
    } else if (config.requireAuth) {
      this.authToken = randomBytes(32).toString('hex');
    }
    this.allowedAdapters = config.allowedAdapters ? [...config.allowedAdapters] : undefined;
    this.requireExecutionSession = Boolean(config.requireExecutionSession);
  }

  registerExecutionSession(token: string, session: UnixSocketExecutionSession): void {
    this.executionSessions.set(token, session);
  }

  unregisterExecutionSession(token: string): void {
    const session = this.executionSessions.get(token);
    this.executionSessions.delete(token);
    if (session) {
      for (const release of this.sessionSubscriptions.get(session) ?? []) { release(); }
      this.sessionSubscriptions.delete(session);
    }
  }

  /**
   * Get the socket path.
   * Used by parent process to pass to child processes via env var.
   */
  getSocketPath(): string {
    return this.socketPath;
  }

  /**
   * Get the auth token required for IPC messages, if configured or auto-generated.
   */
  getAuthToken(): string | undefined {
    return this.authToken;
  }

  /**
   * Start listening for connections.
   */
  async start(): Promise<void> {
    BulkTransferHelper.registerSignalHandlers();
    ensureSocketDir(this.socketPath);

    // Remove existing socket file if exists
    if (fs.existsSync(this.socketPath)) {
      fs.unlinkSync(this.socketPath);
    }

    return new Promise((resolve, reject) => {
      this.server = net.createServer((socket) => {
        this.handleClient(socket);
      });

      this.server.on('error', (error) => {
        reject(error);
      });

      this.server.listen(this.socketPath, () => {
        // Restrict socket permissions to the owning user
        fs.chmodSync(this.socketPath, 0o600);
        this.started = true;
        this.platform.logger.debug('UnixSocketServer started listening for adapter calls');
        resolve();
      });
    });
  }

  /**
   * Handle new client connection.
   */
  private handleClient(socket: net.Socket): void {
    this.clients.add(socket);

    let buffer = '';

    socket.setEncoding('utf8');
    socket.on('data', (data: string) => {
      buffer += data;

      // Process all complete messages (newline-delimited)
      let newlineIndex: number;
      while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);

        if (line.trim().length === 0) {
          continue;
        }

        try {
          const message: unknown = JSON.parse(line);
          if (isAdapterCancel(message)) {
            if (this.requireExecutionSession ? Boolean(this.resolveExecutionSession(message.context)) : this.isAuthorized(message.context)) {
              this.handleCancel(socket, message);
            }
          } else if (isEventBusSubscribe(message) || isEventBusUnsubscribe(message)) {
            const context = (message as { context?: { authToken?: unknown; permissions?: { adapters?: string[] } } }).context;
            if (this.requireExecutionSession) {
              const session = this.resolveExecutionSession(context);
              if (!session) {
                continue;
              }
              if (isEventBusSubscribe(message) && (!session.allowedAdapters.includes('eventBus')
                || (isTransientEventTopic(message.topic) && session.allowTransientEvent?.('subscribe', message.topic) === false))) {
                continue;
              }
              const subscriptions = this.subscriptions.get(socket) ?? new Map<string, () => void>();
              this.subscriptions.set(socket, subscriptions);
              subscriptions.get(message.subscriptionId)?.();
              subscriptions.delete(message.subscriptionId);
              if (isEventBusSubscribe(message)) {
                const { subscriptionId, topic } = message;
                const unsubscribe = withTransientEventBus(session.platform.eventBus).subscribe(topic, async payload => {
                  if (!socket.destroyed) {
                    socket.write(JSON.stringify({ type: 'eventbus:push', subscriptionId, topic, payload: serialize(payload) }) + '\n', 'utf8');
                  }
                });
                const releases = this.sessionSubscriptions.get(session) ?? new Set<() => void>();
                this.sessionSubscriptions.set(session, releases);
                const release = () => {
                  releases.delete(release);
                  subscriptions.delete(subscriptionId);
                  unsubscribe();
                };
                releases.add(release);
                subscriptions.set(subscriptionId, release);
              }
            } else if (this.isAuthorized(context)) {
              if (isEventBusSubscribe(message) && this.checkAdapterPermission('eventBus', context)) {
                continue;
              }
              const subscriptions = this.subscriptions.get(socket) ?? new Map<string, () => void>();
              this.subscriptions.set(socket, subscriptions);
              subscriptions.get(message.subscriptionId)?.();
              subscriptions.delete(message.subscriptionId);
              if (isEventBusSubscribe(message)) {
                const { subscriptionId, topic } = message;
                const unsubscribe = withTransientEventBus(this.platform.eventBus).subscribe(topic, async payload => {
                  if (!socket.destroyed) {
                    socket.write(JSON.stringify({ type: 'eventbus:push', subscriptionId, topic, payload: serialize(payload) }) + '\n', 'utf8');
                  }
                });
                subscriptions.set(subscriptionId, unsubscribe);
              }
            }
          } else {
            this.handleCall(socket, message as AdapterCall);
          }
        } catch (error) {
          this.platform.logger.warn('UnixSocketServer: failed to parse message', { error });
        }
      }
    });

    socket.on('close', () => {
      for (const controller of this.inFlight.get(socket)?.values() ?? []) { controller.abort(); }
      this.inFlight.delete(socket);
      for (const unsubscribe of this.subscriptions.get(socket)?.values() ?? []) { unsubscribe(); }
      this.subscriptions.delete(socket);
      this.clients.delete(socket);
    });

    socket.on('error', (error) => {
      this.platform.logger.warn('UnixSocketServer: client socket error', { error });
      for (const controller of this.inFlight.get(socket)?.values() ?? []) { controller.abort(); }
      this.inFlight.delete(socket);
      for (const unsubscribe of this.subscriptions.get(socket)?.values() ?? []) { unsubscribe(); }
      this.subscriptions.delete(socket);
      this.clients.delete(socket);
    });
  }

  private isAuthorized(context: { authToken?: unknown } | undefined): boolean {
    if (!this.authToken) {
      return true;
    }
    const received = typeof context?.authToken === 'string' ? context.authToken : undefined;
    return tokensMatch(this.authToken, received);
  }

  private resolveExecutionSession(
    context: { authToken?: unknown } | undefined,
  ): UnixSocketExecutionSession | undefined {
    const received = typeof context?.authToken === 'string' ? context.authToken : undefined;
    if (!received) {
      return undefined;
    }
    for (const [token, session] of this.executionSessions) {
      if (tokensMatch(token, received)) {
        return session;
      }
    }
    return undefined;
  }

  private checkAdapterPermission(
    adapter: string,
    context: { permissions?: { adapters?: readonly string[] } } | undefined,
  ): Error | undefined {
    if (adapter === 'processExecutor') {
      return new Error("Adapter 'processExecutor' is not exposed over IPC");
    }
    if (this.allowedAdapters && !this.allowedAdapters.includes(adapter)) {
      return new Error(
        `Permission denied: adapter '${adapter}' not allowed by host. Allowed: ${this.allowedAdapters.join(', ')}`,
      );
    }
    const callAllowed = context?.permissions?.adapters;
    if (callAllowed && !callAllowed.includes(adapter)) {
      return new Error(
        `Permission denied: adapter '${adapter}' not allowed. Allowed: ${callAllowed.join(', ')}`,
      );
    }
    return undefined;
  }

  /**
   * Handle adapter call from client.
   */
  private async handleCall(socket: net.Socket, call: AdapterCall): Promise<void> {
    const callContext = call.context as { authToken?: unknown; permissions?: { adapters?: readonly string[] } } | undefined;
    let targetPlatform = this.platform;
    let allowTransientEvent: UnixSocketExecutionSession['allowTransientEvent'];
    if (this.requireExecutionSession) {
      const session = this.resolveExecutionSession(callContext);
      if (!session) {
        const response: AdapterResponse = {
          type: 'adapter:response',
          requestId: call.requestId,
          error: toSerializableError(new Error('Unauthorized IPC call: invalid or missing execution session token')),
        };
        socket.write(JSON.stringify(response) + '\n', 'utf8');
        return;
      }
      if (call.adapter === 'processExecutor') {
        const response: AdapterResponse = {
          type: 'adapter:response',
          requestId: call.requestId,
          error: toSerializableError(new Error("Adapter 'processExecutor' is not exposed over IPC")),
        };
        socket.write(JSON.stringify(response) + '\n', 'utf8');
        return;
      }
      if (!session.allowedAdapters.includes(call.adapter)) {
        const response: AdapterResponse = {
          type: 'adapter:response',
          requestId: call.requestId,
          error: toSerializableError(
            new Error(`Permission denied: adapter '${call.adapter}' not allowed by execution session. Allowed: ${session.allowedAdapters.join(', ')}`),
          ),
        };
        socket.write(JSON.stringify(response) + '\n', 'utf8');
        return;
      }
      targetPlatform = session.platform;
      allowTransientEvent = session.allowTransientEvent;
    } else {
      if (!this.isAuthorized(callContext)) {
        const response: AdapterResponse = {
          type: 'adapter:response',
          requestId: call.requestId,
          error: toSerializableError(new Error('Unauthorized IPC call: invalid auth token')),
        };
        socket.write(JSON.stringify(response) + '\n', 'utf8');
        return;
      }

      const permissionError = this.checkAdapterPermission(call.adapter, callContext);
      if (permissionError) {
        const response: AdapterResponse = {
          type: 'adapter:response',
          requestId: call.requestId,
          error: toSerializableError(permissionError),
        };
        socket.write(JSON.stringify(response) + '\n', 'utf8');
        return;
      }
    }

    const controller = new AbortController();
    const socketRequests = this.inFlight.get(socket) ?? new Map<string, AbortController>();
    this.inFlight.set(socket, socketRequests);
    socketRequests.set(call.requestId, controller);

    // Check protocol version compatibility
    if (call.version !== IPC_PROTOCOL_VERSION) {
      this.platform.logger.warn('UnixSocketServer: protocol version mismatch', {
        received: call.version,
        expected: IPC_PROTOCOL_VERSION,
        adapter: call.adapter,
        method: call.method,
        note: 'Child process may be using outdated protocol. Consider rebuilding.',
      });
    }

    // Log context for debugging/tracing (if provided)
    if (call.context) {
      this.platform.logger.debug('UnixSocketServer: adapter call', {
        version: call.version,
        traceId: call.context.traceId,
        pluginId: call.context.pluginId,
        sessionId: call.context.sessionId,
        tenantId: call.context.tenantId,
        adapter: call.adapter,
        method: call.method,
      });
    }

    try {
      // Get the adapter from platform
      const adapter = call.adapter === 'eventBus'
        ? withTransientEventBus(targetPlatform.eventBus)
        : resolveIPCAdapter(targetPlatform, call.adapter);

      // Get the method on the adapter
      if (adapter === null || (typeof adapter !== 'object' && typeof adapter !== 'function')) {
        throw new Error(`Adapter '${call.adapter}' is not callable`);
      }

      const method = resolveIPCMethod(call.adapter, adapter, call.method);

      // Deserialize arguments (handle BulkTransfer)
      const args = await Promise.all(
        call.args.map(async (arg) => {
          const deserialized = deserialize(arg);
          if (BulkTransferHelper.isBulkTransfer(deserialized)) {
            return BulkTransferHelper.deserialize(deserialized, {
              allowedDir: BulkTransferHelper.getDefaultTempDir(),
            });
          }
          return deserialized;
        })
      );

      if (call.adapter === 'eventBus' && call.method === 'publish' && isTransientEventTopic(args[0])
        && allowTransientEvent?.('publish', args[0]) === false) {
        throw new Error('Transient event topic not allowed by execution session');
      }
      if (call.adapter === 'llm' && (call.method === 'complete' || call.method === 'chatWithTools')) {
        args[1] = createLLMCallOptions(args[1], controller.signal, (delta) => {
          if (!socket.destroyed) { socket.write(JSON.stringify(delta) + '\n', 'utf8'); }
        });
      }

      // Execute method on adapter
      const result = await method.apply(adapter, args);

      // Serialize result (handle BulkTransfer)
      let serializedResult;
      if (result !== undefined && result !== null && typeof result === 'object') {
        // For large results, use BulkTransfer
        const resultJson = JSON.stringify(result);
        if (resultJson.length > 1_000_000) {
          const transfer = await BulkTransferHelper.serialize(result, {
            maxInlineSize: 1_000_000,
            tempDir: BulkTransferHelper.getDefaultTempDir(),
          });
          serializedResult = serialize(transfer);
        } else {
          serializedResult = serialize(result);
        }
      } else {
        serializedResult = serialize(result);
      }

      // Send successful response
      const response: AdapterResponse = {
        type: 'adapter:response',
        requestId: call.requestId,
        result: serializedResult,
      };

      const message = JSON.stringify(response) + '\n';
      socket.write(message, 'utf8');
    } catch (error) {
      // Serialize and send error response
      const response: AdapterResponse = {
        type: 'adapter:response',
        requestId: call.requestId,
        error: toSerializableError(error),
      };

      const message = JSON.stringify(response) + '\n';
      socket.write(message, 'utf8');

      // Log error for debugging
      const cause = error instanceof Error ? error.message : String(error);
      this.platform.logger.error(
        `UnixSocketServer: ${call.adapter}.${call.method} failed — ${cause}`,
        error instanceof Error ? error : new Error(String(error)),
        { adapter: call.adapter, method: call.method },
      );
    } finally {
      socketRequests.delete(call.requestId);
      if (socketRequests.size === 0) { this.inFlight.delete(socket); }
    }
  }

  private handleCancel(socket: net.Socket, message: AdapterCancel): void {
    if (this.requireExecutionSession) {
      if (!this.resolveExecutionSession(message.context)) {
        return;
      }
    } else if (!this.isAuthorized(message.context)) {
      return;
    }
    this.inFlight.get(socket)?.get(message.requestId)?.abort();
  }

  /**
   * Stop server and close all connections.
   */
  async close(): Promise<void> {
    if (!this.started) {
      return;
    }

    // Close all client connections
    for (const client of this.clients) {
      for (const controller of this.inFlight.get(client)?.values() ?? []) { controller.abort(); }
      client.destroy();
    }
    this.inFlight.clear();
    this.clients.clear();
    this.executionSessions.clear();

    // Close server
    if (this.server) {
      await new Promise<void>((resolve) => {
        this.server!.close(() => {
          resolve();
        });
      });
      this.server = null;
    }

    // Remove socket file
    if (fs.existsSync(this.socketPath)) {
      fs.unlinkSync(this.socketPath);
    }

    this.started = false;
    this.platform.logger.debug('UnixSocketServer stopped listening for adapter calls');
  }

  /**
   * Check if server is started.
   */
  isStarted(): boolean {
    return this.started;
  }
}

interface AdapterCancel {
  type: 'adapter:cancel';
  requestId: string;
  context?: { authToken?: string };
}

function isAdapterCancel(message: unknown): message is AdapterCancel {
  return typeof message === 'object' && message !== null
    && 'type' in message && message.type === 'adapter:cancel'
    && 'requestId' in message && typeof message.requestId === 'string';
}

function toSerializableError(error: unknown): SerializableError {
  const serialized = serialize(error);
  if (
    serialized &&
    typeof serialized === 'object' &&
    '__type' in serialized &&
    serialized.__type === 'Error'
  ) {
    return serialized as SerializableError;
  }

  const fallback = error instanceof Error ? error : new Error(String(error));
  return {
    __type: 'Error',
    name: fallback.name,
    message: fallback.message,
    stack: fallback.stack,
  };
}

/**
 * Create and start a Unix Socket server.
 *
 * Convenience function that creates the server and starts it immediately.
 *
 * @param platform - Platform container with real adapters
 * @param config - Server configuration
 * @returns Started Unix Socket server instance
 *
 * @example
 * ```typescript
 * import { createUnixSocketServer } from '@kb-labs/core-runtime/ipc';
 * import { platform } from '@kb-labs/core-runtime';
 *
 * const server = await createUnixSocketServer(platform);
 * // Server is now handling Unix socket calls
 * ```
 */
export async function createUnixSocketServer(
  platform: IPlatformAdapters,
  config?: UnixSocketServerConfig
): Promise<UnixSocketServer> {
  const server = new UnixSocketServer(platform, config);
  await server.start();
  return server;
}
