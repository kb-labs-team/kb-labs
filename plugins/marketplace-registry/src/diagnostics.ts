import { createErrorEnvelope } from '@kb-labs/sdk';
import { GatewayApiError } from '@kb-labs/sdk/gateway';

const AUTHOR_HANDLE_RE = /^[a-z][a-z0-9-]{0,30}[a-z0-9]$/;
const HUB_PAT_RE = /^kbl_pat_[A-Za-z0-9_-]{20,}$/;
const RECOVERY_CODE_RE = /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/;
const ARCHIVE_ERROR_CODES = new Set([
  'ARCHIVE_INVALID',
  'INVALID_MANIFEST',
  'INVALID_METADATA',
  'TARBALL_TOO_LARGE',
]);
const FORBIDDEN_ERROR_CODES = new Set([
  'KB_AUTH_FORBIDDEN',
  'PUBLISHER_PERMISSION_REQUIRED',
  'FORBIDDEN',
]);

export const RESERVED_AUTHOR_HANDLES: ReadonlySet<string> = new Set([
  'kb-labs',
  'kblabs',
  'kb',
  'core',
  'sdk',
  'official',
  'system',
  'admin',
  'root',
  'registry',
  'marketplace',
]);

export function canonicalizeAuthorHandle(raw: string): string {
  return raw.trim().toLowerCase();
}

export function validateLocalAuthorHandle(raw: string): string | null {
  const handle = canonicalizeAuthorHandle(raw);
  if (!handle) {
    return 'author handle is required';
  }
  if (RESERVED_AUTHOR_HANDLES.has(handle)) {
    return `author handle "${handle}" is reserved`;
  }
  if (!AUTHOR_HANDLE_RE.test(handle)) {
    return 'author handle must be 2-32 chars, lowercase a-z 0-9 -, start with a letter, and end with a letter or digit';
  }
  return null;
}

export interface HubAuthRequiredOptions {
  readonly expired?: boolean;
  readonly handle?: string;
}

/**
 * Anti-confusion `KB_AUTH_REQUIRED` error explaining that Hub publisher
 * accounts are separate from Platform accounts (`kb auth status`).
 */
export function hubAuthRequiredError(
  origin: string,
  options: HubAuthRequiredOptions = {},
): GatewayApiError {
  const handleArg = options.handle ? ` --handle ${options.handle}` : ' --handle <your-handle>';
  const message = options.expired
    ? `Your saved KB Labs Hub publisher token for ${origin} has expired.`
    : `Not signed in to KB Labs Hub Registry ${origin}.`;
  const hint =
    `Hub publisher accounts are separate from your Platform account (check \`kb auth status\`). `
    + `To authenticate for ${origin}, run \`kb hub auth register --registry ${origin}${handleArg}\` `
    + `or \`kb hub auth login --registry ${origin}${handleArg}\` `
    + `(or pass --token-stdin / set KB_REGISTRY_TOKEN).`;

  return new GatewayApiError(
    createErrorEnvelope('KB_AUTH_REQUIRED', {
      message,
      hint,
      details: {
        gatewayUrl: origin,
        reason: options.expired ? 'expired' : 'missing',
      },
    }),
  );
}

export function registryTransportError(
  origin: string,
  kind: 'unreachable' | 'timeout' | 'malformed',
  detail?: string,
): GatewayApiError {
  const message =
    kind === 'timeout'
      ? `Registry request to ${origin} timed out.`
      : kind === 'malformed'
        ? `Registry ${origin} returned an invalid or unexpected response${detail ? ` (${detail})` : ''}.`
        : `Could not reach KB Labs Registry ${origin}${detail ? ` (${detail})` : ''}.`;
  const hint =
    kind === 'malformed'
      ? 'This is a server/proxy response error, not a login failure. Verify the --registry URL points to a KB Labs Hub Registry endpoint.'
      : 'Check network connectivity and the --registry URL. This is a connectivity issue, not an authentication failure.';

  return new GatewayApiError(
    createErrorEnvelope('KB_MARKETPLACE_TRANSPORT_FAILED', {
      message,
      hint,
      details: { package: origin, scope: 'registry' },
    }),
  );
}

export interface ValidatedHubAuthPayload {
  userId: string;
  tenantId?: string;
  handle: string;
  token: string;
  tokenId: string;
  expiresAt?: number;
  scopes: string[];
  recoveryCodes?: string[];
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Runtime-validate Hub auth JSON responses BEFORE writing `~/.kb/tokens.json`
 * or recovery code files so malformed 2xx payloads can never overwrite valid
 * saved credentials.
 */
export function validateHubAuthResponse(
  origin: string,
  expectedHandle: string,
  raw: unknown,
  options: { readonly requireRecoveryCodes: boolean },
): ValidatedHubAuthPayload {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw registryTransportError(origin, 'malformed', 'expected JSON object');
  }
  const obj = raw as Record<string, unknown>;
  const expected = canonicalizeAuthorHandle(expectedHandle);

  if (!isNonEmptyString(obj.userId)) {
    throw registryTransportError(origin, 'malformed', 'missing userId');
  }
  if (!isNonEmptyString(obj.tokenId)) {
    throw registryTransportError(origin, 'malformed', 'missing tokenId');
  }
  if (!isNonEmptyString(obj.token) || !HUB_PAT_RE.test(obj.token)) {
    throw registryTransportError(origin, 'malformed', 'invalid token format');
  }
  if (!isNonEmptyString(obj.handle) || canonicalizeAuthorHandle(obj.handle) !== expected) {
    throw registryTransportError(origin, 'malformed', 'handle mismatch');
  }
  if (
    !Array.isArray(obj.scopes)
    || obj.scopes.length === 0
    || !obj.scopes.every((s) => isNonEmptyString(s))
    || !obj.scopes.includes('registry:publish')
  ) {
    throw registryTransportError(origin, 'malformed', 'invalid scopes');
  }
  if (
    obj.expiresAt !== undefined
    && (typeof obj.expiresAt !== 'number' || !Number.isFinite(obj.expiresAt) || obj.expiresAt <= 0)
  ) {
    throw registryTransportError(origin, 'malformed', 'invalid expiresAt');
  }

  let recoveryCodes: string[] | undefined;
  if (options.requireRecoveryCodes) {
    if (
      !Array.isArray(obj.recoveryCodes)
      || obj.recoveryCodes.length !== 8
      || !obj.recoveryCodes.every((c) => isNonEmptyString(c) && RECOVERY_CODE_RE.test(c.trim().toUpperCase()))
      || new Set(obj.recoveryCodes.map((c) => c.trim().toUpperCase())).size !== 8
    ) {
      throw registryTransportError(origin, 'malformed', 'expected 8 distinct valid recovery codes');
    }
    recoveryCodes = obj.recoveryCodes.map((c) => c.trim().toUpperCase());
  }

  return {
    userId: obj.userId,
    ...(isNonEmptyString(obj.tenantId) ? { tenantId: obj.tenantId } : {}),
    handle: canonicalizeAuthorHandle(obj.handle),
    token: obj.token,
    tokenId: obj.tokenId,
    ...(typeof obj.expiresAt === 'number' ? { expiresAt: obj.expiresAt } : {}),
    scopes: [...obj.scopes],
    ...(recoveryCodes ? { recoveryCodes } : {}),
  };
}

interface RemoteErrorShape {
  code?: string;
  message?: string;
  hint?: string;
  details?: Record<string, unknown>;
}

function extractRemoteError(payload: unknown): RemoteErrorShape | undefined {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return undefined;
  }
  const obj = payload as Record<string, unknown>;
  const nested = obj.error;
  if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
    const errObj = nested as Record<string, unknown>;
    return {
      code: typeof errObj.code === 'string' ? errObj.code : undefined,
      message: typeof errObj.message === 'string' ? errObj.message : undefined,
      hint: typeof errObj.hint === 'string' ? errObj.hint : undefined,
      details:
        errObj.details && typeof errObj.details === 'object' && !Array.isArray(errObj.details)
          ? (errObj.details as Record<string, unknown>)
          : undefined,
    };
  }
  if (typeof obj.code === 'string' || typeof obj.message === 'string') {
    return {
      code: typeof obj.code === 'string' ? obj.code : undefined,
      message: typeof obj.message === 'string' ? obj.message : undefined,
      hint: typeof obj.hint === 'string' ? obj.hint : undefined,
    };
  }
  return undefined;
}

/**
 * Convert a non-2xx HTTP response from Gateway/Registry into a structured
 * `GatewayApiError` with anti-confusion hints and zero secret leakage.
 */
export function classifyRegistryHttpError(
  status: number,
  origin: string,
  pathName: string,
  payload: unknown,
  options: { handle?: string } = {},
): GatewayApiError {
  const remote = extractRemoteError(payload);
  const remoteCode = remote?.code;
  const remoteMessage = remote?.message;
  const remoteHint = remote?.hint;
  const handleHint = options.handle ? ` --author ${options.handle}` : ' --author <your-handle>';

  if (remoteCode === 'OFFICIAL_NAMESPACE_FORBIDDEN') {
    const scaffoldHint = `Scaffold your package under your own handle instead: \`kb scaffold run plugin <name> --mode standalone${handleHint}\`.`;
    const hint = remoteHint
      ? (remoteHint.includes('--author') ? remoteHint : `${remoteHint} ${scaffoldHint}`)
      : scaffoldHint;
    return new GatewayApiError(
      createErrorEnvelope('KB_AUTH_FORBIDDEN', {
        message:
          remoteMessage
          ?? 'Publishing under the reserved @kb-labs/* official namespace requires official publisher authorization.',
        hint,
        details: { permission: 'registry:official', httpStatus: String(status) },
      }),
    );
  }

  if (remoteCode === 'INVALID_CHANNEL') {
    return new GatewayApiError(
      createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
        message: remoteMessage ?? 'Invalid release channel.',
        hint: remoteHint ?? "Use one of: 'stable', 'canary', 'candidate'.",
        details: { field: 'channel' },
      }),
    );
  }

  if (remoteCode && ARCHIVE_ERROR_CODES.has(remoteCode)) {
    return new GatewayApiError(
      createErrorEnvelope('KB_MARKETPLACE_PACKAGE_INVALID', {
        message: remoteMessage ?? `Package archive failed Registry validation (${remoteCode}).`,
        hint:
          remoteHint
          ?? 'Rebuild the package, remove any unresolved `workspace:*` dependencies, and verify `package.json` entrypoints before publishing again.',
      }),
    );
  }

  if (remoteCode === 'VERSION_ALREADY_EXISTS') {
    return new GatewayApiError(
      createErrorEnvelope('KB_MARKETPLACE_VERSION_IMMUTABLE', {
        message: remoteMessage ?? 'This version already exists. Published versions are immutable.',
        hint: remoteHint ?? 'Bump the version in package.json and run `kb hub publish` again.',
        details: { installedVersion: 'published', package: pathName, scope: 'registry' },
      }),
    );
  }

  if (remoteCode === 'KB_MARKETPLACE_IDENTITY_RESERVED' || status === 409) {
    return new GatewayApiError(
      createErrorEnvelope('KB_MARKETPLACE_IDENTITY_RESERVED', {
        message: remoteMessage ?? `Registry conflict on ${pathName} (HTTP 409).`,
        hint: remoteHint ?? 'Choose a different handle or sign in with `kb hub auth login` if you own it.',
      }),
    );
  }

  if (remoteCode === 'QUOTA_EXCEEDED') {
    return new GatewayApiError(
      createErrorEnvelope('KB_MARKETPLACE_PACKAGE_INVALID', {
        message: remoteMessage ?? 'Registry quota exceeded for this account or package.',
        hint:
          remoteHint
          ?? 'Remove unnecessary artifacts or contact the Registry operator to request a higher quota.',
      }),
    );
  }

  if (remoteCode === 'REGISTRY_CAPACITY_EXCEEDED' || status === 507) {
    return new GatewayApiError(
      createErrorEnvelope('KB_SERVICE_UNAVAILABLE', {
        message: remoteMessage ?? `Registry ${origin} has reached its storage capacity limit (HTTP 507).`,
        hint: remoteHint ?? 'Publishing is temporarily paused while storage capacity is expanded.',
        details: { service: 'hub-registry' },
      }),
    );
  }

  if (remoteCode === 'REGISTRY_PUBLISH_SUSPENDED' || remoteCode === 'KB_SERVICE_UNAVAILABLE' || status === 503) {
    return new GatewayApiError(
      createErrorEnvelope('KB_SERVICE_UNAVAILABLE', {
        message: remoteMessage ?? `Registry service ${origin} is temporarily unavailable (HTTP 503).`,
        hint: remoteHint ?? 'Please retry later.',
        details: { service: typeof remote?.details?.service === 'string' ? remote.details.service : 'hub-registry' },
      }),
    );
  }

  if (status === 401 || remoteCode === 'KB_AUTH_REQUIRED') {
    return new GatewayApiError(
      createErrorEnvelope('KB_AUTH_REQUIRED', {
        message:
          remoteMessage
          ?? `Authentication failed for KB Labs Hub Registry ${origin} (HTTP ${status}).`,
        hint:
          remoteHint
          ?? `Hub publisher accounts are separate from Platform accounts (\`kb auth status\`). Run \`kb hub auth login --registry ${origin}\` or \`kb hub auth recover --registry ${origin}\`.`,
        details: {
          gatewayUrl: origin,
          reason: typeof remote?.details?.reason === 'string' ? remote.details.reason : 'invalid',
        },
      }),
    );
  }

  if (status === 403 || (remoteCode && FORBIDDEN_ERROR_CODES.has(remoteCode))) {
    return new GatewayApiError(
      createErrorEnvelope('KB_AUTH_FORBIDDEN', {
        message:
          remoteMessage
          ?? `Registry ${origin} denied this request (HTTP 403). Your Hub token may lack \`registry:publish\` or belong to a different handle.`,
        hint:
          remoteHint
          ?? `Check your active Hub account with \`kb hub auth status --registry ${origin}\` and confirm the token has \`registry:publish\` scope for this handle.`,
        details: { permission: 'registry:publish', httpStatus: String(status) },
      }),
    );
  }

  if (status === 429 || remoteCode === 'KB_RUNTIME_RATE_LIMITED' || remoteCode === 'RATE_LIMITED') {
    const rawRetry =
      typeof remote?.details?.retryAfter === 'string'
        ? remote.details.retryAfter
        : typeof (payload as { retryAfter?: unknown } | null)?.retryAfter === 'number'
          ? String((payload as { retryAfter: number }).retryAfter)
          : '60';
    return new GatewayApiError(
      createErrorEnvelope('KB_RUNTIME_RATE_LIMITED', {
        message: remoteMessage ?? 'Too many requests to Registry. Please wait and try again.',
        hint: remoteHint ?? `Retry after ${rawRetry}s.`,
        details: { retryAfter: rawRetry },
      }),
    );
  }

  if (status === 400 || remoteCode === 'KB_RUNTIME_INPUT_INVALID') {
    return new GatewayApiError(
      createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
        message: remoteMessage ?? `Invalid request to ${pathName} (HTTP 400).`,
        ...(remoteHint ? { hint: remoteHint } : {}),
        ...(typeof remote?.details?.field === 'string' ? { details: { field: remote.details.field } } : {}),
      }),
    );
  }

  return new GatewayApiError(
    createErrorEnvelope('KB_RUNTIME_UNEXPECTED', {
      message: remoteMessage ?? `Registry ${pathName} failed (HTTP ${status}).`,
      ...(remoteHint ? { hint: remoteHint } : {}),
    }),
  );
}

/**
 * Format a one-time recovery code block (for interactive text mode or 0600 file).
 */
export function formatRecoveryCodesBlock(codes: readonly string[]): string {
  const lines = [
    '',
    'IMPORTANT: Save these 8 single-use recovery codes now.',
    'They are displayed ONCE and cannot be retrieved again.',
    '',
    ...codes.map((code, idx) => `  ${idx + 1}. ${code}`),
    '',
  ];
  return lines.join('\n');
}
