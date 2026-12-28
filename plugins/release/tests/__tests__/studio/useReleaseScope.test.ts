import { describe, expect, it } from 'vitest';
import {
  buildScopeOptions,
  resolveDefaultScopeId,
} from '../../../src/studio/components/useReleaseScope.js';
import type { ReleaseScopeInfo } from '../../../src/contracts/index.js';

const SCOPES: ReleaseScopeInfo[] = [
  { id: '@acme/cli', name: '@acme/cli', path: 'packages/cli', type: 'package' },
  { id: 'root', name: '@acme/monorepo', path: '.', type: 'root' },
];

describe('useReleaseScope helpers (S-466.4)', () => {
  it('prefers root scope as default and falls back cleanly', () => {
    expect(resolveDefaultScopeId(undefined)).toBe('');
    expect(resolveDefaultScopeId([])).toBe('');
    expect(resolveDefaultScopeId(SCOPES)).toBe('root');
    expect(resolveDefaultScopeId([SCOPES[0]!])).toBe('@acme/cli');
  });

  it('builds readable scope options with workspace fallback for unnamed root', () => {
    expect(buildScopeOptions(SCOPES, 'Workspace')).toEqual([
      { label: '@acme/cli', value: '@acme/cli' },
      { label: '@acme/monorepo', value: 'root' },
    ]);
    expect(
      buildScopeOptions([{ id: 'root', name: '', path: '.', type: 'root' }], 'Workspace'),
    ).toEqual([{ label: 'Workspace', value: 'root' }]);
  });
});
