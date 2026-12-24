import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { manifest } from '../src/manifest.js';

function collectKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = [];
  for (const [key, value] of Object.entries(obj)) {
    const next = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      keys.push(...collectKeys(value as Record<string, unknown>, next));
    } else {
      keys.push(next);
    }
  }
  return keys.sort();
}

describe('finops manifest & locales', () => {
  // case: S-405.5
  it('declares valid ManifestV3 shape, Studio v2 pages, panel, attention, and CLI commands', () => {
    expect(manifest.schema).toBe('kb.plugin/3');
    expect(manifest.id).toBe('@kb-labs/finops');
    expect(manifest.configSection).toBe('finops');
    expect(manifest.cli.commands.map((c) => c.path)).toEqual([
      'finops status',
      'finops due list',
      'finops paid add',
      'finops ci show',
      'finops anomalies list',
      'finops update',
    ]);
    expect(manifest.studio.version).toBe(2);
    expect(manifest.studio.remoteName).toBe('finopsPlugin');
    expect(manifest.studio.panel.entry).toBe('./NavigationPanel');
    expect(manifest.studio.panel.attentionEntry).toBe('./Attention');
    expect(manifest.studio.pages.map((p) => p.id)).toEqual([
      'finops.overview',
      'finops.renewals',
      'finops.ci',
    ]);
  });

  // case: S-405.5
  it('keeps en.json and ru.json locale keys in strict parity', () => {
    const en = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'locales', 'en.json'), 'utf8')) as Record<string, unknown>;
    const ru = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'locales', 'ru.json'), 'utf8')) as Record<string, unknown>;
    expect(collectKeys(ru)).toEqual(collectKeys(en));
  });
});
