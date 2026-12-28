import { describe, expect, it } from 'vitest';
import {
  buildProjectEventCatalog,
  resolveAuthorizedPluginEventDeclaration,
  validatePayloadAgainstJsonSchema,
  type ProjectEventManifest,
} from '../catalog.js';

const RELEASE_MANIFEST: ProjectEventManifest = {
  id: '@kb-labs/release',
  displayName: 'Release Manager',
  version: '1.0.0',
  permissions: {
    platform: {
      events: {
        publish: ['release.*'],
      },
    },
  },
  locales: {
    en: {
      'events.promoted.title': 'Release promoted',
      'events.published.title': 'Package published',
      'variants.stable': 'Stable promotion',
    },
    ru: {
      'events.promoted.title': 'Релиз переведён на канал',
      'events.published.title': 'Пакет опубликован',
      'variants.stable': 'Стабильный канал',
    },
  },
  exports: {
    events: [
      {
        type: 'release.promoted',
        version: 1,
        titleKey: 'events.promoted.title',
        granularity: 'primary',
        schema: {
          type: 'object',
          required: ['version', 'channel'],
          additionalProperties: false,
          properties: {
            version: { type: 'string', minLength: 1 },
            channel: { type: 'string', enum: ['stable', 'canary'] },
          },
        },
        sampleVariants: {
          stable: {
            labelKey: 'variants.stable',
            data: { version: '1.2.3', channel: 'stable' },
          },
        },
      },
      {
        type: 'release.published',
        version: 1,
        titleKey: 'events.published.title',
        granularity: 'detail',
        schema: {
          type: 'object',
          required: ['version'],
          properties: {
            version: { type: 'string' },
          },
        },
      },
      {
        // Reserved prefix must be excluded by shared policy validation.
        type: 'platform.hijack',
        version: 1,
        titleKey: 'events.hijack.title',
        schema: { type: 'object', properties: {} },
      },
    ],
  },
};

describe('events/catalog', () => {
  it('builds localized catalog entries sorted primary-first and filters invalid declarations', () => {
    const ru = buildProjectEventCatalog({
      projectId: 'proj-1',
      manifests: [RELEASE_MANIFEST],
      locale: 'ru',
    });

    expect(ru.entries.map((e) => e.type)).toEqual(['release.promoted', 'release.published']);
    expect(ru.entries[0]?.title).toBe('Релиз переведён на канал');
    expect(ru.entries[0]?.sampleVariants?.stable?.labelKey).toBe('Стабильный канал');
    expect(ru.entries[1]?.granularity).toBe('detail');
    expect(ru.revision).toBeGreaterThan(0);
  });

  it('resolves only policy-compliant declared event versions', () => {
    expect(resolveAuthorizedPluginEventDeclaration(RELEASE_MANIFEST, 'release.promoted', 1)).not.toBeNull();
    expect(resolveAuthorizedPluginEventDeclaration(RELEASE_MANIFEST, 'release.promoted', 2)).toBeNull();
    expect(resolveAuthorizedPluginEventDeclaration(RELEASE_MANIFEST, 'platform.hijack', 1)).toBeNull();
  });

  it('validates payloads against JSON Schema without eval', () => {
    const schema = {
      type: 'object',
      required: ['version', 'channel'],
      additionalProperties: false,
      properties: {
        version: { type: 'string', minLength: 1 },
        channel: { type: 'string', enum: ['stable', 'canary'] },
      },
    };

    expect(validatePayloadAgainstJsonSchema({ version: '2.0.0', channel: 'stable' }, schema)).toEqual({
      valid: true,
    });
    const invalid = validatePayloadAgainstJsonSchema({ version: '', channel: 'beta', extra: 1 }, schema);
    expect(invalid.valid).toBe(false);
    if (!invalid.valid) {
      expect(invalid.code).toBe('INVALID_PAYLOAD');
      expect(invalid.issues.length).toBeGreaterThanOrEqual(2);
    }
  });
});
