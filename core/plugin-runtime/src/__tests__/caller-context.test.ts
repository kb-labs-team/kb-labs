import { describe, expect, it } from 'vitest';
import { toErrorEnvelope } from '@kb-labs/core-platform';
import type { PluginContextDescriptor } from '@kb-labs/plugin-contracts';
import { createPluginContextV3 } from '../context/index.js';
import { createMockPlatform, createMockUI } from './test-mocks.js';

describe('PluginContextV3 ctx.caller & hostContext header sanitization (ADR-0063 §5.2)', () => {
  const platform = createMockPlatform();
  const ui = createMockUI();

  // case: S-403.5
  it('defaults to frozen local wildcard caller in local mode and enforces simulated restricted permissions', () => {
    const localDescriptor: PluginContextDescriptor = {
      requestId: 'req-local-default',
      hostType: 'cli',
      mode: 'local',
      pluginId: '@acme/release-pro',
      pluginVersion: '1.0.0',
      projectId: 'project-alpha',
      permissions: {},
      hostContext: { host: 'cli', binaryName: 'kb', argv: [], flags: {} },
    };

    const { context } = createPluginContextV3({
      descriptor: localDescriptor,
      platform,
      ui,
      cwd: '/workspace',
    });

    expect(Object.isFrozen(context.caller)).toBe(true);
    expect(context.caller.authenticated).toBe(true);
    expect(context.caller.principalType).toBe('local');
    expect(context.caller.permissions.has('*')).toBe(true);
    expect(context.caller.hasPermission('force-push')).toBe(true);
    expect(() => context.caller.requirePermission('force-push')).not.toThrow();

    // Mutating ctx.caller.permissions at runtime is blocked
    expect(() => (context.caller.permissions as Set<string>).add('custom')).toThrow(TypeError);

    // Foreign namespace checks still throw KB_RUNTIME_INPUT_INVALID even under local "*" wildcard!
    expect(() =>
      context.caller.hasPermission('plugin:@acme/audit-helper:approve-prod'),
    ).toThrow(expect.objectContaining({ code: 'KB_RUNTIME_INPUT_INVALID' }));

    // Simulated restricted permissions (`policy.localSimulatePermissions`)
    const simulatedDescriptor: PluginContextDescriptor = {
      ...localDescriptor,
      requestId: 'req-local-sim',
      caller: {
        authenticated: true,
        principalId: 'local-admin',
        principalType: 'local',
        tenantId: 'default',
        projectId: 'project-alpha',
        permissions: ['plugin:@acme/release-pro:access'],
      },
    };
    const { context: simCtx } = createPluginContextV3({
      descriptor: simulatedDescriptor,
      platform,
      ui,
      cwd: '/workspace',
    });

    expect(simCtx.caller.hasPermission('access')).toBe(true);
    expect(simCtx.caller.hasPermission('force-push')).toBe(false);
    expect(() => simCtx.caller.requirePermission('force-push')).toThrow(
      expect.objectContaining({
        code: 'KB_AUTH_FORBIDDEN',
        httpStatus: 403,
        statusCode: 403,
      }),
    );
  });

  // case: S-403.3
  it('fails closed in secured mode without descriptor.caller and enforces explicit IPC caller descriptors', () => {
    const missingCallerSecured: PluginContextDescriptor = {
      requestId: 'req-secured-anon',
      hostType: 'cli',
      mode: 'secured',
      tenantId: 'acme',
      projectId: 'project-alpha',
      pluginId: '@acme/release-pro',
      pluginVersion: '1.0.0',
      permissions: {},
      hostContext: { host: 'cli', binaryName: 'kb', argv: [], flags: {} },
    };

    const { context: anonCtx } = createPluginContextV3({
      descriptor: missingCallerSecured,
      platform,
      ui,
      cwd: '/workspace',
    });

    expect(anonCtx.caller.authenticated).toBe(false);
    expect(anonCtx.caller.principalId).toBe('anonymous');
    expect(anonCtx.caller.permissions.size).toBe(0);
    expect(anonCtx.caller.hasPermission('force-push')).toBe(false);

    let thrown: unknown;
    try {
      anonCtx.caller.requirePermission('force-push');
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toMatchObject({
      code: 'KB_AUTH_FORBIDDEN',
      httpStatus: 403,
      statusCode: 403,
    });
    const envelope = toErrorEnvelope(thrown);
    expect(envelope.code).toBe('KB_AUTH_FORBIDDEN');
    expect(envelope.details).toEqual({
      permission: 'plugin:@acme/release-pro:force-push',
    });

    // Authorized lead-dana IPC descriptor round-tripped via JSON
    const ipcPayload = JSON.parse(
      JSON.stringify({
        authenticated: true,
        principalId: 'usr_dana',
        principalType: 'user',
        source: 'browser-session',
        assurance: 'browser-operator',
        tenantId: 'acme',
        projectId: 'project-alpha',
        userId: 'usr_dana',
        policyRevision: 7,
        permissions: [
          'plugin:@acme/release-pro:access',
          'plugin:@acme/release-pro:approve-prod',
          'plugin:@acme/release-pro:force-push',
          'workflows:read',
        ],
      }),
    ) as NonNullable<PluginContextDescriptor['caller']>;

    const { context: danaCtx } = createPluginContextV3({
      descriptor: {
        ...missingCallerSecured,
        requestId: 'req-secured-dana',
        userId: 'usr_dana',
        caller: ipcPayload,
      },
      platform,
      ui,
      cwd: '/workspace',
    });

    expect(danaCtx.caller.authenticated).toBe(true);
    expect(danaCtx.caller.userId).toBe('usr_dana');
    expect(danaCtx.caller.assurance).toBe('browser-operator');
    expect(danaCtx.caller.policyRevision).toBe(7);
    expect(danaCtx.caller.hasPermission('force-push')).toBe(true);
    expect(danaCtx.caller.hasPermission('plugin:@acme/release-pro:approve-prod')).toBe(true);
    expect(danaCtx.caller.hasPermission('workflows:read')).toBe(true);
    expect(danaCtx.caller.hasPermission('workflows:write')).toBe(false);
    expect(() => danaCtx.caller.requirePermission('force-push')).not.toThrow();
  });

  // case: S-403.3
  it('strips x-internal-secret and x-kb-auth-* headers (case-insensitive) from REST and WS hostContext.headers', () => {
    const restDescriptor: PluginContextDescriptor = {
      requestId: 'req-rest-headers',
      hostType: 'rest',
      mode: 'secured',
      tenantId: 'acme',
      projectId: 'project-alpha',
      pluginId: '@acme/release-pro',
      pluginVersion: '1.0.0',
      permissions: {},
      hostContext: {
        host: 'rest',
        method: 'POST',
        path: '/api/v1/plugins/release-pro/publish',
        requestId: 'req-rest-headers',
        traceId: 'trace-rest-1',
        securedMode: true,
        headers: {
          'content-type': 'application/json',
          'x-request-id': 'req-rest-headers',
          'x-internal-secret': 'super-secret-gateway-key',
          'x-kb-auth-permissions': '["*"]',
          'X-KB-Auth-User-Id': 'spoofed-owner',
          'x-kb-auth-assurance': 'owner-reauthenticated',
        },
      },
    };

    const { context: restCtx } = createPluginContextV3({
      descriptor: restDescriptor,
      platform,
      ui,
      cwd: '/workspace',
    });

    expect(restCtx.hostContext.host).toBe('rest');
    if (restCtx.hostContext.host === 'rest') {
      expect(restCtx.hostContext.headers).toEqual({
        'content-type': 'application/json',
        'x-request-id': 'req-rest-headers',
      });
    }

    const wsDescriptor: PluginContextDescriptor = {
      requestId: 'req-ws-headers',
      hostType: 'ws',
      mode: 'secured',
      tenantId: 'acme',
      projectId: 'project-alpha',
      pluginId: '@acme/release-pro',
      pluginVersion: '1.0.0',
      permissions: {},
      hostContext: {
        host: 'ws',
        channelPath: '/ws/release-control',
        connectionId: 'conn-1',
        clientIp: '127.0.0.1',
        requestId: 'req-ws-headers',
        traceId: 'trace-ws-1',
        securedMode: true,
        headers: {
          origin: 'https://acme.kblabs.test',
          'X-Internal-Secret': 'internal',
          'x-kb-auth-policy-revision': '99',
        },
      },
    };

    const { context: wsCtx } = createPluginContextV3({
      descriptor: wsDescriptor,
      platform,
      ui,
      cwd: '/workspace',
    });

    if (wsCtx.hostContext.host === 'ws') {
      expect(wsCtx.hostContext.headers).toEqual({
        origin: 'https://acme.kblabs.test',
      });
    }
  });
});
