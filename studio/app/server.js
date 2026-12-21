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
 *
 * In production, put nginx/ALB/Cloudflare in front — they handle proxying.
 * This server only serves static files.
 */
import { createServer, request as httpRequest } from 'node:http';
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

export const SECURITY_HEADERS = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Content-Security-Policy': "object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
});

export function buildStudioRuntimeConfig(env = process.env) {
  const omitInlineTokens =
    env.NODE_ENV === 'production' && env.KB_STUDIO_ALLOW_INLINE_TOKEN !== 'true';
  return Object.fromEntries(
    Object.entries({
      KB_API_BASE_URL: env.KB_API_BASE_URL ?? 'http://localhost:4000/api/v1',
      KB_GATEWAY_TOKEN: omitInlineTokens ? undefined : (env.KB_GATEWAY_TOKEN ?? undefined),
      KB_EVENTS_BASE_URL: env.KB_EVENTS_BASE_URL ?? undefined,
      KB_EVENTS_AUTH_TOKEN: omitInlineTokens ? undefined : (env.KB_EVENTS_AUTH_TOKEN ?? undefined),
    }).filter(([, v]) => v !== undefined),
  );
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

const configScript = `<script>window.__KB_STUDIO_CONFIG__ = ${serializeJsonForHtml(runtimeConfig)};</script>`;

// Dev proxy: /api/* → gateway (strips /api prefix so /api/auth/me → gateway:/auth/me)
let GATEWAY_ORIGIN;
try {
  GATEWAY_ORIGIN = new URL(runtimeConfig.KB_API_BASE_URL).origin;
} catch {
  console.error(`[studio] Invalid KB_API_BASE_URL: "${runtimeConfig.KB_API_BASE_URL}" — must be a full URL with scheme (e.g. http://localhost:4000). Proxy disabled.`);
  GATEWAY_ORIGIN = null;
}

function isDevProxyEnabled(env = process.env) {
  return env.NODE_ENV !== 'production' || env.KB_STUDIO_ENABLE_DEV_PROXY === 'true';
}

function proxyToGateway(req, res) {
  if (!isDevProxyEnabled()) {
    res.writeHead(404, SECURITY_HEADERS);
    res.end('Not found');
    return;
  }
  const targetPath = req.url.replace(/^\/api/, '') || '/';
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
      'x-forwarded-proto': 'http',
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
  '.css':  'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg':  'image/svg+xml',
  '.png':  'image/png',
  '.ico':  'image/x-icon',
  '.woff2':'font/woff2',
  '.woff': 'font/woff',
  '.ttf':  'font/ttf',
};

const server = createServer(async (req, res) => {
  // Dev proxy: forward /api/* to gateway (disabled in production unless opted in)
  if (req.url.startsWith('/api/') && GATEWAY_ORIGIN) {
    if (!isDevProxyEnabled()) {
      res.writeHead(404, SECURITY_HEADERS);
      res.end('Not found');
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
      // Inject runtime config before </head> so it's available when the bundle runs
      const html = (await readFile(filePath, 'utf-8')).replace('</head>', `${configScript}</head>`);
      res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': cache, ...SECURITY_HEADERS });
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
  server.listen(PORT, HOST, () => {
    console.log(`Studio  http://localhost:${PORT}`);
    console.log(`API     ${runtimeConfig.KB_API_BASE_URL}`);
  });
}
