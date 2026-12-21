import { mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SessionArtifactStore } from '../store/index.js';

const roots: string[] = [];

async function makeRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'agent-store-sec-'));
  roots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('SessionArtifactStore containment', () => {
  // case: S-384.5
  it('rejects traversal, separator, and null-byte sessionId or artifact names', async () => {
    const root = await makeRoot();
    const store = new SessionArtifactStore(root);
    const badValues = ['', '.', '..', '../escape', 'a/b', 'a\\b', 'id\0bad', 'x'.repeat(129)];

    for (const bad of badValues) {
      expect(() => store.getSessionDir(bad)).toThrow(/Invalid agent session artifact sessionId/i);
      expect(() => store.getArtifactPath('safe-session', bad)).toThrow(/Invalid agent session artifact name/i);
    }

    await expect(store.ensureSessionArtifacts('safe-session')).resolves.toBeUndefined();
    expect(store.getArtifactPath('safe-session', 'kernel-state.json')).toBe(
      path.join(root, '.kb', 'agents', 'sessions', 'safe-session', 'kernel-state.json'),
    );
  });

  // case: S-384.5
  it('refuses symlinked session directories in ensureSessionArtifacts', async () => {
    const root = await makeRoot();
    const outside = await makeRoot();
    const store = new SessionArtifactStore(root);
    await import('node:fs/promises').then(({ mkdir }) =>
      mkdir(store.getSessionsRoot(), { recursive: true }),
    );
    await symlink(outside, path.join(store.getSessionsRoot(), 'linked-session'), 'dir');

    await expect(store.ensureSessionArtifacts('linked-session')).rejects.toThrow(/symbolic link/i);
  });
});
