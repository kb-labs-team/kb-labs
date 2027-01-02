/**
 * Structural adapter configuration error guards that remain reliable across
 * dual-package module copies (where `instanceof` alone fails).
 */

import {
  AdapterCredentialsMissingError,
  AdapterUnavailableError,
  ErrorEnvelopeError,
} from '@kb-labs/sdk';

const ADAPTER_CONFIG_ENVELOPE_CODES = new Set([
  'KB_ADAPTER_NOT_CONFIGURED',
  'KB_ADAPTER_CREDENTIALS_MISSING',
]);

const ADAPTER_CONFIG_ERROR_NAMES = new Set([
  'AdapterUnavailableError',
  'AdapterCredentialsMissingError',
]);

/**
 * Returns true when an error represents an unconfigured adapter or missing
 * adapter credentials, matching both local class instances and cross-copy
 * plain/foreign Error objects carrying canonical `name`, `code`, or `envelope.code`.
 */
export function isAdapterConfigError(err: unknown): boolean {
  if (err instanceof AdapterUnavailableError || err instanceof AdapterCredentialsMissingError) {
    return true;
  }
  if (err instanceof ErrorEnvelopeError && ADAPTER_CONFIG_ENVELOPE_CODES.has(err.envelope.code)) {
    return true;
  }
  if (!err || typeof err !== 'object') {
    return false;
  }
  const candidate = err as { name?: unknown; code?: unknown; envelope?: unknown };
  if (typeof candidate.name === 'string' && ADAPTER_CONFIG_ERROR_NAMES.has(candidate.name)) {
    return true;
  }
  if (typeof candidate.code === 'string' && ADAPTER_CONFIG_ENVELOPE_CODES.has(candidate.code)) {
    return true;
  }
  if (candidate.envelope && typeof candidate.envelope === 'object') {
    const envelopeCode = (candidate.envelope as { code?: unknown }).code;
    if (typeof envelopeCode === 'string' && ADAPTER_CONFIG_ENVELOPE_CODES.has(envelopeCode)) {
      return true;
    }
  }
  return false;
}
