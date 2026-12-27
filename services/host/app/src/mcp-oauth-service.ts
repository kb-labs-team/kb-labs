/**
 * @module @kb-labs/host-app/mcp-oauth-service
 *
 * Host-owned MCP OAuth 2.1 authorization service (2026 spec, ADR-0069 / S-437).
 *
 * Security invariants:
 *   - Every outbound discovery, registration, token, refresh, and revocation
 *     request enforces `resolveAndValidateMcpUrl` + DNS pinning + no redirects
 *     + bounded response size (`MAX_OAUTH_RESPONSE_BYTES`) + absolute deadline.
 *   - Validates RFC 9728 `resource` and RFC 8414/OIDC exact `issuer` identity
 *     before trusting discovered endpoints or sending confidential client secrets.
 *   - Validates `authorization_endpoint` via SSRF/HTTPS/domain policy before
 *     returning navigation URLs to Studio.
 *   - Mandatory explicit PKCE `S256` advertisement and canonical `resource`
 *     parameter in both authorization and token requests.
 *   - Single-use expiring `state` bound to `kb_mcp_oauth_tx` cookie hash,
 *     actorId, identity, configFingerprint, issuer, and resource.
 *   - Revalidates initiating actor/permission/policy/configFingerprint via
 *     `verifyBeforeCommit` hook BEFORE writing any token to the Vault.
 *   - Refresh checks BOTH `generation` and `revision` (prevents ABA overwrite).
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";
import https from "node:https";
import {
  resolveAndValidateMcpUrl,
  type McpScope,
  type McpServerConfig,
  type ValidatedMcpUrl,
} from "@kb-labs/core-config";
import type {
  McpOAuthGrantIdentity,
  McpOAuthGrantKind,
  McpOAuthGrantStatus,
  McpTokenVault,
} from "./mcp-token-vault.js";

const STATE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_MAX_PENDING_STATES_PER_ACTOR = 8;
const DEFAULT_MAX_PENDING_STATES_PER_TENANT = 256;
const DEFAULT_MAX_PENDING_STATES_TOTAL = 4096;
const HTTP_TIMEOUT_MS = 10_000;
const MAX_OAUTH_RESPONSE_BYTES = 256 * 1024;
const REFRESH_SKEW_MS = 60_000;

export const ALLOWED_OAUTH_RETURN_PATHS = new Set([
  "/admin/platform/mcp",
  "/account/connections",
  "/marketplace",
]);

interface ProtectedResourceMetadata {
  resource?: string;
  authorization_servers?: string[];
  scopes_supported?: string[];
}

interface AuthorizationServerMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
  revocation_endpoint?: string;
  client_id_metadata_document_supported?: boolean;
  code_challenge_methods_supported?: string[];
  authorization_response_iss_parameter_supported?: boolean;
}

interface PreRegisteredClientEntry {
  clientId: string;
  clientSecret?: string;
  issuer?: string;
  tokenEndpoint?: string;
  revocationEndpoint?: string;
}

export interface PendingOAuthState {
  readonly state: string;
  readonly sessionBinding: string;
  readonly actorId: string;
  readonly initiatingSessionFamilyId?: string;
  readonly initiatingScope: McpScope;
  readonly initiatingProjectId?: string;
  readonly identity: McpOAuthGrantIdentity;
  readonly configFingerprint: string;
  readonly issuer: string;
  readonly issParamRequired: boolean;
  readonly resource: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly revocationEndpoint?: string;
  readonly clientId: string;
  readonly clientSecret?: string;
  readonly codeVerifier: string;
  readonly redirectUri: string;
  readonly returnPath: string;
  readonly scopes: string[];
  readonly expiresAt: number;
}

export class McpOAuthError extends Error {
  readonly code:
    | "KB_MCP_OAUTH_REQUIRED"
    | "KB_MCP_OAUTH_DISCOVERY_FAILED"
    | "KB_MCP_OAUTH_STATE_INVALID"
    | "KB_MCP_OAUTH_ISSUER_MISMATCH"
    | "KB_MCP_OAUTH_CONFIG_CHANGED"
    | "KB_MCP_OAUTH_EXCHANGE_FAILED"
    | "KB_MCP_OAUTH_CLIENT_FAILED"
    | "KB_MCP_OAUTH_UNAUTHORIZED"
    | "KB_MCP_OAUTH_RATE_LIMITED";

  constructor(code: McpOAuthError["code"], message: string) {
    super(message);
    this.name = "McpOAuthError";
    this.code = code;
  }
}

export interface McpOAuthServiceOptions {
  readonly vault: McpTokenVault;
  readonly securedMode: boolean;
  readonly env?: NodeJS.ProcessEnv;
  /** Canonical public origin used for callback URI & Client ID Metadata Document. */
  readonly getGatewayOrigin: () => string | undefined;
  readonly getAllowedDomains?: () => Promise<readonly string[]>;
  readonly maxPendingStatesPerActor?: number;
  readonly maxPendingStatesPerTenant?: number;
  readonly maxPendingStatesTotal?: number;
  readonly stateTtlMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sha256Base64Url(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("base64url");
}

/**
 * Canonical HTTP(S) resource identity preserving exact pathname (including
 * trailing slashes) and search parameters, stripping only URL fragments.
 */
export function canonicalizeResourceUrl(raw: string): string {
  const parsed = new URL(raw.trim());
  return `${parsed.origin}${parsed.pathname}${parsed.search}`;
}

function validateConfidentialBinding(
  entry: PreRegisteredClientEntry,
  meta: {
    issuer: string;
    tokenEndpoint: string;
    revocationEndpoint?: string;
  },
): void {
  if (entry.issuer !== undefined && entry.issuer !== meta.issuer) {
    throw new McpOAuthError(
      "KB_MCP_OAUTH_ISSUER_MISMATCH",
      "Pre-registered OAuth client issuer does not match discovered issuer.",
    );
  }
  if (entry.tokenEndpoint !== undefined && entry.tokenEndpoint !== meta.tokenEndpoint) {
    throw new McpOAuthError(
      "KB_MCP_OAUTH_ISSUER_MISMATCH",
      "Pre-registered OAuth client token endpoint does not match discovered endpoint.",
    );
  }
  if (
    entry.revocationEndpoint !== undefined
    && meta.revocationEndpoint !== entry.revocationEndpoint
  ) {
    throw new McpOAuthError(
      "KB_MCP_OAUTH_ISSUER_MISMATCH",
      "Pre-registered OAuth client revocation endpoint does not match discovered endpoint.",
    );
  }
  if (entry.clientSecret) {
    const issuerOrigin = new URL(meta.issuer).origin;
    if (!entry.tokenEndpoint && new URL(meta.tokenEndpoint).origin !== issuerOrigin) {
      throw new McpOAuthError(
        "KB_MCP_OAUTH_ISSUER_MISMATCH",
        "Confidential OAuth token endpoint must share origin with issuer unless explicitly pinned.",
      );
    }
    if (
      meta.revocationEndpoint
      && !entry.revocationEndpoint
      && new URL(meta.revocationEndpoint).origin !== issuerOrigin
    ) {
      throw new McpOAuthError(
        "KB_MCP_OAUTH_ISSUER_MISMATCH",
        "Confidential OAuth revocation endpoint must share origin with issuer unless explicitly pinned.",
      );
    }
  }
}

function constantTimeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

export function sanitizeOAuthReturnPath(raw: string | undefined): string {
  if (!raw) {
    return "/admin/platform/mcp";
  }
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.includes("\\")) {
    return "/admin/platform/mcp";
  }
  try {
    const parsed = new URL(trimmed, "http://studio.local");
    if (ALLOWED_OAUTH_RETURN_PATHS.has(parsed.pathname)) {
      return parsed.pathname;
    }
  } catch {
    return "/admin/platform/mcp";
  }
  return "/admin/platform/mcp";
}

/**
 * Deterministic fingerprint binding OAuth grants to the exact server destination
 * and auth configuration (Astra P0-2). Changing URL/transport/auth invalidates
 * reuse of previously issued tokens.
 */
export function computeMcpServerFingerprint(config: McpServerConfig): string {
  let canonicalUrl = "";
  if (config.url) {
    try {
      canonicalUrl = canonicalizeResourceUrl(config.url);
    } catch {
      canonicalUrl = config.url.trim();
    }
  }
  let canonicalResource = "";
  if (config.auth?.resource) {
    try {
      canonicalResource = canonicalizeResourceUrl(config.auth.resource);
    } catch {
      canonicalResource = config.auth.resource.trim();
    }
  }
  return createHash("sha256")
    .update(
      JSON.stringify({
        id: config.id,
        transport: config.transport,
        url: canonicalUrl,
        auth: config.auth
          ? {
              type: config.auth.type,
              credentialMode: config.auth.credentialMode ?? "per-user",
              authorizationServer: config.auth.authorizationServer
                ? config.auth.authorizationServer.trim()
                : "",
              clientId: config.auth.clientId ?? "",
              clientMetadataUrl: config.auth.clientMetadataUrl ?? "",
              resource: canonicalResource,
              scopes: [...(config.auth.scopes ?? [])].sort(),
            }
          : null,
      }),
    )
    .digest("hex");
}

function makePinnedLookup(
  pinned: ValidatedMcpUrl["pinnedAddresses"],
): http.RequestOptions["lookup"] | undefined {
  if (pinned.length === 0) {
    return undefined;
  }
  const first = pinned[0]!;
  return ((_hostname: string, options: unknown, callback: (...args: unknown[]) => void) => {
    const wantsAll =
      typeof options === "object"
      && options !== null
      && "all" in options
      && Boolean((options as { all?: boolean }).all);
    if (wantsAll) {
      callback(null, pinned.map((entry) => ({ address: entry.address, family: entry.family })));
      return;
    }
    callback(null, first.address, first.family);
  }) as unknown as http.RequestOptions["lookup"];
}

async function pinnedHttpRequest(
  rawUrl: string,
  init: {
    method: "GET" | "POST";
    headers?: Record<string, string>;
    body?: string;
    securedMode: boolean;
    allowedDomains?: readonly string[];
  },
): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }> {
  const validated = await resolveAndValidateMcpUrl(rawUrl, {
    securedMode: init.securedMode,
    allowedDomains: init.allowedDomains,
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("OAuth HTTP request timed out.")), HTTP_TIMEOUT_MS);
  try {
    return await new Promise((resolve, reject) => {
      const isHttps = validated.url.protocol === "https:";
      const transport = isHttps ? https : http;
      const req = transport.request(
        validated.url,
        {
          method: init.method,
          headers: {
            ...init.headers,
            ...(init.body !== undefined ? { "Content-Length": String(Buffer.byteLength(init.body)) } : {}),
          },
          lookup: makePinnedLookup(validated.pinnedAddresses),
          ...(isHttps ? { servername: validated.url.hostname } : {}),
          signal: controller.signal,
        },
        (res) => {
          const status = res.statusCode ?? 0;
          if (status >= 300 && status < 400) {
            res.destroy();
            req.destroy();
            reject(new McpOAuthError("KB_MCP_OAUTH_DISCOVERY_FAILED", `OAuth HTTP redirect (${status}) rejected.`));
            return;
          }
          const chunks: Buffer[] = [];
          let totalBytes = 0;
          let failed = false;
          let ended = false;
          res.on("data", (chunk: Buffer) => {
            if (failed) {
              return;
            }
            totalBytes += chunk.length;
            if (totalBytes > MAX_OAUTH_RESPONSE_BYTES) {
              failed = true;
              res.destroy();
              req.destroy();
              reject(new McpOAuthError("KB_MCP_OAUTH_DISCOVERY_FAILED", "OAuth HTTP response exceeded maximum allowed size."));
              return;
            }
            chunks.push(chunk);
          });
          res.once("error", (err) => {
            if (!failed) {
              failed = true;
              reject(err);
            }
          });
          res.once("close", () => {
            if (!ended && !failed) {
              failed = true;
              reject(new McpOAuthError("KB_MCP_OAUTH_DISCOVERY_FAILED", "OAuth HTTP response closed prematurely."));
            }
          });
          res.once("end", () => {
            ended = true;
            if (!failed) {
              resolve({
                status,
                headers: res.headers,
                text: Buffer.concat(chunks).toString("utf8"),
              });
            }
          });
        },
      );
      req.once("error", reject);
      if (init.body !== undefined) {
        req.write(init.body);
      }
      req.end();
    });
  } finally {
    clearTimeout(timer);
  }
}

function parsePreRegisteredClients(env: NodeJS.ProcessEnv): Map<string, PreRegisteredClientEntry> {
  const map = new Map<string, PreRegisteredClientEntry>();
  const raw = env.KB_MCP_OAUTH_CLIENTS_JSON?.trim();
  if (!raw) {
    return map;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isRecord(parsed)) {
      return map;
    }
    for (const [key, val] of Object.entries(parsed)) {
      if (isRecord(val) && typeof val.clientId === "string" && val.clientId.trim()) {
        map.set(key.trim(), {
          clientId: val.clientId.trim(),
          ...(typeof val.clientSecret === "string" && val.clientSecret ? { clientSecret: val.clientSecret } : {}),
          ...(typeof val.issuer === "string" && val.issuer.trim() ? { issuer: val.issuer.trim() } : {}),
          ...(typeof val.tokenEndpoint === "string" && val.tokenEndpoint.trim()
            ? { tokenEndpoint: val.tokenEndpoint.trim() }
            : {}),
          ...(typeof val.revocationEndpoint === "string" && val.revocationEndpoint.trim()
            ? { revocationEndpoint: val.revocationEndpoint.trim() }
            : {}),
        });
      }
    }
  } catch {
    return map;
  }
  return map;
}

function parseResourceMetadataHint(wwwAuthenticate: string | undefined): string | undefined {
  if (!wwwAuthenticate) {
    return undefined;
  }
  const match = /resource_metadata="([^"]+)"/i.exec(wwwAuthenticate);
  return match?.[1];
}

function isPublicHttpsOrigin(rawOrigin: string): boolean {
  try {
    const parsed = new URL(rawOrigin);
    if (parsed.protocol !== "https:") {
      return false;
    }
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (
      host === "localhost"
      || host.endsWith(".localhost")
      || host === "::1"
      || host.startsWith("127.")
      || host.startsWith("10.")
      || host.startsWith("192.168.")
      || /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function isLoopbackHttpOrigin(rawOrigin: string): boolean {
  try {
    const parsed = new URL(rawOrigin);
    if (parsed.protocol !== "http:" || parsed.pathname !== "/" || parsed.search || parsed.hash) {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1";
  } catch {
    return false;
  }
}

export class McpOAuthService {
  private readonly states = new Map<string, PendingOAuthState>();
  private readonly env: NodeJS.ProcessEnv;

  constructor(private readonly options: McpOAuthServiceOptions) {
    this.env = options.env ?? process.env;
  }

  private pruneExpiredStates(): void {
    const now = Date.now();
    for (const [key, entry] of this.states.entries()) {
      if (entry.expiresAt <= now) {
        this.states.delete(key);
      }
    }
  }

  private assertPendingStateCapacity(actorId: string, tenantId: string): void {
    this.pruneExpiredStates();
    const maxTotal = this.options.maxPendingStatesTotal ?? DEFAULT_MAX_PENDING_STATES_TOTAL;
    const maxPerTenant = this.options.maxPendingStatesPerTenant ?? DEFAULT_MAX_PENDING_STATES_PER_TENANT;
    const maxPerActor = this.options.maxPendingStatesPerActor ?? DEFAULT_MAX_PENDING_STATES_PER_ACTOR;

    if (this.states.size >= maxTotal) {
      throw new McpOAuthError(
        "KB_MCP_OAUTH_RATE_LIMITED",
        "Too many pending OAuth authorization requests. Please wait and try again.",
      );
    }

    let actorCount = 0;
    let tenantCount = 0;
    for (const entry of this.states.values()) {
      if (entry.identity.tenantId === tenantId) {
        tenantCount += 1;
        if (entry.actorId === actorId) {
          actorCount += 1;
        }
      }
    }
    if (actorCount >= maxPerActor) {
      throw new McpOAuthError(
        "KB_MCP_OAUTH_RATE_LIMITED",
        "Too many pending OAuth authorization requests for this user. Please wait and try again.",
      );
    }
    if (tenantCount >= maxPerTenant) {
      throw new McpOAuthError(
        "KB_MCP_OAUTH_RATE_LIMITED",
        "Too many pending OAuth authorization requests for this tenant. Please wait and try again.",
      );
    }
  }

  private requirePublicOrigin(): string {
    const raw = this.options.getGatewayOrigin()?.trim().replace(/\/+$/, "");
    if (!raw) {
      throw new McpOAuthError("KB_MCP_OAUTH_CLIENT_FAILED", "Public OAuth origin is not configured.");
    }
    const parsed = new URL(raw);
    if (this.options.securedMode && parsed.protocol !== "https:") {
      throw new McpOAuthError(
        "KB_MCP_OAUTH_CLIENT_FAILED",
        "Public OAuth origin must use HTTPS in secured mode.",
      );
    }
    return parsed.origin;
  }

  getCallbackUri(): string {
    return `${this.requirePublicOrigin()}/api/v1/platform/mcp/oauth/callback`;
  }

  getClientMetadataUrl(): string {
    return `${this.requirePublicOrigin()}/api/v1/platform/mcp/oauth/client-metadata.json`;
  }

  buildClientMetadataDocument(): Record<string, unknown> {
    const clientId = this.getClientMetadataUrl();
    return {
      client_id: clientId,
      client_name: "KB Labs Platform",
      redirect_uris: [this.getCallbackUri()],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }

  private async fetchJson(url: string): Promise<Record<string, unknown> | null> {
    const allowedDomains = await this.options.getAllowedDomains?.();
    const res = await pinnedHttpRequest(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      securedMode: this.options.securedMode,
      allowedDomains: allowedDomains && allowedDomains.length > 0 ? allowedDomains : undefined,
    });
    if (res.status < 200 || res.status >= 300) {
      return null;
    }
    const parsed = JSON.parse(res.text) as unknown;
    return isRecord(parsed) ? parsed : null;
  }

  private async discoverMetadata(server: McpServerConfig): Promise<{
    issuer: string;
    issParamRequired: boolean;
    resource: string;
    authorizationEndpoint: string;
    tokenEndpoint: string;
    revocationEndpoint?: string;
    clientIdMetadataSupported: boolean;
    registrationEndpoint?: string;
    suggestedScopes: string[];
  }> {
    if (!server.url) {
      throw new McpOAuthError("KB_MCP_OAUTH_DISCOVERY_FAILED", "OAuth requires a remote MCP server URL.");
    }
    const allowedDomains = await this.options.getAllowedDomains?.();
    const domainOpt = allowedDomains && allowedDomains.length > 0 ? allowedDomains : undefined;
    const serverUrl = new URL(server.url);
    const serverCanonical = canonicalizeResourceUrl(serverUrl.href);
    const canonicalResource = canonicalizeResourceUrl(
      server.auth?.resource ?? serverCanonical,
    );
    if (server.auth?.resource && canonicalResource !== serverCanonical) {
      throw new McpOAuthError(
        "KB_MCP_OAUTH_ISSUER_MISMATCH",
        "Configured OAuth resource must match the canonical MCP server URL.",
      );
    }
    let authServerBase = server.auth?.authorizationServer
      ? server.auth.authorizationServer.trim()
      : undefined;
    let suggestedScopes = server.auth?.scopes ?? [];

    // 1) RFC 9728 protected-resource metadata discovery (if authorizationServer not pinned)
    if (!authServerBase) {
      const candidates = [
        `${serverUrl.origin}/.well-known/oauth-protected-resource${serverUrl.pathname === "/" ? "" : serverUrl.pathname.replace(/\/+$/, "")}`,
        `${serverUrl.origin}/.well-known/oauth-protected-resource`,
      ];
      try {
        const probe = await pinnedHttpRequest(server.url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-03-26",
              capabilities: {},
              clientInfo: { name: "kb-labs-platform", version: "1.0.0" },
            },
          }),
          securedMode: this.options.securedMode,
          allowedDomains: domainOpt,
        });
        const wwwAuth = Array.isArray(probe.headers["www-authenticate"])
          ? probe.headers["www-authenticate"][0]
          : probe.headers["www-authenticate"];
        const hinted = parseResourceMetadataHint(wwwAuth);
        if (hinted) {
          candidates.unshift(hinted);
        }
      } catch {
        // Proceed with well-known fallbacks.
      }

      for (const candidate of candidates) {
        try {
          const doc = (await this.fetchJson(candidate)) as ProtectedResourceMetadata | null;
          if (!doc) {
            continue;
          }
          // RFC 9728 §3.3: require explicit non-empty resource matching canonical resource.
          if (typeof doc.resource !== "string" || !doc.resource.trim()) {
            continue;
          }
          if (canonicalizeResourceUrl(doc.resource) !== canonicalResource) {
            continue;
          }
          if (Array.isArray(doc.authorization_servers) && typeof doc.authorization_servers[0] === "string") {
            const candidateAs = doc.authorization_servers[0].trim();
            if (!candidateAs) {
              continue;
            }
            await resolveAndValidateMcpUrl(candidateAs, {
              securedMode: this.options.securedMode,
              allowedDomains: domainOpt,
            });
            authServerBase = candidateAs;
            if (suggestedScopes.length === 0 && Array.isArray(doc.scopes_supported)) {
              suggestedScopes = doc.scopes_supported.filter((s): s is string => typeof s === "string");
            }
            break;
          }
        } catch {
          // Try next well-known URL.
        }
      }
    }

    // Fail closed when protected-resource metadata discovery was required and did not validate.
    if (!authServerBase) {
      throw new McpOAuthError(
        "KB_MCP_OAUTH_DISCOVERY_FAILED",
        `Could not validate OAuth protected-resource metadata for MCP server "${server.id}".`,
      );
    }
    const expectedIssuer = authServerBase;
    const parsedIssuer = new URL(expectedIssuer);
    const asCandidates =
      parsedIssuer.pathname === "/"
        ? [
            `${parsedIssuer.origin}/.well-known/oauth-authorization-server`,
            `${parsedIssuer.origin}/.well-known/openid-configuration`,
          ]
        : (() => {
            const cleanPath = parsedIssuer.pathname.replace(/\/+$/, "");
            return [
              `${parsedIssuer.origin}/.well-known/oauth-authorization-server${cleanPath}`,
              `${parsedIssuer.origin}/.well-known/openid-configuration${cleanPath}`,
              `${parsedIssuer.origin}${cleanPath}/.well-known/openid-configuration`,
            ];
          })();

    let asMeta: AuthorizationServerMetadata | null = null;
    for (const candidate of asCandidates) {
      try {
        const doc = await this.fetchJson(candidate);
        if (
          doc
          && typeof doc.issuer === "string"
          && typeof doc.authorization_endpoint === "string"
          && typeof doc.token_endpoint === "string"
        ) {
          // Exact RFC 8414 §3.3 issuer verification (no trailing-slash stripping).
          if (doc.issuer !== expectedIssuer) {
            throw new McpOAuthError(
              "KB_MCP_OAUTH_ISSUER_MISMATCH",
              "Authorization server metadata issuer does not match discovered issuer.",
            );
          }
          asMeta = doc as unknown as AuthorizationServerMetadata;
          break;
        }
      } catch (err) {
        if (err instanceof McpOAuthError && err.code === "KB_MCP_OAUTH_ISSUER_MISMATCH") {
          throw err;
        }
        // Try next discovery URL.
      }
    }

    if (!asMeta) {
      throw new McpOAuthError(
        "KB_MCP_OAUTH_DISCOVERY_FAILED",
        `Could not discover OAuth 2.1 metadata for MCP server "${server.id}".`,
      );
    }

    // Require explicit S256 PKCE advertisement (MCP 2026 Authorization spec / P2).
    if (
      !Array.isArray(asMeta.code_challenge_methods_supported)
      || !asMeta.code_challenge_methods_supported.includes("S256")
    ) {
      throw new McpOAuthError(
        "KB_MCP_OAUTH_DISCOVERY_FAILED",
        "Authorization server does not explicitly advertise PKCE S256 support.",
      );
    }

    // Validate authorization, token, and optional revocation/registration endpoints upfront (Astra P0-3).
    await resolveAndValidateMcpUrl(asMeta.authorization_endpoint, {
      securedMode: this.options.securedMode,
      allowedDomains: domainOpt,
    });
    await resolveAndValidateMcpUrl(asMeta.token_endpoint, {
      securedMode: this.options.securedMode,
      allowedDomains: domainOpt,
    });
    if (asMeta.revocation_endpoint) {
      await resolveAndValidateMcpUrl(asMeta.revocation_endpoint, {
        securedMode: this.options.securedMode,
        allowedDomains: domainOpt,
      });
    }

    return {
      issuer: asMeta.issuer,
      issParamRequired: asMeta.authorization_response_iss_parameter_supported === true,
      resource: canonicalResource,
      authorizationEndpoint: asMeta.authorization_endpoint,
      tokenEndpoint: asMeta.token_endpoint,
      ...(asMeta.revocation_endpoint ? { revocationEndpoint: asMeta.revocation_endpoint } : {}),
      clientIdMetadataSupported: asMeta.client_id_metadata_document_supported === true,
      ...(asMeta.registration_endpoint ? { registrationEndpoint: asMeta.registration_endpoint } : {}),
      suggestedScopes,
    };
  }

  private async resolveClientCredentials(
    server: McpServerConfig,
    meta: {
      issuer: string;
      tokenEndpoint: string;
      revocationEndpoint?: string;
      clientIdMetadataSupported: boolean;
      registrationEndpoint?: string;
    },
    redirectUri: string,
    effectiveOrigin?: string,
  ): Promise<{ clientId: string; clientSecret?: string }> {
    const preRegistered = parsePreRegisteredClients(this.env);
    // Confidential pre-registered clients MUST match a Host-owned trusted issuer
    // and approved token/revocation endpoints — never editable server config alone.
    const byIssuer = preRegistered.get(meta.issuer);
    if (byIssuer) {
      validateConfidentialBinding(byIssuer, meta);
      return {
        clientId: byIssuer.clientId,
        ...(byIssuer.clientSecret ? { clientSecret: byIssuer.clientSecret } : {}),
      };
    }
    const byServerId = preRegistered.get(server.id);
    if (byServerId) {
      if (byServerId.clientSecret) {
        if (typeof byServerId.issuer !== "string" || byServerId.issuer !== meta.issuer) {
          throw new McpOAuthError(
            "KB_MCP_OAUTH_ISSUER_MISMATCH",
            "Confidential pre-registered OAuth client requires a matching Host-owned issuer binding.",
          );
        }
      }
      validateConfidentialBinding(byServerId, meta);
      return {
        clientId: byServerId.clientId,
        ...(byServerId.clientSecret ? { clientSecret: byServerId.clientSecret } : {}),
      };
    }
    if (server.auth?.clientId) {
      return { clientId: server.auth.clientId };
    }
    if (server.auth?.clientMetadataUrl) {
      return { clientId: server.auth.clientMetadataUrl };
    }
    const origin = effectiveOrigin ?? this.requirePublicOrigin();
    // 2026 MCP Authorization spec: prefer Client ID Metadata Document when the
    // gateway is reachable over a public HTTPS origin. On local/loopback HTTP
    // origins, prefer RFC 7591 DCR so real OAuth providers accept registration.
    if (meta.clientIdMetadataSupported && isPublicHttpsOrigin(origin)) {
      return { clientId: this.getClientMetadataUrl() };
    }
    // Fallback to RFC 7591 Dynamic Client Registration (secret stored encrypted in Vault).
    if (meta.registrationEndpoint) {
      const allowedDomains = await this.options.getAllowedDomains?.();
      const body = JSON.stringify({
        client_name: "KB Labs Platform",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      });
      const res = await pinnedHttpRequest(meta.registrationEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body,
        securedMode: this.options.securedMode,
        allowedDomains: allowedDomains && allowedDomains.length > 0 ? allowedDomains : undefined,
      });
      if (res.status < 200 || res.status >= 300) {
        throw new McpOAuthError(
          "KB_MCP_OAUTH_CLIENT_FAILED",
          `Dynamic client registration failed (HTTP ${res.status}).`,
        );
      }
      const parsed = JSON.parse(res.text) as Record<string, unknown>;
      if (typeof parsed.client_id !== "string" || !parsed.client_id) {
        throw new McpOAuthError("KB_MCP_OAUTH_CLIENT_FAILED", "DCR response did not include client_id.");
      }
      return {
        clientId: parsed.client_id,
        ...(typeof parsed.client_secret === "string" && parsed.client_secret
          ? { clientSecret: parsed.client_secret }
          : {}),
      };
    }
    if (meta.clientIdMetadataSupported) {
      return { clientId: this.getClientMetadataUrl() };
    }
    throw new McpOAuthError(
      "KB_MCP_OAUTH_CLIENT_FAILED",
      "No OAuth client_id is configured and the authorization server does not support Client ID Metadata Documents or DCR.",
    );
  }

  async startAuthorization(input: {
    readonly server: McpServerConfig;
    readonly identity: McpOAuthGrantIdentity;
    readonly actorId: string;
    readonly sessionBinding: string;
    readonly initiatingSessionFamilyId?: string;
    readonly initiatingScope?: McpScope;
    readonly initiatingProjectId?: string;
    readonly returnPath?: string;
    /** Optional loopback HTTP origin used in local mode so OAuth cookies match localhost vs 127.0.0.1. */
    readonly callbackOrigin?: string;
  }): Promise<{ authorizationUrl: string; state: string }> {
    this.assertPendingStateCapacity(input.actorId, input.identity.tenantId);
    const meta = await this.discoverMetadata(input.server);
    const defaultOrigin = this.requirePublicOrigin();
    const effectiveOrigin = !this.options.securedMode
      && input.callbackOrigin
      && isLoopbackHttpOrigin(input.callbackOrigin)
      ? new URL(input.callbackOrigin).origin
      : defaultOrigin;
    const redirectUri = `${effectiveOrigin}/api/v1/platform/mcp/oauth/callback`;
    const client = await this.resolveClientCredentials(input.server, meta, redirectUri, effectiveOrigin);

    const state = randomBytes(32).toString("base64url");
    const codeVerifier = randomBytes(32).toString("base64url");
    const codeChallenge = sha256Base64Url(codeVerifier);
    const scopes = input.server.auth?.scopes ?? meta.suggestedScopes;
    const returnPath = sanitizeOAuthReturnPath(input.returnPath);
    const configFingerprint = computeMcpServerFingerprint(input.server);

    this.assertPendingStateCapacity(input.actorId, input.identity.tenantId);
    this.states.set(state, {
      state,
      sessionBinding: input.sessionBinding,
      actorId: input.actorId,
      ...(input.initiatingSessionFamilyId
        ? { initiatingSessionFamilyId: input.initiatingSessionFamilyId }
        : {}),
      initiatingScope: input.initiatingScope ?? input.identity.scope,
      ...(input.initiatingProjectId ?? input.identity.projectId
        ? { initiatingProjectId: input.initiatingProjectId ?? input.identity.projectId }
        : {}),
      identity: input.identity,
      configFingerprint,
      issuer: meta.issuer,
      issParamRequired: meta.issParamRequired,
      resource: meta.resource,
      authorizationEndpoint: meta.authorizationEndpoint,
      tokenEndpoint: meta.tokenEndpoint,
      revocationEndpoint: meta.revocationEndpoint,
      clientId: client.clientId,
      clientSecret: client.clientSecret,
      codeVerifier,
      redirectUri,
      returnPath,
      scopes,
      expiresAt: Date.now() + (this.options.stateTtlMs ?? STATE_TTL_MS),
    });

    const authUrl = new URL(meta.authorizationEndpoint);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", client.clientId);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("state", state);
    authUrl.searchParams.set("code_challenge", codeChallenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("resource", meta.resource);
    if (scopes.length > 0) {
      authUrl.searchParams.set("scope", scopes.join(" "));
    }

    return { authorizationUrl: authUrl.href, state };
  }

  async handleCallback(input: {
    readonly state: string;
    readonly code: string;
    readonly iss?: string;
    readonly sessionBinding: string;
    readonly actorId?: string;
    /** Revalidates actor, server config fingerprint, and policy before token exchange & storage. */
    readonly verifyBeforeCommit?: (pending: PendingOAuthState) => Promise<void>;
  }): Promise<{ returnPath: string; serverId: string; grantKind: McpOAuthGrantKind; scope: McpScope }> {
    this.pruneExpiredStates();
    const pending = this.states.get(input.state);
    // Single-use: always delete immediately before any validation/exchange.
    this.states.delete(input.state);

    if (!pending || pending.expiresAt <= Date.now()) {
      throw new McpOAuthError("KB_MCP_OAUTH_STATE_INVALID", "OAuth state is invalid or expired.");
    }
    if (!constantTimeEqual(pending.sessionBinding, input.sessionBinding)) {
      throw new McpOAuthError("KB_MCP_OAUTH_STATE_INVALID", "OAuth state does not match the initiating session.");
    }
    if (input.actorId && !constantTimeEqual(pending.actorId, input.actorId)) {
      throw new McpOAuthError("KB_MCP_OAUTH_STATE_INVALID", "OAuth state does not match the authenticated user.");
    }
    if (pending.issParamRequired && !input.iss) {
      throw new McpOAuthError("KB_MCP_OAUTH_ISSUER_MISMATCH", "OAuth callback is missing required issuer parameter.");
    }
    if (input.iss && input.iss !== pending.issuer) {
      throw new McpOAuthError("KB_MCP_OAUTH_ISSUER_MISMATCH", "OAuth callback issuer mismatch.");
    }
    if (input.verifyBeforeCommit) {
      await input.verifyBeforeCommit(pending);
    }

    const form = new URLSearchParams({
      grant_type: "authorization_code",
      code: input.code,
      redirect_uri: pending.redirectUri,
      client_id: pending.clientId,
      code_verifier: pending.codeVerifier,
      resource: pending.resource,
    });
    if (pending.clientSecret) {
      form.set("client_secret", pending.clientSecret);
    }

    const allowedDomains = await this.options.getAllowedDomains?.();
    const res = await pinnedHttpRequest(pending.tokenEndpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: form.toString(),
      securedMode: this.options.securedMode,
      allowedDomains: allowedDomains && allowedDomains.length > 0 ? allowedDomains : undefined,
    });
    if (res.status < 200 || res.status >= 300) {
      throw new McpOAuthError("KB_MCP_OAUTH_EXCHANGE_FAILED", `OAuth token exchange failed (HTTP ${res.status}).`);
    }
    const tokenPayload = JSON.parse(res.text) as Record<string, unknown>;
    if (typeof tokenPayload.access_token !== "string" || !tokenPayload.access_token) {
      throw new McpOAuthError("KB_MCP_OAUTH_EXCHANGE_FAILED", "OAuth token response is missing access_token.");
    }
    // Revalidate actor, session, policy, and destination fingerprint immediately BEFORE persisting tokens.
    if (input.verifyBeforeCommit) {
      await input.verifyBeforeCommit(pending);
    }
    const expiresIn = typeof tokenPayload.expires_in === "number" ? tokenPayload.expires_in : undefined;
    await this.options.vault.putGrant({
      identity: pending.identity,
      issuer: pending.issuer,
      resource: pending.resource,
      configFingerprint: pending.configFingerprint,
      secret: {
        accessToken: tokenPayload.access_token,
        ...(typeof tokenPayload.refresh_token === "string" && tokenPayload.refresh_token
          ? { refreshToken: tokenPayload.refresh_token }
          : {}),
        tokenType: typeof tokenPayload.token_type === "string" ? tokenPayload.token_type : "Bearer",
        ...(expiresIn !== undefined ? { expiresAt: Date.now() + expiresIn * 1000 } : {}),
        ...(typeof tokenPayload.scope === "string" ? { scope: tokenPayload.scope } : {}),
        clientId: pending.clientId,
        ...(pending.clientSecret ? { clientSecret: pending.clientSecret } : {}),
        tokenEndpoint: pending.tokenEndpoint,
        ...(pending.revocationEndpoint ? { revocationEndpoint: pending.revocationEndpoint } : {}),
      },
    });

    return {
      returnPath: pending.returnPath,
      serverId: pending.identity.serverId,
      grantKind: pending.identity.grantKind,
      scope: pending.identity.scope,
    };
  }

  /**
   * Host-internal ONLY: returns a valid access token bound to `expectedConfigFingerprint`
   * (refreshing under per-grant lock with generation+revision check).
   */
  async getValidAccessToken(
    identity: McpOAuthGrantIdentity,
    expectedConfigFingerprint?: string,
  ): Promise<string | null> {
    const initial = await this.options.vault.getGrant(identity);
    if (!initial) {
      return null;
    }
    if (expectedConfigFingerprint && initial.configFingerprint !== expectedConfigFingerprint) {
      return null;
    }
    if (!initial.secret.expiresAt || initial.secret.expiresAt - REFRESH_SKEW_MS > Date.now()) {
      return initial.secret.accessToken;
    }
    if (!initial.secret.refreshToken) {
      return null;
    }

    return this.options.vault.withRefreshLock(identity, async () => {
      const current = await this.options.vault.getGrant(identity);
      if (!current) {
        return null;
      }
      if (expectedConfigFingerprint && current.configFingerprint !== expectedConfigFingerprint) {
        return null;
      }
      if (!current.secret.expiresAt || current.secret.expiresAt - REFRESH_SKEW_MS > Date.now()) {
        return current.secret.accessToken;
      }
      if (!current.secret.refreshToken) {
        return null;
      }

      const form = new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: current.secret.refreshToken,
        client_id: current.secret.clientId,
        resource: current.resource,
      });
      if (current.secret.clientSecret) {
        form.set("client_secret", current.secret.clientSecret);
      }

      const allowedDomains = await this.options.getAllowedDomains?.();
      const res = await pinnedHttpRequest(current.secret.tokenEndpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: form.toString(),
        securedMode: this.options.securedMode,
        allowedDomains: allowedDomains && allowedDomains.length > 0 ? allowedDomains : undefined,
      });
      if (res.status < 200 || res.status >= 300) {
        return null;
      }
      const payload = JSON.parse(res.text) as Record<string, unknown>;
      if (typeof payload.access_token !== "string" || !payload.access_token) {
        return null;
      }
      const expiresIn = typeof payload.expires_in === "number" ? payload.expires_in : undefined;
      const nextAccess = payload.access_token;
      const committed = await this.options.vault.putGrant({
        identity,
        issuer: current.issuer,
        resource: current.resource,
        configFingerprint: current.configFingerprint,
        expectedGeneration: current.generation,
        expectedRevision: current.revision,
        secret: {
          accessToken: nextAccess,
          refreshToken:
            typeof payload.refresh_token === "string" && payload.refresh_token
              ? payload.refresh_token
              : current.secret.refreshToken,
          tokenType: typeof payload.token_type === "string" ? payload.token_type : (current.secret.tokenType ?? "Bearer"),
          ...(expiresIn !== undefined ? { expiresAt: Date.now() + expiresIn * 1000 } : {}),
          ...(typeof payload.scope === "string"
            ? { scope: payload.scope }
            : current.secret.scope
              ? { scope: current.secret.scope }
              : {}),
          clientId: current.secret.clientId,
          ...(current.secret.clientSecret ? { clientSecret: current.secret.clientSecret } : {}),
          tokenEndpoint: current.secret.tokenEndpoint,
          ...(current.secret.revocationEndpoint ? { revocationEndpoint: current.secret.revocationEndpoint } : {}),
        },
      });
      return committed ? nextAccess : null;
    });
  }

  async getGrantStatus(
    identity: McpOAuthGrantIdentity,
    expectedConfigFingerprint?: string,
  ): Promise<McpOAuthGrantStatus | null> {
    return this.options.vault.getGrantStatus(identity, expectedConfigFingerprint);
  }

  async disconnectGrant(identity: McpOAuthGrantIdentity): Promise<boolean> {
    // Delete locally FIRST so concurrent refreshes cannot resurrect the grant.
    const { removed, grant } = await this.options.vault.deleteGrant(identity);
    if (!removed) {
      return false;
    }
    const revokeUrl = grant?.secret.revocationEndpoint;
    if (grant && revokeUrl) {
      const form = new URLSearchParams({
        token: grant.secret.refreshToken ?? grant.secret.accessToken,
        client_id: grant.secret.clientId,
      });
      if (grant.secret.clientSecret) {
        form.set("client_secret", grant.secret.clientSecret);
      }
      const allowedDomains = await this.options.getAllowedDomains?.();
      await pinnedHttpRequest(revokeUrl, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: form.toString(),
        securedMode: this.options.securedMode,
        allowedDomains: allowedDomains && allowedDomains.length > 0 ? allowedDomains : undefined,
      }).catch(() => undefined);
    }
    return true;
  }
}
