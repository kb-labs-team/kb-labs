import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { stageRcArtifacts } from './stage-rc-artifacts.mjs';

const intent = { artifactId: '11', marketplaceArtifactId: '22', ociArtifactId: '33', smokeArtifactId: '44' };
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'kb-rc-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, dir: join(root, 'platform-1.2.3-rc.1') };
}
const download = (id, fd) => writeSync(fd, 'archive-' + id);

// case: S-377.1
test('only the verified archives and intent become visible together', async t => {
  const { dir } = fixture(t);
  await stageRcArtifacts(dir, intent, download, async (platform, oci, market) => {
    assert.equal(existsSync(dir), false);
    assert.deepEqual([platform, oci, market].map(path => readFileSync(path, 'utf8')),
      ['archive-11', 'archive-33', 'archive-22']);
  });
  assert.deepEqual(readdirSync(dir).sort(), ['marketplace.zip', 'oci.zip', 'platform.zip', 'release-intent.json', 'smoke.zip']);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'release-intent.json'))), intent);
  await assert.rejects(stageRcArtifacts(dir, intent, assert.fail, assert.fail), /already exists/);
  assert.equal(readFileSync(join(dir, 'platform.zip'), 'utf8'), 'archive-11');
});

// case: S-377.3
test('failed downloads and identity mismatches leave no partial candidate and permit retry', async t => {
  const { root, dir } = fixture(t);
  await assert.rejects(stageRcArtifacts(dir, intent, (id, fd) => {
    download(id, fd);
    if (id === '33') throw new Error('interrupted');
  }, assert.fail), /interrupted/);
  assert.deepEqual(readdirSync(root), []);
  await assert.rejects(stageRcArtifacts(dir, intent, download, async () => {
    throw new Error('digest mismatch');
  }), /digest mismatch/);
  assert.deepEqual(readdirSync(root), []);
  await stageRcArtifacts(dir, intent, download, async () => {});
  assert.ok(existsSync(join(dir, 'release-intent.json')));
});
