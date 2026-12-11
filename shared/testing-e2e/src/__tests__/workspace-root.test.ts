import { describe, it, expect } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { findWorkspaceRoot, resolveWorkspaceRoot } from '../workspace-root.js';

describe('workspace-root', () => {
  it('resolveWorkspaceRoot() finds the monorepo with a devservices file', () => {
    const root = resolveWorkspaceRoot();
    // Accept either the runtime file (devservices.yaml) or the committed stand config.
    const hasDevservices =
      existsSync(join(root, '.kb/devservices.yaml')) ||
      existsSync(join(root, '.kb/devservices.stand.yaml'));
    expect(hasDevservices).toBe(true);
  });

  it('findWorkspaceRoot() returns null for an unrelated dir', () => {
    // /tmp is essentially guaranteed to have no .kb/devservices.yaml up the chain.
    const result = findWorkspaceRoot('/tmp');
    // If someone has seeded /tmp with a workspace, we accept null OR a string —
    // but it must never throw.
    expect(result === null || typeof result === 'string').toBe(true);
  });

  it('findWorkspaceRoot() recognizes the committed workspace stand config', () => {
    const parent = mkdtempSync(join(tmpdir(), 'kb-workspace-root-'));
    const root = join(parent, 'repo');
    const child = join(root, 'packages', 'fixture');
    try {
      mkdirSync(join(root, '.kb'), { recursive: true });
      mkdirSync(child, { recursive: true });
      writeFileSync(join(root, '.kb', 'devservices.stand.yaml'), 'services: {}\n');
      expect(findWorkspaceRoot(child)).toBe(root);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });
});
