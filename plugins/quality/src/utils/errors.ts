import { PluginError, toErrorEnvelope, type CommandFailure } from '@kb-labs/sdk';
import { QUALITY_ERROR_CODES, QUALITY_ROUTES } from '../contracts/index.js';

export interface QualityServiceErrorOptions {
  code: string;
  message: string;
  hint: string;
  statusCode?: number;
  details?: Record<string, string>;
}

export class QualityServiceError extends Error {
  readonly code: string;
  readonly hint: string;
  readonly statusCode: number;
  readonly httpStatus: number;
  readonly details?: Record<string, string>;

  constructor(options: QualityServiceErrorOptions) {
    super(options.message);
    this.name = 'QualityServiceError';
    this.code = options.code;
    this.hint = options.hint;
    this.statusCode = options.statusCode ?? 400;
    this.httpStatus = this.statusCode;
    this.details = options.details;
  }
}

export function createInvalidInputError(
  message: string,
  hint = 'Check the request parameters and try again.',
  details?: Record<string, string>,
): QualityServiceError {
  return new QualityServiceError({
    code: QUALITY_ERROR_CODES.INVALID_INPUT,
    message,
    hint,
    statusCode: 400,
    details,
  });
}

export function createPolicyReadonlyError(
  policyPath: string,
  hint = 'Apply the generated .kb/quality.json patch locally and commit it to Git.',
): QualityServiceError {
  return new QualityServiceError({
    code: QUALITY_ERROR_CODES.POLICY_READONLY,
    message: `Workspace policy file ${policyPath} is read-only in this environment.`,
    hint,
    statusCode: 409,
    details: { policyPath },
  });
}

export function createNotFoundError(
  message: string,
  hint = 'Verify the requested identifier against active engineering standards.',
): PluginError {
  return new PluginError(
    message,
    'KB_RUNTIME_RESOURCE_NOT_FOUND',
    { plugin: '@kb-labs/quality', route: QUALITY_ROUTES.REFERENCE_STANDARD },
    hint,
  );
}

export function toCliFailure(err: unknown, defaultHint = 'Check command flags and workspace state.'): CommandFailure {
  if (err instanceof QualityServiceError) {
    return {
      ok: false,
      error: toErrorEnvelope({
        code: err.code,
        message: err.message,
        hint: err.hint,
        retryable: false,
        ...(err.details ? { details: err.details } : {}),
      }),
    };
  }

  if (err !== null && typeof err === 'object' && 'code' in err && typeof err.code === 'string') {
    const message = err instanceof Error ? err.message : String(err);
    const hint = 'hint' in err && typeof err.hint === 'string'
      ? err.hint
      : err.code === 'KB_AUTH_FORBIDDEN'
        ? 'Request the required project role capability from a project administrator.'
        : defaultHint;
    return {
      ok: false,
      error: toErrorEnvelope({
        code: err.code,
        message,
        hint,
        retryable: false,
      }),
    };
  }

  const message = err instanceof Error ? err.message : String(err);
  return {
    ok: false,
    error: toErrorEnvelope({
      code: QUALITY_ERROR_CODES.INVALID_INPUT,
      message,
      hint: defaultHint,
      retryable: false,
    }),
  };
}
