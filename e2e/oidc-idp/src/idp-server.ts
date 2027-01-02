/**
 * @module @kb-labs/e2e-oidc-idp
 *
 * A small but spec-compliant OpenID Connect identity provider, used as the
 * upstream IdP in the gateway auth E2E and Journey suites.
 *
 * Supports:
 * - Discovery (`/.well-known/openid-configuration`), JWKS (`/jwks`),
 *   authorization-code flow (`/authorize`, `/token`), and `/userinfo`.
 * - `client_secret_post`, `client_secret_basic`, and public PKCE `none`.
 * - Fresh `auth_time` on every ID token (or configurable per-user override for
 *   step-up freshness tests).
 * - Stable opaque `sub` independent of email renames (`S-399.2`, `S-399.9`).
 * - Configurable `groups`, nested Keycloak `realm_access.roles`, `name`,
 *   `preferred_username`, `email_verified`, and `omitIdTokenGroups`.
 * - Split-horizon HTTPS with custom CA (`tls` + `authorizationEndpoint`).
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { SignJWT, exportJWK, generateKeyPair, type JWK, type KeyLike } from 'jose';

// ── Public types ──────────────────────────────────────────────────────────────

export interface IdpTlsOptions {
  /** PEM-encoded private key. */
  key: string | Buffer;
  /** PEM-encoded certificate (chain). */
  cert: string | Buffer;
}

export interface IdpUserProfile {
  /** Override email returned in ID token & userinfo (allows testing email rename with stable `sub`). */
  email?: string;
  /** Override `email_verified` claim (default `true`). */
  emailVerified?: boolean;
  /** Stable opaque subject identifier. */
  sub?: string;
  /** Display name (`name` claim). */
  name?: string;
  /** Handle (`preferred_username` claim). */
  preferredUsername?: string;
  /** Top-level `groups` claim. */
  groups?: string[];
  /** Nested Keycloak-style `realm_access.roles` claim. */
  realmRoles?: string[];
  /** When true, omit `groups` & `realm_access` from ID token and return them only from `/userinfo`. */
  omitIdTokenGroups?: boolean;
  /** Explicit `auth_time` epoch seconds (for testing stale/fresh step-up). */
  authTimeSec?: number;
  /** Subtract seconds from current time when minting `auth_time`. */
  staleAuthTimeSec?: number;
  /** Emit groups overage indicator (`_claim_names.groups`). */
  groupsOverage?: boolean;
}

export interface IdpServerOptions {
  /**
   * The issuer identifier. MUST match the relying party's configured `issuer`.
   */
  issuer: string;
  /**
   * Browser-facing authorization endpoint. Defaults to `${issuer}/authorize`.
   * Override for split-horizon DNS.
   */
  authorizationEndpoint?: string;
  /** Require S256 even for the plain HTTP loopback unit-test issuer. */
  requirePkce?: boolean;
  /** Registered OAuth client id. */
  clientId: string;
  /** Registered OAuth client secret. */
  clientSecret: string;
  /** Allow public PKCE `none` token auth (no client secret). Default `false`. */
  allowPublicClient?: boolean;
  /**
   * Optional allow-list of redirect_uri prefixes.
   */
  allowedRedirectPrefixes?: string[];
  /**
   * Fixed signing keypair (JWK pair) for deterministic runs.
   */
  signingKey?: { privateJwk: JWK; publicJwk: JWK; kid: string };
  /** ID-token lifetime in seconds. Default 300. */
  idTokenTtlSec?: number;
  /** Optional TLS — when present the IdP serves https. */
  tls?: IdpTlsOptions;
  /** Optional per-user claim profiles keyed by lowercase email/alias. */
  users?: Record<string, IdpUserProfile>;
}

export interface IdpServerHandle {
  /** The underlying node server (http or https). */
  server: Server;
  /** Bound port (after listen). */
  readonly port: number;
  /** Mutate or register a user profile dynamically during live E2E tests. */
  setUserProfile(key: string, profile: IdpUserProfile): void;
  /** Remove a dynamic user profile override. */
  deleteUserProfile(key: string): void;
  /** Start listening. Resolves once bound. */
  listen(port?: number, host?: string): Promise<number>;
  /** Stop listening. */
  close(): Promise<void>;
}

// ── Helpers ─────────────────────────────────────────────────────────────────

function base64url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function s256(verifier: string): string {
  return base64url(createHash('sha256').update(verifier).digest());
}

function htmlEscape(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function deriveStableSub(email: string): string {
  return `oidc|${base64url(createHash('sha256').update(email.trim().toLowerCase()).digest()).slice(0, 24)}`;
}

interface PendingCode {
  email: string;
  emailVerified: boolean;
  sub: string;
  name?: string;
  preferredUsername?: string;
  groups?: string[];
  realmRoles?: string[];
  omitIdTokenGroups: boolean;
  groupsOverage: boolean;
  authTimeSec: number;
  nonce?: string;
  redirectUri: string;
  codeChallenge?: string;
}

interface IssuedAccessToken {
  sub: string;
  email: string;
  emailVerified: boolean;
  name?: string;
  preferredUsername?: string;
  groups?: string[];
  realmRoles?: string[];
  groupsOverage: boolean;
  expiresAtMs: number;
}

// ── Factory ─────────────────────────────────────────────────────────────────

export async function createIdpServer(options: IdpServerOptions): Promise<IdpServerHandle> {
  const issuer = options.issuer.replace(/\/$/, '');
  const loopback = /^http:\/\/127\.0\.0\.1(?::\d+)?$/.test(issuer) && !options.authorizationEndpoint;
  const requirePkce = !loopback || (options.requirePkce ?? false);
  const allowPublicClient = options.allowPublicClient === true;
  const authorizationEndpoint = options.authorizationEndpoint ?? `${issuer}/authorize`;
  const tokenEndpoint = `${issuer}/token`;
  const jwksUri = `${issuer}/jwks`;
  const userinfoEndpoint = `${issuer}/userinfo`;
  const idTokenTtlSec = options.idTokenTtlSec ?? 300;

  // Signing material.
  let privateKey: KeyLike | Uint8Array;
  let publicJwk: JWK;
  let kid: string;
  if (options.signingKey) {
    const { importJWK } = await import('jose');
    privateKey = (await importJWK(options.signingKey.privateJwk, 'RS256')) as KeyLike;
    publicJwk = { ...options.signingKey.publicJwk, kid: options.signingKey.kid, alg: 'RS256', use: 'sig' };
    kid = options.signingKey.kid;
  } else {
    const { privateKey: priv, publicKey: pub } = await generateKeyPair('RS256', { extractable: true });
    privateKey = priv;
    kid = base64url(randomBytes(8));
    publicJwk = { ...(await exportJWK(pub)), kid, alg: 'RS256', use: 'sig' };
  }

  const codes = new Map<string, PendingCode>();
  const accessTokens = new Map<string, IssuedAccessToken>();
  const profiles = new Map<string, IdpUserProfile>();
  for (const [k, v] of Object.entries(options.users ?? {})) {
    profiles.set(k.trim().toLowerCase(), { ...v });
  }

  function redirectAllowed(uri: string): boolean {
    if (!options.allowedRedirectPrefixes || options.allowedRedirectPrefixes.length === 0) {
      return true;
    }
    return options.allowedRedirectPrefixes.some((p) => uri.startsWith(p));
  }

  function discovery(): Record<string, unknown> {
    const tokenMethods = ['client_secret_post', 'client_secret_basic'];
    if (allowPublicClient) {
      tokenMethods.push('none');
    }
    return {
      issuer,
      authorization_endpoint: authorizationEndpoint,
      token_endpoint: tokenEndpoint,
      jwks_uri: jwksUri,
      userinfo_endpoint: userinfoEndpoint,
      response_types_supported: ['code'],
      subject_types_supported: ['public'],
      id_token_signing_alg_values_supported: ['RS256'],
      scopes_supported: ['openid', 'email', 'profile', 'groups'],
      token_endpoint_auth_methods_supported: tokenMethods,
      code_challenge_methods_supported: ['S256'],
      claims_supported: [
        'sub',
        'email',
        'email_verified',
        'name',
        'preferred_username',
        'groups',
        'realm_access',
        'auth_time',
        'nonce',
        'aud',
        'iss',
        'exp',
        'iat',
      ],
    };
  }

  function renderLoginForm(params: URLSearchParams): string {
    const carry = [
      'response_type',
      'client_id',
      'redirect_uri',
      'scope',
      'state',
      'nonce',
      'code_challenge',
      'code_challenge_method',
      'prompt',
      'max_age',
    ];
    const hidden = carry
      .map((k) => {
        const v = params.get(k);
        return v == null ? '' : `<input type="hidden" name="${k}" value="${htmlEscape(v)}">`;
      })
      .join('\n      ');
    return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>E2E OIDC IdP — Sign in</title></head>
<body>
  <h1>E2E OIDC IdP</h1>
  <form id="idp-login" method="GET" action="/authorize">
      ${hidden}
      <label for="idp-email">Email</label>
      <input id="idp-email" name="email" type="email" required autocomplete="email">
      <button id="idp-submit" type="submit">Sign in</button>
  </form>
</body>
</html>`;
  }

  async function mintIdToken(pending: PendingCode): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const claims: Record<string, unknown> = {
      email: pending.email,
      email_verified: pending.emailVerified,
      auth_time: pending.authTimeSec,
      nonce: pending.nonce,
    };
    if (pending.name !== undefined) {
      claims.name = pending.name;
    }
    if (pending.preferredUsername !== undefined) {
      claims.preferred_username = pending.preferredUsername;
    }
    if (!pending.omitIdTokenGroups) {
      if (pending.groups !== undefined) {
        claims.groups = pending.groups;
      }
      if (pending.realmRoles !== undefined) {
        claims.realm_access = { roles: pending.realmRoles };
      }
      if (pending.groupsOverage) {
        claims._claim_names = { groups: 'src1' };
      }
    }

    const jwt = new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid })
      .setIssuer(issuer)
      .setSubject(pending.sub)
      .setAudience(options.clientId)
      .setIssuedAt(now)
      .setExpirationTime(now + idTokenTtlSec);
    return jwt.sign(privateKey);
  }

  function send(res: ServerResponse, status: number, contentType: string, body: string): void {
    res.writeHead(status, { 'content-type': contentType, 'cache-control': 'no-store' });
    res.end(body);
  }

  function sendJson(res: ServerResponse, status: number, obj: unknown): void {
    send(res, status, 'application/json', JSON.stringify(obj));
  }

  async function readBody(req: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  function authenticateTokenClient(
    req: IncomingMessage,
    form: URLSearchParams,
    hasPkce: boolean,
  ): { ok: true } | { ok: false } {
    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('basic ')) {
      try {
        const decoded = Buffer.from(authHeader.slice(6).trim(), 'base64').toString('utf8');
        const colonIdx = decoded.indexOf(':');
        if (colonIdx < 0) {
          return { ok: false };
        }
        const cid = decodeURIComponent(decoded.slice(0, colonIdx));
        const csec = decodeURIComponent(decoded.slice(colonIdx + 1));
        return cid === options.clientId && csec === options.clientSecret
          ? { ok: true }
          : { ok: false };
      } catch {
        return { ok: false };
      }
    }

    const formClientId = form.get('client_id');
    const formClientSecret = form.get('client_secret');
    if (formClientId === options.clientId && formClientSecret === options.clientSecret) {
      return { ok: true };
    }

    if (
      allowPublicClient &&
      hasPkce &&
      formClientId === options.clientId &&
      formClientSecret === null
    ) {
      return { ok: true };
    }

    return { ok: false };
  }

  function handleAuthorize(url: URL, res: ServerResponse): void {
    const q = url.searchParams;
    if (q.get('client_id') !== options.clientId) {
      sendJson(res, 400, { error: 'unauthorized_client' });
      return;
    }
    if (q.get('response_type') !== 'code') {
      sendJson(res, 400, { error: 'unsupported_response_type' });
      return;
    }
    const redirectUri = q.get('redirect_uri');
    if (!redirectUri || !redirectAllowed(redirectUri)) {
      sendJson(res, 400, { error: 'invalid_request', error_description: 'redirect_uri not allowed' });
      return;
    }

    const challenge = q.get('code_challenge');
    if (
      (requirePkce || allowPublicClient || challenge !== null || q.has('code_challenge_method')) &&
      (q.getAll('code_challenge').length !== 1 ||
        q.getAll('code_challenge_method').length !== 1 ||
        !challenge ||
        !/^[A-Za-z0-9_-]{43}$/.test(challenge) ||
        q.get('code_challenge_method') !== 'S256')
    ) {
      sendJson(res, 400, { error: 'invalid_request', error_description: 'S256 code_challenge required' });
      return;
    }

    const rawEmail = q.get('email');
    if (!rawEmail) {
      send(res, 200, 'text/html', renderLoginForm(q));
      return;
    }

    const key = rawEmail.trim().toLowerCase();
    const profile = profiles.get(key);
    const resolvedEmail = (profile?.email ?? key).trim().toLowerCase();
    const nowSec = Math.floor(Date.now() / 1000);
    const authTimeSec =
      profile?.authTimeSec !== undefined
        ? profile.authTimeSec
        : profile?.staleAuthTimeSec !== undefined
          ? nowSec - profile.staleAuthTimeSec
          : nowSec;

    const code = base64url(randomBytes(24));
    codes.set(code, {
      email: resolvedEmail,
      emailVerified: profile?.emailVerified ?? true,
      sub: profile?.sub ?? deriveStableSub(resolvedEmail),
      ...(profile?.name !== undefined ? { name: profile.name } : {}),
      ...(profile?.preferredUsername !== undefined
        ? { preferredUsername: profile.preferredUsername }
        : {}),
      ...(profile?.groups !== undefined ? { groups: [...profile.groups] } : {}),
      ...(profile?.realmRoles !== undefined ? { realmRoles: [...profile.realmRoles] } : {}),
      omitIdTokenGroups: profile?.omitIdTokenGroups === true,
      groupsOverage: profile?.groupsOverage === true,
      authTimeSec,
      nonce: q.get('nonce') ?? undefined,
      redirectUri,
      codeChallenge: challenge ?? undefined,
    });

    const back = new URL(redirectUri);
    back.searchParams.set('code', code);
    const state = q.get('state');
    if (state) {
      back.searchParams.set('state', state);
    }
    res.writeHead(302, { location: back.toString(), 'cache-control': 'no-store' });
    res.end();
  }

  async function handleToken(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const raw = await readBody(req);
    const form = new URLSearchParams(raw);

    if (form.get('grant_type') !== 'authorization_code') {
      sendJson(res, 400, { error: 'unsupported_grant_type' });
      return;
    }

    const code = form.get('code') ?? '';
    const pending = codes.get(code);
    if (!pending) {
      if (!authenticateTokenClient(req, form, false).ok) {
        sendJson(res, 401, { error: 'invalid_client' });
        return;
      }
      sendJson(res, 400, { error: 'invalid_grant', error_description: 'unknown or used code' });
      return;
    }

    if (!authenticateTokenClient(req, form, Boolean(pending.codeChallenge)).ok) {
      sendJson(res, 401, { error: 'invalid_client' });
      return;
    }

    // Authorization codes are single-use.
    codes.delete(code);

    if (form.get('redirect_uri') !== pending.redirectUri) {
      sendJson(res, 400, { error: 'invalid_grant', error_description: 'redirect_uri mismatch' });
      return;
    }

    if (pending.codeChallenge) {
      const verifier = form.get('code_verifier');
      if (!verifier || s256(verifier) !== pending.codeChallenge) {
        sendJson(res, 400, { error: 'invalid_grant', error_description: 'PKCE verification failed' });
        return;
      }
    }

    const idToken = await mintIdToken(pending);
    const accessToken = base64url(randomBytes(24));
    accessTokens.set(accessToken, {
      sub: pending.sub,
      email: pending.email,
      emailVerified: pending.emailVerified,
      ...(pending.name !== undefined ? { name: pending.name } : {}),
      ...(pending.preferredUsername !== undefined
        ? { preferredUsername: pending.preferredUsername }
        : {}),
      ...(pending.groups !== undefined ? { groups: [...pending.groups] } : {}),
      ...(pending.realmRoles !== undefined ? { realmRoles: [...pending.realmRoles] } : {}),
      groupsOverage: pending.groupsOverage,
      expiresAtMs: Date.now() + idTokenTtlSec * 1000,
    });

    sendJson(res, 200, {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: idTokenTtlSec,
      id_token: idToken,
      scope: 'openid email profile',
    });
  }

  function handleUserInfo(req: IncomingMessage, res: ServerResponse): void {
    const authHeader = req.headers.authorization;
    if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
      sendJson(res, 401, { error: 'invalid_token' });
      return;
    }
    const token = authHeader.slice(7).trim();
    const record = accessTokens.get(token);
    if (!record || record.expiresAtMs <= Date.now()) {
      sendJson(res, 401, { error: 'invalid_token' });
      return;
    }
    const body: Record<string, unknown> = {
      sub: record.sub,
      email: record.email,
      email_verified: record.emailVerified,
    };
    if (record.name !== undefined) {
      body.name = record.name;
    }
    if (record.preferredUsername !== undefined) {
      body.preferred_username = record.preferredUsername;
    }
    if (record.groups !== undefined) {
      body.groups = record.groups;
    }
    if (record.realmRoles !== undefined) {
      body.realm_access = { roles: record.realmRoles };
    }
    if (record.groupsOverage) {
      body._claim_names = { groups: 'src1' };
    }
    sendJson(res, 200, body);
  }

  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const url = new URL(req.url ?? '/', issuer);
      const route = `${req.method} ${url.pathname}`;

      switch (route) {
        case 'GET /.well-known/openid-configuration':
          sendJson(res, 200, discovery());
          return;
        case 'GET /jwks':
          sendJson(res, 200, { keys: [publicJwk] });
          return;
        case 'GET /authorize':
          handleAuthorize(url, res);
          return;
        case 'POST /token':
          await handleToken(req, res);
          return;
        case 'GET /userinfo':
          handleUserInfo(req, res);
          return;
        default:
          sendJson(res, 404, { error: 'not_found' });
      }
    } catch (err) {
      sendJson(res, 500, { error: 'server_error', error_description: (err as Error).message });
    }
  };

  const server: Server = options.tls
    ? createHttpsServer({ key: options.tls.key, cert: options.tls.cert }, (req, res) => void handler(req, res))
    : createHttpServer((req, res) => void handler(req, res));

  let boundPort = 0;

  return {
    server,
    get port() {
      return boundPort;
    },
    setUserProfile(key: string, profile: IdpUserProfile): void {
      profiles.set(key.trim().toLowerCase(), { ...profile });
    },
    deleteUserProfile(key: string): void {
      profiles.delete(key.trim().toLowerCase());
    },
    listen(port = 0, host = '0.0.0.0'): Promise<number> {
      return new Promise<number>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          const addr = server.address();
          boundPort = typeof addr === 'object' && addr ? addr.port : port;
          server.removeListener('error', reject);
          resolve(boundPort);
        });
      });
    },
    close(): Promise<void> {
      return new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
