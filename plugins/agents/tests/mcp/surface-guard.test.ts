import { describe, expect, it } from 'vitest';
import {
  MAX_SURFACE_BYTES,
  MAX_SURFACE_DEPTH,
  isSafeStudioRelativePath,
  isWithinJsonBounds,
  validateToolSurfaceDescriptor,
} from '../../src/mcp/client/surface-guard.js';

describe('isSafeStudioRelativePath', () => {
  it('allows only allowlisted Studio-owned relative prefixes', () => {
    expect(isSafeStudioRelativePath('/p/agents/session/1')).toBe(true);
    expect(isSafeStudioRelativePath('/observability/logs?level=error')).toBe(true);
    expect(isSafeStudioRelativePath('/account/profile')).toBe(true);
    expect(isSafeStudioRelativePath('/admin/platform/mcp')).toBe(true);
    expect(isSafeStudioRelativePath('/settings/general#top')).toBe(true);
    expect(isSafeStudioRelativePath('/unknown/route')).toBe(false);
  });

  it('rejects non-strings, empty strings, oversize paths, schemes, protocol-relative, backslash, and traversal', () => {
    expect(isSafeStudioRelativePath(null)).toBe(false);
    expect(isSafeStudioRelativePath('   ')).toBe(false);
    expect(isSafeStudioRelativePath('/p/' + 'a'.repeat(1025))).toBe(false);
    expect(isSafeStudioRelativePath('javascript:alert(1)')).toBe(false);
    expect(isSafeStudioRelativePath('https://example.com/p/a')).toBe(false);
    expect(isSafeStudioRelativePath('//evil.example/p/a')).toBe(false);
    expect(isSafeStudioRelativePath('/p/agents\\evil')).toBe(false);
    expect(isSafeStudioRelativePath('/p/agents/../secret')).toBe(false);
    expect(isSafeStudioRelativePath('/p/agents/%2e%2e/secret')).toBe(false);
    expect(isSafeStudioRelativePath('/p/%E0%A4%A')).toBe(false);
  });
});

describe('isWithinJsonBounds', () => {
  it('enforces maxDepth, maxBytes, and rejects circular references', () => {
    expect(isWithinJsonBounds({ ok: true, arr: [1, 2, 3] })).toBe(true);

    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(isWithinJsonBounds(circular)).toBe(false);

    let deep: unknown = 'leaf';
    for (let i = 0; i <= MAX_SURFACE_DEPTH; i++) {
      deep = { child: deep };
    }
    expect(isWithinJsonBounds(deep)).toBe(false);

    const oversized = { text: 'x'.repeat(MAX_SURFACE_BYTES) };
    expect(isWithinJsonBounds(oversized)).toBe(false);
  });
});

describe('validateToolSurfaceDescriptor', () => {
  const valid = {
    schema: 'kb.studio-surface/1',
    instanceId: 'inst-1',
    provider: 'plugin',
    ownerId: 'demo-plugin',
    surfaceId: 'card',
    propsVersion: 2,
    placement: 'inspector',
    props: { count: 3 },
    fallback: {
      title: 'Card',
      summary: 'Details',
      destination: '/p/demo-plugin/items',
    },
  };

  it('returns validated descriptor and strips unsafe fallback destination', () => {
    const ok = validateToolSurfaceDescriptor(valid, {
      provider: 'plugin',
      ownerId: 'demo-plugin',
      allowedSurfaceIds: ['card'],
    });
    expect(ok).toEqual(valid);

    const stripped = validateToolSurfaceDescriptor(
      { ...valid, fallback: { ...valid.fallback, destination: 'https://evil.example' } },
      { provider: 'plugin', ownerId: 'demo-plugin' },
    );
    expect(stripped?.fallback).toEqual({ title: 'Card', summary: 'Details' });
  });

  it('fails closed on mismatched identity, disallowed surfaceId, or invalid schema fields', () => {
    const producer = { provider: 'plugin' as const, ownerId: 'demo-plugin', allowedSurfaceIds: ['card'] };
    expect(validateToolSurfaceDescriptor(null, producer)).toBeNull();
    expect(validateToolSurfaceDescriptor([], producer)).toBeNull();
    expect(validateToolSurfaceDescriptor({ ...valid, schema: 'wrong/1' }, producer)).toBeNull();
    expect(validateToolSurfaceDescriptor({ ...valid, instanceId: '' }, producer)).toBeNull();
    expect(validateToolSurfaceDescriptor({ ...valid, provider: 'host' }, producer)).toBeNull();
    expect(validateToolSurfaceDescriptor({ ...valid, ownerId: 'other' }, producer)).toBeNull();
    expect(validateToolSurfaceDescriptor({ ...valid, surfaceId: 'other-card' }, producer)).toBeNull();
    expect(validateToolSurfaceDescriptor({ ...valid, propsVersion: 0 }, producer)).toBeNull();
    expect(validateToolSurfaceDescriptor({ ...valid, propsVersion: 1.5 }, producer)).toBeNull();
    expect(validateToolSurfaceDescriptor({ ...valid, placement: 'modal' }, producer)).toBeNull();
    expect(validateToolSurfaceDescriptor({ ...valid, props: [] }, producer)).toBeNull();
    expect(validateToolSurfaceDescriptor({ ...valid, fallback: { title: 'Only title' } }, producer)).toBeNull();
  });
});
