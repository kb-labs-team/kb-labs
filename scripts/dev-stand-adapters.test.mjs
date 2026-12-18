import assert from 'node:assert/strict';
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import test from 'node:test';

const root = fileURLToPath(new URL('../', import.meta.url));
const provider = '@kb-labs/adapters-vibeproxy';

// case: S-345.8
test('the stand provider is installed at the platform root by pnpm', () => {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.equal(manifest.devDependencies?.[provider], 'workspace:*');
  assert.equal(
    realpathSync(join(root, 'node_modules', provider)),
    realpathSync(join(root, 'adapters/vibeproxy')),
  );
});
