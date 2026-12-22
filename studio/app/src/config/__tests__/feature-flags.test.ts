import { describe, expect, it } from 'vitest';
import { isFeatureEnabled, areDependenciesMet } from '../feature-flags.js';

describe('feature preferences', () => {
  it('accepts a partial preference map and falls back to feature defaults', () => {
    expect(isFeatureEnabled('devtools-panel', {})).toBe(false);
    expect(isFeatureEnabled('devtools-panel', { 'devtools-panel': true })).toBe(true);
    expect(isFeatureEnabled('devtools-panel', { 'devtools-panel': false })).toBe(false);
    expect(areDependenciesMet('devtools-panel', {})).toBe(true);
  });
});
