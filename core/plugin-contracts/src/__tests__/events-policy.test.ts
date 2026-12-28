import { describe, expect, it } from 'vitest';
import {
  MAX_EVENT_DECLARATIONS_PER_PLUGIN,
  MAX_EVENT_SAMPLE_BYTES,
  MAX_EVENT_SCHEMA_BYTES,
  derivePluginEventNamespace,
  isEventPublishPermitted,
  isNamespaceOwnedByPlugin,
  isReservedEventNamespace,
  isReservedSystemEventType,
  matchesEventTopic,
  validateEventType,
  validatePluginEventExports,
  type ManifestV3,
  type PluginEventExport,
} from '../index.js';

function makeEvent(overrides: Partial<PluginEventExport> = {}): PluginEventExport {
  return {
    type: 'acme.orders.created',
    version: 1,
    titleKey: 'events.orders.created.title',
    schema: {
      type: 'object',
      properties: {
        orderId: { type: 'string' },
      },
      required: ['orderId'],
    },
    ...overrides,
  };
}

describe('Plugin Domain Events policy & declarations', () => {
  describe('derivePluginEventNamespace', () => {
    it('returns built-in short prefixes for first-party owners and deterministic prefixes otherwise', () => {
      expect(derivePluginEventNamespace('@acme/foo')).toBe('acme.foo.');
      expect(derivePluginEventNamespace('@kb-labs/foo')).toBe('kb_labs.foo.');
      expect(derivePluginEventNamespace('@kb-labs/my-plugin')).toBe('kb_labs.my_plugin.');
      expect(derivePluginEventNamespace('@kb-labs/release')).toBe('release.');
      expect(derivePluginEventNamespace('@kb-labs/ops')).toBe('ops.');
      expect(derivePluginEventNamespace('@kb-labs/finops')).toBe('finops.');
      expect(derivePluginEventNamespace('standalone-tool')).toBe('standalone_tool.');
    });
  });

  describe('validateEventType', () => {
    it('accepts canonical dot-separated event types', () => {
      expect(validateEventType('acme.orders.created')).toEqual({
        valid: true,
        normalized: 'acme.orders.created',
      });
      expect(validateEventType('release.rolled_back')).toEqual({
        valid: true,
        normalized: 'release.rolled_back',
      });
    });

    it('rejects empty, whitespace-padded, wildcard, uppercase, single-segment, and oversized types', () => {
      expect(validateEventType('').valid).toBe(false);
      expect(validateEventType(' acme.orders.created ').valid).toBe(false);
      expect(validateEventType('acme.orders.*').valid).toBe(false);
      expect(validateEventType('*').valid).toBe(false);
      expect(validateEventType('Acme.orders.created').valid).toBe(false);
      expect(validateEventType('orders').valid).toBe(false);
      expect(validateEventType(`acme.${'a'.repeat(130)}`).valid).toBe(false);
    });
  });

  describe('matchesEventTopic', () => {
    it('supports exact match, prefix wildcard, and global wildcard safely', () => {
      expect(matchesEventTopic('github.workflow_run.completed', 'github.workflow_run.completed')).toBe(true);
      expect(matchesEventTopic('github.workflow_run.completed', 'github.workflow_run.requested')).toBe(false);
      expect(matchesEventTopic('github.*', 'github.workflow_run.completed')).toBe(true);
      expect(matchesEventTopic('github.*', 'github.push')).toBe(true);
      expect(matchesEventTopic('github.*', 'githubx.push')).toBe(false);
      expect(matchesEventTopic('github.*', 'github.')).toBe(false);
      expect(matchesEventTopic('*', 'argocd.sync.failed')).toBe(true);
      expect(matchesEventTopic('*', '')).toBe(false);
      expect(matchesEventTopic('', 'acme.foo.bar')).toBe(false);
      expect(matchesEventTopic('.*', '.foo')).toBe(false);
      expect(matchesEventTopic('github*', 'github.push')).toBe(false);
      expect(matchesEventTopic('a.*.b', 'a.x.b')).toBe(false);
    });
  });

  describe('reserved namespaces & ownership', () => {
    it('distinguishes platform-reserved prefixes from system-reserved prefixes', () => {
      expect(isReservedEventNamespace('marketplace.package.published')).toBe(true);
      expect(isReservedEventNamespace('WORKFLOW.run.failed')).toBe(true);
      expect(isReservedEventNamespace('Metering.budget.reached')).toBe(true);
      expect(isReservedEventNamespace('system.health.degraded')).toBe(true);
      expect(isReservedEventNamespace('sys.boot')).toBe(true);
      expect(isReservedEventNamespace('internal.sync')).toBe(true);
      expect(isReservedEventNamespace('release.rolled_back')).toBe(false);

      expect(isReservedSystemEventType('marketplace.package.published')).toBe(true);
      expect(isReservedSystemEventType('workflow.run.failed')).toBe(true);
      expect(isReservedSystemEventType('metering.budget.reached')).toBe(true);
      expect(isReservedSystemEventType('system.health.degraded')).toBe(true);
      expect(isReservedSystemEventType('sys.boot')).toBe(false);
      expect(isReservedSystemEventType('internal.sync')).toBe(false);
    });

    it('enforces built-in owners and rejects reserved or foreign namespaces', () => {
      expect(isNamespaceOwnedByPlugin('@kb-labs/release', 'release.rolled_back')).toBe(true);
      expect(isNamespaceOwnedByPlugin('@kb-labs/ops', 'ops.incident.opened')).toBe(true);
      expect(isNamespaceOwnedByPlugin('@kb-labs/finops', 'finops.budget.exceeded')).toBe(true);
      expect(isNamespaceOwnedByPlugin('@acme/evil', 'release.rolled_back')).toBe(false);
      expect(isNamespaceOwnedByPlugin('@kb-labs/release', 'ops.incident.opened')).toBe(false);
      expect(isNamespaceOwnedByPlugin('@acme/orders', 'acme.orders.created')).toBe(true);
      expect(isNamespaceOwnedByPlugin('@acme/orders', 'acme.billing.paid')).toBe(false);
      expect(isNamespaceOwnedByPlugin('@system/core', 'system.core.ready')).toBe(false);
    });
  });

  describe('isEventPublishPermitted', () => {
    it('requires explicit publish allowlist by default and allows legacy boolean only on opt-in', () => {
      expect(isEventPublishPermitted(undefined, 'acme.orders.created')).toBe(false);
      expect(isEventPublishPermitted(false, 'acme.orders.created')).toBe(false);
      expect(isEventPublishPermitted(true, 'acme.orders.created')).toBe(false);
      expect(isEventPublishPermitted(true, 'acme.orders.created', { allowLegacyBoolean: true })).toBe(true);
      expect(isEventPublishPermitted({ subscribe: ['acme.orders.*'] }, 'acme.orders.created')).toBe(false);
      expect(isEventPublishPermitted({ publish: ['acme.orders.*'] }, 'acme.orders.created')).toBe(true);
      expect(isEventPublishPermitted({ publish: ['acme.billing.*'] }, 'acme.orders.created')).toBe(false);
    });
  });

  describe('validatePluginEventExports', () => {
    it('accepts valid declarations including multiple versions, SchemaRef, samples, pointers, and deprecation', () => {
      const manifest: Pick<ManifestV3, 'id' | 'exports' | 'permissions'> = {
        id: '@kb-labs/release',
        permissions: {
          platform: {
            events: { publish: ['release.*'] },
          },
        },
        exports: {
          events: [
            {
              type: 'release.rolled_back',
              version: 1,
              titleKey: 'events.rolledBack.title',
              descriptionKey: 'events.rolledBack.desc',
              granularity: 'primary',
              schema: {
                type: 'object',
                properties: { releaseId: { type: 'string' } },
              },
              sample: { releaseId: 'rel_123' },
              sampleVariants: {
                prod: {
                  labelKey: 'events.rolledBack.sample.prod',
                  data: { releaseId: 'rel_prod_1' },
                },
              },
              correlationKey: '/releaseId',
              idempotencyFields: ['/releaseId', '/meta~1attempt'],
              deprecated: {
                since: '2.0.0',
                replacement: { type: 'release.rolled_back', version: 2 },
                removalAfter: '3.0.0',
              },
            },
            {
              type: 'release.rolled_back',
              version: 2,
              titleKey: 'events.rolledBack.v2.title',
              granularity: 'detail',
              schema: { zod: './src/events.ts#ReleaseRolledBackV2' },
            },
          ],
        },
      };

      expect(validatePluginEventExports(manifest)).toEqual([]);
    });

    it('rejects duplicate (type, version)', () => {
      const issues = validatePluginEventExports({
        id: '@acme/orders',
        permissions: { platform: { events: { publish: ['acme.orders.*'] } } },
        exports: {
          events: [makeEvent(), makeEvent()],
        },
      });
      expect(issues.some((i) => i.code === 'EVENT_DUPLICATE_VERSION')).toBe(true);
    });

    it('rejects reserved namespaces', () => {
      const issues = validatePluginEventExports({
        id: '@acme/orders',
        permissions: { platform: { events: { publish: ['*'] } } },
        exports: {
          events: [
            makeEvent({ type: 'workflow.run.started' }),
            makeEvent({ type: 'sys.internal.tick' }),
            makeEvent({ type: 'internal.secret.rotated' }),
          ],
        },
      });
      const reserved = issues.filter((i) => i.code === 'EVENT_NAMESPACE_RESERVED');
      expect(reserved).toHaveLength(3);
    });

    it('rejects foreign namespace when @acme/evil claims release.rolled_back', () => {
      const issues = validatePluginEventExports({
        id: '@acme/evil',
        permissions: { platform: { events: { publish: ['release.*'] } } },
        exports: {
          events: [makeEvent({ type: 'release.rolled_back' })],
        },
      });
      expect(issues.some((i) => i.code === 'EVENT_NAMESPACE_FOREIGN')).toBe(true);
    });

    it('rejects missing publish permission, boolean true, and subscribe-only grants', () => {
      const missing = validatePluginEventExports({
        id: '@acme/orders',
        exports: { events: [makeEvent()] },
      });
      expect(missing.some((i) => i.code === 'EVENT_PUBLISH_PERMISSION_MISSING')).toBe(true);

      const legacyTrue = validatePluginEventExports({
        id: '@acme/orders',
        permissions: { platform: { events: true } },
        exports: { events: [makeEvent()] },
      });
      expect(legacyTrue.some((i) => i.code === 'EVENT_PUBLISH_PERMISSION_MISSING')).toBe(true);

      const subscribeOnly = validatePluginEventExports({
        id: '@acme/orders',
        permissions: { platform: { events: { subscribe: ['acme.orders.*'] } } },
        exports: { events: [makeEvent()] },
      });
      expect(subscribeOnly.some((i) => i.code === 'EVENT_PUBLISH_PERMISSION_MISSING')).toBe(true);
    });

    it('rejects wildcards, invalid pointers, and bad versions', () => {
      const issues = validatePluginEventExports({
        id: '@acme/orders',
        permissions: { platform: { events: { publish: ['acme.orders.*'] } } },
        exports: {
          events: [
            makeEvent({
              type: 'acme.orders.*',
              version: 0,
              correlationKey: 'orderId',
              idempotencyFields: ['/ok', '/bad~2escape', 'no-slash'],
            }),
          ],
        },
      });
      expect(issues.some((i) => i.code === 'EVENT_TYPE_WILDCARD')).toBe(true);
      expect(issues.some((i) => i.code === 'EVENT_VERSION_INVALID')).toBe(true);
      expect(issues.some((i) => i.code === 'EVENT_CORRELATION_KEY_INVALID')).toBe(true);
      expect(issues.filter((i) => i.code === 'EVENT_IDEMPOTENCY_FIELD_INVALID')).toHaveLength(2);
    });

    it('enforces declaration count, inline schema size, and sample/variant size caps', () => {
      const tooMany = Array.from({ length: MAX_EVENT_DECLARATIONS_PER_PLUGIN + 1 }, (_, i) =>
        makeEvent({ type: `acme.orders.ev_${i}` }),
      );
      const countIssues = validatePluginEventExports({
        id: '@acme/orders',
        permissions: { platform: { events: { publish: ['acme.orders.*'] } } },
        exports: { events: tooMany },
      });
      expect(countIssues.some((i) => i.code === 'EVENT_DECLARATIONS_LIMIT_EXCEEDED')).toBe(true);

      const sizeIssues = validatePluginEventExports({
        id: '@acme/orders',
        permissions: { platform: { events: { publish: ['acme.orders.*'] } } },
        exports: {
          events: [
            makeEvent({
              schema: { description: 'x'.repeat(MAX_EVENT_SCHEMA_BYTES + 1) },
              sample: { blob: 'y'.repeat(MAX_EVENT_SAMPLE_BYTES + 1) },
              sampleVariants: {
                huge: {
                  labelKey: 'events.huge',
                  data: { blob: 'z'.repeat(MAX_EVENT_SAMPLE_BYTES + 1) },
                },
              },
            }),
          ],
        },
      });
      expect(sizeIssues.some((i) => i.code === 'EVENT_SCHEMA_TOO_LARGE')).toBe(true);
      expect(sizeIssues.filter((i) => i.code === 'EVENT_SAMPLE_TOO_LARGE')).toHaveLength(2);
    });
  });
});
