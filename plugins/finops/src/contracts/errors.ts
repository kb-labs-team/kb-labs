export type FinopsErrorCode =
  | 'FINOPS_CONFIG_INVALID'
  | 'FINOPS_DB_UNAVAILABLE'
  | 'FINOPS_ITEM_NOT_FOUND'
  | 'FINOPS_GITHUB_ERROR'
  | 'FINOPS_INTERNAL_ERROR';

export interface FinopsErrorEnvelope {
  code: FinopsErrorCode;
  message: string;
  hint: string;
  details?: Record<string, unknown>;
}

export class FinopsError extends Error {
  readonly code: FinopsErrorCode;
  readonly hint: string;
  readonly details?: Record<string, unknown>;

  constructor(code: FinopsErrorCode, message: string, hint: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'FinopsError';
    this.code = code;
    this.hint = hint;
    this.details = details;
  }

  toEnvelope(): FinopsErrorEnvelope {
    return {
      code: this.code,
      message: this.message,
      hint: this.hint,
      ...(this.details ? { details: this.details } : {}),
    };
  }
}
