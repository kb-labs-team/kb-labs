import { describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import { resolveCatalogPath } from '../../src/cli/commands/qa-cases-utils.js';

describe('qa:cases:utils resolveCatalogPath', () => {
  // audit: qa-cases-utils-default
  it('defaults to docs/qa/scenarios relative to cwd', () => {
    expect(resolveCatalogPath('/repo')).toBe(resolve('/repo', 'docs/qa/scenarios'));
  });

  // audit: qa-cases-utils-relative
  it('resolves relative configured paths against cwd', () => {
    expect(resolveCatalogPath('/repo', 'custom/cases')).toBe(resolve('/repo', 'custom/cases'));
  });

  // audit: qa-cases-utils-absolute
  it('preserves absolute configured paths unchanged', () => {
    expect(resolveCatalogPath('/repo', '/abs/qa/cases')).toBe('/abs/qa/cases');
  });
});
