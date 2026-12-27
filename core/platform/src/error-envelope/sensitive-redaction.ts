import { redactSecretsOneWay } from '../wrappers/pii-detector.js';

/**
 * Browser-safe hook for masking request-owned values and secret patterns in
 * catalogued previews and error causes. Node hosts install the request-aware
 * redactor from logging/context; the error-envelope subpath itself remains free
 * of Node built-ins.
 */
let redact = (value: string): string => redactSecretsOneWay(value);

export function setErrorPreviewRedactor(redactor: (value: string) => string): void {
  redact = redactor;
}

export function redactErrorPreview(value: string): string {
  return redactSecretsOneWay(redact(value));
}
