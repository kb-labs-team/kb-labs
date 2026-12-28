import { describe, expect, it } from 'vitest';
import {
  canonicalJsonStringify,
  computeEventSchemaDigest,
  diffPluginEventSchemas,
} from '../event-schema-diff.js';

describe('computeEventSchemaDigest & canonicalJsonStringify', () => {
  it('produces identical SHA-256 digests regardless of object key insertion order', () => {
    const schemaA = {
      type: 'object',
      required: ['id', 'version'],
      properties: {
        version: { type: 'string' },
        id: { type: 'string', minLength: 1 },
      },
    };
    const schemaB = {
      properties: {
        id: { minLength: 1, type: 'string' },
        version: { type: 'string' },
      },
      required: ['id', 'version'],
      type: 'object',
    };

    expect(canonicalJsonStringify(schemaA)).toBe(canonicalJsonStringify(schemaB));
    const digestA = computeEventSchemaDigest(schemaA);
    const digestB = computeEventSchemaDigest(schemaB);
    expect(digestA).toBe(digestB);
    expect(digestA).toMatch(/^[a-f0-9]{64}$/);
  });

  it('produces different digests when schema structure changes', () => {
    const v1 = { type: 'object', properties: { tag: { type: 'string' } } };
    const v2 = { type: 'object', properties: { tag: { type: 'number' } } };
    expect(computeEventSchemaDigest(v1)).not.toBe(computeEventSchemaDigest(v2));
  });
});

describe('diffPluginEventSchemas', () => {
  const baseSchema = {
    type: 'object',
    required: ['releaseId', 'status'],
    properties: {
      releaseId: { type: 'string' },
      status: { type: 'string', enum: ['ok', 'rolled_back', 'failed'] },
      meta: {
        type: 'object',
        required: ['actor'],
        properties: {
          actor: { type: 'string' },
        },
      },
    },
  };

  it('treats additive optional property as compatible', () => {
    const next = {
      ...baseSchema,
      properties: {
        ...baseSchema.properties,
        reason: { type: 'string' },
      },
    };

    const diff = diffPluginEventSchemas(baseSchema, next);
    expect(diff.compatible).toBe(true);
    expect(diff.added).toEqual(['reason']);
    expect(diff.removed).toEqual([]);
    expect(diff.changed).toEqual([]);
  });

  it('treats widening an enum or relaxing required as compatible', () => {
    const next = {
      ...baseSchema,
      required: ['releaseId'],
      properties: {
        ...baseSchema.properties,
        status: { type: 'string', enum: ['ok', 'rolled_back', 'failed', 'cancelled'] },
      },
    };

    const diff = diffPluginEventSchemas(baseSchema, next);
    expect(diff.compatible).toBe(true);
    expect(diff.removed).toEqual([]);
    expect(diff.changed.every((c) => !c.breaking)).toBe(true);
  });

  it('flags added required property as breaking', () => {
    const next = {
      ...baseSchema,
      required: ['releaseId', 'status', 'env'],
      properties: {
        ...baseSchema.properties,
        env: { type: 'string' },
      },
    };

    const diff = diffPluginEventSchemas(baseSchema, next);
    expect(diff.compatible).toBe(false);
    expect(diff.added).toEqual(['env']);
    expect(diff.changed).toContainEqual(
      expect.objectContaining({ path: 'env', breaking: true }),
    );
  });

  it('flags removed property as breaking', () => {
    const next = {
      type: 'object',
      required: ['releaseId'],
      properties: {
        releaseId: { type: 'string' },
        meta: baseSchema.properties.meta,
      },
    };

    const diff = diffPluginEventSchemas(baseSchema, next);
    expect(diff.compatible).toBe(false);
    expect(diff.removed).toEqual(['status']);
    expect(diff.changed).toContainEqual(
      expect.objectContaining({ path: 'status', breaking: true }),
    );
  });

  it('flags type change in nested property as breaking', () => {
    const next = {
      ...baseSchema,
      properties: {
        ...baseSchema.properties,
        meta: {
          type: 'object',
          required: ['actor'],
          properties: {
            actor: { type: 'number' },
          },
        },
      },
    };

    const diff = diffPluginEventSchemas(baseSchema, next);
    expect(diff.compatible).toBe(false);
    expect(diff.changed).toContainEqual(
      expect.objectContaining({ path: 'meta.actor.type', from: 'string', to: 'number', breaking: true }),
    );
  });

  it('flags narrowed enum as breaking', () => {
    const next = {
      ...baseSchema,
      properties: {
        ...baseSchema.properties,
        status: { type: 'string', enum: ['ok', 'rolled_back'] },
      },
    };

    const diff = diffPluginEventSchemas(baseSchema, next);
    expect(diff.compatible).toBe(false);
    expect(diff.changed).toContainEqual(
      expect.objectContaining({ path: 'status.enum', breaking: true }),
    );
  });
});
