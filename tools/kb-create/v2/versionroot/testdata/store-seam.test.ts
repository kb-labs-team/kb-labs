import * as fs from 'node:fs/promises';
import { it } from 'vitest';
import { createExtensionStore } from '@kb-labs/core-extension-store';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

it('produces a real extension store in the supplied container', async () => {
  if (!process.env.KB_HOME) { throw new Error('missing installed KB home'); }
  const fixture = await fs.mkdtemp(join(tmpdir(), 'seam-plugin-'));
  try {
    const pkg = { name: 'seam-plugin', version: '1.0.0', private: true };
    await fs.writeFile(join(fixture, 'package.json'), JSON.stringify(pkg));
    const store = createExtensionStore();
    const request = { name: pkg.name, version: pkg.version, kind: 'plugin' as const, spec: `file:${fixture}` };
    await store.resolve(request);
    await store.resolve(request);
  } finally {
    await fs.rm(fixture, { recursive: true, force: true });
  }
}, 60_000);
