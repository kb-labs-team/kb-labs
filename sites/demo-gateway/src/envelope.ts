/**
 * Canonical UX success and error envelopes matching
 * `@kb-labs/core-platform/ux-result` and `shared/http/src/auth-error.ts`.
 *
 * Uses zero external runtime dependencies so the demo gateway builds and runs
 * standalone with Node 24 built-ins only.
 */

export type DemoErrorArea =
  | 'install'
  | 'host'
  | 'auth'
  | 'project'
  | 'config'
  | 'plugin'
  | 'toolchain'
  | 'update'
  | 'runtime'
  | 'product'
  | 'release';

export type DemoErrorStage =
  | 'preflight'
  | 'resolve'
  | 'apply'
  | 'verify'
  | 'recover'
  | 'start'
  | 'login'
  | 'add-project'
  | 'run'
  | 'extend'
  | 'update'
  | 'rollback';

export type DemoErrorSeverity = 'error' | 'warning';

export type DemoErrorCode =
  | 'KB_AUTH_REQUIRED'
  | 'KB_AUTH_FORBIDDEN'
  | 'KB_RUNTIME_INPUT_INVALID'
  | 'KB_RUNTIME_RESOURCE_NOT_FOUND';

export interface DemoErrorDetails {
  permission?: string;
  gatewayUrl?: string;
  field?: string;
  adapter?: string;
  method?: string;
}

export interface DemoErrorEnvelope {
  code: DemoErrorCode;
  area: DemoErrorArea;
  stage: DemoErrorStage;
  severity: DemoErrorSeverity;
  retryable: boolean;
  message: string;
  cause?: string;
  hint: string;
  correlationId?: string;
  details?: DemoErrorDetails;
}

export interface UxSuccessEnvelope<T> {
  ok: true;
  data: T;
  meta?: Record<string, unknown>;
}

export interface UxFailureEnvelope {
  ok: false;
  error: DemoErrorEnvelope;
}

export type UxResultEnvelope<T> = UxSuccessEnvelope<T> | UxFailureEnvelope;

/** Construct a canonical UX success result accepted by `decodeUxSuccessResult`. */
export function createUxSuccess<T>(
  data: Exclude<T, undefined>,
  meta?: Record<string, unknown>,
): UxSuccessEnvelope<Exclude<T, undefined>> {
  if (data === undefined) {
    throw new TypeError('UX success result data must be defined.');
  }
  return meta ? { ok: true, data, meta } : { ok: true, data };
}

/** Construct a canonical UX failure result matching `sendAuthError` / catalog envelopes. */
export function createUxError(
  code: DemoErrorCode,
  options: {
    message?: string;
    cause?: string;
    hint?: string;
    correlationId?: string;
    details?: DemoErrorDetails;
  } = {},
): UxFailureEnvelope {
  let envelope: DemoErrorEnvelope;

  switch (code) {
    case 'KB_AUTH_FORBIDDEN': {
      const permission = options.details?.permission ?? 'the requested operation';
      envelope = {
        code: 'KB_AUTH_FORBIDDEN',
        area: 'auth',
        stage: 'run',
        severity: 'error',
        retryable: false,
        message: options.message ?? `Permission denied: ${permission}`,
        hint: options.hint ?? 'Ask your administrator for the permission needed to perform this operation.',
        details: { permission, ...options.details },
      };
      break;
    }
    case 'KB_AUTH_REQUIRED': {
      const gatewayUrl = options.details?.gatewayUrl ?? '<url>';
      envelope = {
        code: 'KB_AUTH_REQUIRED',
        area: 'auth',
        stage: 'run',
        severity: 'error',
        retryable: false,
        message: options.message ?? 'Authentication is required.',
        hint:
          options.hint ??
          `Run "kb auth login --gateway-url ${gatewayUrl} --email <email>" and enter your password at the prompt, or provide it with --password-stdin.`,
        details: { gatewayUrl, ...options.details },
      };
      break;
    }
    case 'KB_RUNTIME_INPUT_INVALID': {
      envelope = {
        code: 'KB_RUNTIME_INPUT_INVALID',
        area: 'runtime',
        stage: 'run',
        severity: 'error',
        retryable: false,
        message: options.message ?? 'The provided input is invalid.',
        hint: options.hint ?? 'Correct the reported fields and retry.',
        ...(options.details ? { details: options.details } : {}),
      };
      break;
    }
    case 'KB_RUNTIME_RESOURCE_NOT_FOUND': {
      envelope = {
        code: 'KB_RUNTIME_RESOURCE_NOT_FOUND',
        area: 'runtime',
        stage: 'run',
        severity: 'error',
        retryable: false,
        message: options.message ?? 'The requested resource was not found.',
        hint: options.hint ?? 'Check the resource ID or name, then rerun the command.',
        ...(options.details ? { details: options.details } : {}),
      };
      break;
    }
  }

  if (options.cause && options.cause !== envelope.message) {
    envelope.cause = options.cause;
  }
  if (options.correlationId) {
    envelope.correlationId = options.correlationId;
  }

  return { ok: false, error: envelope };
}

export function httpStatusForErrorCode(code: DemoErrorCode): number {
  switch (code) {
    case 'KB_AUTH_REQUIRED':
      return 401;
    case 'KB_AUTH_FORBIDDEN':
      return 403;
    case 'KB_RUNTIME_INPUT_INVALID':
      return 400;
    case 'KB_RUNTIME_RESOURCE_NOT_FOUND':
      return 404;
  }
}
