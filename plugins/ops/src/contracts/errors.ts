export type OpsErrorCode =
  | 'OPS_CONFIG_MISSING'
  | 'OPS_CONFIG_INVALID'
  | 'OPS_ENV_MISSING'
  | 'OPS_HOST_NOT_FOUND'
  | 'OPS_BUCKET_NOT_FOUND'
  | 'OPS_CONTAINER_NOT_FOUND'
  | 'OPS_INVALID_INPUT'
  | 'OPS_SSH_FAILED'
  | 'OPS_S3_FAILED'
  | 'OPS_DB_UNAVAILABLE';

export class OpsError extends Error {
  readonly code: OpsErrorCode;
  readonly hint: string;
  readonly details?: Record<string, unknown>;

  constructor(
    code: OpsErrorCode,
    message: string,
    hint: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'OpsError';
    this.code = code;
    this.hint = hint;
    if (details) {
      this.details = details;
    }
  }

  toEnvelope(): { code: OpsErrorCode; message: string; hint: string; details?: Record<string, unknown> } {
    return {
      code: this.code,
      message: this.message,
      hint: this.hint,
      ...(this.details ? { details: this.details } : {}),
    };
  }
}
