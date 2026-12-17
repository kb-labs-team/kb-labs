/**
 * @module cli-core/gateway/types
 *
 * Gateway client types for CLI thin client.
 */

import type { ExecutionEvent } from '@kb-labs/core-contracts';

/**
 * Credentials for Gateway connection.
 * Stored in ~/.kb/credentials.json.
 */
export interface GatewayCredentials {
  /** Gateway server URL */
  gatewayUrl: string;
  /** Access token (short-lived, 15 min) */
  accessToken: string;
  /** Refresh token (long-lived, 30 days) */
  refreshToken: string;
  /** Unix timestamp (ms) when accessToken expires */
  expiresAt: number;
  /** Author handle for marketplace publish (from /auth/me after login) */
  handle?: string;
  /** Namespace ID (from /auth/me after login) */
  namespaceId?: string;
}

/**
 * Human-user session credentials (email/password login), stored separately
 * from `GatewayCredentials` in ~/.kb/session.json. Machine and human are
 * different identities on the gateway (see services/gateway/auth/src/jwt.ts
 * `type: 'user'` vs. `type: 'machine'`) — callers must not conflate the two
 * shapes or the store they live in.
 */
export interface SessionCredentials {
  /** Gateway server URL */
  gatewayUrl: string;
  /** User access token (short-lived, 15 min) */
  accessToken: string;
  /** User refresh token (long-lived, 30 days) */
  refreshToken: string;
  /** Unix timestamp (ms) when accessToken expires */
  expiresAt: number;
  /** Email of the logged-in user (from /auth/login/cli) */
  email?: string;
  /** Tenant ID (from /auth/login/cli or /auth/me) */
  tenantId?: string;
}

/**
 * Gateway client configuration.
 */
export interface GatewayClientConfig {
  /** Gateway URL selected by the CLI active-root resolver. */
  gatewayUrl: string;
  /** Identity kinds accepted by this transport request. */
  credentialKind: 'either' | 'session' | 'machine';
  /** Timeout for HTTP requests in ms. @default 30000 */
  requestTimeoutMs?: number;
  /** Auto-refresh tokens on 401. @default true */
  autoRefresh?: boolean;
}

/**
 * Request to execute a handler via Gateway.
 * CLI maps its argv/flags into this format.
 */
export interface GatewayProjectCommandRequest {
  /** Client-generated correlation key so cancellation works before the first response event. */
  requestId: string;
  /** Enabled plugin selected from the host's project catalog. */
  pluginId: string;
  /** Canonical command path selected from the host's project catalog. */
  commandPath: string;
  /** Absolute CLI working directory, independently verified against the selected project by the Host. */
  cwd?: string;
  /** Bounded positional arguments and declared flags. */
  input: { argv: string[]; flags: Record<string, unknown> };
  timeoutMs?: number;
}

export interface GatewayExecuteRequest {
  /** Plugin ID (from plugin manifest) */
  pluginId: string;
  /** Handler file reference */
  handlerRef: string;
  /** Export name from handler file */
  exportName?: string;
  /** Input data (argv, flags) */
  input: unknown;
  /** Timeout in ms */
  timeoutMs?: number;
}

/**
 * Gateway client interface.
 * Sends requests to Gateway and receives streaming execution events.
 */
export interface IGatewayClient {
  /**
   * Execute handler via Gateway.
   * Returns AsyncIterable of execution events.
   */
  execute(request: GatewayExecuteRequest): AsyncIterable<ExecutionEvent>;

  /** Execute a catalog-resolved CLI command through a registered project runtime, when supported. */
  executeProject?(projectId: string, request: GatewayProjectCommandRequest): AsyncIterable<ExecutionEvent>;

  /**
   * Cancel an execution.
   */
  cancel(executionId: string, reason?: string): Promise<void>;

  /**
   * Subscribe to events of an existing execution.
   */
  subscribe(executionId: string): AsyncIterable<ExecutionEvent>;

  /**
   * Check that Gateway is available.
   */
  ping(): Promise<boolean>;

  /**
   * Close connections.
   */
  close(): Promise<void>;
}

/**
 * Credentials manager interface.
 * Manages Gateway credentials stored in ~/.kb/credentials.json.
 */
export interface ICredentialsManager {
  /** Load credentials from disk */
  load(): Promise<GatewayCredentials | null>;
  /** Save credentials to disk (chmod 600) */
  save(credentials: GatewayCredentials): Promise<void>;
  /** Clear credentials (logout) */
  clear(): Promise<void>;
}

/**
 * Session manager interface.
 * Manages human-user session credentials stored in ~/.kb/session.json.
 */
export interface ISessionManager {
  /** Load the only session or the session for the requested Gateway origin. */
  load(gatewayUrl?: string): Promise<SessionCredentials | null>;
  /** List every saved human session. */
  list(): Promise<SessionCredentials[]>;
  /** Save session to disk (chmod 600) */
  save(session: SessionCredentials): Promise<void>;
  /** Clear all sessions or only the one for the requested Gateway origin. */
  clear(gatewayUrl?: string): Promise<void>;
}
