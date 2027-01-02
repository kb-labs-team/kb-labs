#!/usr/bin/env node
/**
 * Studio static server — serves built SPA from dist/.
 * All routes fall back to index.html (SPA routing).
 *
 * Runtime config is injected into index.html so the same bundle works in any
 * environment without rebuilding. Set env vars to configure the SPA:
 *
 *   KB_API_BASE_URL   – API gateway URL  (default: http://localhost:4000/api/v1)
 *   KB_GATEWAY_TOKEN  – optional auth token for the gateway
 *   KB_EVENTS_BASE_URL – SSE/events base URL (defaults to KB_API_BASE_URL)
 *   PORT              – Studio server port   (default: 3000)
 *   HOST              – bind address (default: 0.0.0.0; set 127.0.0.1 to restrict to loopback)
 *   KB_LOCAL_PLUGINS_DIR – optional dev-only override directory for serving locally built
 *                          plugin widgets (<dir>/<plugin>/dist/widgets/*) before proxying
 *
 * In production, put nginx/ALB/Cloudflare in front — they handle proxying.
 * This server only serves static files.
 */
import { createServer, request as httpRequest } from 'node:http';
import { createHash } from 'node:crypto';
import { readFile, stat, realpath } from 'node:fs/promises';
import { join, extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const DIST = resolve(__dirname, 'dist');
// Studio is a static server outside the transport map (no one routes to it via
// the gateway), so it reads the offset directly — edge service. KB_NET_OFFSET is
// a LOCAL mechanism for parallel environments; 0 in cloud/k8s.
const PORT = Number(process.env.PORT ?? 3000) + (Number(process.env.KB_NET_OFFSET) || 0);
const HOST = process.env.HOST ?? '0.0.0.0';

function deriveConnectOrigins(rawUrls = []) {
  const origins = [];
  const seen = new Set();
  const add = (value) => {
    if (!seen.has(value)) {
      seen.add(value);
      origins.push(value);
    }
  };
  for (const raw of rawUrls) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed || !/^(?:https?|wss?):\/\//i.test(trimmed)) continue;
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      // Ignore malformed URLs — runtime config falls back safely.
      continue;
    }
    if (parsed.protocol === 'http:') {
      add(parsed.origin);
      add(`ws://${parsed.host}`);
    } else if (parsed.protocol === 'https:') {
      add(parsed.origin);
      add(`wss://${parsed.host}`);
    } else if (parsed.protocol === 'ws:') {
      add(parsed.origin);
      add(`http://${parsed.host}`);
    } else if (parsed.protocol === 'wss:') {
      add(parsed.origin);
      add(`https://${parsed.host}`);
    }
  }
  return origins;
}

export function buildStudioCspHeader({ scriptSha256, connectOrigins = [] } = {}) {
  const normalizedOrigins = deriveConnectOrigins(connectOrigins);
  const scriptSrc = scriptSha256
    ? `script-src 'self' 'sha256-${scriptSha256}'`
    : "script-src 'self'";
  const connectSrc = normalizedOrigins.length > 0
    ? `connect-src 'self' ${normalizedOrigins.join(' ')}`
    : "connect-src 'self'";
  return [
    "default-src 'self'",
    scriptSrc,
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self' data:",
    "img-src 'self' data: blob:",
    connectSrc,
    "worker-src 'self' blob:",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'none'",
    "form-action 'self'",
  ].join('; ');
}

function collectConnectOrigins(config) {
  return deriveConnectOrigins([config?.KB_API_BASE_URL, config?.KB_EVENTS_BASE_URL]);
}

export const SECURITY_HEADERS = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Content-Security-Policy': buildStudioCspHeader(),
});

export function buildStudioRuntimeConfig(env = process.env) {
  const omitInlineTokens =
    env.NODE_ENV === 'production' && env.KB_STUDIO_ALLOW_INLINE_TOKEN !== 'true';
  const defaultApiBaseUrl =
    env.NODE_ENV === 'production' ? '/api/v1' : 'http://localhost:4000/api/v1';
  return Object.fromEntries(
    Object.entries({
      KB_API_BASE_URL: env.KB_API_BASE_URL ?? defaultApiBaseUrl,
      KB_GATEWAY_TOKEN: omitInlineTokens ? undefined : (env.KB_GATEWAY_TOKEN ?? undefined),
      KB_EVENTS_BASE_URL: env.KB_EVENTS_BASE_URL ?? undefined,
      KB_EVENTS_AUTH_TOKEN: omitInlineTokens ? undefined : (env.KB_EVENTS_AUTH_TOKEN ?? undefined),
    }).filter(([, v]) => v !== undefined),
  );
}

export function handleStudioProbeRequest(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return false;
  }
  const pathOnly = (req.url ?? '/').split('?')[0];
  if (pathOnly !== '/health' && pathOnly !== '/ready') {
    return false;
  }
  res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...SECURITY_HEADERS,
  });
  if (req.method === 'HEAD') {
    res.end();
  } else {
    res.end(JSON.stringify({ ok: true, status: 'healthy', service: 'kb-studio' }));
  }
  return true;
}

export function installGracefulShutdown(httpServer, proc = process, timeoutMs = 5_000) {
  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    const forceTimer = setTimeout(() => proc.exit(0), timeoutMs);
    forceTimer.unref?.();
    httpServer.close(() => {
      clearTimeout(forceTimer);
      proc.exit(0);
    });
  };
  proc.on('SIGTERM', shutdown);
  proc.on('SIGINT', shutdown);
  return shutdown;
}

export function serializeJsonForHtml(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function resolveDistPath(distDir, rawUrl) {
  const pathOnly = (rawUrl ?? '/').split('?')[0];
  let decoded;
  try {
    decoded = decodeURIComponent(pathOnly);
  } catch {
    return { status: 400 };
  }
  if (decoded.includes('\0')) {
    return { status: 400 };
  }
  const root = resolve(distDir);
  const rel = decoded.startsWith('/') ? decoded : '/' + decoded;
  const safePath = resolve(root, '.' + rel);
  if (safePath !== root && !safePath.startsWith(root + sep)) {
    return { status: 403 };
  }
  return { path: safePath };
}

const LOCAL_PLUGIN_WIDGET_RE =
  /^\/(?:api\/v1\/projects\/[^/]+\/rest\/)?plugins\/(?:@kb-labs(?:\/|%2[fF])|%40kb-labs(?:\/|%2[fF]))([a-z0-9-]+)\/widgets\/(.+)$/;

export function resolveLocalPluginWidgetPath(pluginsDir, rawUrl) {
  if (!pluginsDir) return null;
  const pathOnly = (rawUrl ?? '').split('?')[0];
  const match = LOCAL_PLUGIN_WIDGET_RE.exec(pathOnly);
  if (!match) return null;
  const [, pluginName, relFile] = match;
  const widgetsDir = resolve(pluginsDir, pluginName, 'dist', 'widgets');
  const resolved = resolveDistPath(widgetsDir, '/' + relFile);
  if (resolved.status) {
    return { status: resolved.status };
  }
  return { widgetsDir, path: resolved.path };
}

export function stripInternalHeaders(headers) {
  const cleaned = {};
  for (const [key, value] of Object.entries(headers ?? {})) {
    const lower = key.toLowerCase();
    if (lower === 'x-internal-secret' || lower.startsWith('x-kb-auth-')) {
      continue;
    }
    cleaned[key] = value;
  }
  return cleaned;
}

// Runtime config — values come from the process environment.
// null values are omitted so the SPA falls back to its own defaults.
const runtimeConfig = buildStudioRuntimeConfig(process.env);

const configScriptBody = `window.__KB_STUDIO_CONFIG__ = ${serializeJsonForHtml(runtimeConfig)};`;
const configScript = `<script>${configScriptBody}</script>`;
const configScriptSha256 = createHash('sha256').update(configScriptBody, 'utf8').digest('base64');
const htmlCspHeader = buildStudioCspHeader({
  scriptSha256: configScriptSha256,
  connectOrigins: collectConnectOrigins(runtimeConfig),
});

// Dev proxy: forward /api/* and /plugins/* to the gateway (same-origin mode).
const proxyTargetCandidate =
  process.env.API_PROXY_TARGET ||
  process.env.KB_GATEWAY_ORIGIN ||
  (/^https?:\/\//i.test(runtimeConfig.KB_API_BASE_URL ?? '') ? runtimeConfig.KB_API_BASE_URL : null);
let GATEWAY_ORIGIN = null;
if (proxyTargetCandidate) {
  try {
    GATEWAY_ORIGIN = new URL(proxyTargetCandidate).origin;
  } catch {
    console.error(`[studio] Invalid proxy target: "${proxyTargetCandidate}" — must be a full URL with scheme (e.g. http://localhost:4000). Proxy disabled.`);
  }
}

function isDevProxyEnabled(env = process.env) {
  return env.NODE_ENV !== 'production' || env.KB_STUDIO_ENABLE_DEV_PROXY === 'true';
}

const LOCAL_PLUGINS_DIR = process.env.KB_LOCAL_PLUGINS_DIR
  ? resolve(process.env.KB_LOCAL_PLUGINS_DIR)
  : null;

async function tryServeLocalPluginWidget(req, res) {
  if (!LOCAL_PLUGINS_DIR || !isDevProxyEnabled()) return false;
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;

  const match = resolveLocalPluginWidgetPath(LOCAL_PLUGINS_DIR, req.url);
  if (!match) return false;
  if (match.status) {
    res.writeHead(match.status, SECURITY_HEADERS);
    res.end(match.status === 400 ? 'Bad Request' : 'Forbidden');
    return true;
  }

  let realFilePath;
  try {
    const s = await stat(match.path);
    if (!s.isFile()) return false;
    const [realWidgetsDir, resolvedRealFile] = await Promise.all([
      realpath(match.widgetsDir),
      realpath(match.path),
    ]);
    if (!resolvedRealFile.startsWith(realWidgetsDir + sep)) {
      res.writeHead(403, SECURITY_HEADERS);
      res.end('Forbidden');
      return true;
    }
    realFilePath = resolvedRealFile;
  } catch {
    return false;
  }

  try {
    const mime = MIME[extname(realFilePath)] ?? 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': mime,
      'Cache-Control': 'no-store',
      'X-KB-Local-Plugin': '1',
      ...SECURITY_HEADERS,
    });
    if (req.method === 'HEAD') {
      res.end();
    } else {
      res.end(await readFile(realFilePath));
    }
    return true;
  } catch {
    return false;
  }
}

function proxyToGateway(req, res) {
  if (!isDevProxyEnabled()) {
    res.writeHead(404, SECURITY_HEADERS);
    res.end('Not found');
    return;
  }
  // Match rspack dev proxy routing: Gateway registers auth routes at /auth/*
  // while REST routes live at /api/v1/* and plugin remotes at /plugins/*.
  const targetPath = req.url.startsWith('/api/auth')
    ? (req.url.replace(/^\/api/, '') || '/')
    : req.url;
  const gw = new URL(GATEWAY_ORIGIN);
  const cleaned = stripInternalHeaders(req.headers);
  const remoteAddr = req.socket?.remoteAddress ?? '127.0.0.1';
  const existingXff = cleaned['x-forwarded-for'];
  const xff = typeof existingXff === 'string' && existingXff.length > 0
    ? `${existingXff}, ${remoteAddr}`
    : remoteAddr;
  const options = {
    hostname: gw.hostname,
    port:     gw.port || 80,
    path:     targetPath,
    method:   req.method,
    headers:  {
      ...cleaned,
      host: gw.host,
      'x-forwarded-for': xff,
      'x-forwarded-host': req.headers.host ?? '',
      'x-forwarded-proto':
        typeof cleaned['x-forwarded-proto'] === 'string' && cleaned['x-forwarded-proto']
          ? cleaned['x-forwarded-proto']
          : 'http',
    },
  };
  const proxy = httpRequest(options, (pRes) => {
    res.writeHead(pRes.statusCode, pRes.headers);
    pRes.pipe(res, { end: true });
  });
  proxy.on('error', (err) => {
    if (!res.headersSent) {
      res.writeHead(502);
      res.end('Bad Gateway');
    } else {
      res.destroy(err);
    }
  });
  req.pipe(proxy, { end: true });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js':   'application/javascript; charset=utf-8',
  '.mjs':  'application/javascript; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.json': 'application/json',
  '.map':  'application/json',
  '.webmanifest': 'application/manifest+json',
  '.svg':  'image/svg+xml',
  '.png':  'image/png',
  '.ico':  'image/x-icon',
  '.woff2':'font/woff2',
  '.woff': 'font/woff',
  '.ttf':  'font/ttf',
};

const server = createServer(async (req, res) => {
  if (handleStudioProbeRequest(req, res)) {
    return;
  }

  // Dev proxy: forward /api/* and /plugins/* to gateway (disabled in production unless opted in)
  if ((req.url.startsWith('/api/') || req.url.startsWith('/plugins/')) && GATEWAY_ORIGIN) {
    if (!isDevProxyEnabled()) {
      res.writeHead(404, SECURITY_HEADERS);
      res.end('Not found');
      return;
    }
    if (await tryServeLocalPluginWidget(req, res)) {
      return;
    }
    proxyToGateway(req, res);
    return;
  }

  // Decode safely and prevent path traversal (including sibling-prefix bypasses)
  const resolved = resolveDistPath(DIST, req.url);
  if (resolved.status === 400) {
    res.writeHead(400, SECURITY_HEADERS); res.end('Bad Request'); return;
  }
  if (resolved.status === 403) {
    res.writeHead(403, SECURITY_HEADERS); res.end('Forbidden'); return;
  }

  let filePath = resolved.path;

  try {
    const s = await stat(filePath);
    if (s.isDirectory()) filePath = join(filePath, 'index.html');
  } catch {
    // File not found → SPA fallback
    filePath = join(DIST, 'index.html');
  }

  try {
    const [realDist, realFilePath] = await Promise.all([realpath(DIST), realpath(filePath)]);
    if (realFilePath !== realDist && !realFilePath.startsWith(realDist + sep)) {
      res.writeHead(403, SECURITY_HEADERS);
      res.end('Forbidden');
      return;
    }
    filePath = realFilePath;
  } catch {
    res.writeHead(404, SECURITY_HEADERS);
    res.end('Not found');
    return;
  }

  try {
    const ext = extname(filePath);
    const mime = MIME[ext] ?? 'application/octet-stream';
    const isHtml = ext === '.html';
    const cache = isHtml ? 'no-cache' : 'public, max-age=31536000, immutable';

    if (isHtml) {
      const reqPathOnly = (req.url ?? '/').split('?')[0];
      const isActivateRoute = reqPathOnly === '/activate' || reqPathOnly.startsWith('/activate/');
      // Inject runtime config before </head> so it's available when the bundle runs
      const html = (await readFile(filePath, 'utf-8')).replace('</head>', `${configScript}</head>`);
      res.writeHead(200, {
        'Content-Type': mime,
        'Cache-Control': cache,
        ...SECURITY_HEADERS,
        'Referrer-Policy': isActivateRoute ? 'no-referrer' : SECURITY_HEADERS['Referrer-Policy'],
        'Content-Security-Policy': htmlCspHeader,
      });
      res.end(html);
    } else {
      const data = await readFile(filePath);
      res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': cache, ...SECURITY_HEADERS });
      res.end(data);
    }
  } catch {
    res.writeHead(404, SECURITY_HEADERS); res.end('Not found');
  }
});

// Only listen when this file is the entrypoint — a bare `import` (e.g. the
// release pipeline's clean-install packaging check) must not start a server.
// Deploy installs run through a `services/<short>/current` symlink: Node
// resolves symlinks when computing import.meta.url but leaves process.argv[1]
// as the literal (unresolved) path it was invoked with, so a strict string
// comparison never matches there — the guard silently fails, listen() is
// never called, and the process exits 0 without starting. Compare realpaths
// on both sides so a symlinked entrypoint still counts as "this is main".
async function isEntrypoint() {
  if (!process.argv[1]) return false;
  try {
    const [self, argv1] = await Promise.all([
      realpath(fileURLToPath(import.meta.url)),
      realpath(process.argv[1]),
    ]);
    return self === argv1;
  } catch {
    return false;
  }
}

if (await isEntrypoint()) {
  installGracefulShutdown(server);
  server.listen(PORT, HOST, () => {
    console.log(`Studio  http://localhost:${PORT}`);
    console.log(`API     ${runtimeConfig.KB_API_BASE_URL}`);
    if (LOCAL_PLUGINS_DIR && isDevProxyEnabled()) {
      console.log(`Plugins ${LOCAL_PLUGINS_DIR}`);
    }
  });
}
