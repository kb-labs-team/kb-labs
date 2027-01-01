import { describe, expect, it } from 'vitest';
import { InMemoryDocumentDatabase, InMemoryKVStore } from '@kb-labs/core-platform/inmemory';
import { buildHierarchyChain, isQuotaExceededError } from '@kb-labs/core-platform';
import {
  buildGatewayBillingContext,
  createGatewayQuotaEngine,
  evaluatePlatformAppLlmModelGrant,
  isPlatformAppRecordActive,
} from '../budget-guard.js';

describe('Gateway quota governance helpers (ADR-0076 Rev 10)', () => {
  it('returns undefined when no documentDatabase is provided or present on platform', () => {
    const engine = createGatewayQuotaEngine();
    expect(engine).toBeUndefined();
  });

  it('builds project-bound vs org-wide _platform billing hierarchy chains for PlatformApp', () => {
    const projectAppBilling = buildGatewayBillingContext(
      {
        type: 'machine',
        source: 'platform-app',
        userId: 'app_1',
        appId: 'app_1',
        namespaceId: 'ten_1',
        projectId: 'prj_42',
        tier: 'free',
        permissions: [],
      },
      { installationId: 'inst_1', operationId: 'op_1' },
    );
    expect(buildHierarchyChain(projectAppBilling, 'app').map((c) => c.scopeKey)).toEqual([
      'inst:inst_1|ten:ten_1|prj:prj_42|kind:app|id:app_1',
      'inst:inst_1|ten:ten_1|prj:prj_42|kind:project|id:prj_42',
      'inst:inst_1|ten:ten_1|prj:_org|kind:tenant|id:ten_1',
      'inst:inst_1|ten:_all|prj:_all|kind:installation|id:_all',
    ]);

    const orgAppBilling = buildGatewayBillingContext(
      {
        type: 'machine',
        source: 'platform-app',
        userId: 'app_org',
        appId: 'app_org',
        namespaceId: 'ten_1',
        projectId: '_platform',
        tier: 'free',
        permissions: [],
      },
      { installationId: 'inst_1', operationId: 'op_2' },
    );
    expect(buildHierarchyChain(orgAppBilling, 'app').map((c) => c.scopeKey)).toEqual([
      'inst:inst_1|ten:ten_1|prj:_org|kind:app|id:app_org',
      'inst:inst_1|ten:ten_1|prj:_org|kind:tenant|id:ten_1',
      'inst:inst_1|ten:_all|prj:_all|kind:installation|id:_all',
    ]);
  });

  it('checks PlatformApp active status and expiresAt', () => {
    const now = 1_000_000;
    expect(isPlatformAppRecordActive(null, now)).toBe(false);
    expect(
      isPlatformAppRecordActive(
        {
          appId: 'app_1',
          name: 'a',
          tenantId: 't1',
          projectId: 'p1',
          manifestPermissions: {},
          createdBy: 'u1',
          issuedAt: now - 1000,
          revokedAt: now - 10,
        },
        now,
      ),
    ).toBe(false);
    expect(
      isPlatformAppRecordActive(
        {
          appId: 'app_1',
          name: 'a',
          tenantId: 't1',
          projectId: 'p1',
          manifestPermissions: {},
          createdBy: 'u1',
          issuedAt: now - 1000,
          expiresAt: now,
        },
        now,
      ),
    ).toBe(false);
    expect(
      isPlatformAppRecordActive(
        {
          appId: 'app_1',
          name: 'a',
          tenantId: 't1',
          projectId: 'p1',
          manifestPermissions: {},
          createdBy: 'u1',
          issuedAt: now - 1000,
          expiresAt: now + 5000,
        },
        now,
      ),
    ).toBe(true);
  });

  it('enforces fail-closed platform.llm model grants including default placeholder and fallbacks', () => {
    expect(evaluatePlatformAppLlmModelGrant({}, ['gpt-4o']).allowed).toBe(false);
    expect(evaluatePlatformAppLlmModelGrant({ platform: { llm: false } }, ['gpt-4o']).allowed).toBe(false);
    expect(evaluatePlatformAppLlmModelGrant({ platform: { llm: { models: [] } } }, ['gpt-4o']).allowed).toBe(false);
    expect(evaluatePlatformAppLlmModelGrant({ platform: { llm: true } }, ['default']).allowed).toBe(false);
    expect(evaluatePlatformAppLlmModelGrant({ platform: { llm: true } }, ['gpt-4o-mini']).allowed).toBe(true);
    expect(
      evaluatePlatformAppLlmModelGrant({ platform: { llm: { models: ['gpt-4o-mini'] } } }, ['gpt-4o-mini']).allowed,
    ).toBe(true);
    expect(
      evaluatePlatformAppLlmModelGrant(
        { platform: { llm: { models: ['gpt-4o-mini'] } } },
        ['gpt-4o-mini', 'gpt-4o'],
      ).allowed,
    ).toBe(false);
    expect(
      evaluatePlatformAppLlmModelGrant(
        { platform: { llm: { models: ['default'] } } },
        ['default'],
      ).allowed,
    ).toBe(false);
    expect(
      evaluatePlatformAppLlmModelGrant(
        { platform: { llm: { models: ['gpt-4o-mini'] } } },
        [],
      ).allowed,
    ).toBe(false);
  });

  it('enforces QuotaGovernanceEngine token policy atomically without flat $25/500k defaults', async () => {
    const docs = new InMemoryDocumentDatabase();
    const kv = new InMemoryKVStore();
    const engine = createGatewayQuotaEngine({ docs, kv });
    expect(engine).toBeDefined();

    await engine!.upsertPolicy({
      installationId: 'inst_1',
      tenantId: 'ten_1',
      projectId: '_org',
      scopeType: 'tenant',
      scopeId: 'ten_1',
      resource: 'llm',
      metric: 'llm.tokens',
      window: 'day',
      mode: 'hard',
      limitCanonical: '100',
    });

    const billing = buildGatewayBillingContext(
      {
        type: 'user',
        userId: 'usr_1',
        namespaceId: 'ten_1',
        tier: 'free',
        permissions: ['*'],
      },
      { installationId: 'inst_1', operationId: 'op_1' },
    );

    const first = await engine!.admitAndReserve({
      billing,
      resource: 'llm',
      metric: 'llm.tokens',
      requestedHoldFemto: 60n,
      pricingRevision: 'test-v1',
    });
    expect(first.reservation).not.toBeNull();

    let caught: unknown;
    try {
      await engine!.admitAndReserve({
        billing: { ...billing, operationId: 'op_2' },
        resource: 'llm',
        metric: 'llm.tokens',
        requestedHoldFemto: 60n,
        pricingRevision: 'test-v1',
      });
    } catch (err) {
      caught = err;
    }
    expect(isQuotaExceededError(caught)).toBe(true);
  });
});
