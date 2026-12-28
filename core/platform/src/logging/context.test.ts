import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createContextLogger, isAgentDiagnosticsEnabled, withProcessSensitiveValues } from "./context.js";
import type { ILogger } from "../adapters/logger.js";

function productionTypeScriptFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (['.git', 'dist', 'node_modules'].includes(entry.name)) {return [];}
      return productionTypeScriptFiles(file);
    }
    if (!entry.isFile() || !/\.(?:ts|tsx|mts|cts)$/.test(entry.name)) {return [];}
    if (/(?:\.test|\.spec|\.typecheck)\.(?:ts|tsx|mts|cts)$/.test(entry.name) || file.includes(`${path.sep}__tests__${path.sep}`)) {return [];}
    return [file];
  });
}

function captureLogger(records: Array<Record<string, unknown>>): ILogger {
  const write = (
    level: string,
    message: string,
    meta?: Record<string, unknown>,
  ) => {
    records.push({ level, message, ...(meta ?? {}) });
  };
  return {
    trace: (message, meta) => write("trace", message, meta),
    debug: (message, meta) => write("debug", message, meta),
    info: (message, meta) => write("info", message, meta),
    warn: (message, meta) => write("warn", message, meta),
    error: (message, error, meta) =>
      write("error", message, { ...(meta ?? {}), ...(error ? { error } : {}) }),
    fatal: (message, error, meta) =>
      write("fatal", message, { ...(meta ?? {}), ...(error ? { error } : {}) }),
    child: () => captureLogger(records),
    flush: async () => {},
  };
}

describe("createContextLogger", () => {
  it('has no per-module sensitive-value logger scopes', () => {
    const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../');
    const callers = productionTypeScriptFiles(repositoryRoot).filter((file) =>
      /\.withSensitiveValues\s*\(/.test(readFileSync(file, 'utf8')),
    );
    expect(callers).toEqual([]);
  });

  it("inherits platform and correlation identity when a plugin creates children", () => {
    const records: Array<Record<string, unknown>> = [];
    const parent = createContextLogger(captureLogger(records), {
      applicationId: "rest",
      serviceId: "rest",
      instanceId: "host:1",
      layer: "service",
    }).forOperation("http.request", {
      requestId: "request-1",
      traceId: "trace-1",
    });

    parent
      .forPlugin({ pluginId: "release", pluginVersion: "1.0.0" })
      .child({
        requestId: "plugin-value",
        traceId: "plugin-trace",
        "plugin.task": "publish",
      })
      .info("Plugin completed", {
        requestId: "record-value",
        pluginId: "other",
      });

    expect(records).toEqual([
      expect.objectContaining({
        applicationId: "rest",
        serviceId: "rest",
        instanceId: "host:1",
        requestId: "request-1",
        traceId: "trace-1",
        pluginId: "release",
        pluginVersion: "1.0.0",
        "plugin.task": "publish",
      }),
    ]);
  });

  it("emits agent remediation only when diagnostics are explicitly enabled", () => {
    const records: Array<Record<string, unknown>> = [];
    const logger = createContextLogger(captureLogger(records), {
      applicationId: "rest",
      serviceId: "rest",
      instanceId: "host:1",
      layer: "service",
    });
    const original = process.env.KB_DIAGNOSTICS;
    delete process.env.KB_DIAGNOSTICS;
    logger.event("warn", {
      event: "adapter.degraded",
      diagnostic: { summary: "Redis is unavailable", confidence: "high" },
    });
    process.env.KB_DIAGNOSTICS = "agent";
    logger.event("warn", {
      event: "adapter.degraded",
      diagnostic: { summary: "Redis is unavailable", confidence: "high" },
    });
    if (original === undefined) {
      delete process.env.KB_DIAGNOSTICS;
    } else {
      process.env.KB_DIAGNOSTICS = original;
    }

    expect(records[0]).not.toHaveProperty("diagnostic");
    expect(records[1]).toMatchObject({
      diagnostic: { summary: "Redis is unavailable" },
    });
    expect(isAgentDiagnosticsEnabled({ KB_DIAGNOSTICS: "agent" })).toBe(true);
  });

  // case: S-028.5
  it('redacts registered secret values from log messages, nested fields, and errors', () => {
    const records: Array<Record<string, unknown>> = [];
    const logger = createContextLogger(captureLogger(records), {
      applicationId: 'workflow',
      serviceId: 'workflow',
      instanceId: 'test',
      layer: 'service',
    });
    logger.registerSensitiveValues(['sentinel-token']);

    logger.info('Step input contained sentinel-token', {
      inputs: { env: { ACCESS_TOKEN: 'sentinel-token' } },
      'sentinel-token': 'dynamic field name',
    });
    const error = new Error('request used sentinel-token', { cause: { token: 'sentinel-token' } });
    logger.error('Step failed', error, {
      detail: ['sentinel-token'],
    });

    expect(JSON.stringify(records)).not.toContain('sentinel-token');
    expect(JSON.stringify(records)).toContain('[REDACTED]');
    const emittedError = records[1]?.error as Error;
    expect(emittedError.message).not.toContain('sentinel-token');
    expect(emittedError.stack).not.toContain('sentinel-token');
    expect((emittedError.cause as { token: string }).token).toBe('[REDACTED]');
  });

  it('keeps ordinary environment values readable while redacting explicitly declared secrets', () => {
    const records: Array<Record<string, unknown>> = [];
    const logger = createContextLogger(captureLogger(records), {
      applicationId: 'workflow',
      serviceId: 'workflow',
      instanceId: 'test',
      layer: 'service',
    });
    logger.registerSensitiveValues(['declared-secret-value']);

    logger.info('Running in production with declared-secret-value');

    expect(records[0]?.message).toBe('Running in production with [REDACTED]');
  });

  it('redacts execution-scoped secrets only inside their async request context', async () => {
    const records: Array<Record<string, unknown>> = [];
    const logger = createContextLogger(captureLogger(records), {
      applicationId: 'rest-api', serviceId: 'rest', instanceId: 'test', layer: 'service',
    });
    const secret = 'request-scoped-flag-secret';
    await withProcessSensitiveValues([secret], async () => {
      await Promise.resolve();
      logger.error(`handler failed with ${secret}`);
    });
    logger.info(`later unrelated request used ${secret}`);
    expect(records[0]?.message).toContain('[REDACTED]');
    expect(records[0]?.message).not.toContain(secret);
    expect(records[1]?.message).toContain(secret);
  });

  // case: S-203.26
  it('redacts request-scoped secrets in nested logger fields and nested error causes', async () => {
    const records: Array<Record<string, unknown>> = [];
    const logger = createContextLogger(captureLogger(records), {
      applicationId: 'rest-api', serviceId: 'rest', instanceId: 'test', layer: 'service',
    });
    const secret = 'nested-request-secret';
    await withProcessSensitiveValues([secret], async () => {
      logger.info('request failed', { fields: { nested: [{ token: secret }] } });
      logger.error('nested failure', new Error('outer', { cause: { error: new Error(`inner ${secret}`) } }));
    });
    expect(JSON.stringify(records)).not.toContain(secret);
    expect(JSON.stringify(records)).toContain('[REDACTED]');
  });

  it("preserves Pino-compatible fields-first calls from Fastify and plugins", () => {
    const records: Array<Record<string, unknown>> = [];
    const logger = createContextLogger(captureLogger(records), {
      applicationId: "kb-labs",
      serviceId: "rest",
      instanceId: "test",
      layer: "service",
    });

    (
      logger.info as unknown as (
        fields: Record<string, unknown>,
        message: string,
      ) => void
    )(
      { pluginId: "@kb-labs/test", "http.route": "/plugins/test" },
      "Mounted route",
    );

    expect(records).toContainEqual(
      expect.objectContaining({
        message: "Mounted route",
        pluginId: "@kb-labs/test",
        "http.route": "/plugins/test",
        serviceId: "rest",
      }),
    );
  });

  // audit: INV-08
  it("redacts unregistered secret patterns one-way even without registered literal secrets", () => {
    const records: Array<Record<string, unknown>> = [];
    const logger = createContextLogger(captureLogger(records), {
      applicationId: "gateway",
      serviceId: "gateway",
      instanceId: "test",
      layer: "service",
    });

    const openAiKey = ["sk", "fixture", "1234567890abcdefghij"].join("-");
    const hostToken = ["kbl", "host", "fixture", "1234567890ab"].join("_");
    const runtimeToken = ["kbrt", "fixture", "1234567890abcdef"].join("_");
    const bearer = ["Bearer", "fixturebearertoken1234567890"].join(" ");
    const dbUri = ["postgres://", "svc", ":", "secretpw", "@db.internal:5432/app"].join("");
    const observedAt = new Date("2026-01-01T00:00:00.000Z");
    const circular: Record<string, unknown> = { token: openAiKey };
    circular.self = circular;

    logger.info(`calling with ${hostToken}`, {
      auth: bearer,
      runtime: runtimeToken,
      observedAt,
      circular,
    });
    logger.error(
      "upstream failed",
      new Error(`auth ${openAiKey}`, { cause: { dsn: dbUri } }),
    );

    const serialized = JSON.stringify(records);
    expect(serialized).not.toContain(openAiKey);
    expect(serialized).not.toContain(hostToken);
    expect(serialized).not.toContain(runtimeToken);
    expect(serialized).not.toContain(bearer);
    expect(serialized).not.toContain("secretpw");
    expect(serialized).toContain("[REDACTED:kb-labs-token]");
    expect(serialized).toContain("[REDACTED:kb-runtime-token]");
    expect(serialized).toContain("[REDACTED:auth-header-token]");
    expect(serialized).toContain("[REDACTED:openai-key]");
    const capturedError = records[1]?.error as (Error & { cause?: { dsn?: string } }) | undefined;
    expect(capturedError?.cause?.dsn).toBe("[REDACTED:postgres-uri]");
    expect(records[0]?.observedAt).toBe(observedAt);
    expect((records[0]?.circular as Record<string, unknown>).self).toBe("[Circular]");
  });
});
