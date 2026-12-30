import { describe, expect, it } from 'vitest';
import type { QACase } from '../../src/contracts/index.js';
import {
  classifyCaseCategory,
  resolveModuleForArea,
  resolveModuleForPath,
} from '../../src/core/index.js';

function makeCase(overrides: Partial<QACase>): QACase {
  return {
    id: 'S-001',
    title: 'Sample',
    persona: 'developer',
    area: 'qa',
    priority: 'P1',
    status: 'active',
    release: false,
    modes: ['local'],
    surfaces: ['cli'],
    file: 'docs/qa/scenarios/S-001.md',
    steps: [{ id: 'S-001.1', action: 'Run', expected: 'Pass', line: 10 }],
    ...overrides,
  };
}

describe('module-map & classifyCaseCategory', () => {
  it('maps areas and repository paths to canonical product modules', () => {
    expect(resolveModuleForArea('installer').id).toBe('installer');
    expect(resolveModuleForArea('gateway/rbac').id).toBe('gateway-auth');
    expect(resolveModuleForArea('custom_domain')).toEqual({
      id: 'custom_domain',
      label: 'Custom domain',
    });

    expect(resolveModuleForPath('tools/kb-create/cmd/main.go').id).toBe('installer');
    expect(resolveModuleForPath('plugins/qa/src/manifest.ts').id).toBe('qa');
    expect(resolveModuleForPath('services/gateway/app/src/index.ts').id).toBe('gateway-auth');
    expect(resolveModuleForPath('studio/ui-kit/src/index.ts').id).toBe('studio');
    expect(resolveModuleForPath('adapters/sqlite/src/index.ts').id).toBe('adapters');
  });

  it('partitions every case into exactly one category without overlap', () => {
    expect(classifyCaseCategory(makeCase({ release: true }))).toBe('in-release');
    expect(classifyCaseCategory(makeCase({ release: true, status: 'historical' }))).toBe('in-release');
    expect(classifyCaseCategory(makeCase({ release: false, status: 'historical' }))).toBe('archived');
    expect(classifyCaseCategory(makeCase({ release: false, scope: 'r1' }))).toBe('release-debt');
    expect(classifyCaseCategory(makeCase({ release: false, scope: 'post-r1' }))).toBe('backlog');
    expect(classifyCaseCategory(makeCase({ release: false, scope: 'internal' }))).toBe('internal');
    expect(classifyCaseCategory(makeCase({ release: false }))).toBe('unclassified');
  });
});
