import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveTemplatesRoot } from './scaffold.js';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

describe('scaffold template resolution', () => {
  it('finds templates beside the package when the CLI is bundled at dist/index.js', async () => {
    const packageRoot = await mkdtemp(join(tmpdir(), 'kb-scaffold-bundle-'));
    roots.push(packageRoot);
    const modulePath = join(packageRoot, 'dist', 'index.js');
    const templatesRoot = join(packageRoot, 'templates');
    await mkdir(join(packageRoot, 'dist'), { recursive: true });
    await mkdir(join(templatesRoot, 'plugin'), { recursive: true });
    await writeFile(join(templatesRoot, 'plugin', 'entity.yaml'), 'id: plugin\n');

    await expect(resolveTemplatesRoot(pathToFileURL(modulePath).href)).resolves.toBe(templatesRoot);
  });
});
