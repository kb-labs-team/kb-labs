import { CredentialsManager } from './credentials.js';
import { SessionManager } from './session.js';
import { TokensManager } from './tokens.js';
import { credentialMatchesGatewayOrigin, authRequiredForGateway, normalizeGatewayOrigin } from './auth-origin.js';
import { decodeGatewayFailure, readGatewaySuccessData } from './result.js';
import { createErrorEnvelope, ErrorEnvelopeError } from '@kb-labs/core-platform';
import type {
  ApiTokenEntry,
  ApiTokenMetadata,
  DeviceFlowOptions,
  GatewayCredentials,
  SessionCredentials,
  SsoLoopbackOptions,
} from './types.js';
import type { GatewayRequestTarget, GatewayCredentialKind } from './api-client.js';
import { isGatewayConnectionFailure } from './connection-errors.js';
import {
  runDeviceAuthorizationFlow,
  runLoopbackSsoFlow,
  type CliIssuedSessionPayload,
} from './sso-flows.js';

export class AuthSessionVerificationError extends Error {
  constructor(readonly gatewayUrl: string, cause: unknown) {
    super('Gateway session verification failed.', { cause });
    this.name = 'AuthSessionVerificationError';
  }
}

export type AuthCredential = GatewayCredentials | SessionCredentials;
export interface AuthSession {
  readonly kind: 'session' | 'machine';
  readonly gatewayUrl: string;
  readonly accessToken: string;
  /** False for non-refreshable Personal Access Tokens (`KB_API_TOKEN` / `kbl_pat_*`). */
  readonly refreshable?: boolean;
  refresh(): Promise<AuthSession>;
  save(): Promise<void>;
}
export interface AuthSnapshot {
  sessions: SessionCredentials[];
  machine: GatewayCredentials | null;
  machines: GatewayCredentials[];
  sessionPath: string;
  sessionExpired: boolean;
  machineExpired: boolean;
  tokens: ApiTokenMetadata[];
  tokensPath: string;
}

const EXPIRY_BUFFER_MS = 60_000;
const PAT_PREFIX = 'kbl_pat_';

function authCredentialExpired(credential: AuthCredential): boolean {
  return Date.now() >= credential.expiresAt - EXPIRY_BUFFER_MS;
}

function assertValidPatToken(rawToken: string): string {
  const trimmed = rawToken.trim();
  if (!trimmed.startsWith(PAT_PREFIX) || trimmed.length <= PAT_PREFIX.length || /\s/.test(trimmed)) {
    throw new ErrorEnvelopeError(createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
      message: 'Invalid Personal Access Token format: expected a kbl_pat_* token.',
      hint: 'Create a Personal Access Token in Studio or with "kb auth tokens --name <name>", then pipe it via --token-stdin.',
    }));
  }
  return trimmed;
}

/** The sole owner of saved identity selection, origin checks, refresh, and Gateway auth decoding. */
export class AuthSessionOwner {
  private readonly sessions = new SessionManager();
  private readonly machines = new CredentialsManager();
  private readonly tokens = new TokensManager();

  async load(kind: GatewayCredentialKind = 'either', target?: GatewayRequestTarget, policy: { refreshExpired?: boolean } = {}): Promise<AuthSession | null> {
    const envSession = await this.tryLoadEnvToken(kind, target);
    if (envSession) { return envSession; }

    const shouldRefresh = policy.refreshExpired ?? true;
    if (kind !== 'machine') {
      const human = await this.tryLoadHumanAuth(target, shouldRefresh);
      if (human) { return human; }
    }
    if (kind !== 'session') {
      const machine = await this.tryLoadMachineAuth(target, shouldRefresh);
      if (machine) { return machine; }
    }
    await this.throwIfSavedCredentialsExistForOtherOrigins(kind, target?.gatewayUrl);
    return null;
  }

  private async tryLoadEnvToken(kind: GatewayCredentialKind, target?: GatewayRequestTarget): Promise<AuthSession | null> {
    if (kind === 'machine') { return null; }
    const envToken = process.env.KB_API_TOKEN?.trim() ?? '';
    if (!envToken) { return null; }
    const gatewayUrl = target?.gatewayUrl ?? (process.env.KB_GATEWAY_URL?.trim() || await this.fallbackSavedOrigin());
    return this.envTokenState(envToken, gatewayUrl);
  }

  private async tryLoadHumanAuth(target: GatewayRequestTarget | undefined, shouldRefresh: boolean): Promise<AuthSession | null> {
    const session = await this.sessions.load(target?.gatewayUrl);
    if (session) {
      const gatewayUrl = target?.gatewayUrl ?? session.gatewayUrl;
      if (!credentialMatchesGatewayOrigin(session.gatewayUrl, gatewayUrl)) { throw authRequiredForGateway(gatewayUrl); }
      const current = shouldRefresh && authCredentialExpired(session) ? await this.refreshSession(session) : session;
      return this.sessionState(current, gatewayUrl);
    }
    const savedToken = await this.loadSavedToken(target?.gatewayUrl);
    if (!savedToken) { return null; }
    const gatewayUrl = target?.gatewayUrl ?? savedToken.gatewayUrl;
    if (!credentialMatchesGatewayOrigin(savedToken.gatewayUrl, gatewayUrl)) { throw authRequiredForGateway(gatewayUrl); }
    return this.savedTokenState(savedToken, gatewayUrl);
  }

  private async tryLoadMachineAuth(target: GatewayRequestTarget | undefined, shouldRefresh: boolean): Promise<AuthSession | null> {
    const machine = await this.machines.load(target?.gatewayUrl);
    if (!machine) { return null; }
    const gatewayUrl = target?.gatewayUrl ?? machine.gatewayUrl;
    if (!credentialMatchesGatewayOrigin(machine.gatewayUrl, gatewayUrl)) { throw authRequiredForGateway(gatewayUrl); }
    const current = shouldRefresh && authCredentialExpired(machine) ? await this.refreshMachine(machine) : machine;
    return this.machineState(current, gatewayUrl);
  }

  private async throwIfSavedCredentialsExistForOtherOrigins(kind: GatewayCredentialKind, targetGatewayUrl?: string): Promise<void> {
    if (!targetGatewayUrl) { return; }
    const hasOtherSessions = kind !== 'machine' && (await this.sessions.list()).length > 0;
    const hasOtherTokens = kind !== 'machine' && (await this.tokens.list()).length > 0;
    const hasOtherMachines = kind !== 'session' && (await this.machines.list()).length > 0;
    if (hasOtherSessions || hasOtherTokens || hasOtherMachines) {
      throw authRequiredForGateway(targetGatewayUrl);
    }
  }

  async loginMachine(gatewayUrl: string, clientId: string, clientSecret: string): Promise<GatewayCredentials> {
    const response = await fetch(`${gatewayUrl}/auth/token`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId, clientSecret }),
    });
    if (!response.ok) { throw await this.decodeFailure('Authentication', response, gatewayUrl); }
    const data = await readGatewaySuccessData<{ accessToken: string; refreshToken: string; expiresIn: number }>(response, {
      operation: 'Authentication', gatewayUrl,
    });
    const credential: GatewayCredentials = { gatewayUrl, accessToken: data.accessToken, refreshToken: data.refreshToken,
      expiresAt: Date.now() + data.expiresIn * 1000 };
    const profile = await this.profile<{ handle?: string; namespaceId?: string }>(gatewayUrl, credential.accessToken);
    credential.handle = profile.handle;
    credential.namespaceId = profile.namespaceId;
    await this.machines.save(credential);
    return credential;
  }

  async loginSession(
    gatewayUrl: string,
    email: string,
    password: string,
    providerId?: string,
  ): Promise<{ credential: SessionCredentials; expiresIn: number }> {
    const payload = providerId
      ? { providerId, credentials: { email, password }, email, password }
      : { email, password };
    const response = await fetch(`${gatewayUrl}/auth/login/cli`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!response.ok) { throw await this.decodeFailure('Authentication', response, gatewayUrl); }
    const data = await readGatewaySuccessData<CliIssuedSessionPayload>(response, {
      operation: 'Authentication', gatewayUrl,
    });
    return this.finalizeAndSaveSession(gatewayUrl, data, { email, ...(providerId ? { providerId } : {}) });
  }

  async loginWithProvider(
    gatewayUrl: string,
    providerId: string,
    credentials: Record<string, string>,
  ): Promise<{ credential: SessionCredentials; expiresIn: number }> {
    const trimmedProvider = providerId.trim();
    if (!trimmedProvider) {
      throw new ErrorEnvelopeError(createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
        message: 'Provider ID must not be empty.',
      }));
    }
    const { email } = credentials;
    const secretVal = credentials['password'];
    const response = await fetch(`${gatewayUrl.replace(/\/$/, '')}/auth/login/cli`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        providerId: trimmedProvider,
        credentials,
        ...(email && secretVal ? { email, ['password']: secretVal } : {}),
      }),
    });
    if (!response.ok) { throw await this.decodeFailure('Authentication', response, gatewayUrl); }
    const data = await readGatewaySuccessData<CliIssuedSessionPayload>(response, {
      operation: 'Authentication', gatewayUrl,
    });
    return this.finalizeAndSaveSession(gatewayUrl, data, {
      providerId: trimmedProvider,
      ...(email ? { email } : {}),
      ...(credentials.username ? { username: credentials.username } : {}),
    });
  }

  async loginApiToken(
    gatewayUrl: string,
    apiToken: string,
    options: { name?: string } = {},
  ): Promise<ApiTokenMetadata> {
    const token = assertValidPatToken(apiToken);
    const origin = normalizeGatewayOrigin(gatewayUrl);
    const profile = await this.profile<{
      userId?: string;
      email?: string;
      username?: string;
      handle?: string;
      tenantId?: string;
    }>(gatewayUrl, token);

    const handle = profile.email ?? profile.username ?? profile.handle ?? profile.userId;
    const entry: ApiTokenEntry = {
      gatewayUrl: origin,
      token,
      createdAt: Date.now(),
      ...(options.name ? { name: options.name } : {}),
      ...(handle ? { handle } : {}),
    };
    await this.tokens.save(entry);
    const { token: _secret, ...metadata } = entry;
    return metadata;
  }

  async loginSsoLoopback(
    gatewayUrl: string,
    options: SsoLoopbackOptions = {},
  ): Promise<{ credential: SessionCredentials; expiresIn: number }> {
    const data = await runLoopbackSsoFlow(
      gatewayUrl,
      options,
      (operation, response, url) => this.decodeFailure(operation, response, url),
    );
    return this.finalizeAndSaveSession(gatewayUrl, data, {
      ...(options.providerId ? { providerId: options.providerId } : {}),
    });
  }

  async loginDeviceFlow(
    gatewayUrl: string,
    options: DeviceFlowOptions = {},
  ): Promise<{ credential: SessionCredentials; expiresIn: number }> {
    const data = await runDeviceAuthorizationFlow(
      gatewayUrl,
      options,
      (operation, response, url) => this.decodeFailure(operation, response, url),
    );
    return this.finalizeAndSaveSession(gatewayUrl, data, {
      ...(options.providerId ? { providerId: options.providerId } : {}),
    });
  }

  async recoverOwnerSession(
    gatewayUrl: string,
    recoveryCode: string,
  ): Promise<{ credential: SessionCredentials; expiresIn: number }> {
    const trimmedCode = recoveryCode.trim();
    if (!trimmedCode) {
      throw new ErrorEnvelopeError(createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
        message: 'Recovery code read from stdin must not be empty.',
      }));
    }
    const response = await fetch(`${gatewayUrl.replace(/\/$/, '')}/auth/recover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: trimmedCode }),
    });
    if (!response.ok) {
      throw await this.decodeFailure('Owner recovery', response, gatewayUrl);
    }
    const data = await readGatewaySuccessData<CliIssuedSessionPayload>(response, {
      operation: 'Owner recovery',
      gatewayUrl,
    });
    return this.finalizeAndSaveSession(gatewayUrl, data, {});
  }

  async reauthenticateSession(
    gatewayUrl: string,
    credentials: Record<string, string>,
    providerId?: string,
  ): Promise<{ credential: SessionCredentials; expiresIn: number }> {
    const active = await this.load('session', { gatewayUrl });
    if (!active) {
      throw authRequiredForGateway(gatewayUrl);
    }
    const response = await fetch(`${gatewayUrl.replace(/\/$/, '')}/auth/reauthenticate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${active.accessToken}`,
      },
      body: JSON.stringify({
        ...(providerId ? { providerId } : {}),
        credentials,
        ...(credentials.email ? { email: credentials.email } : {}),
        ...(credentials['password'] ? { ['password']: credentials['password'] } : {}),
      }),
    });
    if (!response.ok) {
      throw await this.decodeFailure('Session reauthentication', response, gatewayUrl);
    }
    const data = await readGatewaySuccessData<{
      accessToken?: string;
      refreshToken?: string;
      expiresIn?: number;
      userId?: string;
      email?: string;
      username?: string;
      tenantId?: string;
    }>(response, {
      operation: 'Session reauthentication',
      gatewayUrl,
    });

    const existing = await this.sessions.load(gatewayUrl);
    const expiresIn = data.expiresIn ?? (existing ? Math.max(60, Math.floor((existing.expiresAt - Date.now()) / 1000)) : 600);
    const accessToken = data.accessToken ?? active.accessToken;
    const refreshToken = data.refreshToken ?? existing?.refreshToken ?? accessToken;

    const updated: SessionCredentials = {
      ...(existing ?? {}),
      gatewayUrl: existing?.gatewayUrl ?? gatewayUrl,
      accessToken,
      refreshToken,
      expiresAt: Date.now() + expiresIn * 1000,
      ...(data.userId ? { userId: data.userId } : {}),
      ...(data.email ? { email: data.email } : {}),
      ...(data.username ? { username: data.username } : {}),
      ...(data.tenantId ? { tenantId: data.tenantId } : {}),
      ...(providerId ? { providerId } : {}),
    };
    await this.sessions.save(updated);
    return { credential: updated, expiresIn };
  }

  async clear(gatewayUrl?: string): Promise<void> {
    await Promise.all([
      this.sessions.clear(gatewayUrl),
      this.machines.clear(gatewayUrl),
      gatewayUrl ? this.tokens.delete(gatewayUrl) : this.tokens.clearAll(),
    ]);
  }

  async logout(gatewayUrl?: string): Promise<boolean> {
    const { sessions, machines, tokens } = await this.inspect();
    const selectedSessions = gatewayUrl ? sessions.filter((item) => credentialMatchesGatewayOrigin(item.gatewayUrl, gatewayUrl)) : sessions;
    const selectedMachines = gatewayUrl ? machines.filter((item) => credentialMatchesGatewayOrigin(item.gatewayUrl, gatewayUrl)) : machines;
    const selectedTokens = gatewayUrl ? tokens.filter((item) => credentialMatchesGatewayOrigin(item.gatewayUrl, gatewayUrl)) : tokens;
    const credentials: AuthCredential[] = [...selectedSessions, ...selectedMachines];
    if (credentials.length === 0 && selectedTokens.length === 0) { return false; }
    for (const credential of credentials) {
      const response = await fetch(`${credential.gatewayUrl}/auth/logout/cli`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken: credential.refreshToken }),
      });
      if (!response.ok) { throw await this.decodeFailure('Token revocation', response, credential.gatewayUrl); }
    }
    if (gatewayUrl) {
      await Promise.all([
        this.sessions.clear(gatewayUrl),
        ...(selectedMachines.length > 0 ? [this.machines.clear(gatewayUrl)] : []),
        ...(selectedTokens.length > 0 ? [this.tokens.delete(gatewayUrl)] : []),
      ]);
    } else {
      await this.clear();
    }
    return true;
  }

  async inspect(): Promise<AuthSnapshot> {
    const [sessions, machines, tokens] = await Promise.all([
      this.sessions.list(),
      this.machines.list(),
      this.tokens.list(),
    ]);
    const machine = machines.length === 1 ? machines[0] ?? null : null;
    return {
      sessions,
      machine,
      machines,
      sessionPath: this.sessions.getFilePath(),
      sessionExpired: sessions.some(authCredentialExpired),
      machineExpired: machines.some(authCredentialExpired),
      tokens,
      tokensPath: this.tokens.getFilePath(),
    };
  }

  async verify(target?: GatewayRequestTarget): Promise<{ auth: AuthSession; response: Response } | null> {
    const auth = await this.load('either', target);
    if (!auth || !auth.gatewayUrl) { return null; }
    let response: Response;
    try {
      response = await fetch(`${auth.gatewayUrl.replace(/\/$/, '')}/auth/me`, {
        headers: { Authorization: `Bearer ${auth.accessToken}` },
      });
    } catch (error) {
      if (isGatewayConnectionFailure(error)) { throw new AuthSessionVerificationError(auth.gatewayUrl, error); }
      throw error;
    }
    return { auth, response };
  }

  async profile<T>(gatewayUrl: string, accessToken: string): Promise<T> {
    const response = await fetch(`${gatewayUrl.replace(/\/$/, '')}/auth/me`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!response.ok) { throw await this.decodeFailure('Gateway verification', response, gatewayUrl); }
    return readGatewaySuccessData<T>(response, { operation: 'Gateway verification', gatewayUrl });
  }

  async decodeFailure(operation: string, response: Response, gatewayUrl: string): Promise<ErrorEnvelopeError> {
    return new ErrorEnvelopeError(await decodeGatewayFailure(response, { operation, gatewayUrl }));
  }

  private async finalizeAndSaveSession(
    gatewayUrl: string,
    data: CliIssuedSessionPayload,
    fallback: { email?: string; username?: string; providerId?: string },
  ): Promise<{ credential: SessionCredentials; expiresIn: number }> {
    const session: SessionCredentials = {
      gatewayUrl,
      accessToken: data.accessToken,
      refreshToken: data.refreshToken,
      expiresAt: Date.now() + data.expiresIn * 1000,
      ...(data.userId ? { userId: data.userId } : {}),
      ...(data.email ?? fallback.email ? { email: data.email ?? fallback.email } : {}),
      ...(data.username ?? fallback.username ? { username: data.username ?? fallback.username } : {}),
      ...(fallback.providerId ? { providerId: fallback.providerId } : {}),
      ...(data.tenantId ? { tenantId: data.tenantId } : {}),
    };
    const profile = await this.profile<{ userId?: string; email?: string; username?: string; tenantId?: string }>(
      gatewayUrl,
      session.accessToken,
    );
    if (profile.userId) { session.userId = profile.userId; }
    if (profile.email) { session.email = profile.email; }
    if (profile.username) { session.username = profile.username; }
    if (profile.tenantId) { session.tenantId = profile.tenantId; }
    await this.sessions.save(session);
    return { credential: session, expiresIn: data.expiresIn };
  }

  private async loadSavedToken(gatewayUrl?: string): Promise<ApiTokenEntry | null> {
    const loader = (this.tokens as Partial<TokensManager>).load;
    if (typeof loader !== 'function') {
      return null;
    }
    return this.tokens.load(gatewayUrl);
  }

  private async fallbackSavedOrigin(): Promise<string> {
    try {
      const session = await this.sessions.load();
      if (session?.gatewayUrl) { return session.gatewayUrl; }
      const token = await this.loadSavedToken();
      if (token?.gatewayUrl) { return token.gatewayUrl; }
      const machine = await this.machines.load();
      if (machine?.gatewayUrl) { return machine.gatewayUrl; }
    } catch {
      // Ignore missing or unreadable saved files when KB_API_TOKEN is supplied via environment.
    }
    return '';
  }

  private envTokenState(token: string, gatewayUrl: string): AuthSession {
    return {
      kind: 'session',
      gatewayUrl,
      accessToken: token,
      refreshable: false,
      refresh: async () => { throw authRequiredForGateway(gatewayUrl || 'unconfigured'); },
      save: async () => {},
    };
  }

  private savedTokenState(entry: ApiTokenEntry, gatewayUrl: string): AuthSession {
    return {
      kind: 'session',
      gatewayUrl,
      accessToken: entry.token,
      refreshable: false,
      refresh: async () => { throw authRequiredForGateway(gatewayUrl); },
      save: () => this.tokens.save(entry),
    };
  }

  private sessionState(credential: SessionCredentials, gatewayUrl: string): AuthSession {
    return {
      kind: 'session', gatewayUrl, accessToken: credential.accessToken, refreshable: true,
      refresh: async () => this.sessionState(await this.refreshSession(credential), gatewayUrl),
      save: () => this.sessions.save(credential),
    };
  }

  private machineState(credential: GatewayCredentials, gatewayUrl: string): AuthSession {
    return {
      kind: 'machine', gatewayUrl, accessToken: credential.accessToken, refreshable: true,
      refresh: async () => this.machineState(await this.refreshMachine(credential), gatewayUrl),
      save: () => this.machines.save(credential),
    };
  }

  private async refreshSession(session: SessionCredentials): Promise<SessionCredentials> {
    const response = await this.refreshRequest(session.gatewayUrl, '/auth/refresh/cli', session.refreshToken);
    const data = await readGatewaySuccessData<{ accessToken: string; refreshToken: string; expiresIn: number }>(response, {
      operation: 'Token refresh', gatewayUrl: session.gatewayUrl,
    });
    const updated = { ...session, accessToken: data.accessToken, refreshToken: data.refreshToken,
      expiresAt: Date.now() + data.expiresIn * 1000 };
    await this.sessions.save(updated);
    return updated;
  }

  private async refreshMachine(machine: GatewayCredentials): Promise<GatewayCredentials> {
    const response = await this.refreshRequest(machine.gatewayUrl, '/auth/refresh', machine.refreshToken);
    const data = await readGatewaySuccessData<{ accessToken: string; refreshToken: string; expiresIn: number }>(response, {
      operation: 'Token refresh', gatewayUrl: machine.gatewayUrl,
    });
    const updated = { ...machine, accessToken: data.accessToken, refreshToken: data.refreshToken,
      expiresAt: Date.now() + data.expiresIn * 1000 };
    await this.machines.save(updated);
    return updated;
  }

  private async refreshRequest(gatewayUrl: string, path: string, refreshToken: string): Promise<Response> {
    const response = await fetch(`${gatewayUrl}${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken }),
    });
    if (!response.ok) { throw await this.decodeFailure('Token refresh', response, gatewayUrl); }
    return response;
  }
}
