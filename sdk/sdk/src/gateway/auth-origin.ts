import { createErrorEnvelope, ErrorEnvelopeError } from '@kb-labs/core-platform';

/** Normalize an HTTP(S) Gateway/Registry URL to its canonical origin (scheme + host + optional port). */
export function normalizeGatewayOrigin(gatewayUrl: string): string {
  const url = new URL(gatewayUrl);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Invalid Gateway URL protocol: ${url.protocol}. Expected http: or https:.`);
  }
  return url.origin;
}

/** A saved credential is valid only for the origin that issued it. */
export function credentialMatchesGatewayOrigin(credentialGatewayUrl: string, gatewayUrl: string): boolean {
  try {
    return normalizeGatewayOrigin(credentialGatewayUrl) === normalizeGatewayOrigin(gatewayUrl);
  } catch {
    return false;
  }
}

export function authRequiredForGateway(gatewayUrl: string): ErrorEnvelopeError {
  return new ErrorEnvelopeError(createErrorEnvelope('KB_AUTH_REQUIRED', {
    details: { gatewayUrl },
  }));
}

