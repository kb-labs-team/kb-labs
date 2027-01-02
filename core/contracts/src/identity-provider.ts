/**
 * @module @kb-labs/core-contracts/identity-provider
 *
 * The public extension seam for authentication (ADR-0020 principle #2,
 * evolved in ADR-0063 §1 for composable privileged `IAuthAdapter`s).
 *
 * An authentication adapter / identity provider verifies "who is calling"
 * and returns normalized identity claims. Everything downstream — resolving
 * `user_identities`, linking or provisioning local `User` accounts, issuing
 * tokens, creating session families, and evaluating project RBAC — stays
 * inside the Gateway.
 */

/**
 * Normalized external identity claims verified by an `IAuthAdapter` (ADR-0063 §1.4).
 *
 * `externalId` is mandatory and non-empty so `AccountResolver` can bind
 * `(tenantId, providerNamespaceId, externalId)` immutably even when upstream
 * email addresses change or collide.
 */
export interface VerifiedIdentity {
  /** Mandatory non-empty stable subject identifier from the upstream IdP. */
  readonly externalId: string;
  /** Canonical (lowercased + trimmed) email, when supplied by upstream. */
  readonly email?: string;
  /** True only when upstream authoritatively verified ownership of `email`. */
  readonly emailVerified?: boolean;
  /** Directory or upstream login handle (e.g. LDAP sAMAccountName / uid). */
  readonly username?: string;
  /** True when upstream guarantees `username` cannot be reassigned to another subject. */
  readonly usernameImmutable?: boolean;
  /** Human-readable display name. */
  readonly displayName?: string;
  /** Upstream group identifiers asserted at login time. */
  readonly groups?: readonly string[];
  /**
   * False when upstream omitted or truncated group claims (e.g. OIDC group overage).
   * Defaults to true when `groups` is provided.
   */
  readonly groupsComplete?: boolean;
  /** Non-secret upstream claims surfaced for audit and policy inspection. */
  readonly claims?: Record<string, unknown>;
}

/**
 * Result of a single authentication attempt on `IIdentityProvider`.
 *
 * Retains 100% backward compatibility with ADR-0020 (`email: string` on `ok: true`)
 * while allowing providers to surface `ADR-0063` `VerifiedIdentity` metadata.
 */
export type IdentityResult =
  | {
    ok: true;
    /** Canonical email (lowercased+trimmed by the provider, CD-4). */
    email: string;
    /** Stable opaque id from the upstream IdP, if any. */
    externalId?: string;
    /** Whether upstream verified email ownership (ADR-0063). */
    emailVerified?: boolean;
    /** Optional directory username/handle (ADR-0063). */
    username?: string;
    /** Whether `username` is immutable upstream (ADR-0063). */
    usernameImmutable?: boolean;
    /** Human-readable display name (ADR-0063). */
    displayName?: string;
    /** Upstream group claims (ADR-0063). */
    groups?: readonly string[];
    /** Whether `groups` is authoritative and complete (ADR-0063). */
    groupsComplete?: boolean;
    /** Additional non-secret claims (ADR-0063). */
    claims?: Record<string, unknown>;
    /** Free-form attributes the upstream IdP may surface for ABAC use later. */
    attributes?: Record<string, unknown>;
  }
  | {
    ok: false;
    /**
     * - `invalid` — credentials format ok but didn't match.
     * - `disabled` — caller exists but the upstream marks them disabled.
     * - `unknown` — caller does not exist upstream.
     *
     * Callers must treat all three identically in user-facing responses
     * (CD-8). The distinction is for **internal logging only**.
     */
    reason: 'invalid' | 'disabled' | 'unknown';
  };

/** Coarse internal failure reasons returned by `IAuthAdapter` flows (ADR-0063). */
export type AuthAdapterFailureReason =
  | 'invalid'
  | 'disabled'
  | 'unknown'
  | 'expired'
  | 'replayed'
  | 'untrusted-proxy'
  | 'malformed';

/** Protocol-agnostic result of an `IAuthAdapter` flow verification. */
export type AuthAdapterResult =
  | {
    readonly ok: true;
    readonly identity: VerifiedIdentity;
  }
  | {
    readonly ok: false;
    readonly reason: AuthAdapterFailureReason;
  };

/** Supported field input types for dynamic `credentials` login forms and CLI prompts. */
export type AuthCredentialFieldType = 'text' | 'email' | 'password' | 'otp';

/**
 * Versioned field descriptor for dynamic Studio login forms and CLI stdin/prompt input
 * (ADR-0063 §1.3). All `secret: true` fields must be redacted from logs and errors (`INV-08`).
 */
export interface AuthCredentialFieldSchema {
  readonly name: string;
  readonly label: string;
  readonly type: AuthCredentialFieldType;
  readonly required?: boolean;
  readonly maxLength?: number;
  readonly secret: boolean;
  readonly placeholder?: string;
  readonly autoComplete?: string;
}

/** Public zero-secret provider metadata returned by `GET /auth/providers` (`S-398.1`, `S-507`). */
export interface ProviderPublicDescriptor {
  readonly id: string;
  readonly kind: 'password' | 'credentials' | 'redirect' | 'request';
  readonly label?: string;
  readonly preset?: string;
  readonly operationalState?: 'operational' | 'unavailable' | 'indeterminate';
  readonly flows?: readonly ('credentials' | 'redirect' | 'request')[];
  readonly fields?: readonly AuthCredentialFieldSchema[];
  readonly expectedCallbackMethod?: 'GET' | 'POST';
  readonly supportsCliLoopback?: boolean;
  readonly supportsCliDevice?: boolean;
  readonly upstreamLogoutUrl?: string;
}

/** Request metadata passed to `request` (trusted proxy) or contextual `credentials` flows. */
export interface AuthRequestMeta {
  readonly tenantId?: string;
  /** Normalized peer IP from `request.raw.socket.remoteAddress` (never `X-Forwarded-For`). */
  readonly remoteAddress?: string;
  readonly method?: string;
  readonly url?: string;
  readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>;
  readonly protocol?: 'http' | 'https';
}

/** Normalized `GET` or cross-site form `POST` callback payload for `redirect` flows (OIDC / SAML 2.0). */
export interface AuthCallbackPayload {
  readonly tenantId?: string;
  readonly method: 'GET' | 'POST';
  readonly redirectUri: string;
  readonly state: string;
  readonly query?: Readonly<Record<string, string | readonly string[] | undefined>>;
  readonly form?: Readonly<Record<string, string | readonly string[] | undefined>>;
  readonly session?: Record<string, unknown>;
  readonly pkceVerifier?: string;
}

/**
 * Atomic single-use assertion replay guard backed by `IKVStore` (`CD-9`, ADR-0063 §1.3).
 *
 * Used by SAML 2.0 (`Assertion/@ID`), signed proxy assertions, and JWT `jti` verifiers to reject
 * replayed assertions within their acceptance window.
 */
export interface AssertionReplayGuard {
  /**
   * Record `(namespace, assertionId)` once until `expiresAtMs` (Unix epoch milliseconds).
   * Returns `true` iff `expiresAtMs > now` and the assertion has not been consumed before.
   */
  consumeOnce(
    namespace: string,
    assertionId: string,
    expiresAtMs: number,
  ): Promise<boolean>;
}

/** Per-call context options supporting multi-tenant resolution. */
export interface AuthAuthenticateCallOptions {
  readonly tenantId?: string;
  readonly request?: AuthRequestMeta;
}

/**
 * Common members shared by every legacy `IIdentityProvider` regardless of `kind`.
 *
 * `authenticate` lives here (and therefore on BOTH union members) on
 * purpose: keeping `authenticate(input: unknown)` identical on every member
 * preserves calling `provider.authenticate(unknown)` on the union without
 * narrowing first (ADR-0020, DD-1).
 */
interface IdentityProviderBase {
  /**
   * Stable identifier registered with the provider registry. Surfaces as
   * `providerId` in `POST /auth/login`. Example values: `email-password`,
   * `google`, `okta`.
   */
  readonly id: string;

  /** Return this provider's cached operational state for readiness checks. */
  getOperationalState(options?: { readonly forceRefresh?: boolean }): Promise<IdentityProviderOperationalState>;

  /**
   * Verify a single authentication attempt.
   */
  authenticate(
    input: unknown,
    options?: AuthAuthenticateCallOptions,
  ): Promise<IdentityResult>;
}

export type IdentityProviderOperationalState =
  | { state: 'operational'; checkedAt: number }
  | { state: 'unavailable'; checkedAt: number; failure: 'unreachable' | 'invalid-discovery' }
  | { state: 'indeterminate'; checkedAt: number };

/**
 * A provider that authenticates with credentials presented directly to
 * the gateway (e.g. email + password). Studio renders a credential form.
 */
export interface IPasswordIdentityProvider extends IdentityProviderBase {
  readonly kind: 'password';
}

/**
 * Context the gateway hands a redirect provider when a browser or CLI begins
 * an authorization flow (`GET /auth/oauth/:id/start`).
 */
export interface RedirectStartContext {
  /**
   * Opaque anti-CSRF / correlation token the gateway minted and persisted
   * in its transaction store. The provider embeds it in the upstream
   * authorize URL (`state` query param or SAML `RelayState`) verbatim.
   */
  state: string;
  /**
   * Absolute callback URL the upstream IdP must redirect/POST back to:
   * `https://{host}/api/auth/oauth/{id}/callback`.
   */
  redirectUri: string;
  /** Optional per-request tenant identifier. */
  tenantId?: string;
  /** Initiating flow surface (`browser`, RFC 8252 `cli-loopback`, or RFC 8628 `cli-device`). */
  flowType?: 'browser' | 'cli-loopback' | 'cli-device';
  /** Optional client-supplied PKCE S256 challenge metadata when tracked at transaction start. */
  pkceChallenge?: string;
}

/**
 * What a redirect provider returns when starting an authorization flow.
 */
export interface RedirectStartResult {
  /**
   * Absolute URL on the upstream IdP. The gateway answers the browser
   * with `302 Location: <redirectUrl>`.
   */
  redirectUrl: string;
  /**
   * Per-attempt secrets the provider needs back at the callback to finish
   * verification (OIDC `nonce`, PKCE `code_verifier`, SAML `requestId`, ...).
   * Never logged.
   */
  session?: Record<string, unknown>;
  /** Expected callback HTTP method (`GET` default for OIDC/OAuth2; `POST` for SAML POST-binding). */
  expectedCallbackMethod?: 'GET' | 'POST';
}

/**
 * A provider that delegates authentication to an upstream IdP via a
 * browser redirect (OAuth 2.0 / OIDC / SAML). Studio renders a
 * "Continue with X" button.
 */
export interface IRedirectIdentityProvider extends IdentityProviderBase {
  readonly kind: 'redirect';

  /**
   * Begin an authorization flow.
   */
  startAuthorization(ctx: RedirectStartContext): Promise<RedirectStartResult>;
}

/**
 * The legacy ADR-0020 provider contract (`'password' | 'redirect'`).
 *
 * Preserved verbatim so all existing `IIdentityProvider` implementations and
 * union-narrowing callers continue compiling unchanged.
 */
export type IIdentityProvider =
  | IPasswordIdentityProvider
  | IRedirectIdentityProvider;

/** Input handed to a schema-driven `credentials` auth flow (LDAP, custom directory, OTP, etc.). */
export interface AuthCredentialsInput {
  readonly credentials: Readonly<Record<string, unknown>>;
  readonly tenantId?: string;
  readonly request?: AuthRequestMeta;
}

/** Direct schema-driven `credentials` flow on an `IAuthAdapter` (ADR-0063 §1.3). */
export interface ICredentialsAuthFlow {
  readonly fields: readonly AuthCredentialFieldSchema[];
  authenticate(input: AuthCredentialsInput): Promise<AuthAdapterResult>;
}

/** Browser & CLI `redirect` flow (`GET` OIDC/OAuth2 + cross-site `POST` SAML 2.0) on an `IAuthAdapter`. */
export interface IRedirectAuthFlow {
  readonly expectedCallbackMethod?: 'GET' | 'POST';
  readonly supportsCliLoopback?: boolean;
  readonly supportsCliDevice?: boolean;
  startAuthorization(ctx: RedirectStartContext): Promise<RedirectStartResult>;
  authenticateCallback(payload: AuthCallbackPayload): Promise<AuthAdapterResult>;
}

/** Trusted reverse-proxy / zero-trust header `request` flow on an `IAuthAdapter` (ADR-0063 §1.3). */
export interface IRequestAuthFlow {
  /** Header names claimed by this proxy provider; stripped on untrusted socket edges. */
  readonly identityHeaderNames: readonly string[];
  /** Optional upstream IdP/proxy logout endpoint redirected to after local cookie clear. */
  readonly upstreamLogoutUrl?: string;
  authenticateRequest(request: AuthRequestMeta): Promise<AuthAdapterResult>;
}

/** Standalone `kind: 'credentials'` provider shape. */
export interface ICredentialsIdentityProvider {
  readonly id: string;
  readonly kind: 'credentials';
  readonly label?: string;
  readonly fields: readonly AuthCredentialFieldSchema[];
  getOperationalState(options?: { readonly forceRefresh?: boolean }): Promise<IdentityProviderOperationalState>;
  authenticate(input: AuthCredentialsInput): Promise<AuthAdapterResult>;
}

/** Standalone `kind: 'request'` (trusted proxy header) provider shape. */
export interface IRequestIdentityProvider {
  readonly id: string;
  readonly kind: 'request';
  readonly label?: string;
  readonly identityHeaderNames: readonly string[];
  readonly upstreamLogoutUrl?: string;
  getOperationalState(options?: { readonly forceRefresh?: boolean }): Promise<IdentityProviderOperationalState>;
  authenticateRequest(request: AuthRequestMeta): Promise<AuthAdapterResult>;
}

/** Composable multi-flow `IAuthAdapter` contract (ADR-0063 §1). */
export interface IComposableAuthAdapter {
  readonly id: string;
  readonly label?: string;
  readonly flows: {
    readonly credentials?: ICredentialsAuthFlow;
    readonly redirect?: IRedirectAuthFlow;
    readonly request?: IRequestAuthFlow;
  };
  getOperationalState(options?: { readonly forceRefresh?: boolean }): Promise<IdentityProviderOperationalState>;
  getPublicDescriptor?(options?: { readonly tenantId?: string }): ProviderPublicDescriptor;
}

/**
 * Privileged pluggable authentication adapter contract (ADR-0063 §1).
 *
 * Accepts composable `flows` adapters, standalone `credentials` / `request`
 * providers, and legacy `IIdentityProvider` (`password` / `redirect`) instances.
 */
export type IAuthAdapter =
  | IComposableAuthAdapter
  | ICredentialsIdentityProvider
  | IRequestIdentityProvider
  | IIdentityProvider;

/**
 * Minimal read view of a local user, as a provider needs it.
 */
export interface IdentityUserRecord {
  userId: string;
  tenantId: string;
  /** Canonical (lowercased + trimmed) email. */
  email: string;
  status: 'pending' | 'active' | 'disabled';
}

/**
 * Minimal read view of a stored credential.
 */
export interface IdentityCredentialRecord {
  userId: string;
  providerId: string;
  hash: string;
}

/**
 * Narrow read port over the users collection (DD-2).
 */
export interface IdentityUserPort {
  findByEmailTenant(
    email: string,
    tenantId: string,
  ): Promise<IdentityUserRecord | null>;
}

/**
 * Narrow read port over the credentials collection (DD-2).
 */
export interface IdentityCredentialPort {
  getCredential(
    userId: string,
    providerId: string,
  ): Promise<IdentityCredentialRecord | null>;
}

/**
 * Structural minimum logger.
 */
export interface IdentityProviderLogger {
  warn(message: string, ...args: unknown[]): void;
  info(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
}

/**
 * Everything a provider / auth adapter factory receives at registration time (DD-2, ADR-0063 §1).
 */
export interface IdentityProviderDeps {
  /** Narrow read port over users. */
  users: IdentityUserPort;
  /** Narrow read port over credentials. */
  credentials: IdentityCredentialPort;
  /** Default tenant served by this gateway instance; multi-tenant calls may also pass `tenantId` per call. */
  tenantId: string;
  /** bcrypt cost factor for password providers (ignored by redirect/request ones). */
  bcryptCost: number;
  /** Structural-minimum logger. */
  logger: IdentityProviderLogger;
  /**
   * Injected `fetch` for providers that talk to an upstream IdP. Defaults
   * to `globalThis.fetch` in the loader; tests inject a fake (DD-8).
   */
  fetch?: typeof globalThis.fetch;
  /** Optional `IKVStore`-backed one-time assertion replay guard (`CD-9`, ADR-0063). */
  replayGuard?: AssertionReplayGuard;
}

/**
 * Legacy factory signature returning `IIdentityProvider` (ADR-0020 DD-2/DD-3).
 */
export type IdentityProviderFactory<TConfig = unknown> = (
  config: TConfig,
  deps: IdentityProviderDeps,
) => IIdentityProvider | Promise<IIdentityProvider>;

/**
 * Privileged auth adapter factory signature returning `IAuthAdapter` (ADR-0063 §1).
 */
export type AuthAdapterFactory<TConfig = unknown> = (
  config: TConfig,
  deps: IdentityProviderDeps,
) => IAuthAdapter | Promise<IAuthAdapter>;
