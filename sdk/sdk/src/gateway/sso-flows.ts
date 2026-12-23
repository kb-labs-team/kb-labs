/**
 * @module cli-core/gateway/sso-flows
 *
 * RFC 8252 Loopback Browser SSO (`runLoopbackSsoFlow`) and RFC 8628 Headless
 * Device Authorization (`runDeviceAuthorizationFlow`) for CLI authentication.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import * as http from 'node:http';
import type { Socket } from 'node:net';
import { createErrorEnvelope, ErrorEnvelopeError } from '@kb-labs/core-platform';
import { readGatewaySuccessData } from './result.js';
import type { DeviceFlowOptions, SsoLoopbackOptions } from './types.js';

export interface CliIssuedSessionPayload {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  userId?: string;
  email?: string;
  username?: string;
  tenantId?: string;
}

export type GatewayFailureDecoder = (
  operation: string,
  response: Response,
  gatewayUrl: string,
) => Promise<ErrorEnvelopeError>;

const FORBIDDEN_TOKEN_QUERY_PARAMS = [
  'access_token',
  'refresh_token',
  'id_token',
  'token',
] as const;

const DEFAULT_LOOPBACK_TIMEOUT_MS = 180_000;
const SLOW_DOWN_PENALTY_SEC = 5;

function constantTimeStringEquals(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Enforce RFC 8252 §7.3 literal loopback redirect URI (`http://127.0.0.1:<port>/callback`
 * or `http://[::1]:<port>/callback`). Rejects DNS `localhost`, non-loopback hosts,
 * non-HTTP schemes, missing ephemeral ports, credentials, and fragments.
 */
export function assertLiteralLoopbackRedirectUri(rawUri: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUri);
  } catch {
    throw new ErrorEnvelopeError(createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
      message: 'Invalid CLI loopback redirect URI.',
    }));
  }

  if (parsed.protocol !== 'http:') {
    throw new ErrorEnvelopeError(createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
      message: 'CLI loopback redirect URI must use http:// on a literal loopback IP.',
    }));
  }
  if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== '[::1]') {
    throw new ErrorEnvelopeError(createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
      message: `CLI loopback redirect URI must target literal 127.0.0.1 or [::1], received "${parsed.hostname}".`,
    }));
  }
  const port = Number(parsed.port);
  if (!parsed.port || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ErrorEnvelopeError(createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
      message: 'CLI loopback redirect URI must specify an explicit ephemeral port.',
    }));
  }
  if (parsed.pathname !== '/callback') {
    throw new ErrorEnvelopeError(createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
      message: 'CLI loopback redirect URI path must be /callback.',
    }));
  }
  if (parsed.username || parsed.password || parsed.hash) {
    throw new ErrorEnvelopeError(createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
      message: 'CLI loopback redirect URI must not include credentials or URL fragments.',
    }));
  }
  return parsed;
}

export function generatePkcePair(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier, 'utf8').digest('base64url');
  return { codeVerifier, codeChallenge };
}

function validateAuthorizeUrl(rawAuthorizeUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawAuthorizeUrl);
  } catch {
    throw new ErrorEnvelopeError(createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
      message: 'Gateway returned an invalid SSO authorization URL.',
    }));
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ErrorEnvelopeError(createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
      message: 'Gateway SSO authorization URL must use http: or https:.',
    }));
  }
  if (hasForbiddenTokenQueryParam(parsed)) {
    throw new ErrorEnvelopeError(createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
      message: 'Gateway SSO authorization URL must not contain raw tokens.',
    }));
  }
  return parsed.toString();
}

function hasForbiddenTokenQueryParam(url: URL): boolean {
  return FORBIDDEN_TOKEN_QUERY_PARAMS.some((param) => url.searchParams.has(param));
}

function writeLoopbackHtml(res: http.ServerResponse, statusCode: number, title: string, detail: string): void {
  const body = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head>`
    + `<body><h1>${title}</h1><p>${detail}</p></body></html>`;
  res.writeHead(statusCode, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Connection': 'close',
  });
  res.end(body);
}

function handleLoopbackCallbackQuery(
  parsedUrl: URL,
  res: http.ServerResponse,
  cliState: string,
  gatewayUrl: string,
  resolveCallback: (value: { code: string }) => void,
  rejectCallback: (reason: Error) => void,
): void {
  if (hasForbiddenTokenQueryParam(parsedUrl)) {
    writeLoopbackHtml(res, 400, 'Authentication Rejected', 'Token parameters are forbidden on loopback callbacks.');
    rejectCallback(new ErrorEnvelopeError(createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
      message: 'Loopback SSO callback rejected because token parameters appeared in the query string.',
    })));
    return;
  }

  const states = parsedUrl.searchParams.getAll('state');
  const state = states.length === 1 ? states[0] ?? '' : '';
  const stateValid = state.length > 0 && constantTimeStringEquals(cliState, state);

  const oauthError = parsedUrl.searchParams.get('error');
  if (oauthError) {
    writeLoopbackHtml(res, 400, 'Sign-In Cancelled', 'The CLI sign-in request was denied or cancelled. You may close this tab.');
    const errorToThrow = !stateValid && states.length > 0
      ? createErrorEnvelope('KB_AUTH_REQUIRED', { message: 'CLI SSO state mismatch.', details: { gatewayUrl } })
      : createErrorEnvelope('KB_AUTH_FORBIDDEN', {
        details: { permission: 'cli_sso_consent' },
        cause: oauthError === 'access_denied' ? 'Browser SSO consent was denied.' : 'Browser SSO authorization returned an error.',
      });
    rejectCallback(new ErrorEnvelopeError(errorToThrow));
    return;
  }

  if (!stateValid) {
    writeLoopbackHtml(res, 400, 'Authentication Failed', 'State verification failed. Return to the terminal and retry.');
    rejectCallback(new ErrorEnvelopeError(createErrorEnvelope('KB_AUTH_REQUIRED', {
      message: 'CLI SSO state mismatch.',
      details: { gatewayUrl },
    })));
    return;
  }

  const codes = parsedUrl.searchParams.getAll('code');
  const code = codes.length === 1 ? codes[0]?.trim() ?? '' : '';
  if (!code) {
    writeLoopbackHtml(res, 400, 'Authentication Failed', 'Missing one-time authorization code.');
    rejectCallback(new ErrorEnvelopeError(createErrorEnvelope('KB_AUTH_REQUIRED', {
      message: 'CLI SSO callback did not include a valid one-time exchange code.',
      details: { gatewayUrl },
    })));
    return;
  }

  writeLoopbackHtml(res, 200, 'Sign-In Complete', 'CLI authentication succeeded. You may close this window and return to your terminal.');
  resolveCallback({ code });
}

interface LoopbackListener {
  port: number;
  callbackPromise: Promise<{ code: string }>;
  rejectCallback: (reason: Error) => void;
  closeServer: () => Promise<void>;
}

async function createLoopbackListener(cliState: string, gatewayUrl: string): Promise<LoopbackListener> {
  const sockets = new Set<Socket>();
  let settled = false;
  let resolveCallback!: (value: { code: string }) => void;
  let rejectCallback!: (reason: Error) => void;

  const callbackPromise = new Promise<{ code: string }>((resolve, reject) => {
    resolveCallback = (val) => {
      if (!settled) { settled = true; resolve(val); }
    };
    rejectCallback = (err) => {
      if (!settled) { settled = true; reject(err); }
    };
  });
  void callbackPromise.catch(() => undefined);

  const server = http.createServer((req, res) => {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    } catch {
      writeLoopbackHtml(res, 400, 'Invalid Request', 'Malformed callback URL.');
      return;
    }
    if (req.method !== 'GET' || parsedUrl.pathname !== '/callback') {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'Connection': 'close' });
      res.end('Not Found');
      return;
    }
    handleLoopbackCallbackQuery(parsedUrl, res, cliState, gatewayUrl, resolveCallback, rejectCallback);
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  let serverClosed = false;
  const closeServer = async (): Promise<void> => {
    if (serverClosed) { return; }
    serverClosed = true;
    for (const socket of sockets) {
      socket.destroy();
    }
    sockets.clear();
    if (!server.listening) { return; }
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  };

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    await closeServer();
    throw new Error('Failed to bind ephemeral loopback port on 127.0.0.1.');
  }

  return { port: address.port, callbackPromise, rejectCallback, closeServer };
}

/**
 * Execute RFC 8252 loopback browser SSO against Gateway.
 */
export async function runLoopbackSsoFlow(
  gatewayUrl: string,
  options: SsoLoopbackOptions,
  decodeFailure: GatewayFailureDecoder,
): Promise<CliIssuedSessionPayload> {
  const baseUrl = gatewayUrl.replace(/\/$/, '');
  const cliState = randomBytes(32).toString('base64url');
  const { codeVerifier, codeChallenge } = generatePkcePair();
  const listener = await createLoopbackListener(cliState, gatewayUrl);

  let timer: ReturnType<typeof setTimeout> | undefined;
  const onAbort = () => {
    listener.rejectCallback(new ErrorEnvelopeError(createErrorEnvelope('KB_AUTH_REQUIRED', {
      message: 'CLI SSO login was cancelled.',
      details: { gatewayUrl },
    })));
  };

  try {
    if (options.signal?.aborted) { onAbort(); }
    options.signal?.addEventListener('abort', onAbort, { once: true });

    const redirectUri = options.redirectUriOverride ?? `http://127.0.0.1:${listener.port}/callback`;
    assertLiteralLoopbackRedirectUri(redirectUri);

    const startResponse = await fetch(`${baseUrl}/auth/cli/sso/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...(options.providerId ? { providerId: options.providerId } : {}),
        redirectUri,
        codeChallenge,
        codeChallengeMethod: 'S256',
        cliState,
      }),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (!startResponse.ok) {
      throw await decodeFailure('SSO authorization start', startResponse, gatewayUrl);
    }

    const startData = await readGatewaySuccessData<{
      authorizeUrl: string;
      txId: string;
      expiresIn?: number;
    }>(startResponse, { operation: 'SSO authorization start', gatewayUrl });

    const authorizeUrl = validateAuthorizeUrl(startData.authorizeUrl);
    const serverTtlMs = startData.expiresIn ? startData.expiresIn * 1000 : DEFAULT_LOOPBACK_TIMEOUT_MS;
    const effectiveTimeoutMs = Math.max(100, Math.min(options.timeoutMs ?? DEFAULT_LOOPBACK_TIMEOUT_MS, serverTtlMs));

    timer = setTimeout(() => {
      listener.rejectCallback(new ErrorEnvelopeError(createErrorEnvelope('KB_AUTH_TOKEN_EXPIRED', {
        message: 'Timed out waiting for browser SSO confirmation.',
        details: { gatewayUrl, reason: 'sso_timeout' },
      })));
    }, effectiveTimeoutMs);

    options.onAuthorizeUrl?.(authorizeUrl);
    if (options.openBrowser) {
      await options.openBrowser(authorizeUrl);
    }

    const { code } = await listener.callbackPromise;
    clearTimeout(timer);
    timer = undefined;
    await listener.closeServer();

    const exchangeResponse = await fetch(`${baseUrl}/auth/cli/sso/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ txId: startData.txId, code, codeVerifier, redirectUri, cliState }),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (!exchangeResponse.ok) {
      throw await decodeFailure('SSO code exchange', exchangeResponse, gatewayUrl);
    }

    return await readGatewaySuccessData<CliIssuedSessionPayload>(exchangeResponse, {
      operation: 'SSO code exchange',
      gatewayUrl,
    });
  } finally {
    if (timer !== undefined) { clearTimeout(timer); }
    options.signal?.removeEventListener('abort', onAbort);
    await listener.closeServer();
  }
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Device authorization polling aborted.'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Device authorization polling aborted.'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

type ParsedPollOutcome =
  | { kind: 'pending'; intervalSec?: number }
  | { kind: 'slow_down'; intervalSec?: number }
  | { kind: 'access_denied' }
  | { kind: 'expired_token' }
  | { kind: 'approved'; session: CliIssuedSessionPayload }
  | { kind: 'unhandled' };

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parseApprovedDeviceSession(record: Record<string, unknown>): CliIssuedSessionPayload | null {
  if (
    typeof record.accessToken !== 'string' || record.accessToken.length === 0
    || typeof record.refreshToken !== 'string' || record.refreshToken.length === 0
    || typeof record.expiresIn !== 'number'
  ) {
    return null;
  }
  return {
    accessToken: record.accessToken,
    refreshToken: record.refreshToken,
    expiresIn: record.expiresIn,
    ...(typeof record.userId === 'string' ? { userId: record.userId } : {}),
    ...(typeof record.email === 'string' ? { email: record.email } : {}),
    ...(typeof record.username === 'string' ? { username: record.username } : {}),
    ...(typeof record.tenantId === 'string' ? { tenantId: record.tenantId } : {}),
  };
}

function readIntervalSeconds(record: Record<string, unknown> | undefined): number | undefined {
  if (!record) { return undefined; }
  if (typeof record.intervalSec === 'number') { return record.intervalSec; }
  if (typeof record.interval === 'number') { return record.interval; }
  if (typeof record.intervalMs === 'number') { return Math.ceil(record.intervalMs / 1000); }
  return undefined;
}

function readPollStatusTag(record: Record<string, unknown>, nestedDetails?: Record<string, unknown>): string | undefined {
  if (typeof record.status === 'string') { return record.status; }
  if (typeof record.error === 'string') { return record.error; }
  if (typeof nestedDetails?.deviceStatus === 'string') { return nestedDetails.deviceStatus; }
  if (typeof nestedDetails?.reason === 'string') { return nestedDetails.reason; }
  if (typeof nestedDetails?.status === 'string') { return nestedDetails.status; }
  return undefined;
}

function extractDevicePollStatus(record: Record<string, unknown>): ParsedPollOutcome {
  const approved = parseApprovedDeviceSession(record);
  if (approved) {
    return { kind: 'approved', session: approved };
  }

  const nestedDetails = asRecord(asRecord(record.error)?.details);
  const statusTag = readPollStatusTag(record, nestedDetails);
  const intervalSec = readIntervalSeconds(record) ?? readIntervalSeconds(nestedDetails);
  const intervalField = intervalSec !== undefined ? { intervalSec } : {};

  if (statusTag === 'authorization_pending' || statusTag === 'pending') {
    return { kind: 'pending', ...intervalField };
  }
  if (statusTag === 'slow_down') {
    return { kind: 'slow_down', ...intervalField };
  }
  if (statusTag === 'access_denied' || statusTag === 'denied') {
    return { kind: 'access_denied' };
  }
  if (statusTag === 'expired_token' || statusTag === 'expired') {
    return { kind: 'expired_token' };
  }
  return { kind: 'unhandled' };
}

function unwrapPollResponseRecord(rawJson: unknown): Record<string, unknown> {
  const top = asRecord(rawJson);
  if (!top) { return {}; }
  const data = top.ok === true ? asRecord(top.data) : undefined;
  return data ?? top;
}

async function pollDeviceOnce(
  baseUrl: string,
  gatewayUrl: string,
  deviceCode: string,
  signal: AbortSignal | undefined,
  decodeFailure: GatewayFailureDecoder,
): Promise<ParsedPollOutcome> {
  const pollResponse = await fetch(`${baseUrl}/auth/device/poll`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceCode }),
    ...(signal ? { signal } : {}),
  });

  const cloned = pollResponse.clone();
  let rawJson: unknown;
  try {
    rawJson = await pollResponse.json();
  } catch {
    throw await decodeFailure('Device authorization poll', cloned, gatewayUrl);
  }

  const outcome = extractDevicePollStatus(unwrapPollResponseRecord(rawJson));
  if (outcome.kind === 'unhandled') {
    throw await decodeFailure('Device authorization poll', cloned, gatewayUrl);
  }
  return outcome;
}

function nextDeviceIntervalSec(currentIntervalSec: number, outcome: ParsedPollOutcome): number {
  if (outcome.kind === 'pending' && outcome.intervalSec !== undefined) {
    return Math.max(currentIntervalSec, outcome.intervalSec);
  }
  if (outcome.kind === 'slow_down') {
    const penalized = currentIntervalSec + SLOW_DOWN_PENALTY_SEC;
    return outcome.intervalSec !== undefined ? Math.max(penalized, outcome.intervalSec) : penalized;
  }
  return currentIntervalSec;
}

function throwTerminalDeviceError(kind: 'access_denied' | 'expired_token', gatewayUrl: string): never {
  if (kind === 'access_denied') {
    throw new ErrorEnvelopeError(createErrorEnvelope('KB_AUTH_FORBIDDEN', {
      details: { permission: 'cli_device_authorization' },
      cause: 'Device authorization request was denied.',
    }));
  }
  throw new ErrorEnvelopeError(createErrorEnvelope('KB_AUTH_TOKEN_EXPIRED', {
    message: 'The device authorization code expired before approval.',
    details: { gatewayUrl, reason: 'expired_token' },
  }));
}

/**
 * Execute RFC 8628 Headless Device Authorization against Gateway.
 */
export async function runDeviceAuthorizationFlow(
  gatewayUrl: string,
  options: DeviceFlowOptions,
  decodeFailure: GatewayFailureDecoder,
): Promise<CliIssuedSessionPayload> {
  const baseUrl = gatewayUrl.replace(/\/$/, '');
  const sleep = options.sleep ?? defaultSleep;

  const startResponse = await fetch(`${baseUrl}/auth/device/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(options.providerId ? { providerId: options.providerId } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (!startResponse.ok) {
    throw await decodeFailure('Device authorization start', startResponse, gatewayUrl);
  }

  const startData = await readGatewaySuccessData<{
    deviceCode: string;
    userCode: string;
    verificationUri: string;
    verificationUriComplete?: string;
    intervalSec: number;
    expiresIn: number;
  }>(startResponse, { operation: 'Device authorization start', gatewayUrl });

  validateAuthorizeUrl(startData.verificationUri);
  if (startData.verificationUriComplete) {
    validateAuthorizeUrl(startData.verificationUriComplete);
  }

  let currentIntervalSec = Math.max(1, startData.intervalSec || 5);
  const deadlineMs = Date.now() + Math.max(1, startData.expiresIn) * 1000;

  if (options.onPrompt) {
    await options.onPrompt({
      userCode: startData.userCode,
      verificationUri: startData.verificationUri,
      ...(startData.verificationUriComplete ? { verificationUriComplete: startData.verificationUriComplete } : {}),
      intervalSec: currentIntervalSec,
      expiresIn: startData.expiresIn,
    });
  }

  while (Date.now() < deadlineMs) {
    await sleep(currentIntervalSec * 1000, options.signal);
    if (Date.now() >= deadlineMs) { break; }

    const outcome = await pollDeviceOnce(baseUrl, gatewayUrl, startData.deviceCode, options.signal, decodeFailure);
    if (outcome.kind === 'approved') {
      return outcome.session;
    }
    if (outcome.kind === 'access_denied' || outcome.kind === 'expired_token') {
      throwTerminalDeviceError(outcome.kind, gatewayUrl);
    }
    currentIntervalSec = nextDeviceIntervalSec(currentIntervalSec, outcome);
  }

  throwTerminalDeviceError('expired_token', gatewayUrl);
}
