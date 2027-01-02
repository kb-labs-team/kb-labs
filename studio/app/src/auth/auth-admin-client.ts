/**
 * @module @kb-labs/studio-app/auth/auth-admin-client
 *
 * Typed API clients and contract shapes for Release 1 authentication admin
 * routes (`/api/v1/admin/auth/*`), IdP group mappings (`/auth/idp-mappings*`),
 * external identities (`/auth/users/:id/identities*`), Owner step-up
 * (`/auth/reauthenticate`), and public invite inspection/SSO activation
 * (`/api/auth/invites/inspect`, `/api/auth/invites/start-sso`).
 */

import { authClient } from './shared-client.js';
import { readGatewaySuccess } from './gateway-client.js';

// ── Shared Types (matching Gateway Milestone 2/3 responses verbatim) ─────────

export type OidcProviderPreset = 'generic' | 'keycloak' | 'google';
export type AuthProviderSource = 'ui' | 'config' | 'builtin';
export type AuthProviderSecretSource = 'encrypted' | 'env' | 'none';
export type ProviderOperationalState = 'operational' | 'unavailable' | 'indeterminate';
export type ProvisioningMode = 'invite-only' | 'jit';
export type InviteAuthMode = 'password' | 'sso-only' | 'any';
export type OidcTokenAuthMethod = 'client_secret_post' | 'client_secret_basic' | 'none';
export type OidcUserInfoMode = 'auto' | 'always' | 'never';

export interface ProviderAssurancePolicy {
  trustDirectoryEmail?: boolean;
  trustDirectoryIdentity?: boolean;
  immutableUsername?: boolean;
  allowVerifiedEmailLinking?: boolean;
}

export interface AuthProviderConflict {
  code?: string;
  message?: string;
}

export interface AdminAuthProviderView {
  id: string;
  type: string;
  kind?: 'password' | 'redirect' | 'credentials' | 'request' | string;
  adapterPackageId?: string;
  issuerOrDirectoryId?: string;
  displayName: string;
  preset?: OidcProviderPreset;
  source: AuthProviderSource;
  enabled: boolean;
  providerNamespaceId?: string;
  issuer?: string;
  clientId?: string;
  secretConfigured: boolean;
  caCertConfigured?: boolean;
  secretSource?: AuthProviderSecretSource;
  secretEnvVar?: string;
  assurance?: ProviderAssurancePolicy;
  config: Record<string, unknown>;
  conflict?: AuthProviderConflict;
  operationalState: ProviderOperationalState;
  checkedAt?: number;
  failure?: 'unreachable' | 'invalid-discovery';
}

export interface AdminProvidersListResponse {
  configRevision: number;
  persistenceWarning?: string;
  canDisablePassword: boolean;
  disablePasswordBlockReason?: string;
  providers: AdminAuthProviderView[];
}

export type OidcSecretMutationInput =
  | { action: 'keep' }
  | { action: 'none' }
  | { action: 'clear' }
  | { action: 'set_encrypted'; value: string }
  | { action: 'set_env'; envVar: string };

export interface CreateOidcProviderPayload {
  providerId: string;
  displayName: string;
  preset?: OidcProviderPreset;
  enabled?: boolean;
  order?: number;
  expectedRevision: number;
  config: Record<string, unknown>;
  secret: OidcSecretMutationInput;
  assurance?: ProviderAssurancePolicy;
}

export interface UpdateAuthProviderPayload {
  expectedRevision: number;
  enabled?: boolean;
  displayName?: string;
  order?: number;
  config?: Record<string, unknown>;
  secret?: OidcSecretMutationInput;
  assurance?: ProviderAssurancePolicy;
}

export interface OidcConnectionCheck {
  id: string;
  label?: string;
  ok: boolean;
  status?: 'ok' | 'warn' | 'fail' | 'skipped';
  message: string;
  latencyMs?: number;
}

export interface OidcConnectionTestResponse {
  ok: boolean;
  checkedAt: number;
  checks: OidcConnectionCheck[];
  discovered?: {
    issuer: string;
    authorizationEndpoint: string;
    tokenEndpoint: string;
    jwksUri: string;
    userinfoEndpoint?: string;
    algorithmsSupported?: string[];
    tokenAuthMethodsSupported?: string[];
  };
}

export interface AuthProvisioningSettings {
  mode: ProvisioningMode;
  allowedDomains?: string[];
  requiredGroups?: string[];
  defaultOrgRoleId?: string;
}

export interface AuthTenantSettingsRecord {
  tenantId: string;
  provisioning: AuthProvisioningSettings;
  autoRedirectSso: boolean;
  updatedBy: string;
  recordedUpdatedAt: number;
}

export interface ProvisioningSettingsResponse {
  configRevision: number;
  settings: AuthTenantSettingsRecord;
}

export interface IdpGroupMappingRecord {
  mappingId: string;
  tenantId: string;
  providerNamespaceId: string;
  externalGroupId: string;
  scopeType: 'organization' | 'project';
  projectId: string;
  roleId: string;
  requireFreshClaims: boolean;
  maxGroupClaimAgeMs: number;
  enabled: boolean;
  revision: number;
  updatedBy: string;
  updatedAt: number;
}

export interface UserIdentityRecord {
  identityId: string;
  tenantId: string;
  userId: string;
  providerNamespaceId: string;
  providerId?: string;
  externalId: string;
  externalEmail?: string;
  externalUsername?: string;
  emailVerified?: boolean;
  conflictStatus?: 'none' | 'email_collision' | string;
  linkedAt?: number;
  lastLoginAt?: number;
}

export interface InviteAllowedProvider {
  id: string;
  label: string;
  preset?: string;
  kind: string;
  operationalState: ProviderOperationalState;
}

export interface InviteInspectResponse {
  valid: true;
  authMode: InviteAuthMode;
  emailHint: string;
  allowedProviders: InviteAllowedProvider[];
  allowPassword: boolean;
  expiresAt: number;
}

// ── Error Inspection Helpers ──────────────────────────────────────────────────

export interface GatewayErrorPayload {
  status?: number;
  code?: string;
  message?: string;
  hint?: string;
  details?: Record<string, unknown>;
}

export function extractGatewayError(err: unknown): GatewayErrorPayload {
  if (!err || typeof err !== 'object') {
    return {};
  }
  const obj = err as {
    status?: number;
    statusCode?: number;
    code?: string;
    message?: string;
    body?: {
      error?: string | {
        code?: string;
        message?: string;
        hint?: string;
        details?: Record<string, unknown>;
      };
    };
  };
  const status = typeof obj.status === 'number' ? obj.status : obj.statusCode;
  const errField = obj.body?.error;
  if (errField && typeof errField === 'object') {
    return {
      status,
      code: errField.code ?? obj.code,
      message: errField.message ?? obj.message,
      hint: errField.hint,
      details: errField.details,
    };
  }
  return {
    status,
    code: obj.code,
    message: typeof errField === 'string' ? errField : obj.message,
  };
}

export function isOwnerStepUpRequiredError(err: unknown): boolean {
  const parsed = extractGatewayError(err);
  if (parsed.code !== 'KB_AUTH_OWNER_PROTECTED') {
    return false;
  }
  return parsed.details?.reason === 'step_up_required';
}

export function isConfigConflictError(err: unknown): boolean {
  return extractGatewayError(err).code === 'KB_AUTH_CONFIG_CONFLICT';
}

// ── Authenticated API Methods ─────────────────────────────────────────────────

export const authAdminClient = {
  async listProviders(): Promise<AdminProvidersListResponse> {
    return authClient.fetch<AdminProvidersListResponse>('/v1/admin/auth/providers');
  },

  async createOidcProvider(
    payload: CreateOidcProviderPayload,
  ): Promise<{ configRevision: number; provider?: AdminAuthProviderView }> {
    return authClient.fetch('/v1/admin/auth/providers', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  async updateProvider(
    providerId: string,
    payload: UpdateAuthProviderPayload,
  ): Promise<{ configRevision: number; provider?: AdminAuthProviderView }> {
    return authClient.fetch(`/v1/admin/auth/providers/${encodeURIComponent(providerId)}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },

  async deleteProvider(
    providerId: string,
    expectedRevision: number,
  ): Promise<{ ok: boolean; configRevision: number }> {
    return authClient.fetch(
      `/v1/admin/auth/providers/${encodeURIComponent(providerId)}?expectedRevision=${encodeURIComponent(String(expectedRevision))}`,
      {
        method: 'DELETE',
        body: JSON.stringify({ expectedRevision }),
      },
    );
  },

  async testOidcProvider(payload: {
    providerId?: string;
    existingProviderId?: string;
    config: Record<string, unknown>;
    secret?: OidcSecretMutationInput;
  }): Promise<OidcConnectionTestResponse> {
    return authClient.fetch<OidcConnectionTestResponse>('/v1/admin/auth/providers/test', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  async getProvisioning(): Promise<ProvisioningSettingsResponse> {
    return authClient.fetch<ProvisioningSettingsResponse>('/v1/admin/auth/provisioning');
  },

  async updateProvisioning(payload: {
    expectedRevision: number;
    provisioning: AuthProvisioningSettings;
    autoRedirectSso?: boolean;
  }): Promise<ProvisioningSettingsResponse> {
    return authClient.fetch<ProvisioningSettingsResponse>('/v1/admin/auth/provisioning', {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },

  async listIdpMappings(): Promise<IdpGroupMappingRecord[]> {
    const res = await authClient.fetch<{ mappings?: IdpGroupMappingRecord[] } | IdpGroupMappingRecord[]>(
      '/auth/idp-mappings',
    );
    if (Array.isArray(res)) {
      return res;
    }
    return Array.isArray(res?.mappings) ? res.mappings : [];
  },

  async createIdpMapping(payload: {
    providerNamespaceId: string;
    externalGroupId: string;
    scopeType: 'organization' | 'project';
    projectId?: string;
    roleId: string;
    enabled?: boolean;
    requireFreshClaims?: boolean;
    maxGroupClaimAgeMs?: number;
  }): Promise<IdpGroupMappingRecord> {
    return authClient.fetch<IdpGroupMappingRecord>('/auth/idp-mappings', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  async updateIdpMapping(
    mappingId: string,
    payload: {
      roleId?: string;
      enabled?: boolean;
      requireFreshClaims?: boolean;
      maxGroupClaimAgeMs?: number;
    },
  ): Promise<IdpGroupMappingRecord> {
    return authClient.fetch<IdpGroupMappingRecord>(
      `/auth/idp-mappings/${encodeURIComponent(mappingId)}`,
      {
        method: 'PUT',
        body: JSON.stringify(payload),
      },
    );
  },

  async deleteIdpMapping(mappingId: string): Promise<void> {
    await authClient.fetch<unknown>(`/auth/idp-mappings/${encodeURIComponent(mappingId)}`, {
      method: 'DELETE',
    });
  },

  async listUserIdentities(userId: string): Promise<UserIdentityRecord[]> {
    const res = await authClient.fetch<{ identities?: UserIdentityRecord[] } | UserIdentityRecord[]>(
      `/auth/users/${encodeURIComponent(userId)}/identities`,
    );
    if (Array.isArray(res)) {
      return res;
    }
    return Array.isArray(res?.identities) ? res.identities : [];
  },

  async linkUserIdentity(
    userId: string,
    payload: { linkProofToken: string },
  ): Promise<UserIdentityRecord> {
    return authClient.fetch<UserIdentityRecord>(
      `/auth/users/${encodeURIComponent(userId)}/identities`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    );
  },

  async unlinkUserIdentity(userId: string, identityId: string): Promise<void> {
    await authClient.fetch<unknown>(
      `/auth/users/${encodeURIComponent(userId)}/identities/${encodeURIComponent(identityId)}`,
      { method: 'DELETE' },
    );
  },

  async reauthenticatePassword(password: string): Promise<{ ownerStepUpUntil?: number }> {
    return authClient.fetch<{ ownerStepUpUntil?: number }>('/auth/reauthenticate', {
      method: 'POST',
      body: JSON.stringify({ password }),
    });
  },
};

// ── Public Invite Endpoints (`S-506.13`) ──────────────────────────────────────

export async function inspectInviteToken(
  token: string,
  fetchFn: typeof fetch = globalThis.fetch,
): Promise<{ ok: true; data: InviteInspectResponse } | { ok: false; status: number; code?: string; message?: string }> {
  const res = await fetchFn('/api/auth/invites/inspect', {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token }),
  });
  if (!res.ok) {
    let code: string | undefined;
    let message: string | undefined;
    try {
      const body = (await res.json()) as { error?: { code?: string; message?: string } };
      code = body?.error?.code;
      message = body?.error?.message;
    } catch {
      // ignore non-JSON body
    }
    return { ok: false, status: res.status, code, message };
  }
  const data = await readGatewaySuccess<InviteInspectResponse>(res);
  return { ok: true, data };
}

export async function startInviteSso(
  token: string,
  providerId: string,
  fetchFn: typeof fetch = globalThis.fetch,
): Promise<{ ok: true; redirectUrl: string } | { ok: false; status: number; message?: string }> {
  const res = await fetchFn('/api/auth/invites/start-sso', {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token, providerId }),
  });
  if (!res.ok) {
    let message: string | undefined;
    try {
      const body = (await res.json()) as { error?: { message?: string } };
      message = body?.error?.message;
    } catch {
      // ignore non-JSON body
    }
    return { ok: false, status: res.status, message };
  }
  const data = await readGatewaySuccess<{ redirectUrl: string }>(res);
  return { ok: true, redirectUrl: data.redirectUrl };
}
