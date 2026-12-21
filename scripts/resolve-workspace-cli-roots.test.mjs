import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  discoverDefaultForAdapters,
  readConfiguredWorkspaceAdapters,
  resolveWorkspaceCliRoots,
} from './resolve-workspace-cli-roots.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const resolverScript = fileURLToPath(new URL('./resolve-workspace-cli-roots.mjs', import.meta.url));
const adapterDefaultsPath = path.join(repoRoot, 'core', 'platform', 'src', 'adapter-defaults.ts');

function parsePreferInstalledDefaultSlots() {
  const source = readFileSync(adapterDefaultsPath, 'utf8');
  const slots = [];
  for (const line of source.split('\n')) {
    const match = line.match(/^\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*:\s*\{.*\bpreferInstalledDefault\s*:\s*true\b/);
    if (match) slots.push(match[1]);
  }
  return slots.sort();
}

test('resolveWorkspaceCliRoots includes seeds, configured adapters, and all defaultFor adapters', () => {
  const seeds = ['@kb-labs/cli-bin', '@kb-labs/release'];
  const configured = readConfiguredWorkspaceAdapters(repoRoot);
  const defaultForAdapters = discoverDefaultForAdapters(repoRoot);
  const roots = resolveWorkspaceCliRoots({ repoRoot, seedPackages: seeds });
  const rootSet = new Set(roots);

  assert.deepEqual(roots, [...new Set(roots)].sort(), 'output must be unique and sorted');
  for (const pkg of seeds) {
    assert.ok(rootSet.has(pkg), `missing seed package: ${pkg}`);
  }
  for (const pkg of configured) {
    assert.ok(rootSet.has(pkg), `missing configured adapter from .kb/kb.config.jsonc: ${pkg}`);
  }
  for (const pkg of defaultForAdapters.keys()) {
    assert.ok(rootSet.has(pkg), `missing defaultFor adapter: ${pkg}`);
  }
  assert.ok(rootSet.has('@kb-labs/adapters-openai'), 'must include defaultFor provider @kb-labs/adapters-openai');
  assert.ok(rootSet.has('@kb-labs/adapters-workspace-localfs'), 'must include defaultFor provider @kb-labs/adapters-workspace-localfs');

  const cli = spawnSync(process.execPath, [resolverScript, ...seeds], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(cli.stderr, '');
  assert.equal(cli.stdout, `${roots.join(',')}\n`);
});

test('every preferInstalledDefault adapter slot is covered by workspace config or a defaultFor manifest', () => {
  const requiredSlots = parsePreferInstalledDefaultSlots();
  assert.ok(requiredSlots.length > 0, 'core/platform/src/adapter-defaults.ts must declare preferInstalledDefault slots');

  const configSource = readFileSync(path.join(repoRoot, '.kb', 'kb.config.jsonc'), 'utf8');
  const withoutComments = configSource.replace(
    /"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
    match => (match.startsWith('"') ? match : ''),
  );
  const config = JSON.parse(withoutComments.replace(/"(?:\\.|[^"\\])*"|,(?=\s*[}\]])/g, match => (match.startsWith('"') ? match : '')));
  const configuredSlots = new Set(Object.keys(config.platform.adapters));

  const defaultForSlots = new Set();
  for (const slots of discoverDefaultForAdapters(repoRoot).values()) {
    for (const slot of slots) defaultForSlots.add(slot);
  }

  const coveredSlots = new Set([...configuredSlots, ...defaultForSlots]);
  const missing = requiredSlots.filter(slot => {
    if (slot === 'logs') return !(coveredSlots.has('logRingBuffer') && coveredSlots.has('logPersistence'));
    return !coveredSlots.has(slot);
  });

  assert.deepEqual(
    missing,
    [],
    `preferInstalledDefault slot(s) not covered by .kb/kb.config.jsonc or any defaultFor manifest: ${missing.join(', ')}`,
  );
});

test('resolveWorkspaceCliRoots strips subpaths, handles JSONC comments, and skips test manifest files', () => {
  const tempRoot = mkdtempSync(path.join(tmpdir(), 'kb-cli-roots-'));
  try {
    mkdirSync(path.join(tempRoot, '.kb'), { recursive: true });
    writeFileSync(path.join(tempRoot, '.kb', 'kb.config.jsonc'), `{
      // inline comment with "https://example.com"
      "platform": {
        "adapters": {
          "kvStore": "@kb-labs/adapters-sqlite/kv",
          "url": "http://localhost:7777",
        },
      },
    }`);
    mkdirSync(path.join(tempRoot, 'adapters', 'real-default', 'src'), { recursive: true });
    writeFileSync(path.join(tempRoot, 'adapters', 'real-default', 'package.json'), JSON.stringify({ name: '@kb-labs/adapters-real-default' }));
    writeFileSync(path.join(tempRoot, 'adapters', 'real-default', 'src', 'custom-manifest.ts'), 'export const m = { defaultFor: { llm: ["llm"], embeddings: ["embeddings"] } };');

    mkdirSync(path.join(tempRoot, 'adapters', 'test-only', 'src'), { recursive: true });
    writeFileSync(path.join(tempRoot, 'adapters', 'test-only', 'package.json'), JSON.stringify({ name: '@kb-labs/adapters-test-only' }));
    writeFileSync(path.join(tempRoot, 'adapters', 'test-only', 'src', 'manifest.test.ts'), 'export const m = { defaultFor: { llm: [] } };');
    writeFileSync(path.join(tempRoot, 'adapters', 'test-only', 'src', 'manifest.spec.ts'), 'export const m = { defaultFor: { llm: [] } };');

    assert.deepEqual(
      resolveWorkspaceCliRoots({ repoRoot: tempRoot, seedPackages: ['@kb-labs/release', '@kb-labs/cli-bin'] }),
      [
        '@kb-labs/adapters-real-default',
        '@kb-labs/adapters-sqlite',
        '@kb-labs/cli-bin',
        '@kb-labs/release',
      ],
    );
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
