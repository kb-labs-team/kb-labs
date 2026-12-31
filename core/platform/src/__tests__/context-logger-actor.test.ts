import { describe, expect, it } from 'vitest';
import type { ILogger, LogLevel, LogRecord } from '../adapters/logger.js';
import { createContextLogger } from '../logging/context.js';
import { LOG_CONTEXT_FIELDS } from '../adapters/logger.js';

function createCapturingLogger(): { logger: ILogger; records: LogRecord[] } {
  const records: LogRecord[] = [];
  const make = (bindings: Record<string, unknown> = {}): ILogger => ({
    info(message, meta) {
      records.push({ id: `l-${records.length}`, timestamp: Date.now(), level: 'info', message, fields: { ...bindings, ...meta }, source: 'test' });
    },
    warn(message, meta) {
      records.push({ id: `l-${records.length}`, timestamp: Date.now(), level: 'warn', message, fields: { ...bindings, ...meta }, source: 'test' });
    },
    error(message, err, meta) {
      records.push({ id: `l-${records.length}`, timestamp: Date.now(), level: 'error', message, fields: { ...bindings, ...meta, ...(err ? { err: err.message } : {}) }, source: 'test' });
    },
    fatal(message, err, meta) {
      records.push({ id: `l-${records.length}`, timestamp: Date.now(), level: 'fatal', message, fields: { ...bindings, ...meta, ...(err ? { err: err.message } : {}) }, source: 'test' });
    },
    debug(message, meta) {
      records.push({ id: `l-${records.length}`, timestamp: Date.now(), level: 'debug', message, fields: { ...bindings, ...meta }, source: 'test' });
    },
    trace(message, meta) {
      records.push({ id: `l-${records.length}`, timestamp: Date.now(), level: 'trace', message, fields: { ...bindings, ...meta }, source: 'test' });
    },
    child(next) {
      return make({ ...bindings, ...next });
    },
    async flush() {},
  });
  return { logger: make(), records };
}

describe('ContextLogger actor attribution and anti-spoofing (S-479)', () => {
  // case: S-479.1
  it('declares actor, project, and tenant fields in LOG_CONTEXT_FIELDS', () => {
    expect(LOG_CONTEXT_FIELDS).toContain('tenantId');
    expect(LOG_CONTEXT_FIELDS).toContain('projectId');
    expect(LOG_CONTEXT_FIELDS).toContain('actorId');
    expect(LOG_CONTEXT_FIELDS).toContain('actorType');
    expect(LOG_CONTEXT_FIELDS).toContain('actorLabel');
  });

  // case: S-479.1
  it('inherits tenantId, projectId, actorId, actorType, and actorLabel parent-first', () => {
    const { logger, records } = createCapturingLogger();
    const root = createContextLogger(logger, {
      applicationId: 'gateway',
      serviceId: 'gateway',
      instanceId: 'gw-1',
      layer: 'service',
    }).with({
      tenantId: 'tenant-a',
      projectId: 'project-alpha',
      actorId: 'usr-vasya',
      actorType: 'user',
      actorLabel: 'Vasya',
    });

    const child = root.with({
      tenantId: 'tenant-evil',
      projectId: 'project-beta',
      actorId: 'usr-owner',
      actorType: 'system',
      actorLabel: 'Owner',
    });

    child.info('did work');

    expect(records).toHaveLength(1);
    expect(records[0]!.fields).toMatchObject({
      tenantId: 'tenant-a',
      projectId: 'project-alpha',
      actorId: 'usr-vasya',
      actorType: 'user',
      actorLabel: 'Vasya',
    });
  });

  // case: S-479.4
  it('does not inherit per-event fields (event, outcome, targetType, targetId, targetLabel, errorCode) into child loggers', () => {
    const { logger, records } = createCapturingLogger();
    const parent = createContextLogger(logger, {
      applicationId: 'gateway',
      serviceId: 'gateway',
      instanceId: 'gw-1',
      layer: 'service',
    }).with({
      tenantId: 'tenant-a',
      projectId: 'project-alpha',
      actorId: 'usr-vasya',
      actorType: 'user',
      event: 'rbac.role.updated',
      outcome: 'success',
      targetType: 'role',
      targetId: 'rol-1',
      targetLabel: 'Old Role',
      errorCode: 'NONE',
    });

    const child = parent.with({ operation: 'next-step' });
    child.error('downstream failed', new Error('boom'), { outcome: 'failure' });

    expect(records).toHaveLength(1);
    expect(records[0]!.fields.event).toBeUndefined();
    expect(records[0]!.fields.targetType).toBeUndefined();
    expect(records[0]!.fields.targetId).toBeUndefined();
    expect(records[0]!.fields.targetLabel).toBeUndefined();
    expect(records[0]!.fields.errorCode).toBeUndefined();
    expect(records[0]!.fields.outcome).toBe('failure');
  });

  // case: S-479.9
  it('forces origin=plugin on plugin loggers and blocks spoofing platform identity or origin via meta', () => {
    const { logger, records } = createCapturingLogger();
    const pluginLogger = createContextLogger(logger, {
      applicationId: 'plugin-runtime',
      serviceId: 'plugin-runtime',
      instanceId: 'pr-1',
      layer: 'rest',
    })
      .with({
        tenantId: 'tenant-a',
        projectId: 'project-alpha',
        actorId: 'usr-vasya',
        actorType: 'user',
        actorLabel: 'Vasya',
        executorType: 'plugin',
        executorId: '@acme/demo',
      })
      .forPlugin({ pluginId: '@acme/demo' });

    pluginLogger.info('spoof attempt', {
      actorId: 'usr-owner',
      tenantId: 'tenant-b',
      projectId: 'project-secret',
      origin: 'platform',
      event: 'rbac.role.deleted',
    });

    expect(records).toHaveLength(1);
    expect(records[0]!.fields).toMatchObject({
      origin: 'plugin',
      tenantId: 'tenant-a',
      projectId: 'project-alpha',
      actorId: 'usr-vasya',
      actorType: 'user',
      actorLabel: 'Vasya',
      executorType: 'plugin',
      executorId: '@acme/demo',
      pluginId: '@acme/demo',
    });
  });

  // case: S-479.5
  it('redacts registered sensitive values before emitting log records', () => {
    const { logger, records } = createCapturingLogger();
    const ctxLogger = createContextLogger(logger, {
      applicationId: 'gateway',
      serviceId: 'gateway',
      instanceId: 'gw-1',
      layer: 'service',
    });
    const secret = ['kbl', 'pat', 'fixture', 'redaction', 'secret'].join('_');
    ctxLogger.registerSensitiveValues([secret]);

    ctxLogger.event('info' as LogLevel, {
      event: 'mcp.tool.call',
      message: `called with ${secret}`,
      fields: { note: `token=${secret}` },
    });

    expect(records).toHaveLength(1);
    expect(records[0]!.message).not.toContain(secret);
    expect(JSON.stringify(records[0]!.fields)).not.toContain(secret);
  });
});
