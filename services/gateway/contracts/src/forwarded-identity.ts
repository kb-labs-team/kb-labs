import { createHash, timingSafeEqual } from 'node:crypto';
import { AuthContextSchema, type AuthContext } from './auth.js';

export const INTERNAL_SECRET_HEADER = 'x-internal-secret';

export const FORWARDED_IDENTITY_HEADER_NAMES = [
  'x-kb-auth-type',
  'x-kb-auth-user-id',
  'x-kb-auth-token-id',
  'x-kb-auth-namespace-id',
  'x-kb-auth-tier',
  'x-kb-auth-permissions',
  'x-kb-auth-source',
  'x-kb-auth-project-id',
  'x-kb-auth-app-id',
  'x-kb-auth-assurance',
  'x-kb-auth-policy-revision',
  'x-kb-auth-valid-until',
  'x-kb-auth-pat-projects',
  'x-kb-auth-pat-permissions',
  'x-kb-auth-automation-id',
] as const;

const [
  TYPE_HEADER,
  USER_ID_HEADER,
  TOKEN_ID_HEADER,
  NAMESPACE_ID_HEADER,
  TIER_HEADER,
  PERMISSIONS_HEADER,
  SOURCE_HEADER,
  PROJECT_ID_HEADER,
  APP_ID_HEADER,
  ASSURANCE_HEADER,
  POLICY_REVISION_HEADER,
  VALID_UNTIL_HEADER,
  PAT_PROJECTS_HEADER,
  PAT_PERMISSIONS_HEADER,
  AUTOMATION_ID_HEADER,
] = FORWARDED_IDENTITY_HEADER_NAMES;

export type ForwardedIdentityHeaders = Readonly<
  Record<string, string | string[] | undefined>
>;

export type ForwardedIdentityResult =
  | { kind: 'identity'; auth: AuthContext }
  | { kind: 'service' }
  | { kind: 'rejected' };

function header(headers: ForwardedIdentityHeaders, name: string): string | undefined {
  const value = headers[name];
  return typeof value === 'string' ? value : undefined;
}

function secretMatches(expected: string, received: string | undefined): boolean {
  if (!received) { return false; }
  const expectedDigest = createHash('sha256').update(expected).digest();
  const receivedDigest = createHash('sha256').update(received).digest();
  return timingSafeEqual(expectedDigest, receivedDigest);
}

function parseJsonHeader(raw: string | undefined): { ok: true; value: unknown } | { ok: false } {
  if (raw === undefined) { return { ok: true, value: undefined }; }
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false };
  }
}

function parseNumericHeader(raw: string | undefined): { ok: true; value: number | undefined } | { ok: false } {
  if (raw === undefined) { return { ok: true, value: undefined }; }
  if (raw.trim() === '') { return { ok: false }; }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) { return { ok: false }; }
  return { ok: true, value: parsed };
}

/** Encode the gateway-resolved identity for a trusted internal service request. */
export function forwardedIdentityHeaders(
  auth: AuthContext | undefined,
  secret: string | undefined,
): Record<string, string> {
  if (!secret) { return {}; }
  const headers: Record<string, string> = { [INTERNAL_SECRET_HEADER]: secret };
  if (!auth) { return headers; }
  headers[TYPE_HEADER] = auth.type;
  if (auth.source !== undefined) { headers[SOURCE_HEADER] = auth.source; }
  if (auth.assurance !== undefined) { headers[ASSURANCE_HEADER] = auth.assurance; }
  headers[USER_ID_HEADER] = auth.userId;
  if (auth.tokenId !== undefined) { headers[TOKEN_ID_HEADER] = auth.tokenId; }
  headers[NAMESPACE_ID_HEADER] = auth.namespaceId;
  if (auth.projectId !== undefined) { headers[PROJECT_ID_HEADER] = auth.projectId; }
  if (auth.appId !== undefined) { headers[APP_ID_HEADER] = auth.appId; }
  if (auth.automationId !== undefined) { headers[AUTOMATION_ID_HEADER] = auth.automationId; }
  headers[TIER_HEADER] = auth.tier;
  headers[PERMISSIONS_HEADER] = JSON.stringify(auth.permissions);
  if (auth.policyRevision !== undefined) {
    headers[POLICY_REVISION_HEADER] = String(auth.policyRevision);
  }
  if (auth.authorityValidUntil !== undefined) {
    headers[VALID_UNTIL_HEADER] = String(auth.authorityValidUntil);
  }
  if (auth.patAllowedProjectIds !== undefined) {
    headers[PAT_PROJECTS_HEADER] = JSON.stringify(auth.patAllowedProjectIds);
  }
  if (auth.patAllowedPermissions !== undefined) {
    headers[PAT_PERMISSIONS_HEADER] = JSON.stringify(auth.patAllowedPermissions);
  }
  return headers;
}

/** Remove all client-supplied internal identity material before gateway auth. */
export function stripForwardedIdentityHeaders(
  headers: Record<string, unknown>,
): void {
  delete headers[INTERNAL_SECRET_HEADER];
  for (const name of FORWARDED_IDENTITY_HEADER_NAMES) { delete headers[name]; }
  for (const key of Object.keys(headers)) {
    const lower = key.toLowerCase();
    if (lower === INTERNAL_SECRET_HEADER || lower.startsWith('x-kb-auth-')) {
      delete headers[key];
    }
  }
}

/** Decode a trusted gateway identity, or a service-only internal request. */
export function readForwardedIdentity(
  headers: ForwardedIdentityHeaders,
  secret: string | undefined,
): ForwardedIdentityResult {
  if (!secret || !secretMatches(secret, header(headers, INTERNAL_SECRET_HEADER))) {
    return { kind: 'rejected' };
  }

  const hasIdentity = FORWARDED_IDENTITY_HEADER_NAMES.some((name) => headers[name] !== undefined);
  if (!hasIdentity) { return { kind: 'service' }; }

  const permissions = parseJsonHeader(header(headers, PERMISSIONS_HEADER));
  const patAllowedProjectIds = parseJsonHeader(header(headers, PAT_PROJECTS_HEADER));
  const patAllowedPermissions = parseJsonHeader(header(headers, PAT_PERMISSIONS_HEADER));
  const policyRevision = parseNumericHeader(header(headers, POLICY_REVISION_HEADER));
  const authorityValidUntil = parseNumericHeader(header(headers, VALID_UNTIL_HEADER));

  if (
    !permissions.ok ||
    !patAllowedProjectIds.ok ||
    !patAllowedPermissions.ok ||
    !policyRevision.ok ||
    !authorityValidUntil.ok
  ) {
    return { kind: 'rejected' };
  }

  const parsed = AuthContextSchema.safeParse({
    type: header(headers, TYPE_HEADER),
    source: header(headers, SOURCE_HEADER),
    assurance: header(headers, ASSURANCE_HEADER),
    userId: header(headers, USER_ID_HEADER),
    tokenId: header(headers, TOKEN_ID_HEADER),
    namespaceId: header(headers, NAMESPACE_ID_HEADER),
    projectId: header(headers, PROJECT_ID_HEADER),
    appId: header(headers, APP_ID_HEADER),
    automationId: header(headers, AUTOMATION_ID_HEADER),
    tier: header(headers, TIER_HEADER),
    permissions: permissions.value,
    policyRevision: policyRevision.value,
    authorityValidUntil: authorityValidUntil.value,
    patAllowedProjectIds: patAllowedProjectIds.value,
    patAllowedPermissions: patAllowedPermissions.value,
  });
  return parsed.success ? { kind: 'identity', auth: parsed.data } : { kind: 'rejected' };
}
