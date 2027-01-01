import { describe, expect, it } from 'vitest';
import { PermissionError, type PluginCallerDescriptor } from '@kb-labs/plugin-contracts';
import {
  deriveChildBillingContext,
  resolveBillingContext,
} from '../billing-context.js';

function makeCaller(overrides: Partial<PluginCallerDescriptor> = {}): PluginCallerDescriptor {
  return {
    authenticated: true,
    principalType: 'user',
    principalId: 'principal-1',
    source: 'jwt',
    tenantId: 'ten-caller',
    projectId: 'prj-caller',
    userId: 'usr-caller',
    permissions: [],
    ...overrides,
  };
}

describe('billing-context', () => {
  describe('resolveBillingContext', () => {
    it('resolves local mode defaults and returns a frozen BillingContext', () => {
      const ctx = resolveBillingContext({ executingPluginId: '  agents  ' });

      expect(Object.isFrozen(ctx)).toBe(true);
      expect(ctx.installationId).toBe('default');
      expect(ctx.mode).toBe('local');
      expect(ctx.tenantId).toBe('local');
      expect(ctx.projectId).toBe('_platform');
      expect(ctx.subjectKind).toBe('user');
      expect(ctx.subjectId).toBe('local-admin');
      expect(ctx.credentialKind).toBe('local');
      expect(ctx.credentialId).toBe('local-admin');
      expect(ctx.executingPluginId).toBe('agents');
      expect(ctx.executionId.length).toBeGreaterThan(0);
      expect(ctx.operationId.length).toBeGreaterThan(0);
      expect(ctx.fundingClass).toBe('caller');
      expect(ctx.settlementOwner).toBe(true);
    });

    it('rejects blank executingPluginId with PermissionError', () => {
      expect(() =>
        resolveBillingContext({ executingPluginId: '   ' }),
      ).toThrow(PermissionError);
    });

    it('fails closed in secured mode when tenantId is missing or blank', () => {
      expect(() =>
        resolveBillingContext({
          mode: 'secured',
          executingPluginId: 'agents',
        }),
      ).toThrow(PermissionError);

      expect(() =>
        resolveBillingContext({
          mode: 'secured',
          tenantId: '   ',
          caller: makeCaller({ tenantId: '' }),
          executingPluginId: 'agents',
        }),
      ).toThrow(PermissionError);
    });

    it('resolves secured mode defaults when caller is omitted but tenantId is provided', () => {
      const ctx = resolveBillingContext({
        mode: 'secured',
        tenantId: ' ten-1 ',
        executingPluginId: 'agents',
      });

      expect(ctx.mode).toBe('secured');
      expect(ctx.tenantId).toBe('ten-1');
      expect(ctx.projectId).toBe('_platform');
      expect(ctx.subjectKind).toBe('system');
      expect(ctx.subjectId).toBe('anonymous');
      expect(ctx.credentialKind).toBe('unknown');
      expect(ctx.credentialId).toBe('anonymous');
    });

    it('infers subjectKind from caller principalType', () => {
      const cases: Array<[PluginCallerDescriptor['principalType'], string]> = [
        ['user', 'user'],
        ['pat', 'user'],
        ['proxy-session', 'user'],
        ['local', 'user'],
        ['automation', 'automation'],
        ['platform-app', 'app'],
        ['machine', 'app'],
      ];

      for (const [principalType, expectedKind] of cases) {
        const ctx = resolveBillingContext({
          mode: 'secured',
          caller: makeCaller({ principalType }),
          executingPluginId: 'agents',
        });
        expect(ctx.subjectKind).toBe(expectedKind);
      }

      const unknownCallerLocal = resolveBillingContext({
        mode: 'local',
        caller: {
          ...makeCaller(),
          principalType: 'other' as unknown as PluginCallerDescriptor['principalType'],
        },
        executingPluginId: 'agents',
      });
      expect(unknownCallerLocal.subjectKind).toBe('user');

      const unknownCallerSecured = resolveBillingContext({
        mode: 'secured',
        caller: {
          ...makeCaller(),
          principalType: 'other' as unknown as PluginCallerDescriptor['principalType'],
        },
        executingPluginId: 'agents',
      });
      expect(unknownCallerSecured.subjectKind).toBe('system');
    });

    it('applies explicit input overrides with higher precedence than caller fields', () => {
      const ctx = resolveBillingContext({
        installationId: ' inst-9 ',
        mode: 'secured',
        tenantId: ' ten-override ',
        projectId: ' prj-override ',
        userId: ' usr-override ',
        caller: makeCaller(),
        subjectKind: 'automation',
        subjectId: ' auto-42 ',
        credentialKind: ' api-key ',
        credentialId: ' key-99 ',
        executingPluginId: ' workflows ',
        executionId: ' exec-123 ',
        operationId: ' op-456 ',
        fundingClass: 'platform_system',
        settlementOwner: false,
      });

      expect(ctx).toEqual({
        installationId: 'inst-9',
        mode: 'secured',
        tenantId: 'ten-override',
        projectId: 'prj-override',
        subjectKind: 'automation',
        subjectId: 'auto-42',
        credentialKind: 'api-key',
        credentialId: 'key-99',
        executingPluginId: 'workflows',
        executionId: 'exec-123',
        operationId: 'op-456',
        fundingClass: 'platform_system',
        settlementOwner: false,
      });
    });

    it('falls back through subjectId -> userId -> caller.userId -> caller.principalId', () => {
      const fromUserId = resolveBillingContext({
        mode: 'secured',
        userId: 'u-explicit',
        caller: makeCaller({ userId: 'u-caller', principalId: 'p-caller' }),
        executingPluginId: 'agents',
      });
      expect(fromUserId.subjectId).toBe('u-explicit');
      expect(fromUserId.credentialId).toBe('p-caller');

      const fromCallerUserId = resolveBillingContext({
        mode: 'secured',
        caller: makeCaller({ userId: 'u-caller', principalId: 'p-caller' }),
        executingPluginId: 'agents',
      });
      expect(fromCallerUserId.subjectId).toBe('u-caller');

      const fromPrincipalId = resolveBillingContext({
        mode: 'secured',
        caller: makeCaller({ userId: undefined, principalId: 'p-caller' }),
        executingPluginId: 'agents',
      });
      expect(fromPrincipalId.subjectId).toBe('p-caller');
    });
  });

  describe('deriveChildBillingContext', () => {
    it('preserves parent billing identity with a fresh operationId and settlementOwner=false', () => {
      const parent = resolveBillingContext({
        installationId: 'inst-1',
        mode: 'secured',
        tenantId: 'ten-1',
        projectId: 'prj-1',
        subjectKind: 'user',
        subjectId: 'usr-1',
        credentialKind: 'jwt',
        credentialId: 'cred-1',
        executingPluginId: 'agents',
        executionId: 'exec-1',
        operationId: 'op-parent',
        fundingClass: 'caller',
        settlementOwner: true,
      });

      const child = deriveChildBillingContext(parent);

      expect(Object.isFrozen(child)).toBe(true);
      expect(child.installationId).toBe(parent.installationId);
      expect(child.mode).toBe(parent.mode);
      expect(child.tenantId).toBe(parent.tenantId);
      expect(child.projectId).toBe(parent.projectId);
      expect(child.subjectKind).toBe(parent.subjectKind);
      expect(child.subjectId).toBe(parent.subjectId);
      expect(child.credentialKind).toBe(parent.credentialKind);
      expect(child.credentialId).toBe(parent.credentialId);
      expect(child.executingPluginId).toBe(parent.executingPluginId);
      expect(child.executionId).toBe(parent.executionId);
      expect(child.fundingClass).toBe(parent.fundingClass);
      expect(child.operationId).not.toBe(parent.operationId);
      expect(child.operationId.length).toBeGreaterThan(0);
      expect(child.settlementOwner).toBe(false);
    });

    it('replaces a colliding operationId override and applies valid overrides', () => {
      const parent = resolveBillingContext({
        mode: 'secured',
        tenantId: 'ten-1',
        executingPluginId: 'agents',
        operationId: 'op-same',
        fundingClass: 'caller',
      });

      const colliding = deriveChildBillingContext(parent, {
        operationId: 'op-same',
        executingPluginId: '   ',
      });
      expect(colliding.operationId).not.toBe('op-same');
      expect(colliding.executingPluginId).toBe('agents');

      const overridden = deriveChildBillingContext(parent, {
        operationId: ' op-child ',
        executingPluginId: ' sub-plugin ',
        fundingClass: 'platform_system',
      });
      expect(overridden.operationId).toBe('op-child');
      expect(overridden.executingPluginId).toBe('sub-plugin');
      expect(overridden.fundingClass).toBe('platform_system');
      expect(overridden.settlementOwner).toBe(false);
    });
  });
});
