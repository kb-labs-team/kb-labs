import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runExternalCheck } from './lib/run-external-check.mjs';

const workspaceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function checkPackage(packageRoot, packageName, relPath) {
  return runExternalCheck('scripts/checks/check-plugin-dts-policy.mjs', [], {
    cwd: workspaceRoot,
    input: JSON.stringify({
      check: 'plugin-dts-policy',
      workspaceRoot,
      package: { Name: packageName, Dir: packageRoot, RelPath: relPath, Category: 'plugin-entry' },
    }),
    encoding: 'utf8',
  });
}

function withTempPlugin(tsupSource, fn) {
  const dir = mkdtempSync(path.join(tmpdir(), 'kb-plugin-dts-policy-'));
  try {
    mkdirSync(path.join(dir, 'src'), { recursive: true });
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: '@kb-labs/fixture-plugin', type: 'module' }));
    writeFileSync(path.join(dir, 'src/index.ts'), 'export {};\n');
    writeFileSync(path.join(dir, 'tsup.config.ts'), tsupSource, 'utf8');
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('every workspace plugin tsup config satisfies the plugin DTS, external, and manifest-hook policy', () => {
  const pluginsDir = path.join(workspaceRoot, 'plugins');
  const entries = readdirSync(pluginsDir).sort();
  let checked = 0;

  for (const name of entries) {
    const packageRoot = path.join(pluginsDir, name);
    const tsupPath = path.join(packageRoot, 'tsup.config.ts');
    const pkgPath = path.join(packageRoot, 'package.json');
    if (!existsSync(tsupPath) || !existsSync(pkgPath)) continue;
    checked += 1;
    const packageJson = JSON.parse(readFileSync(pkgPath, 'utf8'));
    const result = checkPackage(packageRoot, packageJson.name, path.join('plugins', name));
    assert.equal(result.exitCode, 0, `${packageJson.name}: ${result.stderr}`);
    assert.deepEqual(result.result.issues, [], `${packageJson.name} config failed plugin-dts-policy`);
  }

  assert.ok(checked > 0, 'expected at least one workspace plugin with tsup.config.ts');
});

test('plugin-dts-policy rejects shallow external overwrite, dead skipLibCheck, dropped onSuccess, and dts.resolve: true', () => {
  const cases = [
    {
      name: 'shallow external dropping @kb-labs/sdk',
      source: `export default { dts: { resolve: false }, external: ['@kb-labs/core-platform'], onSuccess: async () => {} };`,
      expected: '@kb-labs/sdk',
    },
    {
      name: 'unsupported top-level dts.skipLibCheck',
      source: `export default { dts: { resolve: false, skipLibCheck: true }, external: [/^@kb-labs\\//], onSuccess: async () => {} };`,
      expected: 'skipLibCheck',
    },
    {
      name: 'missing onSuccess hook',
      source: `export default { dts: { resolve: false }, external: [/^@kb-labs\\//] };`,
      expected: 'onSuccess',
    },
    {
      name: 'dts.resolve: true',
      source: `export default { dts: { resolve: true }, external: [/^@kb-labs\\//], onSuccess: async () => {} };`,
      expected: 'dts.resolve: false',
    },
  ];

  for (const tc of cases) {
    withTempPlugin(tc.source, (dir) => {
      const result = checkPackage(dir, '@kb-labs/fixture-plugin', 'plugins/fixture');
      assert.equal(result.exitCode, 0, `${tc.name}: ${result.stderr}`);
      assert.ok(result.result.issues.length > 0, `${tc.name} should report an issue`);
      assert.ok(
        result.result.issues.some((i) => i.message.includes(tc.expected)),
        `${tc.name}: expected message containing ${tc.expected}, got ${JSON.stringify(result.result.issues)}`,
      );
    });
  }
});
