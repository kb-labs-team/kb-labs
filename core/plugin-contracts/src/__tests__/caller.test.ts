import { describe, expect, it } from 'vitest';
import {
  buildPluginCallerDescriptor,
  derivePluginPrincipalId,
  derivePluginPrincipalType,
  extractLocalSimulatePermissions,
  isLocalGatewayConfig,
  isLocalGatewayPrincipal,
  isSecuredGatewayConfig,
  resolveServiceAuthMode,
} from '../caller.js';

describe('plugin caller & service auth-mode helpers', () => {
  describe('isLocalGatewayPrincipal', () => {
    it('matches only the Gateway-synthesized local operator principal without a tokenId', () => {
      expect(
        isLocalGatewayPrincipal({
          type: 'machine',
          userId: 'local-admin',
          namespaceId: 'local',
        }),
      ).toBe(true);
      expect(
        isLocalGatewayPrincipal({
          type: 'machine',
          userId: 'local-admin',
          namespaceId: 'local',
          tokenId: 'tok_1',
        }),
      ).toBe(false);
      expect(
        isLocalGatewayPrincipal({
          type: 'user',
          userId: 'local-admin',
          namespaceId: 'local',
        }),
      ).toBe(false);
      expect(
        isLocalGatewayPrincipal({
          type: 'machine',
          userId: 'other',
          namespaceId: 'local',
        }),
      ).toBe(false);
      expect(
        isLocalGatewayPrincipal({
          type: 'machine',
          userId: 'local-admin',
          namespaceId: 'tenant-1',
        }),
      ).toBe(false);
    });
  });

  describe('derivePluginPrincipalType & derivePluginPrincipalId', () => {
    it('maps every canonical source and explicit override', () => {
      expect(derivePluginPrincipalType({ explicit: 'automation', source: 'api-token' })).toBe('automation');
      expect(derivePluginPrincipalType({ isLocalOperator: true, source: 'browser-session' })).toBe('local');
      expect(derivePluginPrincipalType({ source: 'local-studio' })).toBe('local');
      expect(derivePluginPrincipalType({ source: 'api-token' })).toBe('pat');
      expect(derivePluginPrincipalType({ source: 'proxy-session' })).toBe('proxy-session');
      expect(derivePluginPrincipalType({ source: 'platform-app' })).toBe('platform-app');
      expect(derivePluginPrincipalType({ source: 'automation' })).toBe('automation');
      expect(derivePluginPrincipalType({ source: 'host-runner' })).toBe('machine');
      expect(derivePluginPrincipalType({ type: 'machine' })).toBe('machine');
      expect(derivePluginPrincipalType({ type: 'user' })).toBe('user');
      expect(derivePluginPrincipalType({})).toBe('user');
    });

    it('derives principalId by principal type with explicit override and fallbacks', () => {
      expect(derivePluginPrincipalId({ principalType: 'pat', explicitPrincipalId: 'override', tokenId: 'tok_1' })).toBe('override');
      expect(derivePluginPrincipalId({ principalType: 'pat', tokenId: 'tok_1', userId: 'u_1' })).toBe('tok_1');
      expect(derivePluginPrincipalId({ principalType: 'pat', userId: 'u_1' })).toBe('u_1');
      expect(derivePluginPrincipalId({ principalType: 'pat' })).toBe('pat');
      expect(derivePluginPrincipalId({ principalType: 'platform-app', appId: 'app_1', userId: 'u_1' })).toBe('app_1');
      expect(derivePluginPrincipalId({ principalType: 'platform-app' })).toBe('platform-app');
      expect(derivePluginPrincipalId({ principalType: 'automation', automationId: 'auto_1', userId: 'u_1' })).toBe('auto_1');
      expect(derivePluginPrincipalId({ principalType: 'automation' })).toBe('automation');
      expect(derivePluginPrincipalId({ principalType: 'local' })).toBe('local-admin');
      expect(derivePluginPrincipalId({ principalType: 'local', userId: 'dev' })).toBe('dev');
      expect(derivePluginPrincipalId({ principalType: 'user', userId: 'u_1' })).toBe('u_1');
      expect(derivePluginPrincipalId({ principalType: 'user' })).toBe('anonymous');
    });
  });

  describe('buildPluginCallerDescriptor', () => {
    it('builds a local operator descriptor with wildcard fallback', () => {
      expect(
        buildPluginCallerDescriptor({
          mode: 'local',
          projectId: 'proj-1',
          permissions: [],
        }),
      ).toEqual({
        authenticated: true,
        principalId: 'local-admin',
        principalType: 'local',
        tenantId: 'local',
        projectId: 'proj-1',
        userId: 'local-admin',
        permissions: ['*'],
      });
    });

    // case: S-403.5
    it('preserves explicit empty permissions array for local operator simulation instead of escalating to wildcard', () => {
      expect(
        buildPluginCallerDescriptor({
          mode: 'local',
          projectId: 'proj-1',
          permissions: [],
          explicitPermissions: true,
        }),
      ).toEqual({
        authenticated: true,
        principalId: 'local-admin',
        principalType: 'local',
        tenantId: 'local',
        projectId: 'proj-1',
        userId: 'local-admin',
        permissions: [],
      });

      expect(
        buildPluginCallerDescriptor({
          mode: 'local',
          auth: {
            type: 'machine',
            userId: 'local-admin',
            namespaceId: 'local',
          },
          projectId: 'proj-1',
          permissions: [],
          explicitPermissions: true,
        }).permissions,
      ).toEqual([]);
    });

    it('builds a secured caller descriptor preserving source, assurance, and policyRevision', () => {
      expect(
        buildPluginCallerDescriptor({
          mode: 'secured',
          auth: {
            type: 'user',
            source: 'api-token',
            assurance: 'human-session',
            userId: 'u_1',
            tokenId: 'tok_9',
            namespaceId: 'acme',
            projectId: 'proj-default',
            policyRevision: 7,
          },
          projectId: 'proj-override',
          permissions: ['plugin:release:access'],
        }),
      ).toEqual({
        authenticated: true,
        principalId: 'tok_9',
        principalType: 'pat',
        source: 'api-token',
        assurance: 'human-session',
        tenantId: 'acme',
        projectId: 'proj-override',
        userId: 'u_1',
        permissions: ['plugin:release:access'],
        policyRevision: 7,
      });
    });

    it('marks unauthenticated secured callers properly', () => {
      expect(
        buildPluginCallerDescriptor({
          mode: 'secured',
          auth: null,
          permissions: [],
        }),
      ).toEqual({
        authenticated: false,
        principalId: 'anonymous',
        principalType: 'user',
        tenantId: 'anonymous',
        permissions: [],
      });
    });
  });

  describe('config & localSimulatePermissions helpers', () => {
    it('detects gateway access modes', () => {
      expect(isLocalGatewayConfig({ access: { mode: 'local' } })).toBe(true);
      expect(isLocalGatewayConfig({ access: { mode: 'secured' } })).toBe(false);
      expect(isLocalGatewayConfig(undefined)).toBe(false);
      expect(isSecuredGatewayConfig({ access: { mode: 'secured' } })).toBe(true);
      expect(isSecuredGatewayConfig({ access: { mode: 'local' } })).toBe(false);
    });

    it('extracts localSimulatePermissions from policy, gateway.policy, or gateway root', () => {
      expect(extractLocalSimulatePermissions({ localSimulatePermissions: ['a', 42, 'b'] })).toEqual(['a', 'b']);
      expect(
        extractLocalSimulatePermissions(undefined, { policy: { localSimulatePermissions: ['plugin:x:access'] } }),
      ).toEqual(['plugin:x:access']);
      expect(
        extractLocalSimulatePermissions(undefined, { localSimulatePermissions: ['read:only'] }),
      ).toEqual(['read:only']);
      expect(extractLocalSimulatePermissions({}, {})).toBeUndefined();
    });
  });

  describe('resolveServiceAuthMode', () => {
    it('respects explicitMode first', () => {
      expect(resolveServiceAuthMode({ explicitMode: 'local', env: { KB_SECURED_MODE: 'true' } })).toEqual({
        mode: 'local',
        securedMode: false,
        enforcePluginRbac: false,
      });
      expect(resolveServiceAuthMode({ explicitMode: 'secured' })).toEqual({
        mode: 'secured',
        securedMode: true,
        enforcePluginRbac: true,
      });
    });

    it('respects modeEnvVar with KB_SECURED_MODE=true override', () => {
      expect(
        resolveServiceAuthMode({ env: { KB_MCP_AUTH_MODE: 'local' }, modeEnvVar: 'KB_MCP_AUTH_MODE' }),
      ).toEqual({
        mode: 'local',
        securedMode: false,
        enforcePluginRbac: false,
      });
      expect(
        resolveServiceAuthMode({
          env: { KB_MCP_AUTH_MODE: 'local', KB_SECURED_MODE: 'true' },
          modeEnvVar: 'KB_MCP_AUTH_MODE',
        }),
      ).toEqual({
        mode: 'secured',
        securedMode: true,
        enforcePluginRbac: true,
      });
      expect(
        resolveServiceAuthMode({ env: { KB_MCP_AUTH_MODE: 'secured' }, modeEnvVar: 'KB_MCP_AUTH_MODE' }),
      ).toEqual({
        mode: 'secured',
        securedMode: true,
        enforcePluginRbac: true,
      });
    });

    it('uses gatewayConfig, secrets, forwarded headers, and defaults safely', () => {
      expect(
        resolveServiceAuthMode({
          env: { GATEWAY_INTERNAL_SECRET: 'secret' },
          gatewayConfig: { access: { mode: 'local' } },
        }),
      ).toEqual({
        mode: 'local',
        securedMode: false,
        enforcePluginRbac: false,
      });
      expect(
        resolveServiceAuthMode({
          env: { KB_SECURED_MODE: 'true' },
          gatewayConfig: { access: { mode: 'local' } },
        }),
      ).toEqual({
        mode: 'secured',
        securedMode: true,
        enforcePluginRbac: true,
      });
      expect(
        resolveServiceAuthMode({
          env: { KB_TOPOLOGY: 'secured' },
          gatewayConfig: { access: { mode: 'local' } },
        }),
      ).toEqual({
        mode: 'secured',
        securedMode: true,
        enforcePluginRbac: true,
      });
      expect(resolveServiceAuthMode({ env: { GATEWAY_INTERNAL_SECRET: 'secret' } })).toEqual({
        mode: 'secured',
        securedMode: true,
        enforcePluginRbac: true,
      });
      expect(resolveServiceAuthMode({ gatewayConfig: { access: { mode: 'secured' } } })).toEqual({
        mode: 'secured',
        securedMode: true,
        enforcePluginRbac: true,
      });
      expect(resolveServiceAuthMode({ hasForwardedHeaders: true })).toEqual({
        mode: 'secured',
        securedMode: true,
        enforcePluginRbac: true,
      });
      expect(resolveServiceAuthMode({ simulatedPermissions: ['plugin:a:access'] })).toEqual({
        mode: 'local',
        securedMode: false,
        enforcePluginRbac: true,
      });
      expect(resolveServiceAuthMode({})).toEqual({
        mode: 'local',
        securedMode: false,
        enforcePluginRbac: false,
      });
    });
  });
});
