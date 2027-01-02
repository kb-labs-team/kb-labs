#!/usr/bin/env node
/**
 * CLI entrypoint for `@kb-labs/demo-gateway`.
 */

import { createDemoGatewayServer } from './server.js';

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const host = process.env.HOST?.trim() || '127.0.0.1';
const port = parsePositiveInt(process.env.PORT, 3005);
const maxSessions = parsePositiveInt(process.env.DEMO_MAX_SESSIONS, 1000);
const sessionTtlMs = parsePositiveInt(process.env.DEMO_SESSION_TTL_MS, 30 * 60_000);
const analyticsOrigin = process.env.DEMO_ANALYTICS_ORIGIN?.trim() || '/api/events';
const trustProxy = process.env.DEMO_TRUST_PROXY?.trim() || 'loopback';

const handle = createDemoGatewayServer({
  maxSessions,
  sessionTtlMs,
  analyticsOrigin,
  trustProxy,
});

let shuttingDown = false;
const shutdown = async (signal: string): Promise<void> => {
  if (shuttingDown) return;
  shuttingDown = true;
  process.stdout.write(`[demo-gateway] Received ${signal}, shutting down...\n`);
  try {
    await handle.close();
    process.exit(0);
  } catch (err) {
    process.stderr.write(`[demo-gateway] Shutdown error: ${String(err)}\n`);
    process.exit(1);
  }
};

process.on('SIGTERM', () => {
  void shutdown('SIGTERM');
});
process.on('SIGINT', () => {
  void shutdown('SIGINT');
});

handle.server.listen(port, host, () => {
  process.stdout.write(`[demo-gateway] Listening on http://${host}:${port} (simulated, maxSessions=${maxSessions})\n`);
});
