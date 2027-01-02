/**
 * @module @kb-labs/gateway-auth/rbac-errors
 *
 * Catalogued ADR-0049 error types and INV-08 secret redaction helpers
 * used across authentication adapters, account resolution, IAM guards,
 * break-glass recovery, and unified PDP evaluation.
 */

export type GatewayAuthCatalogCode =
  | 'KB_AUTH_FORBIDDEN'
  | 'KB_AUTH_REQUIRED'
  | 'KB_AUTH_INVALID_CREDENTIALS'
  | 'KB_AUTH_INVALID_CURRENT_PASSWORD'
  | 'KB_AUTH_INVALID_INVITE'
  | 'KB_AUTH_INVALID_PASSWORD_RESET'
  | 'KB_AUTH_LAST_ADMIN'
  | 'KB_AUTH_LOCKED_OUT'
  | 'KB_AUTH_IDENTITY_CONFLICT'
  | 'KB_AUTH_OWNER_PROTECTED'
  | 'KB_AUTH_CONFIG_CONFLICT'
  | 'KB_AUTH_CONFIG_SYNC_FAILED'
  | 'KB_AUTH_CONFIG_MANAGED'
  | 'KB_AUTH_OWNER_LOCKOUT_PREVENTED'
  | 'KB_AUTH_LAST_METHOD_LOCKOUT'
  | 'KB_AUTH_VAULT_KEY_MISSING'
  | 'KB_AUTH_PRIVILEGE_ESCALATION'
  | 'KB_AUTH_PROJECT_SCOPE_REQUIRED'
  | 'KB_AUTH_RECOVERY_INVALID'
  | 'KB_AUTH_SESSION_REVOKED'
  | 'KB_AUTH_TOKEN_EXPIRED'
  | 'KB_AUTH_USER_INACTIVE'
  | 'KB_RUNTIME_INPUT_INVALID'
  | 'KB_RUNTIME_RESOURCE_NOT_FOUND'
  | 'KB_UPDATE_CONFLICT'
  | 'KB_ADAPTER_MANIFEST_LOAD'
  | 'KB_ADAPTER_NOT_INSTALLED'
  | 'KB_ADAPTER_OPERATION_FAILED'
  | 'KB_ADAPTER_SLOT_MISMATCH';

const HTTP_STATUS_BY_CODE: Readonly<Record<GatewayAuthCatalogCode, number>> = Object.freeze({
  KB_AUTH_FORBIDDEN: 403,
  KB_AUTH_REQUIRED: 401,
  KB_AUTH_INVALID_CREDENTIALS: 401,
  KB_AUTH_INVALID_CURRENT_PASSWORD: 400,
  KB_AUTH_INVALID_INVITE: 422,
  KB_AUTH_INVALID_PASSWORD_RESET: 400,
  KB_AUTH_LAST_ADMIN: 409,
  KB_AUTH_LOCKED_OUT: 500,
  KB_AUTH_IDENTITY_CONFLICT: 403,
  KB_AUTH_OWNER_PROTECTED: 409,
  KB_AUTH_CONFIG_CONFLICT: 409,
  KB_AUTH_CONFIG_SYNC_FAILED: 503,
  KB_AUTH_CONFIG_MANAGED: 409,
  KB_AUTH_OWNER_LOCKOUT_PREVENTED: 409,
  KB_AUTH_LAST_METHOD_LOCKOUT: 409,
  KB_AUTH_VAULT_KEY_MISSING: 500,
  KB_AUTH_PRIVILEGE_ESCALATION: 403,
  KB_AUTH_PROJECT_SCOPE_REQUIRED: 400,
  KB_AUTH_RECOVERY_INVALID: 401,
  KB_AUTH_SESSION_REVOKED: 401,
  KB_AUTH_TOKEN_EXPIRED: 401,
  KB_AUTH_USER_INACTIVE: 401,
  KB_RUNTIME_INPUT_INVALID: 400,
  KB_RUNTIME_RESOURCE_NOT_FOUND: 404,
  KB_UPDATE_CONFLICT: 409,
  KB_ADAPTER_MANIFEST_LOAD: 422,
  KB_ADAPTER_NOT_INSTALLED: 500,
  KB_ADAPTER_OPERATION_FAILED: 500,
  KB_ADAPTER_SLOT_MISMATCH: 500,
});

export interface GatewayAuthErrorDetails {
  readonly actualVersion?: string;
  readonly adapterPkg?: string;
  readonly configuredId?: string;
  readonly dependency?: string;
  readonly deviceStatus?: string;
  readonly expectedRevision?: number;
  readonly currentRevision?: number;
  readonly expectedVersion?: string;
  readonly field?: string;
  readonly forbiddenDependency?: string;
  readonly maxBytes?: number;
  readonly maxLength?: number;
  readonly minimumAssurance?: string;
  readonly missingKeys?: string;
  readonly offendingPermission?: string;
  readonly operation?: string;
  readonly packageName?: string;
  readonly permission?: string;
  readonly principalKind?: string;
  readonly projectId?: string;
  readonly providerId?: string;
  readonly providerNamespaceId?: string;
  readonly reason?: string;
  readonly retryAfterSec?: number;
  readonly returnedId?: string;
  readonly roleId?: string;
  readonly scope?: string;
  readonly scriptHook?: string;
  readonly subdependency?: string;
  readonly tenantCount?: number;
  readonly tenantId?: string;
  readonly version?: string;
}

export interface GatewayAuthErrorOptions {
  readonly httpStatus?: number;
  readonly details?: GatewayAuthErrorDetails;
  readonly hint?: string;
  readonly cause?: unknown;
}

export class GatewayAuthError extends Error {
  public override readonly name = 'GatewayAuthError';
  public readonly code: GatewayAuthCatalogCode;
  public readonly httpStatus: number;
  public readonly statusCode: number;
  public readonly details?: GatewayAuthErrorDetails;
  public readonly hint?: string;

  constructor(
    errorCode: GatewayAuthCatalogCode,
    message: string,
    options: GatewayAuthErrorOptions = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.code = errorCode;
    const status = options.httpStatus ?? HTTP_STATUS_BY_CODE[errorCode];
    this.httpStatus = status;
    this.statusCode = status;
    this.details = options.details ? redactSensitiveRecord(options.details) : undefined;
    this.hint = options.hint;
  }
}

const SENSITIVE_KEY_PATTERN =
  /^(?:password|currentpassword|newpassword|otp|passcode|totp|secret|clientsecret|token|accesstoken|refreshtoken|idtoken|activationtoken|recoverycode|rawcode|privatekey|codeverifier|assertion|samlresponse)$/i;

export const REDACTED_VALUE = '[REDACTED]' as const;

export function isSensitiveFieldName(key: string): boolean {
  const compact = key.replace(/[_-]/g, '');
  return SENSITIVE_KEY_PATTERN.test(compact);
}

export function redactSensitiveValue(
  value: unknown,
  extraSecretKeys?: ReadonlySet<string>,
  depth = 0,
): unknown {
  if (depth > 6 || value === null || value === undefined) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveValue(item, extraSecretKeys, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isSensitiveFieldName(k) || extraSecretKeys?.has(k)) {
        out[k] = REDACTED_VALUE;
      } else {
        out[k] = redactSensitiveValue(v, extraSecretKeys, depth + 1);
      }
    }
    return out;
  }
  return value;
}

export function redactSensitiveRecord<T extends object>(
  record: Readonly<T>,
  extraSecretKeys?: ReadonlySet<string>,
): T {
  return redactSensitiveValue(record, extraSecretKeys, 0) as T;
}
