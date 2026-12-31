import { describe, expect, it } from 'vitest';
import { ABSENT_PIN_REVISION, computeMarketplacePinRevision } from '../pin-revision.js';

describe('computeMarketplacePinRevision', () => {
  it('exposes the deterministic absent sentinel', () => {
    expect(ABSENT_PIN_REVISION).toBe('absent');
  });

  it('produces a stable SHA-256 hex digest for identical entries', () => {
    const first = computeMarketplacePinRevision({
      source: 'marketplace',
      id: '@alice/demo',
      version: '1.0.0',
      integrity: 'sha256-abc',
    });
    const second = computeMarketplacePinRevision({
      source: 'marketplace',
      id: '@alice/demo',
      version: '1.0.0',
      integrity: 'sha256-abc',
      link: '',
    });
    expect(first).toMatch(/^[a-f0-9]{64}$/);
    expect(first).toBe(second);
  });

  it('changes when source, id, version, integrity, link, or registry provenance changes', () => {
    const base = {
      source: 'marketplace',
      id: '@alice/demo',
      version: '1.0.0',
      integrity: 'sha256-abc',
      link: '',
      marketplaceSource: 'registry',
      marketplaceSourceUrl: 'https://hub-a.example.test',
      marketplaceSourceKeyFingerprint: 'sha256-key-a',
    };
    const baseHash = computeMarketplacePinRevision(base);
    expect(computeMarketplacePinRevision({ ...base, source: 'local' })).not.toBe(baseHash);
    expect(computeMarketplacePinRevision({ ...base, id: '@alice/other' })).not.toBe(baseHash);
    expect(computeMarketplacePinRevision({ ...base, version: '1.0.1' })).not.toBe(baseHash);
    expect(computeMarketplacePinRevision({ ...base, integrity: 'sha256-xyz' })).not.toBe(baseHash);
    expect(computeMarketplacePinRevision({ ...base, link: './demo' })).not.toBe(baseHash);
    expect(computeMarketplacePinRevision({ ...base, marketplaceSource: 'npm' })).not.toBe(baseHash);
    expect(computeMarketplacePinRevision({ ...base, marketplaceSourceUrl: 'https://hub-b.example.test' })).not.toBe(baseHash);
    expect(computeMarketplacePinRevision({ ...base, marketplaceSourceKeyFingerprint: 'sha256-key-b' })).not.toBe(baseHash);
  });
});
