import { createErrorEnvelope, ErrorEnvelopeError, type ErrorEnvelope } from '@kb-labs/core-platform';
import { randomUUID } from 'node:crypto';
import { isGatewayConnectionFailure } from './connection-errors.js';
import { requiredAuthEnvelope, withGatewayUrl } from './result.js';
import { SavedAuthFileError, savedAuthFileErrorEnvelope } from './saved-auth-file.js';
import { AuthSessionOwner } from './auth-session.js';

export interface GatewayRequestTarget {
  gatewayUrl: string;
  platformRoot?: string;
}

export type GatewayCredentialKind = 'either' | 'session' | 'machine';

export class GatewayApiError extends ErrorEnvelopeError {
  constructor(envelope: ErrorEnvelope) {
    super(envelope);
    this.name = 'GatewayApiError';
  }
}

function isAbsoluteUrl(input: string | URL): boolean {
  try {
    const url = input instanceof URL ? input : new URL(input);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function authenticatedUrl(input: string, gatewayUrl: string): URL {
  const target = new URL(input);
  const configured = new URL(gatewayUrl);
  target.protocol = configured.protocol;
  target.host = configured.host;
  return target;
}

function shouldRefreshRejectedRequest(
  response: Response,
  auth: Awaited<ReturnType<AuthSessionOwner['load']>>,
  hasExplicitAuth: boolean,
): auth is NonNullable<Awaited<ReturnType<AuthSessionOwner['load']>>> {
  return response.status === 401 && auth !== null && auth.refreshable !== false && !hasExplicitAuth;
}

async function loadImplicitRequestAuth(
  owner: AuthSessionOwner,
  credentialKind: GatewayCredentialKind,
  effectiveTarget: GatewayRequestTarget | undefined,
  requestGatewayUrl: string,
  hasExplicitAuth: boolean,
): Promise<Awaited<ReturnType<AuthSessionOwner['load']>>> {
  if (hasExplicitAuth) {
    return null;
  }
  try {
    return await owner.load(credentialKind, effectiveTarget);
  } catch (error) {
    if (error instanceof ErrorEnvelopeError && error.envelope.code === 'KB_AUTH_REQUIRED') { throw error; }
    throw new GatewayApiError(error instanceof SavedAuthFileError
      ? savedAuthFileErrorEnvelope(error)
      : requiredAuthEnvelope(requestGatewayUrl));
  }
}

/** Shared REST path for platform APIs: attach credentials, refresh once, and map auth status codes. */
export async function gatewayApiFetch(
  input: string | URL,
  init: RequestInit = {},
  target?: GatewayRequestTarget,
  credentialKind: GatewayCredentialKind = 'either',
): Promise<Response> {
  const effectiveTarget = target ?? (isAbsoluteUrl(input)
    ? { gatewayUrl: new URL(String(input)).origin }
    : undefined);
  const requestGatewayUrl = effectiveTarget?.gatewayUrl ?? new URL(String(input)).origin;
  const requestPlatformRoot = effectiveTarget?.platformRoot;
  const callerHeaders = new Headers(init.headers);
  const hasExplicitAuth = callerHeaders.has('Authorization');
  const owner = new AuthSessionOwner();
  let auth = await loadImplicitRequestAuth(owner, credentialKind, effectiveTarget, requestGatewayUrl, hasExplicitAuth);

  const send = (current: typeof auth): Promise<Response> => {
    // Only retarget when the caller explicitly passed `target`; never rewrite
    // the request origin from a loaded credential's gatewayUrl.
    const requestTarget = target?.gatewayUrl
      ? authenticatedUrl(String(input), target.gatewayUrl)
      : new URL(String(input));
    const headers = new Headers(init.headers);
    if (!hasExplicitAuth) {
      headers.delete('Authorization');
      if (current) { headers.set('Authorization', `Bearer ${current.accessToken}`); }
    }
    return fetch(requestTarget, { ...init, headers }).catch((error: unknown) => {
      if (isGatewayConnectionFailure(error)) {
        throw new GatewayApiError(createErrorEnvelope('KB_HOST_UNREACHABLE', {
          details: { address: requestTarget.origin, ...(requestPlatformRoot ? { platformRoot: requestPlatformRoot } : {}) },
          correlationId: randomUUID(),
        }));
      }
      throw error;
    });
  };

  let response = await send(auth);
  if (shouldRefreshRejectedRequest(response, auth, hasExplicitAuth)) {
    try {
      auth = await auth.refresh();
      response = await send(auth);
    } catch (error) {
      if (error instanceof ErrorEnvelopeError) {
        throw new GatewayApiError(withGatewayUrl(error.envelope, auth.gatewayUrl));
      }
      throw new GatewayApiError(requiredAuthEnvelope(auth.gatewayUrl));
    }
  }
  if (!response.ok) {
    const gatewayUrl = auth?.gatewayUrl ?? requestGatewayUrl;
    const rejection = await owner.decodeFailure('Gateway request', response, gatewayUrl);
    throw new GatewayApiError(rejection.envelope);
  }
  return response;
}
