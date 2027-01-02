import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { extractC4DiagramPaths } from '../lib/c4-diagram-paths.mjs';

const docsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(docsDir, '../../../..');

test('extractC4DiagramPaths extracts all 9 C4 diagrams and >100 entries', () => {
  const { diagrams, allEntries } = extractC4DiagramPaths(path.join(docsDir, 'lib/c4-diagrams.ts'));
  assert.equal(diagrams.size, 9);
  assert.ok(allEntries.length > 100, `Expected >100 path entries, got ${allEntries.length}`);
  assert.ok(diagrams.has('c3-node-fleet'));
  assert.ok(diagrams.get('c3-node-fleet').includes('services/host-agent/app/src/lease-worker.ts'));
  assert.ok(diagrams.has('c2-cloud-containers'));
  assert.ok(diagrams.get('c2-cloud-containers').includes('infra/docker-compose.backend.yml'));
  assert.ok(diagrams.get('c2-cloud-containers').includes('deploy/helm/kb-labs-platform/values.yaml'));
});

test('changing a C4 diagram source path yields an exact match on the hosting doc page', () => {
  const output = execFileSync(process.execPath, [path.join(docsDir, 'scripts/docs-staleness.mjs')], {
    cwd: repoRoot,
    input: 'services/host-agent/app/src/lease-worker.ts\n',
    encoding: 'utf8',
    env: { ...process.env, CHANGED_FILES: '' },
  });
  const { affected } = JSON.parse(output);
  const target = affected.find((a) => a.slug === 'architecture/distributed-nodes');
  assert.ok(target, 'Expected architecture/distributed-nodes to be affected');
  assert.equal(target.matchKind, 'exact');
  assert.ok(target.sourceReferences.includes('C4Diagram:c3-node-fleet'));
});

test('--summary mode prints reminder for un-updated pages and suppresses updated pages', () => {
  const pendingRun = spawnSync(
    process.execPath,
    [path.join(docsDir, 'scripts/docs-staleness.mjs'), '--summary'],
    {
      cwd: repoRoot,
      input: 'services/host-agent/app/src/lease-worker.ts\n',
      encoding: 'utf8',
    },
  );
  assert.equal(pendingRun.status, 0);
  assert.match(pendingRun.stderr, /architecture\/distributed-nodes/);
  assert.match(pendingRun.stderr, /C4Diagram:c3-node-fleet/);

  const resolvedRun = spawnSync(
    process.execPath,
    [path.join(docsDir, 'scripts/docs-staleness.mjs'), '--summary'],
    {
      cwd: repoRoot,
      input: [
        'services/host-agent/app/src/lease-worker.ts',
        'sites/web/apps/docs/lib/c4-diagrams.ts',
      ].join('\n'),
      encoding: 'utf8',
    },
  );
  assert.equal(resolvedRun.status, 0);
  assert.doesNotMatch(resolvedRun.stderr, /architecture\/distributed-nodes/);
  assert.match(resolvedRun.stderr, /deploy\/node-fleet/);
});

test('broad C1/C2 directory prefixes and test files do not trigger C4Diagram staleness spam', () => {
  const output = execFileSync(process.execPath, [path.join(docsDir, 'scripts/docs-staleness.mjs')], {
    cwd: repoRoot,
    input: [
      'services/host-agent/app/src/lease-worker.test.ts',
      'services/marketplace-registry/api/src/__tests__/registry-service.test.ts',
      'adapters/sqlite/src/random-internal.ts',
    ].join('\n') + '\n',
    encoding: 'utf8',
    env: { ...process.env, CHANGED_FILES: '' },
  });
  const { affected } = JSON.parse(output);
  const archIndex = affected.find((a) => a.slug === 'architecture/index');
  assert.equal(archIndex, undefined, 'Broad C1/C2 prefixes and test files must not flag architecture/index');
});
