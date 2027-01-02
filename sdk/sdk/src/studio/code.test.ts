import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

describe('@kb-labs/sdk/studio-code entrypoint contract', () => {
  it('exposes ./studio-code pointing to dist/studio/code.js and dist/studio/code.d.ts', async () => {
    const pkgJson = JSON.parse(await readFile(path.join(packageRoot, 'package.json'), 'utf8')) as {
      exports: Record<string, { types?: string; import?: string }>;
    };
    expect(pkgJson.exports['./studio-code']).toEqual({
      types: './dist/studio/code.d.ts',
      import: './dist/studio/code.js',
    });
  });

  it('re-exports @kb-labs/studio-sdk/code without eagerly bundling @shikijs/', async () => {
    const builtEntry = await readFile(path.join(packageRoot, 'dist', 'studio', 'code.js'), 'utf8');
    expect(builtEntry).toContain('@kb-labs/studio-sdk/code');
    expect(builtEntry).not.toContain('@shikijs/');

    const builtDts = await readFile(path.join(packageRoot, 'dist', 'studio', 'code.d.ts'), 'utf8');
    expect(builtDts).toContain('@kb-labs/studio-sdk/code');
  });
});
