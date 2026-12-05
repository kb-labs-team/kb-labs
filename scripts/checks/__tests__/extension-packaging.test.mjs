import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { collect } from '../check-plugin-boundaries.mjs';

// case: S-268.15
test('packed plugins and adapters keep platform dependencies as peers and the category rail rejects violations', async () => {
  const root = fileURLToPath(new URL('../../..', import.meta.url));
  const temporary = mkdtempSync(path.join(os.tmpdir(), 'kb-extension-packs-'));
  try {
    const packages = ['plugins', 'adapters'].flatMap(category => readdirSync(path.join(root, category), { withFileTypes: true })
      .filter(entry => entry.isDirectory() && existsSync(path.join(root, category, entry.name, 'package.json')))
      .map(entry => path.join(root, category, entry.name)));
    assert.ok(packages.length > 0, 'extension package inventory must not be empty');
    for (const directory of packages) {
      const output = execFileSync('pnpm', ['pack', '--pack-destination', temporary], { cwd: directory, encoding: 'utf8' }).trim();
      const archive = output.split('\n').at(-1).trim();
      const manifest = JSON.parse(execFileSync('tar', ['-xOzf', archive, 'package/package.json'], { encoding: 'utf8' }));
      const runtime = [...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.optionalDependencies ?? {})];
      assert.deepEqual(runtime.filter(name => name.startsWith('@kb-labs/')), [], `${manifest.name} has platform runtime dependencies`);
      assert.ok(manifest.peerDependencies?.['@kb-labs/sdk'], `${manifest.name} must declare the platform SDK peer`);
    }
    const fixture = path.join(temporary, 'fixture');
    for (const category of ['plugin-entry', 'adapter']) {
      const directory = path.join(fixture, category);
      mkdirSync(directory, { recursive: true });
      writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name: `@kb-labs/test-${category}`, dependencies: { '@kb-labs/sdk': '1.0.0' } }));
      const issues = await collect(fixture, [{ dir: category, category, language: 'typescript' }]);
      assert.ok(issues.some(issue => issue.message.includes('KB_EXTENSION_PLATFORM_DEPENDENCY')), `${category} must reject platform runtime dependencies`);
    }
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});
