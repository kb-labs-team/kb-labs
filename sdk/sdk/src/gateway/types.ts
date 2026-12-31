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
  /** Platform user ID (from /auth/me or login response) */
  userId?: string;
  /** Email of the logged-in user (from /auth/login/cli or /auth/me) */
  email?: string;
  /** Username of the logged-in user (for directory/SSO accounts without email) */
  username?: string;
  /** Authentication provider ID used to establish the session */
  providerId?: string;
  /** Tenant ID (from /auth/login/cli or /auth/me) */
  tenantId?: string;
}

export interface SsoLoopbackOptions {
  /** Identity provider ID (e.g., 'corp-sso') */
  providerId?: string;
  /** Maximum wait time for browser loopback callback in ms. @default 180000 */
  timeoutMs?: number;
  /** Optional cancellation signal */
  signal?: AbortSignal;
  /** Optional callback notified with the verified authorizeUrl before browser launch */
  onAuthorizeUrl?: (authorizeUrl: string) => void;
  /** Injectable browser launcher (defaults to no-op so headless callers can print authorizeUrl) */
  openBrowser?: (authorizeUrl: string) => void | Promise<void>;
  /** Testing hook to verify RFC 8252 redirect URI validation on negative cases */
  redirectUriOverride?: string;
}

export interface DeviceFlowPrompt {
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string;
  intervalSec: number;
  expiresIn: number;
}

export interface DeviceFlowOptions {
  /** Identity provider ID (e.g., 'corp-sso') */
  providerId?: string;
  /** Callback invoked with userCode and verificationUri before polling begins */
  onPrompt?: (prompt: DeviceFlowPrompt) => void | Promise<void>;
  /** Optional cancellation signal */
  signal?: AbortSignal;
  /** Injectable timer for deterministic polling tests */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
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
  /** Canonical CLI command path when resolved from a command manifest */
  commandPath?: string;
  /** Authoritative project scope ID for project-bound command execution */
  projectId?: string;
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
 * Manages Gateway machine credentials stored in ~/.kb/credentials.json.
 */
export interface ICredentialsManager {
  /** Load the only credential or the credential for the requested Gateway origin. */
  load(gatewayUrl?: string): Promise<GatewayCredentials | null>;
  /** List every saved machine credential. */
  list(): Promise<GatewayCredentials[]>;
  /** Save credentials to disk (chmod 600, atomic, origin-keyed). */
  save(credentials: GatewayCredentials): Promise<void>;
  /** Clear all credentials or only the one for the requested Gateway origin. */
  clear(gatewayUrl?: string): Promise<void>;
}

/**
 * Personal or CI API token stored per normalized origin in ~/.kb/tokens.json.
 */
export interface ApiTokenEntry {
  /** Normalized Gateway/Registry origin (scheme + host + optional port) */
  gatewayUrl: string;
  /** Raw API token secret (never printed by list/status APIs) */
  token: string;
  /** Optional human-readable label */
  name?: string;
  /** Optional author handle associated with this origin */
  handle?: string;
  /** Optional verified scopes returned by the server when the token was issued */
  scopes?: string[];
  /** Unix timestamp (ms) when saved */
  createdAt: number;
  /** Optional Unix timestamp (ms) when the token expires */
  expiresAt?: number;
}

/** Metadata view of a stored API token — never contains the raw token secret. */
export type ApiTokenMetadata = Omit<ApiTokenEntry, 'token'>;

/**
 * API token manager interface.
 * Manages personal/CI API tokens stored per origin in ~/.kb/tokens.json.
 */
export interface ITokensManager {
  /** Load the token for the exact normalized Gateway/Registry origin, or the sole stored token when omitted. */
  load(gatewayUrl?: string): Promise<ApiTokenEntry | null>;
  /** List metadata for all saved tokens (never includes raw token values). */
  list(): Promise<ApiTokenMetadata[]>;
  /** Save or replace the token for its normalized origin (chmod 600, atomic). */
  save(entry: ApiTokenEntry): Promise<void>;
  /** Delete the token for the exact normalized origin. */
  delete(gatewayUrl: string): Promise<boolean>;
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
