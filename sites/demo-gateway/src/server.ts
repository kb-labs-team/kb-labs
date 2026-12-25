/**
 * Pure `node:http` simulated Gateway server for S-412 interactive demos.
 *
 * - Per-session cookie isolation (`kb_demo_sid`)
 * - Real Server-Sent Events (SSE) for registry and workflow run updates
 * - Strict 16 KiB body size limit (returns HTTP 413)
 * - Handles both `/auth/*` and `/api/auth/*`
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { createUxError, createUxSuccess, httpStatusForErrorCode } from './envelope.js';
import { renderDemoBarScript } from './demo-bar.js';
import {
  DEMO_DEFAULT_PERMISSIONS,
  DEMO_TENANT_ID,
  DEMO_USER_EMAIL,
  DEMO_USER_ID,
  DemoSessionManager,
  DemoStoreError,
  PLATFORM_ALLOWED_METHODS,
  type DemoScenarioStore,
} from './store.js';

export const DEMO_SESSION_COOKIE = 'kb_demo_sid';
export const MAX_BODY_BYTES = 16_384;

export interface DemoGatewayServerOptions {
  maxSessions?: number;
  sessionTtlMs?: number;
  sseHeartbeatMs?: number;
  analyticsOrigin?: string;
  installBaseUrl?: string;
  now?: () => number;
}

export interface DemoGatewayServerHandle {
  server: Server;
  sessions: DemoSessionManager;
  close: () => Promise<void>;
}

class PayloadTooLargeError extends Error {
  constructor() {
    super(`Request body exceeds ${MAX_BODY_BYTES} bytes.`);
    this.name = 'PayloadTooLargeError';
  }
}

class InvalidJsonError extends Error {
  constructor() {
    super('Request body must be valid JSON.');
    this.name = 'InvalidJsonError';
  }
}

function parseCookies(header?: string): Record<string, string> {
  const result: Record<string, string> = {};
  if (!header) return result;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      result[key] = decodeURIComponent(rawVal);
    } catch {
      result[key] = rawVal;
    }
  }
  return result;
}

function isHttpsRequest(req: IncomingMessage): boolean {
  const proto = req.headers['x-forwarded-proto'];
  if (typeof proto !== 'string') return false;
  const first = proto.split(',')[0]?.trim().toLowerCase();
  return first === 'https';
}

function setSessionCookie(req: IncomingMessage, res: ServerResponse, sessionId: string): void {
  const parts = [
    `${DEMO_SESSION_COOKIE}=${encodeURIComponent(sessionId)}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
  ];
  if (isHttpsRequest(req)) {
    parts.push('Secure');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
    'Cache-Control': 'no-store',
    'X-KB-Demo-Simulated': 'true',
  });
  res.end(body);
}

function sendJs(res: ServerResponse, script: string): void {
  res.writeHead(200, {
    'Content-Type': 'application/javascript; charset=utf-8',
    'Content-Length': Buffer.byteLength(script, 'utf8'),
    'Cache-Control': 'no-cache',
    'X-KB-Demo-Simulated': 'true',
  });
  res.end(script);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const contentLengthHeader = req.headers['content-length'];
  if (typeof contentLengthHeader === 'string') {
    const parsedLength = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(parsedLength) && parsedLength > MAX_BODY_BYTES) {
      req.resume();
      throw new PayloadTooLargeError();
    }
  }

  return await new Promise<Record<string, unknown>>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        settled = true;
        chunks.length = 0;
        reject(new PayloadTooLargeError());
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (totalBytes === 0) {
        resolve({});
        return;
      }
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) {
        resolve({});
        return;
      }
      try {
        const parsed: unknown = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new InvalidJsonError());
          return;
        }
        resolve(parsed as Record<string, unknown>);
      } catch {
        reject(new InvalidJsonError());
      }
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function writeSseEvent(res: ServerResponse, event: string, data: unknown, id?: string | number): void {
  if (res.writableEnded || res.destroyed) return;
  let frame = '';
  if (id !== undefined) {
    frame += `id: ${String(id)}\n`;
  }
  frame += `event: ${event}\n`;
  frame += `data: ${JSON.stringify(data)}\n\n`;
  res.write(frame);
}

const MAX_GLOBAL_SSE_STREAMS = 500;
const MAX_SESSION_SSE_STREAMS = 8;

function resolveAnalyticsEndpoint(raw?: string): string {
  const value = (raw ?? '').trim();
  if (!value) return '/api/events';
  if (value.startsWith('/')) return value;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '/api/events';
    }
    if (!parsed.pathname || parsed.pathname === '/') {
      parsed.pathname = '/api/events';
    }
    return parsed.toString();
  } catch {
    return '/api/events';
  }
}

function openSseStream(
  req: IncomingMessage,
  res: ServerResponse,
  store: DemoScenarioStore,
  activeStreams: Set<() => void>,
  heartbeatMs: number,
  onCleanup: () => void,
): (() => void) | null {
  if (activeStreams.size >= MAX_GLOBAL_SSE_STREAMS || store.activeStreamCount >= MAX_SESSION_SSE_STREAMS) {
    sendJson(
      res,
      429,
      createUxError('KB_RUNTIME_INPUT_INVALID', {
        message: 'Too many concurrent simulated event streams.',
        hint: 'Close an existing demo tab or retry shortly.',
      }),
    );
    return null;
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    'X-KB-Demo-Simulated': 'true',
  });
  res.flushHeaders?.();
  res.write(': connected\n\n');

  let closed = false;
  let unregisterDisposer = () => {};
  const heartbeat = setInterval(() => {
    if (!closed && !res.writableEnded && !res.destroyed) {
      res.write(': ping\n\n');
    }
  }, heartbeatMs);
  heartbeat.unref?.();

  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    unregisterDisposer();
    activeStreams.delete(cleanup);
    onCleanup();
    if (!res.writableEnded && !res.destroyed) {
      res.end();
    }
  };

  unregisterDisposer = store.registerStreamDisposer(cleanup);
  activeStreams.add(cleanup);
  req.on('close', cleanup);
  res.on('close', cleanup);
  return cleanup;
}

function extractBearerToken(req: IncomingMessage): string | undefined {
  const auth = req.headers.authorization;
  if (typeof auth !== 'string') return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
  return match?.[1]?.trim() || undefined;
}

function normalizeAuthPath(pathname: string): string {
  return pathname.startsWith('/api/auth/') ? pathname.slice('/api'.length) : pathname;
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function createDemoGatewayServer(
  options: DemoGatewayServerOptions = {},
): DemoGatewayServerHandle {
  const sessions = new DemoSessionManager({
    maxSessions: options.maxSessions,
    ttlMs: options.sessionTtlMs,
    now: options.now,
  });
  const heartbeatMs = options.sseHeartbeatMs ?? 15_000;
  const barScript = renderDemoBarScript({
    analyticsEndpoint: resolveAnalyticsEndpoint(options.analyticsOrigin),
    installBaseUrl: options.installBaseUrl ?? 'https://kblabs.ru',
  });
  const activeStreams = new Set<() => void>();

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const requestId = randomUUID();
    const method = (req.method ?? 'GET').toUpperCase();
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://demo.local');
    } catch {
      sendJson(
        res,
        400,
        createUxError('KB_RUNTIME_INPUT_INVALID', {
          message: 'Malformed request URL.',
          correlationId: requestId,
        }),
      );
      return;
    }
    const rawPath = url.pathname;
    const authPath = normalizeAuthPath(rawPath);

    // Health check does not allocate a session cookie
    if (method === 'GET' && rawPath === '/health') {
      sendJson(res, 200, createUxSuccess({
        status: 'ok',
        simulated: true,
        sessions: sessions.size,
        maxSessions: sessions.maxSessions,
      }));
      return;
    }

    // Demo overlay JS does not require session allocation
    if (method === 'GET' && rawPath === '/demo/bar.js') {
      sendJs(res, barScript);
      return;
    }

    const cookies = parseCookies(req.headers.cookie);
    const { sessionId, store, isNew } = sessions.getOrCreate(cookies[DEMO_SESSION_COOKIE]);
    if (isNew) {
      setSessionCookie(req, res, sessionId);
    }

    try {
      await routeRequest({
        req,
        res,
        method,
        rawPath,
        authPath,
        requestId,
        store,
        activeStreams,
        heartbeatMs,
      });
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        sendJson(
          res,
          413,
          createUxError('KB_RUNTIME_INPUT_INVALID', {
            message: err.message,
            hint: `Send JSON payloads smaller than ${MAX_BODY_BYTES} bytes.`,
            correlationId: requestId,
          }),
        );
        return;
      }
      if (err instanceof InvalidJsonError) {
        sendJson(
          res,
          400,
          createUxError('KB_RUNTIME_INPUT_INVALID', {
            message: err.message,
            correlationId: requestId,
          }),
        );
        return;
      }
      if (err instanceof DemoStoreError) {
        sendJson(
          res,
          httpStatusForErrorCode(err.code),
          createUxError(err.code, {
            message: err.message,
            cause: err.options.cause,
            hint: err.options.hint,
            details: err.options.details,
            correlationId: requestId,
          }),
        );
        return;
      }
      sendJson(
        res,
        500,
        createUxError('KB_RUNTIME_INPUT_INVALID', {
          message: 'Unexpected simulated gateway error.',
          correlationId: requestId,
        }),
      );
    }
  };

  const server = createServer((req, res) => {
    void handleRequest(req, res);
  });

  const close = async (): Promise<void> => {
    for (const cleanup of [...activeStreams]) {
      cleanup();
    }
    sessions.close();
    await new Promise<void>((resolve, reject) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.close((err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  };

  return { server, sessions, close };
}

interface RouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  method: string;
  rawPath: string;
  authPath: string;
  requestId: string;
  store: DemoScenarioStore;
  activeStreams: Set<() => void>;
  heartbeatMs: number;
}

async function routeRequest(ctx: RouteContext): Promise<void> {
  const { req, res, method, rawPath, authPath, requestId, store, activeStreams, heartbeatMs } = ctx;

  // ── Auth routes (`/auth/*` and `/api/auth/*`) ──────────────────────────────
  if (method === 'GET' && authPath === '/auth/me') {
    sendJson(res, 200, {
      userId: DEMO_USER_ID,
      email: DEMO_USER_EMAIL,
      username: 'demo',
      displayName: 'Demo Developer',
      tenantId: DEMO_TENANT_ID,
      namespaceId: DEMO_TENANT_ID,
    });
    return;
  }

  if (method === 'GET' && authPath === '/auth/permissions') {
    sendJson(res, 200, {
      permissions: [...DEMO_DEFAULT_PERMISSIONS],
      policyRevision: 1,
    });
    return;
  }

  if (method === 'POST' && authPath === '/auth/refresh') {
    sendJson(res, 200, createUxSuccess({ refreshed: true, simulated: true }));
    return;
  }

  if (method === 'POST' && authPath === '/auth/logout') {
    sendJson(res, 200, createUxSuccess({ loggedOut: true, simulated: true }));
    return;
  }

  if (method === 'GET' && authPath === '/auth/tokens') {
    sendJson(res, 200, { tokens: store.listTokens() });
    return;
  }

  if (method === 'POST' && authPath === '/auth/tokens') {
    const body = await readJsonBody(req);
    const created = store.createToken({
      name: typeof body.name === 'string' ? body.name : undefined,
      expiresInDays: typeof body.expiresInDays === 'number' ? body.expiresInDays : undefined,
      allowedProjectIds: body.allowedProjectIds as string[] | null | undefined,
      allowedPermissions: body.allowedPermissions as string[] | null | undefined,
    });
    sendJson(res, 201, created);
    return;
  }

  const revokeTokenMatch = /^\/auth\/tokens\/([^/]+)\/revoke$/.exec(authPath);
  if (method === 'POST' && revokeTokenMatch) {
    const tokenId = decodeSegment(revokeTokenMatch[1]!);
    const ok = store.revokeToken(tokenId);
    if (!ok) {
      sendJson(res, 404, createUxError('KB_RUNTIME_RESOURCE_NOT_FOUND', {
        message: 'API token not found.',
        correlationId: requestId,
      }));
      return;
    }
    sendJson(res, 200, createUxSuccess({ revoked: true, id: tokenId }));
    return;
  }

  if (method === 'GET' && authPath === '/auth/apps') {
    sendJson(res, 200, createUxSuccess({ apps: store.listApps() }));
    return;
  }

  if (method === 'POST' && authPath === '/auth/apps') {
    const body = await readJsonBody(req);
    const created = store.createApp({
      name: typeof body.name === 'string' ? body.name : undefined,
      projectId: typeof body.projectId === 'string' ? body.projectId : undefined,
      permissions: body.permissions,
    });
    sendJson(res, 201, createUxSuccess(created));
    return;
  }

  const revokeAppMatch = /^\/auth\/apps\/([^/]+)\/revoke$/.exec(authPath);
  if (method === 'POST' && revokeAppMatch) {
    const appId = decodeSegment(revokeAppMatch[1]!);
    const ok = store.revokeApp(appId);
    if (!ok) {
      sendJson(res, 404, createUxError('KB_RUNTIME_RESOURCE_NOT_FOUND', {
        message: 'Platform app not found.',
        correlationId: requestId,
      }));
      return;
    }
    sendJson(res, 200, createUxSuccess({ revoked: true, appId }));
    return;
  }

  // ── Projects & Studio Registry ─────────────────────────────────────────────
  if (method === 'GET' && rawPath === '/api/v1/projects') {
    sendJson(res, 200, createUxSuccess([store.getProject()]));
    return;
  }

  const registryMatch = /^\/api\/v1\/projects\/([^/]+)\/rest\/studio\/registry$/.exec(rawPath);
  if (method === 'GET' && registryMatch) {
    sendJson(res, 200, createUxSuccess(store.getRegistry()));
    return;
  }

  if (method === 'GET' && rawPath === '/api/v1/events/registry') {
    let unsubscribe = () => {};
    const cleanup = openSseStream(req, res, store, activeStreams, heartbeatMs, () => unsubscribe());
    if (!cleanup) return;
    const initial = store.getRegistry();
    writeSseEvent(res, 'registry', {
      type: 'registry.snapshot',
      rev: initial.rev,
      projectId: store.getProject().id,
      ts: initial.generatedAt,
      registry: initial,
    }, initial.rev);
    unsubscribe = store.subscribeRegistry((event) => {
      writeSseEvent(res, 'registry', event, event.rev);
    });
    return;
  }

  const pluginsMatch = /^\/api\/v1\/projects\/([^/]+)\/rest\/plugins$/.exec(rawPath);
  if (method === 'GET' && pluginsMatch) {
    sendJson(res, 200, createUxSuccess({ plugins: store.getRegistry().plugins }));
    return;
  }

  const logsMatch = /^\/api\/v1\/projects\/([^/]+)\/rest\/logs$/.exec(rawPath);
  if (method === 'GET' && logsMatch) {
    sendJson(res, 200, createUxSuccess({ logs: store.getLogs(), auditLog: store.getAuditLog() }));
    return;
  }

  const statsMatch = /^\/api\/v1\/projects\/([^/]+)\/rest\/analytics\/stats$/.exec(rawPath);
  if (method === 'GET' && statsMatch) {
    sendJson(res, 200, createUxSuccess(store.getAnalyticsStats()));
    return;
  }

  const llmUsageMatch = /^\/api\/v1\/projects\/([^/]+)\/rest\/adapters\/llm\/usage$/.exec(rawPath);
  if (method === 'GET' && llmUsageMatch) {
    sendJson(res, 200, createUxSuccess(store.getLlmUsage()));
    return;
  }

  const activityMatch =
    /^\/api\/v1\/projects\/([^/]+)\/rest\/activity\/([^/]+)$/.exec(rawPath) ??
    /^\/api\/v1\/activity\/([^/]+)$/.exec(rawPath);
  if (method === 'POST' && activityMatch) {
    const op = decodeSegment(activityMatch[activityMatch.length - 1]!);
    const body = await readJsonBody(req);
    if (op === 'interaction.answer' && typeof body.runId === 'string' && typeof body.action === 'string') {
      const resolved = store.resolveApproval({
        runId: body.runId,
        action: body.action,
        comment: typeof body.comment === 'string' ? body.comment : undefined,
      });
      sendJson(res, 200, createUxSuccess(resolved));
      return;
    }
    sendJson(res, 200, createUxSuccess({ op, interactions: store.listActivities() }));
    return;
  }

  // ── Platform API & Config Swap ─────────────────────────────────────────────
  if (method === 'GET' && rawPath === '/platform/v1/adapters') {
    const adapters = Object.fromEntries(
      Object.entries(PLATFORM_ALLOWED_METHODS).map(([adapter, methods]) => [adapter, [...methods]]),
    );
    sendJson(res, 200, createUxSuccess({ adapters }));
    return;
  }

  const platformCallMatch = /^\/platform\/v1\/([^/]+)\/([^/]+)$/.exec(rawPath);
  if (method === 'POST' && platformCallMatch) {
    const adapter = decodeSegment(platformCallMatch[1]!);
    const adapterMethod = decodeSegment(platformCallMatch[2]!);
    const body = await readJsonBody(req);
    const args = Array.isArray(body.args) ? body.args : [];
    const result = store.invokePlatformAdapter(adapter, adapterMethod, args);
    sendJson(res, 200, createUxSuccess(result));
    return;
  }

  if (method === 'POST' && rawPath === '/api/v1/llm/chat/completions') {
    const body = await readJsonBody(req);
    const model = typeof body.model === 'string' ? body.model : undefined;
    sendJson(res, 200, createUxSuccess(store.simulateChatCompletion(model)));
    return;
  }

  if (method === 'GET' && rawPath === '/api/v1/admin/platform/config') {
    sendJson(res, 200, createUxSuccess(store.getPlatformConfig()));
    return;
  }

  if (method === 'POST' && rawPath === '/api/v1/admin/platform/config') {
    const body = await readJsonBody(req);
    const slot = typeof body.slot === 'string' ? body.slot : '';
    const provider = typeof body.provider === 'string' ? body.provider : '';
    const snapshot = store.swapAdapter({ slot, provider });
    sendJson(res, 200, createUxSuccess(snapshot));
    return;
  }

  // ── Workflow Runs & SSE ────────────────────────────────────────────────────
  const workflowRunsMatch = /^\/api\/v1\/projects\/([^/]+)\/workflow\/runs$/.exec(rawPath);
  if (workflowRunsMatch) {
    if (method === 'GET') {
      sendJson(res, 200, createUxSuccess({ runs: store.listWorkflowRuns() }));
      return;
    }
    if (method === 'POST') {
      const body = await readJsonBody(req);
      const started = store.startReleaseRun({
        targetBranch: typeof body.targetBranch === 'string' ? body.targetBranch : undefined,
        version: typeof body.version === 'string' ? body.version : undefined,
      });
      sendJson(res, 201, createUxSuccess(started));
      return;
    }
  }

  const workflowRunEventsMatch =
    /^\/api\/v1\/projects\/([^/]+)\/workflow\/runs\/([^/]+)\/events$/.exec(rawPath) ??
    /^\/api\/v1\/projects\/([^/]+)\/rest\/workflows\/runs\/([^/]+)\/events$/.exec(rawPath);
  if (method === 'GET' && workflowRunEventsMatch) {
    const runId = decodeSegment(workflowRunEventsMatch[2]!);
    const run = store.getWorkflowRun(runId);
    if (!run) {
      sendJson(res, 404, createUxError('KB_RUNTIME_RESOURCE_NOT_FOUND', {
        message: `Workflow run "${runId}" not found.`,
        correlationId: requestId,
      }));
      return;
    }
    let unsubscribe = () => {};
    const cleanup = openSseStream(req, res, store, activeStreams, heartbeatMs, () => unsubscribe());
    if (!cleanup) return;
    const history = store.getWorkflowEvents(runId);
    let sawDone = false;
    for (const ev of history) {
      writeSseEvent(res, 'workflow.event', ev, ev.sequence);
      if (ev.type === 'workflow.done') {
        sawDone = true;
      }
    }
    if (sawDone) {
      cleanup();
      return;
    }
    unsubscribe = store.subscribeWorkflow(runId, (ev) => {
      writeSseEvent(res, 'workflow.event', ev, ev.sequence);
      if (ev.type === 'workflow.done') {
        cleanup();
      }
    });
    return;
  }

  const workflowResolveMatch = /^\/api\/v1\/projects\/([^/]+)\/workflow\/runs\/([^/]+)\/approvals\/resolve$/.exec(rawPath);
  if (method === 'POST' && workflowResolveMatch) {
    const runId = decodeSegment(workflowResolveMatch[2]!);
    const body = await readJsonBody(req);
    const action = typeof body.action === 'string' ? body.action : '';
    const resolved = store.resolveApproval({
      runId,
      action,
      comment: typeof body.comment === 'string' ? body.comment : undefined,
    });
    sendJson(res, 200, createUxSuccess(resolved));
    return;
  }

  const workflowRunDetailMatch = /^\/api\/v1\/projects\/([^/]+)\/workflow\/runs\/([^/]+)$/.exec(rawPath);
  if (method === 'GET' && workflowRunDetailMatch) {
    const runId = decodeSegment(workflowRunDetailMatch[2]!);
    const run = store.getWorkflowRun(runId);
    if (!run) {
      sendJson(res, 404, createUxError('KB_RUNTIME_RESOURCE_NOT_FOUND', {
        message: `Workflow run "${runId}" not found.`,
        correlationId: requestId,
      }));
      return;
    }
    sendJson(res, 200, createUxSuccess({ run }));
    return;
  }

  // ── Demo Control Endpoints ─────────────────────────────────────────────────
  if (method === 'GET' && rawPath === '/demo/state') {
    sendJson(res, 200, createUxSuccess(store.getSnapshot()));
    return;
  }

  if (method === 'POST' && rawPath === '/demo/reset') {
    sendJson(res, 200, createUxSuccess(store.reset()));
    return;
  }

  if (method === 'POST' && rawPath === '/demo/cases/plugin-builder/draft') {
    const body = await readJsonBody(req);
    const prompt = typeof body.prompt === 'string' ? body.prompt : undefined;
    sendJson(res, 200, createUxSuccess(store.draftPlugin(prompt)));
    return;
  }

  if (method === 'POST' && rawPath === '/demo/cases/plugin-builder/approve') {
    sendJson(res, 200, createUxSuccess(store.approvePlugin()));
    return;
  }

  if (method === 'POST' && rawPath === '/demo/cases/scoped-pat/invoke') {
    const body = await readJsonBody(req);
    const bearer = extractBearerToken(req);
    const outcome = store.invokeScopedCall({
      tokenId: typeof body.tokenId === 'string' ? body.tokenId : undefined,
      rawToken: bearer,
      permission: typeof body.permission === 'string' ? body.permission : '',
      action: typeof body.action === 'string' ? body.action : undefined,
      projectId: typeof body.projectId === 'string' ? body.projectId : undefined,
    });
    if (outcome.allowed) {
      sendJson(res, 200, createUxSuccess({
        allowed: true,
        result: outcome.result,
        auditEntry: outcome.auditEntry,
      }));
      return;
    }
    sendJson(
      res,
      403,
      createUxError('KB_AUTH_FORBIDDEN', {
        details: { permission: outcome.permission },
        cause: outcome.reason,
        correlationId: requestId,
      }),
    );
    return;
  }

  sendJson(
    res,
    404,
    createUxError('KB_RUNTIME_RESOURCE_NOT_FOUND', {
      message: `Route ${method} ${rawPath} not found on simulated demo gateway.`,
      correlationId: requestId,
    }),
  );
}
