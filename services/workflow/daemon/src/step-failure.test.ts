import { describe, expect, it } from 'vitest';
import { continuesAfterFailure } from './step-failure.js';

describe('continuesAfterFailure', () => {
  it('returns true only when explicitly requested for steps other than builtin:workspace-patch', () => {
    expect(continuesAfterFailure(undefined, true)).toBe(true);
    expect(continuesAfterFailure('builtin:shell', true)).toBe(true);
    expect(continuesAfterFailure('plugin:demo', true)).toBe(true);
  });

  it('returns false when continueOnFailure is false or omitted', () => {
    expect(continuesAfterFailure('builtin:shell', false)).toBe(false);
    expect(continuesAfterFailure('builtin:shell', undefined)).toBe(false);
    expect(continuesAfterFailure('builtin:workspace-patch', undefined)).toBe(false);
  });

  it('always returns false for builtin:workspace-patch even when requested', () => {
    expect(continuesAfterFailure('builtin:workspace-patch', true)).toBe(false);
  });
});
