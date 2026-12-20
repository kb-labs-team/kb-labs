import { X509Certificate } from 'node:crypto';
import { assertSafeIdentifier } from './config-loader.js';
import type { EndpointConfig } from '../contracts/config.js';
import type { EndpointProbe } from '../contracts/models.js';
import type { ShellExecFn } from './ssh-collector.js';

export interface EndpointCollectorDeps {
  fetch: typeof fetch;
  shellExec?: ShellExecFn;
}

async function inspectTlsExpiry(
  shellExec: ShellExecFn,
  hostname: string,
  port: number,
  now: Date,
): Promise<{ notAfter?: string; daysRemaining?: number; error?: string }> {
  try {
    const safeHost = assertSafeIdentifier(hostname, 'hostname');
    const sClient = await shellExec(
      'openssl',
      ['s_client', '-servername', safeHost, '-connect', `${safeHost}:${port}`],
      { timeout: 8000 },
    );
    const certMatch = sClient.stdout.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/);
    if (!certMatch) {
      return { error: sClient.stderr.trim() || 'No peer certificate returned by openssl s_client' };
    }
    const cert = new X509Certificate(certMatch[0]);
    const parsed = new Date(cert.validTo);
    if (Number.isNaN(parsed.getTime())) {
      return { error: `Unable to parse certificate expiry: ${cert.validTo}` };
    }
    return {
      notAfter: parsed.toISOString(),
      daysRemaining: Math.floor((parsed.getTime() - now.getTime()) / 86_400_000),
    };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

export async function probeEndpoint(
  deps: EndpointCollectorDeps,
  cfg: EndpointConfig,
  now: Date = new Date(),
): Promise<EndpointProbe> {
  const checkedAt = now.toISOString();
  const startMs = Date.now();
  let statusCode: number | undefined;
  let latencyMs: number | undefined;
  let ok = false;
  let error: string | undefined;

  try {
    const response = await deps.fetch(cfg.url, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
    latencyMs = Date.now() - startMs;
    statusCode = response.status;
    ok = cfg.expectedStatus.includes(response.status);
    if (!ok) {
      error = `Unexpected HTTP status ${response.status} (expected ${cfg.expectedStatus.join(', ')})`;
    }
  } catch (err) {
    latencyMs = Date.now() - startMs;
    error = err instanceof Error ? err.message : String(err);
  }

  let tlsNotAfter: string | undefined;
  let tlsDaysRemaining: number | undefined;
  let tlsError: string | undefined;

  if (cfg.checkTls && cfg.url.startsWith('https://') && deps.shellExec) {
    const parsed = new URL(cfg.url);
    const port = parsed.port ? Number(parsed.port) : 443;
    const tls = await inspectTlsExpiry(deps.shellExec, parsed.hostname, port, now);
    tlsNotAfter = tls.notAfter;
    tlsDaysRemaining = tls.daysRemaining;
    tlsError = tls.error;
  }

  return {
    id: `ep_${cfg.id}_${checkedAt}`,
    endpointId: cfg.id,
    label: cfg.label,
    url: cfg.url,
    checkedAt,
    sourceStatus: {
      source: 'https',
      targetId: cfg.id,
      status: error && statusCode === undefined ? 'error' : 'ok',
      checkedAt,
      durationMs: latencyMs,
      ...(error && statusCode === undefined ? { error } : {}),
    },
    ok,
    ...(statusCode !== undefined ? { statusCode } : {}),
    expectedStatus: cfg.expectedStatus,
    ...(latencyMs !== undefined ? { latencyMs } : {}),
    ...(tlsNotAfter ? { tlsNotAfter } : {}),
    ...(tlsDaysRemaining !== undefined ? { tlsDaysRemaining } : {}),
    ...(tlsError ? { tlsError } : {}),
    ...(error ? { error } : {}),
  };
}
