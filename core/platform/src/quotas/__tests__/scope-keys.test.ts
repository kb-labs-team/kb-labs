import { describe, expect, it } from 'vitest';
import {
  buildHierarchyChain,
  buildScopeKey,
  buildUtcWindowBucketKey,
  getNextUtcResetIso,
  normalizeScopeCoordinate,
} from '../scope-keys.js';
import type { BillingContext } from '../types.js';

function makeBilling(overrides: Partial<BillingContext> = {}): BillingContext {
  return {
    installationId: 'inst-1',
    mode: 'secured',
    tenantId: 'ten-1',
    projectId: 'prj-1',
    subjectKind: 'user',
    subjectId: 'usr-1',
    credentialKind: 'session',
    credentialId: 'cred-1',
    executingPluginId: 'agents',
    executionId: 'exec-1',
    operationId: 'op-1',
    fundingClass: 'caller',
    settlementOwner: true,
    ...overrides,
  };
}

describe('scope-keys', () => {
  describe('normalizeScopeCoordinate', () => {
    it('normalizes installation coordinates to _all segments', () => {
      expect(
        normalizeScopeCoordinate({
          installationId: 'inst-1',
          tenantId: 'ignored-ten',
          projectId: 'ignored-prj',
          scopeType: 'installation',
          scopeId: 'ignored-id',
        }),
      ).toEqual({
        installationId: 'inst-1',
        tenantId: '_all',
        projectId: '_all',
        scopeType: 'installation',
        scopeId: '_all',
      });
    });

    it('normalizes tenant and project_default coordinates to prj:_org', () => {
      expect(
        normalizeScopeCoordinate({
          installationId: 'inst-1',
          tenantId: 'ten-1',
          projectId: 'ignored-prj',
          scopeType: 'tenant',
          scopeId: 'ignored-id',
        }),
      ).toEqual({
        installationId: 'inst-1',
        tenantId: 'ten-1',
        projectId: '_org',
        scopeType: 'tenant',
        scopeId: 'ten-1',
      });

      expect(
        normalizeScopeCoordinate({
          installationId: 'inst-1',
          tenantId: 'ten-1',
          projectId: 'ignored-prj',
          scopeType: 'project_default',
          scopeId: 'ignored-id',
        }),
      ).toEqual({
        installationId: 'inst-1',
        tenantId: 'ten-1',
        projectId: '_org',
        scopeType: 'project_default',
        scopeId: '_default',
      });
    });

    it('normalizes project and user_default coordinates against projectId', () => {
      expect(
        normalizeScopeCoordinate({
          installationId: 'inst-1',
          tenantId: 'ten-1',
          projectId: 'prj-7',
          scopeType: 'project',
          scopeId: 'ignored',
        }),
      ).toEqual({
        installationId: 'inst-1',
        tenantId: 'ten-1',
        projectId: 'prj-7',
        scopeType: 'project',
        scopeId: 'prj-7',
      });

      expect(
        normalizeScopeCoordinate({
          installationId: 'inst-1',
          tenantId: 'ten-1',
          projectId: 'prj-7',
          scopeType: 'user_default',
          scopeId: 'ignored',
        }),
      ).toEqual({
        installationId: 'inst-1',
        tenantId: 'ten-1',
        projectId: 'prj-7',
        scopeType: 'user_default',
        scopeId: '_default',
      });
    });

    it('maps org-wide app projectId _platform and _org to _org and preserves project-bound actors', () => {
      expect(
        normalizeScopeCoordinate({
          installationId: 'inst-1',
          tenantId: 'ten-1',
          projectId: '_platform',
          scopeType: 'app',
          scopeId: 'app-global',
        }),
      ).toEqual({
        installationId: 'inst-1',
        tenantId: 'ten-1',
        projectId: '_org',
        scopeType: 'app',
        scopeId: 'app-global',
      });

      expect(
        normalizeScopeCoordinate({
          installationId: 'inst-1',
          tenantId: 'ten-1',
          projectId: '_org',
          scopeType: 'app',
          scopeId: 'app-org',
        }),
      ).toEqual({
        installationId: 'inst-1',
        tenantId: 'ten-1',
        projectId: '_org',
        scopeType: 'app',
        scopeId: 'app-org',
      });

      expect(
        normalizeScopeCoordinate({
          installationId: 'inst-1',
          tenantId: 'ten-1',
          projectId: 'prj-2',
          scopeType: 'app',
          scopeId: 'app-local',
        }),
      ).toEqual({
        installationId: 'inst-1',
        tenantId: 'ten-1',
        projectId: 'prj-2',
        scopeType: 'app',
        scopeId: 'app-local',
      });

      expect(
        normalizeScopeCoordinate({
          installationId: 'inst-1',
          tenantId: 'ten-1',
          projectId: 'prj-2',
          scopeType: 'automation',
          scopeId: 'auto-1',
        }),
      ).toEqual({
        installationId: 'inst-1',
        tenantId: 'ten-1',
        projectId: 'prj-2',
        scopeType: 'automation',
        scopeId: 'auto-1',
      });
    });

    it('rejects empty segments and pipe delimiters with RangeError', () => {
      expect(() =>
        normalizeScopeCoordinate({
          installationId: '',
          tenantId: 'ten-1',
          projectId: 'prj-1',
          scopeType: 'installation',
          scopeId: 'x',
        }),
      ).toThrow(RangeError);

      expect(() =>
        normalizeScopeCoordinate({
          installationId: 'inst|1',
          tenantId: 'ten-1',
          projectId: 'prj-1',
          scopeType: 'installation',
          scopeId: 'x',
        }),
      ).toThrow(RangeError);

      expect(() =>
        normalizeScopeCoordinate({
          installationId: 'inst-1',
          tenantId: '',
          projectId: 'prj-1',
          scopeType: 'tenant',
          scopeId: 'x',
        }),
      ).toThrow(RangeError);

      expect(() =>
        normalizeScopeCoordinate({
          installationId: 'inst-1',
          tenantId: 'ten-1',
          projectId: 'prj|1',
          scopeType: 'project',
          scopeId: 'prj-1',
        }),
      ).toThrow(RangeError);

      expect(() =>
        normalizeScopeCoordinate({
          installationId: 'inst-1',
          tenantId: 'ten-1',
          projectId: 'prj-1',
          scopeType: 'user',
          scopeId: '',
        }),
      ).toThrow(RangeError);

      expect(() =>
        normalizeScopeCoordinate({
          installationId: 'inst-1',
          tenantId: 'ten-1',
          projectId: 'prj-1',
          scopeType: 'user',
          scopeId: 'usr|1',
        }),
      ).toThrow(RangeError);
    });
  });

  describe('buildScopeKey', () => {
    it('formats canonical 5-part composite scope keys after normalization', () => {
      expect(
        buildScopeKey({
          installationId: 'inst-1',
          tenantId: 'x',
          projectId: 'y',
          scopeType: 'installation',
          scopeId: 'z',
        }),
      ).toBe('inst:inst-1|ten:_all|prj:_all|kind:installation|id:_all');

      expect(
        buildScopeKey({
          installationId: 'inst-1',
          tenantId: 'ten-1',
          projectId: 'y',
          scopeType: 'tenant',
          scopeId: 'z',
        }),
      ).toBe('inst:inst-1|ten:ten-1|prj:_org|kind:tenant|id:ten-1');

      expect(
        buildScopeKey({
          installationId: 'inst-1',
          tenantId: 'ten-1',
          projectId: 'y',
          scopeType: 'project_default',
          scopeId: 'z',
        }),
      ).toBe('inst:inst-1|ten:ten-1|prj:_org|kind:project_default|id:_default');

      expect(
        buildScopeKey({
          installationId: 'inst-1',
          tenantId: 'ten-1',
          projectId: '_platform',
          scopeType: 'app',
          scopeId: 'app-1',
        }),
      ).toBe('inst:inst-1|ten:ten-1|prj:_org|kind:app|id:app-1');

      expect(
        buildScopeKey({
          installationId: 'inst-1',
          tenantId: 'ten-1',
          projectId: 'prj-1',
          scopeType: 'user',
          scopeId: 'usr-1',
        }),
      ).toBe('inst:inst-1|ten:ten-1|prj:prj-1|kind:user|id:usr-1');
    });
  });

  describe('buildUtcWindowBucketKey', () => {
    const timestamp = Date.UTC(2027, 0, 5, 3, 4, 59, 999);

    it('returns static keys for gauge and per_call windows', () => {
      expect(buildUtcWindowBucketKey('gauge', timestamp)).toBe('gauge');
      expect(buildUtcWindowBucketKey('per_call', timestamp)).toBe('per_call');
    });

    it('formats per_execution key and requires executionId', () => {
      expect(buildUtcWindowBucketKey('per_execution', timestamp, 'exec-42')).toBe(
        'per_execution:exec-42',
      );
      expect(() => buildUtcWindowBucketKey('per_execution', timestamp)).toThrow(RangeError);
      expect(() => buildUtcWindowBucketKey('per_execution', timestamp, '')).toThrow(RangeError);
    });

    it('formats zero-padded UTC time buckets for calendar_month, day, hour, and minute', () => {
      expect(buildUtcWindowBucketKey('calendar_month', timestamp)).toBe('2027-01');
      expect(buildUtcWindowBucketKey('day', timestamp)).toBe('2027-01-05');
      expect(buildUtcWindowBucketKey('hour', timestamp)).toBe('2027-01-05T03');
      expect(buildUtcWindowBucketKey('minute', timestamp)).toBe('2027-01-05T03:04');
    });
  });

  describe('getNextUtcResetIso', () => {
    it('returns never for non-time-windowed scopes', () => {
      const now = Date.UTC(2027, 0, 5, 3, 4, 59, 0);
      expect(getNextUtcResetIso('gauge', now)).toBe('never');
      expect(getNextUtcResetIso('per_call', now)).toBe('never');
      expect(getNextUtcResetIso('per_execution', now)).toBe('never');
    });

    it('computes next UTC boundary with rollovers across minute, hour, day, and month', () => {
      const decEnd = Date.UTC(2027, 11, 31, 23, 59, 30, 500);
      expect(getNextUtcResetIso('minute', decEnd)).toBe('2028-01-01T00:00:00.000Z');
      expect(getNextUtcResetIso('hour', decEnd)).toBe('2028-01-01T00:00:00.000Z');
      expect(getNextUtcResetIso('day', decEnd)).toBe('2028-01-01T00:00:00.000Z');
      expect(getNextUtcResetIso('calendar_month', decEnd)).toBe('2028-01-01T00:00:00.000Z');

      const midDay = Date.UTC(2027, 5, 14, 9, 15, 10, 0);
      expect(getNextUtcResetIso('minute', midDay)).toBe('2027-06-14T09:16:00.000Z');
      expect(getNextUtcResetIso('hour', midDay)).toBe('2027-06-14T10:00:00.000Z');
      expect(getNextUtcResetIso('day', midDay)).toBe('2027-06-15T00:00:00.000Z');
      expect(getNextUtcResetIso('calendar_month', midDay)).toBe('2027-07-01T00:00:00.000Z');
    });
  });

  describe('buildHierarchyChain', () => {
    it('builds full actor -> project -> tenant -> installation chain for project-bound billing', () => {
      const chain = buildHierarchyChain(makeBilling());
      expect(chain.map((entry) => entry.scopeKey)).toEqual([
        'inst:inst-1|ten:ten-1|prj:prj-1|kind:user|id:usr-1',
        'inst:inst-1|ten:ten-1|prj:prj-1|kind:project|id:prj-1',
        'inst:inst-1|ten:ten-1|prj:_org|kind:tenant|id:ten-1',
        'inst:inst-1|ten:_all|prj:_all|kind:installation|id:_all',
      ]);
    });

    it('skips project scope for org-wide _platform and _org billing contexts', () => {
      for (const projectId of ['_platform', '_org']) {
        const chain = buildHierarchyChain(
          makeBilling({ projectId, subjectKind: 'app', subjectId: 'app-global' }),
        );
        expect(chain.map((entry) => entry.scopeKey)).toEqual([
          'inst:inst-1|ten:ten-1|prj:_org|kind:app|id:app-global',
          'inst:inst-1|ten:ten-1|prj:_org|kind:tenant|id:ten-1',
          'inst:inst-1|ten:_all|prj:_all|kind:installation|id:_all',
        ]);
      }
    });

    it('omits actor level for system subjectKind or blank subjectId and respects actorScopeType override', () => {
      const systemChain = buildHierarchyChain(
        makeBilling({ subjectKind: 'system', subjectId: 'sys-1' }),
      );
      expect(systemChain.map((entry) => entry.scopeType)).toEqual([
        'project',
        'tenant',
        'installation',
      ]);

      const noSubjectChain = buildHierarchyChain(
        makeBilling({ subjectKind: 'user', subjectId: '' }),
      );
      expect(noSubjectChain.map((entry) => entry.scopeType)).toEqual([
        'project',
        'tenant',
        'installation',
      ]);

      const overridden = buildHierarchyChain(
        makeBilling({ subjectKind: 'system', subjectId: 'auto-9' }),
        'automation',
      );
      expect(overridden.map((entry) => entry.scopeKey)).toEqual([
        'inst:inst-1|ten:ten-1|prj:prj-1|kind:automation|id:auto-9',
        'inst:inst-1|ten:ten-1|prj:prj-1|kind:project|id:prj-1',
        'inst:inst-1|ten:ten-1|prj:_org|kind:tenant|id:ten-1',
        'inst:inst-1|ten:_all|prj:_all|kind:installation|id:_all',
      ]);
    });
  });
});
