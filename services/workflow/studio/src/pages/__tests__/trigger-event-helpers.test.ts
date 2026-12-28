import { describe, expect, it } from 'vitest';
import { createStaticTranslator } from '../../i18n/messages';
import {
  formatDeliveryPlainReason,
  groupCatalogEvents,
  normalizeEventCatalogResponse,
  normalizeSchemaDiff,
} from '../trigger-event-helpers';

describe('trigger-event-helpers', () => {
  it('normalizes Gateway event-catalog envelope (entries, granularity, schemaDigest, producer, labelKey)', () => {
    const parsed = normalizeEventCatalogResponse({
      entries: [
        {
          source: 'plugin:@kb-labs/release',
          producer: '@kb-labs/release',
          type: 'release.promoted',
          version: 1,
          schemaDigest: 'sha256:abc',
          title: 'Release promoted',
          granularity: 'primary',
          schema: { type: 'object', properties: { version: { type: 'string' } } },
          sampleVariants: {
            stable: { labelKey: 'Stable channel promotion', data: { channel: 'stable' } },
          },
        },
        {
          source: 'plugin:@kb-labs/release',
          producer: '@kb-labs/release',
          type: 'release.published',
          version: 1,
          schemaDigest: 'sha256:def',
          title: 'Package published',
          granularity: 'detail',
        },
      ],
    });

    expect(parsed).toHaveLength(2);
    expect(parsed[0]?.pluginId).toBe('@kb-labs/release');
    expect(parsed[0]?.fingerprint).toBe('sha256:abc');
    expect(parsed[0]?.sampleVariants?.[0]?.label).toBe('Stable channel promotion');

    const grouped = groupCatalogEvents(parsed);
    expect(grouped.primary.map((e) => e.event)).toEqual(['release.promoted']);
    expect(grouped.detailed.map((e) => e.event)).toEqual(['release.published']);
  });

  it('normalizes Gateway EventSchemaDiffSummary (path/from/to/breaking)', () => {
    const diff = normalizeSchemaDiff({
      compatible: false,
      added: ['serviceTier'],
      removed: ['legacyAlertCode'],
      changed: [{ path: 'severity', from: 'string', to: 'enum(sev1,sev2)', breaking: true }],
    });

    expect(diff?.fields).toEqual([
      { field: 'serviceTier', change: 'added' },
      { field: 'legacyAlertCode', change: 'removed' },
      {
        field: 'severity',
        change: 'changed',
        previousType: 'string',
        nextType: 'enum(sev1,sev2)',
        detail: 'breaking',
      },
    ]);
  });

  it('formats plain-language delivery reasons for domain reason codes', () => {
    const t = createStaticTranslator('en');
    expect(formatDeliveryPlainReason('suppressed', 'causation_cycle', t).label).toBe('Stopped');
    expect(formatDeliveryPlainReason('suppressed', 'concurrency_skip', t).label).toBe('Skipped');
  });
});
