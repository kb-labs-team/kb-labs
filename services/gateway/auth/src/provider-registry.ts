/**
 * @module @kb-labs/gateway-auth/provider-registry
 *
 * Registry and normalizer for `IAuthAdapter` instances (`IComposableAuthAdapter`,
 * `ICredentialsIdentityProvider`, `IRequestIdentityProvider`, and legacy
 * `IIdentityProvider`, ADR-0020 Phase 1.11 + ADR-0063 §1).
 *
 * Guarantees:
 * - Preserves 100% backward compatibility with legacy `IIdentityProvider` callers
 *   (`get(id)` returns exact referential identity for legacy `password` / `redirect` providers).
 * - `listPublicDescriptors()` produces zero-secret `ProviderPublicDescriptor[]` (`S-398.1`).
 * - Validates `credentials` `fields` bounds and rejects unknown keys (`400 KB_RUNTIME_INPUT_INVALID`),
 *   redacting `secret: true` fields from logs and error payloads (`INV-08`, `S-398.16`).
 */

import type {
  AuthAdapterResult as CoreAuthAdapterResult,
  AuthCallbackPayload,
  AuthCredentialFieldSchema,
  AuthRequestMeta,
  IAuthAdapter,
  IComposableAuthAdapter,
  ICredentialsIdentityProvider,
  IIdentityProvider,
  IRedirectIdentityProvider,
  IRequestIdentityProvider,
  IdentityProviderOperationalState,
  IdentityResult as CoreIdentityResult,
  ProviderPublicDescriptor as CoreProviderPublicDescriptor,
  RedirectStartContext as CoreRedirectStartContext,
  RedirectStartResult,
  VerifiedIdentity,
} from '@kb-labs/core-contracts';

/** Extended redirect start context supporting fresh reauthentication / step-up (`R2-H2`). */
export interface RedirectStartContext extends CoreRedirectStartContext {
  purpose?: 'login' | 'step-up' | 'link';
  forceReauth?: boolean;
  maxAuthAgeSec?: number;
}

/** Extended verified external identity carrying upstream authentication freshness (`R2-H2`). */
export interface VerifiedExternalIdentity extends VerifiedIdentity {
  /** Epoch milliseconds when the upstream IdP actually authenticated the user (e.g. OIDC `auth_time * 1000`). */
  readonly authenticatedAt?: number;
  /** True when the upstream IdP performed a fresh reauthentication satisfying the start request. */
  readonly reauthenticated?: boolean;
}

export type AuthAdapterResult =
  | {
      readonly ok: true;
      readonly identity: VerifiedExternalIdentity;
    }
  | Extract<CoreAuthAdapterResult, { readonly ok: false }>;

export type GatewayIdentityResult =
  | (Extract<CoreIdentityResult, { readonly ok: true }> & {
      readonly authenticatedAt?: number;
      readonly reauthenticated?: boolean;
    })
  | Extract<CoreIdentityResult, { readonly ok: false }>;

export interface GatewayProviderPublicDescriptor extends CoreProviderPublicDescriptor {
  readonly supportsFreshReauth?: boolean;
}

export interface GatewayRedirectIdentityProvider extends IRedirectIdentityProvider {
  readonly supportsFreshReauth?: boolean;
  startAuthorization(ctx: RedirectStartContext): Promise<RedirectStartResult>;
  authenticate(
    input: unknown,
    options?: { readonly tenantId?: string; readonly request?: AuthRequestMeta },
  ): Promise<GatewayIdentityResult>;
}
import {
  GatewayAuthError,
  REDACTED_VALUE,
  redactSensitiveRecord,
} from './rbac-errors.js';

export const DEFAULT_MAX_CREDENTIAL_FIELD_LENGTH = 1024;

export const LEGACY_PASSWORD_FIELDS: readonly AuthCredentialFieldSchema[] = Object.freeze([
  {
    name: 'email',
    label: 'Email',
    type: 'email',
    required: true,
    maxLength: 320,
    secret: false,
    autoComplete: 'username',
  },
  {
    name: 'password',
    label: 'Password',
    type: 'password',
    required: true,
    maxLength: 1024,
    secret: true,
    autoComplete: 'current-password',
  },
]);

export interface ProviderSummary {
  id: string;
  kind: GatewayProviderPublicDescriptor['kind'];
}

export interface ProviderInfo extends ProviderSummary {
  operational: IdentityProviderOperationalState;
}

export interface NormalizedAuthAdapter {
  readonly id: string;
  readonly kind: GatewayProviderPublicDescriptor['kind'];
  readonly label?: string;
  readonly preset?: string;
  readonly raw: IAuthAdapter;
  readonly supportsCredentials: boolean;
  readonly supportsRedirect: boolean;
  readonly supportsRequest: boolean;
  readonly supportsFreshReauth?: boolean;
  readonly fields?: readonly AuthCredentialFieldSchema[];
  readonly identityHeaderNames: readonly string[];
  readonly upstreamLogoutUrl?: string;
  getOperationalState(options?: { readonly forceRefresh?: boolean }): Promise<IdentityProviderOperationalState>;
  getPublicDescriptor(options?: { readonly tenantId?: string }): GatewayProviderPublicDescriptor;
  authenticateCredentials(
    rawCredentials: unknown,
    options?: { readonly tenantId?: string; readonly request?: AuthRequestMeta },
  ): Promise<AuthAdapterResult>;
  startRedirect(ctx: RedirectStartContext): Promise<RedirectStartResult>;
  authenticateRedirectCallback(payload: AuthCallbackPayload): Promise<AuthAdapterResult>;
  authenticateRequest(request: AuthRequestMeta): Promise<AuthAdapterResult>;
  redactCredentialsInput(rawCredentials: unknown): Record<string, unknown>;
}

function isComposableAdapter(adapter: IAuthAdapter): adapter is IComposableAuthAdapter {
  return 'flows' in adapter && typeof adapter.flows === 'object' && adapter.flows !== null;
}

function isCredentialsProvider(adapter: IAuthAdapter): adapter is ICredentialsIdentityProvider {
  return 'kind' in adapter && adapter.kind === 'credentials';
}

function isRequestProvider(adapter: IAuthAdapter): adapter is IRequestIdentityProvider {
  return 'kind' in adapter && adapter.kind === 'request';
}

function isLegacyIdentityProvider(adapter: IAuthAdapter): adapter is IIdentityProvider {
  return 'kind' in adapter && (adapter.kind === 'password' || adapter.kind === 'redirect');
}

function legacyResultToAdapterResult(
  res: GatewayIdentityResult,
  adapterKind: 'password' | 'redirect',
): AuthAdapterResult {
  if (!res.ok) {
    return { ok: false, reason: res.reason };
  }
  const externalId =
    typeof res.externalId === 'string' && res.externalId.trim() !== ''
      ? res.externalId.trim()
      : adapterKind === 'password' && typeof res.email === 'string'
        ? res.email.trim()
        : '';
  if (!externalId) {
    return { ok: false, reason: 'malformed' };
  }
  const identity: VerifiedExternalIdentity = {
    externalId,
    ...(res.email ? { email: res.email } : {}),
    ...(res.emailVerified !== undefined ? { emailVerified: res.emailVerified } : {}),
    ...(res.username !== undefined ? { username: res.username } : {}),
    ...(res.usernameImmutable !== undefined
      ? { usernameImmutable: res.usernameImmutable }
      : {}),
    ...(res.displayName !== undefined ? { displayName: res.displayName } : {}),
    ...(res.groups !== undefined ? { groups: res.groups } : {}),
    ...(res.groupsComplete !== undefined ? { groupsComplete: res.groupsComplete } : {}),
    ...(res.authenticatedAt !== undefined ? { authenticatedAt: res.authenticatedAt } : {}),
    ...(res.reauthenticated !== undefined ? { reauthenticated: res.reauthenticated } : {}),
    ...(res.claims !== undefined
      ? { claims: res.claims }
      : res.attributes !== undefined
        ? { claims: res.attributes }
        : {}),
  };
  return { ok: true, identity };
}

function sanitizeFieldSchema(field: AuthCredentialFieldSchema): AuthCredentialFieldSchema {
  return {
    name: field.name,
    label: field.label,
    type: field.type,
    ...(field.required !== undefined ? { required: field.required } : {}),
    ...(field.maxLength !== undefined ? { maxLength: field.maxLength } : {}),
    secret: Boolean(field.secret),
    ...(field.placeholder !== undefined ? { placeholder: field.placeholder } : {}),
    ...(field.autoComplete !== undefined ? { autoComplete: field.autoComplete } : {}),
  };
}

/**
 * Redact all `secret: true` fields declared in `fields` (plus standard secret
 * field names) from arbitrary input objects (`INV-08`, `S-398.16`).
 */
export function redactCredentialsPayload(
  fields: readonly AuthCredentialFieldSchema[] | undefined,
  rawInput: unknown,
): Record<string, unknown> {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    return {};
  }
  const secretFieldNames = new Set<string>(
    (fields ?? []).filter((f) => f.secret).map((f) => f.name),
  );
  const redacted = redactSensitiveRecord(
    rawInput as Readonly<Record<string, unknown>>,
    secretFieldNames,
  );
  for (const key of secretFieldNames) {
    if (key in redacted) {
      redacted[key] = REDACTED_VALUE;
    }
  }
  return redacted;
}

/**
 * Validate `rawInput` against versioned `AuthCredentialFieldSchema[]` (`S-398.16`):
 * - Rejects non-object payloads, unknown field names, non-string values, missing
 *   required fields, and strings exceeding `field.maxLength` (`400 KB_RUNTIME_INPUT_INVALID`).
 * - Never includes secret values in thrown error messages or `details` (`INV-08`).
 */
export function validateCredentialsAgainstSchema(
  fields: readonly AuthCredentialFieldSchema[],
  rawInput: unknown,
): Record<string, string> {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    throw new GatewayAuthError(
      'KB_RUNTIME_INPUT_INVALID',
      'Credentials payload must be a JSON object.',
      { details: { field: 'credentials' } },
    );
  }

  const record = rawInput as Record<string, unknown>;
  const fieldByName = new Map(fields.map((f) => [f.name, f]));

  for (const key of Object.keys(record)) {
    if (!fieldByName.has(key)) {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        `Unknown credential field "${key}".`,
        { details: { field: key } },
      );
    }
  }

  const validated: Record<string, string> = {};
  for (const schema of fields) {
    const rawVal = record[schema.name];
    const isRequired = schema.required !== false;

    if (rawVal === undefined || rawVal === null || rawVal === '') {
      if (isRequired) {
        throw new GatewayAuthError(
          'KB_RUNTIME_INPUT_INVALID',
          `Credential field "${schema.name}" is required.`,
          { details: { field: schema.name } },
        );
      }
      continue;
    }

    if (typeof rawVal !== 'string') {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        `Credential field "${schema.name}" must be a string.`,
        { details: { field: schema.name } },
      );
    }

    const maxLen = schema.maxLength ?? DEFAULT_MAX_CREDENTIAL_FIELD_LENGTH;
    if (rawVal.length > maxLen) {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        `Credential field "${schema.name}" exceeds maximum length (${maxLen}).`,
        { details: { field: schema.name, maxLength: maxLen } },
      );
    }

    validated[schema.name] = rawVal;
  }

  return validated;
}

export function normalizeAuthAdapter(adapter: IAuthAdapter): NormalizedAuthAdapter {
  if (isComposableAdapter(adapter)) {
    const credFlow = adapter.flows.credentials;
    const redirFlow = adapter.flows.redirect;
    const reqFlow = adapter.flows.request;

    const activeFlows: Array<'credentials' | 'redirect' | 'request'> = [];
    if (credFlow) {
      activeFlows.push('credentials');
    }
    if (redirFlow) {
      activeFlows.push('redirect');
    }
    if (reqFlow) {
      activeFlows.push('request');
    }
    if (activeFlows.length === 0) {
      throw new GatewayAuthError(
        'KB_ADAPTER_SLOT_MISMATCH',
        `Composable auth adapter "${adapter.id}" must declare at least one flow.`,
      );
    }

    const primaryKind: GatewayProviderPublicDescriptor['kind'] = activeFlows[0]!;
    const fields = credFlow ? credFlow.fields.map(sanitizeFieldSchema) : undefined;
    const supportsFreshReauth = (redirFlow as { readonly supportsFreshReauth?: boolean } | undefined)
      ?.supportsFreshReauth;

    const adapterPreset = (adapter as { readonly preset?: string }).preset;
    return {
      id: adapter.id,
      kind: primaryKind,
      label: adapter.label,
      ...(adapterPreset !== undefined ? { preset: adapterPreset } : {}),
      raw: adapter,
      supportsCredentials: Boolean(credFlow),
      supportsRedirect: Boolean(redirFlow),
      supportsRequest: Boolean(reqFlow),
      ...(supportsFreshReauth !== undefined ? { supportsFreshReauth } : {}),
      fields,
      identityHeaderNames: reqFlow ? [...reqFlow.identityHeaderNames] : [],
      upstreamLogoutUrl: reqFlow?.upstreamLogoutUrl,
      getOperationalState: (options) => adapter.getOperationalState(options),
      getPublicDescriptor(options): GatewayProviderPublicDescriptor {
        const custom = adapter.getPublicDescriptor?.(options);
        // Strip everything outside the strict public zero-secret contract (`S-398.1`).
        return {
          id: adapter.id,
          kind: custom?.kind ?? primaryKind,
          ...(custom?.label ?? adapter.label
            ? { label: custom?.label ?? adapter.label }
            : {}),
          ...(custom?.preset ?? adapterPreset
            ? { preset: custom?.preset ?? adapterPreset }
            : {}),
          flows: [...activeFlows],
          ...(fields ? { fields } : {}),
          ...(redirFlow?.expectedCallbackMethod
            ? { expectedCallbackMethod: redirFlow.expectedCallbackMethod }
            : {}),
          ...(redirFlow?.supportsCliLoopback !== undefined
            ? { supportsCliLoopback: redirFlow.supportsCliLoopback }
            : {}),
          ...(redirFlow?.supportsCliDevice !== undefined
            ? { supportsCliDevice: redirFlow.supportsCliDevice }
            : {}),
          ...(supportsFreshReauth !== undefined ? { supportsFreshReauth } : {}),
          ...(reqFlow?.upstreamLogoutUrl
            ? { upstreamLogoutUrl: reqFlow.upstreamLogoutUrl }
            : {}),
        };
      },
      async authenticateCredentials(rawCredentials, options) {
        if (!credFlow || !fields) {
          return { ok: false, reason: 'invalid' };
        }
        const validated = validateCredentialsAgainstSchema(fields, rawCredentials);
        const result = await credFlow.authenticate({
          credentials: validated,
          tenantId: options?.tenantId,
          request: options?.request,
        });
        if (result.ok && (!result.identity.externalId || result.identity.externalId.trim() === '')) {
          return { ok: false, reason: 'malformed' };
        }
        return result;
      },
      async startRedirect(ctx) {
        if (!redirFlow) {
          throw new GatewayAuthError(
            'KB_RUNTIME_INPUT_INVALID',
            `Provider "${adapter.id}" does not support redirect flow.`,
          );
        }
        return redirFlow.startAuthorization(ctx);
      },
      async authenticateRedirectCallback(payload) {
        if (!redirFlow) {
          return { ok: false, reason: 'invalid' };
        }
        const result = await redirFlow.authenticateCallback(payload);
        if (result.ok && (!result.identity.externalId || result.identity.externalId.trim() === '')) {
          return { ok: false, reason: 'malformed' };
        }
        return result;
      },
      async authenticateRequest(request) {
        if (!reqFlow) {
          return { ok: false, reason: 'invalid' };
        }
        const result = await reqFlow.authenticateRequest(request);
        if (result.ok && (!result.identity.externalId || result.identity.externalId.trim() === '')) {
          return { ok: false, reason: 'malformed' };
        }
        return result;
      },
      redactCredentialsInput(rawCredentials) {
        return redactCredentialsPayload(fields, rawCredentials);
      },
    };
  }

  if (isCredentialsProvider(adapter)) {
    const fields = adapter.fields.map(sanitizeFieldSchema);
    const adapterPreset = (adapter as { readonly preset?: string }).preset;
    return {
      id: adapter.id,
      kind: 'credentials',
      label: adapter.label,
      ...(adapterPreset !== undefined ? { preset: adapterPreset } : {}),
      raw: adapter,
      supportsCredentials: true,
      supportsRedirect: false,
      supportsRequest: false,
      fields,
      identityHeaderNames: [],
      getOperationalState: (options) => adapter.getOperationalState(options),
      getPublicDescriptor(): GatewayProviderPublicDescriptor {
        return {
          id: adapter.id,
          kind: 'credentials',
          ...(adapter.label !== undefined ? { label: adapter.label } : {}),
          ...(adapterPreset !== undefined ? { preset: adapterPreset } : {}),
          flows: ['credentials'],
          fields,
        };
      },
      async authenticateCredentials(rawCredentials, options) {
        const validated = validateCredentialsAgainstSchema(fields, rawCredentials);
        const result = await adapter.authenticate({
          credentials: validated,
          tenantId: options?.tenantId,
          request: options?.request,
        });
        if (result.ok && (!result.identity.externalId || result.identity.externalId.trim() === '')) {
          return { ok: false, reason: 'malformed' };
        }
        return result;
      },
      async startRedirect() {
        throw new GatewayAuthError(
          'KB_RUNTIME_INPUT_INVALID',
          `Provider "${adapter.id}" does not support redirect flow.`,
        );
      },
      async authenticateRedirectCallback() {
        return { ok: false, reason: 'invalid' };
      },
      async authenticateRequest() {
        return { ok: false, reason: 'invalid' };
      },
      redactCredentialsInput(rawCredentials) {
        return redactCredentialsPayload(fields, rawCredentials);
      },
    };
  }

  if (isRequestProvider(adapter)) {
    const adapterPreset = (adapter as { readonly preset?: string }).preset;
    return {
      id: adapter.id,
      kind: 'request',
      label: adapter.label,
      ...(adapterPreset !== undefined ? { preset: adapterPreset } : {}),
      raw: adapter,
      supportsCredentials: false,
      supportsRedirect: false,
      supportsRequest: true,
      identityHeaderNames: [...adapter.identityHeaderNames],
      upstreamLogoutUrl: adapter.upstreamLogoutUrl,
      getOperationalState: (options) => adapter.getOperationalState(options),
      getPublicDescriptor(): GatewayProviderPublicDescriptor {
        return {
          id: adapter.id,
          kind: 'request',
          ...(adapter.label !== undefined ? { label: adapter.label } : {}),
          ...(adapterPreset !== undefined ? { preset: adapterPreset } : {}),
          flows: ['request'],
          ...(adapter.upstreamLogoutUrl !== undefined
            ? { upstreamLogoutUrl: adapter.upstreamLogoutUrl }
            : {}),
        };
      },
      async authenticateCredentials() {
        return { ok: false, reason: 'invalid' };
      },
      async startRedirect() {
        throw new GatewayAuthError(
          'KB_RUNTIME_INPUT_INVALID',
          `Provider "${adapter.id}" does not support redirect flow.`,
        );
      },
      async authenticateRedirectCallback() {
        return { ok: false, reason: 'invalid' };
      },
      async authenticateRequest(request) {
        const result = await adapter.authenticateRequest(request);
        if (result.ok && (!result.identity.externalId || result.identity.externalId.trim() === '')) {
          return { ok: false, reason: 'malformed' };
        }
        return result;
      },
      redactCredentialsInput(rawCredentials) {
        return redactCredentialsPayload(undefined, rawCredentials);
      },
    };
  }

  // Legacy `IIdentityProvider` (`kind: 'password' | 'redirect'`)
  if (adapter.kind === 'password') {
    const adapterLabel = (adapter as { readonly label?: string }).label;
    return {
      id: adapter.id,
      kind: 'password',
      ...(adapterLabel !== undefined ? { label: adapterLabel } : {}),
      raw: adapter,
      supportsCredentials: true,
      supportsRedirect: false,
      supportsRequest: false,
      fields: LEGACY_PASSWORD_FIELDS,
      identityHeaderNames: [],
      getOperationalState: (options) => adapter.getOperationalState(options),
      getPublicDescriptor(): GatewayProviderPublicDescriptor {
        return {
          id: adapter.id,
          kind: 'password',
          ...(adapterLabel !== undefined ? { label: adapterLabel } : {}),
          flows: ['credentials'],
          fields: LEGACY_PASSWORD_FIELDS,
        };
      },
      async authenticateCredentials(rawCredentials, options) {
        const validated = validateCredentialsAgainstSchema(LEGACY_PASSWORD_FIELDS, rawCredentials);
        const res = await adapter.authenticate(validated, {
          tenantId: options?.tenantId,
          request: options?.request,
        });
        return legacyResultToAdapterResult(res, 'password');
      },
      async startRedirect() {
        throw new GatewayAuthError(
          'KB_RUNTIME_INPUT_INVALID',
          `Provider "${adapter.id}" does not support redirect flow.`,
        );
      },
      async authenticateRedirectCallback() {
        return { ok: false, reason: 'invalid' };
      },
      async authenticateRequest() {
        return { ok: false, reason: 'invalid' };
      },
      redactCredentialsInput(rawCredentials) {
        return redactCredentialsPayload(LEGACY_PASSWORD_FIELDS, rawCredentials);
      },
    };
  }

  // `adapter.kind === 'redirect'`
  const supportsFreshReauth = (adapter as { readonly supportsFreshReauth?: boolean })
    .supportsFreshReauth;
  const adapterLabel = (adapter as { readonly label?: string }).label;
  const adapterPreset = (adapter as { readonly preset?: string }).preset;
  return {
    id: adapter.id,
    kind: 'redirect',
    ...(adapterLabel !== undefined ? { label: adapterLabel } : {}),
    ...(adapterPreset !== undefined ? { preset: adapterPreset } : {}),
    raw: adapter,
    supportsCredentials: false,
    supportsRedirect: true,
    supportsRequest: false,
    ...(supportsFreshReauth !== undefined ? { supportsFreshReauth } : {}),
    identityHeaderNames: [],
    getOperationalState: (options) => adapter.getOperationalState(options),
    getPublicDescriptor(): GatewayProviderPublicDescriptor {
      return {
        id: adapter.id,
        kind: 'redirect',
        ...(adapterLabel !== undefined ? { label: adapterLabel } : {}),
        ...(adapterPreset !== undefined ? { preset: adapterPreset } : {}),
        flows: ['redirect'],
        expectedCallbackMethod: 'GET',
        ...(supportsFreshReauth !== undefined ? { supportsFreshReauth } : {}),
      };
    },
    async authenticateCredentials() {
      return { ok: false, reason: 'invalid' };
    },
    async startRedirect(ctx) {
      return adapter.startAuthorization(ctx);
    },
    async authenticateRedirectCallback(payload) {
      const code = typeof payload.query?.code === 'string' ? payload.query.code : undefined;
      const error = typeof payload.query?.error === 'string' ? payload.query.error : undefined;
      const res = await adapter.authenticate(
        {
          code,
          error,
          redirectUri: payload.redirectUri,
          session: payload.session,
        },
        { tenantId: payload.tenantId },
      );
      return legacyResultToAdapterResult(res, 'redirect');
    },
    async authenticateRequest() {
      return { ok: false, reason: 'invalid' };
    },
    redactCredentialsInput(rawCredentials) {
      return redactCredentialsPayload(undefined, rawCredentials);
    },
  };
}

export class ProviderRegistry {
  private readonly normalized = new Map<string, NormalizedAuthAdapter>();
  private readonly legacyViews = new Map<string, IIdentityProvider>();
  private readonly disposers: Array<() => Promise<void> | void> = [];

  register(provider: IAuthAdapter): void {
    if (this.normalized.has(provider.id)) {
      throw new Error(`provider-registry: id "${provider.id}" is already registered`);
    }
    const maybeDisposable = provider as IAuthAdapter & { dispose?: () => Promise<void> | void };
    if (typeof maybeDisposable.dispose === 'function') {
      this.disposers.push(() => maybeDisposable.dispose!());
    }
    const norm = normalizeAuthAdapter(provider);
    this.normalized.set(provider.id, norm);

    if (isLegacyIdentityProvider(provider)) {
      // Preserve exact referential identity for legacy `IIdentityProvider` instances
      this.legacyViews.set(provider.id, provider);
    } else if (norm.supportsCredentials) {
      // Bridge `ICredentialsIdentityProvider` / composable `credentials` adapters for legacy `login()` callers
      const bridged: IIdentityProvider = {
        id: norm.id,
        kind: 'password',
        getOperationalState: (options) => norm.getOperationalState(options),
        async authenticate(input, options) {
          const res = await norm.authenticateCredentials(input, options);
          if (!res.ok) {
            return {
              ok: false,
              reason:
                res.reason === 'disabled'
                  ? 'disabled'
                  : res.reason === 'unknown'
                    ? 'unknown'
                    : 'invalid',
            };
          }
          return {
            ok: true,
            email: res.identity.email ?? '',
            externalId: res.identity.externalId,
            emailVerified: res.identity.emailVerified,
            username: res.identity.username,
            usernameImmutable: res.identity.usernameImmutable,
            displayName: res.identity.displayName,
            groups: res.identity.groups,
            groupsComplete: res.identity.groupsComplete,
            ...(res.identity.authenticatedAt !== undefined
              ? { authenticatedAt: res.identity.authenticatedAt }
              : {}),
            ...(res.identity.reauthenticated !== undefined
              ? { reauthenticated: res.identity.reauthenticated }
              : {}),
            claims: res.identity.claims,
          } as CoreIdentityResult;
        },
      };
      this.legacyViews.set(provider.id, bridged);
    } else if (norm.supportsRedirect) {
      const bridged: GatewayRedirectIdentityProvider = {
        id: norm.id,
        kind: 'redirect',
        ...(norm.supportsFreshReauth !== undefined
          ? { supportsFreshReauth: norm.supportsFreshReauth }
          : {}),
        getOperationalState: (options) => norm.getOperationalState(options),
        startAuthorization: (ctx) => norm.startRedirect(ctx),
        async authenticate(input, options) {
          const record = (input && typeof input === 'object' ? input : {}) as Record<
            string,
            unknown
          >;
          const res = await norm.authenticateRedirectCallback({
            tenantId: options?.tenantId,
            method: (record.method === 'POST' ? 'POST' : 'GET'),
            redirectUri: typeof record.redirectUri === 'string' ? record.redirectUri : '',
            state: typeof record.state === 'string' ? record.state : '',
            query: record.query as Record<string, string | undefined> | undefined,
            form: record.form as Record<string, string | undefined> | undefined,
            session: record.session as Record<string, unknown> | undefined,
          });
          if (!res.ok) {
            return {
              ok: false,
              reason:
                res.reason === 'disabled'
                  ? 'disabled'
                  : res.reason === 'unknown'
                    ? 'unknown'
                    : 'invalid',
            };
          }
          return {
            ok: true,
            email: res.identity.email ?? '',
            externalId: res.identity.externalId,
            emailVerified: res.identity.emailVerified,
            username: res.identity.username,
            usernameImmutable: res.identity.usernameImmutable,
            displayName: res.identity.displayName,
            groups: res.identity.groups,
            groupsComplete: res.identity.groupsComplete,
            ...(res.identity.authenticatedAt !== undefined
              ? { authenticatedAt: res.identity.authenticatedAt }
              : {}),
            ...(res.identity.reauthenticated !== undefined
              ? { reauthenticated: res.identity.reauthenticated }
              : {}),
            claims: res.identity.claims,
          };
        },
      };
      this.legacyViews.set(provider.id, bridged);
    }
  }

  get(id: string): IIdentityProvider | undefined {
    return this.legacyViews.get(id);
  }

  getAdapter(id: string): NormalizedAuthAdapter | undefined {
    return this.normalized.get(id);
  }

  has(id: string): boolean {
    return this.normalized.has(id);
  }

  async dispose(): Promise<void> {
    await Promise.allSettled(this.disposers.map((fn) => Promise.resolve(fn())));
  }

  list(): ProviderSummary[] {
    return [...this.normalized.values()].map((p) => ({ id: p.id, kind: p.kind }));
  }

  /**
   * Zero-secret public catalog descriptors for `GET /auth/providers` (`S-398.1`).
   */
  listPublicDescriptors(options?: { readonly tenantId?: string }): GatewayProviderPublicDescriptor[] {
    return [...this.normalized.values()].map((p) => p.getPublicDescriptor(options));
  }

  /**
   * Return all registered `request` (trusted reverse-proxy header) adapters.
   */
  listRequestAdapters(): NormalizedAuthAdapter[] {
    return [...this.normalized.values()].filter((p) => p.supportsRequest);
  }

  /**
   * Union of all header names claimed by configured `request` adapters (stripped on untrusted edges).
   */
  claimedIdentityHeaderNames(): string[] {
    const names = new Set<string>();
    for (const adapter of this.normalized.values()) {
      for (const h of adapter.identityHeaderNames) {
        names.add(h.toLowerCase());
      }
    }
    return [...names];
  }

  async operationalList(options?: {
    readonly forceRefresh?: boolean;
    readonly timeoutMs?: number;
  }): Promise<ProviderInfo[]> {
    return Promise.all(
      [...this.normalized.values()].map(async (provider) => ({
        id: provider.id,
        kind: provider.kind,
        operational: options?.forceRefresh
          ? await evaluateLiveOperationalState(provider, { timeoutMs: options.timeoutMs })
          : await safeGetOperationalState(provider, options?.timeoutMs),
      })),
    );
  }
}

const DEFAULT_OPERATIONAL_PROBE_TIMEOUT_MS = 5_000;

async function safeGetOperationalState(
  provider: NormalizedAuthAdapter,
  timeoutMs: number = DEFAULT_OPERATIONAL_PROBE_TIMEOUT_MS,
): Promise<IdentityProviderOperationalState> {
  try {
    return await withTimeout(provider.getOperationalState(), timeoutMs);
  } catch {
    return { state: 'indeterminate', checkedAt: Date.now() };
  }
}

/**
 * Execute a forced live operational probe (`{ forceRefresh: true }`) before
 * entering a DB write transaction (`S-506.8`). Any error, timeout, missing
 * `checkedAt`, or stale `checkedAt < probeStartedAt` is classified
 * `indeterminate` (never counted as proven-operational for anti-lockout).
 */
export async function evaluateLiveOperationalState(
  provider: Pick<NormalizedAuthAdapter, 'getOperationalState'>,
  options: { readonly timeoutMs?: number } = {},
): Promise<IdentityProviderOperationalState> {
  const probeStartedAt = Date.now();
  const timeoutMs = options.timeoutMs ?? DEFAULT_OPERATIONAL_PROBE_TIMEOUT_MS;
  try {
    const state = await withTimeout(provider.getOperationalState({ forceRefresh: true }), timeoutMs);
    if (
      !state ||
      typeof state.checkedAt !== 'number' ||
      !Number.isFinite(state.checkedAt) ||
      state.checkedAt < probeStartedAt
    ) {
      return { state: 'indeterminate', checkedAt: Date.now() };
    }
    return state;
  } catch {
    return { state: 'indeterminate', checkedAt: Date.now() };
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`operational state probe timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}
