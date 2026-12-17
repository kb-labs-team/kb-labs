import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCandidateBundle } from '../../../plugins/release/dist/shared/candidate-bundle.js';
import { verifiedIndexDigest, verifyRcPayloads } from './verify-rc-oci.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');

// case: S-377.3
test('RC rejects a modified sealed payload and a separately substituted Marketplace after ZIP checks', t => {
  const root = mkdtempSync(join(tmpdir(), 'rc-bundle-check-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const zip = dir => {
    const file = dir + '.zip';
    execFileSync('python3', ['-c', [
      'import sys, pathlib, zipfile',
      'd = pathlib.Path(sys.argv[1])',
      'with zipfile.ZipFile(sys.argv[2], "w") as z:',
      '    for p in d.rglob("*"):',
      '        if p.is_file(): z.write(p, p.relative_to(d))',
    ].join('\n'), dir, file]);
    return sha(readFileSync(file));
  };
  const bundle = join(root, 'bundle');
  const market = join(root, 'market');
  const npm = join(root, 'npm');
  mkdirSync(market);
  mkdirSync(npm);
  const index = join(root, 'index.json');
  writeFileSync(index, JSON.stringify({ platforms: [{ id: 'platform', version: '1.2.3' }] }));
  const tarball = 'fixture-1.2.3.tgz';
  writeFileSync(join(npm, tarball), 'original');
  writeFileSync(join(npm, 'manifest.json'), JSON.stringify([{ name: 'fixture', version: '1.2.3', tarball, sha256: sha('original') }]));
  writeFileSync(join(market, 'manifest.json'), '[]');
  writeFileSync(join(market, 'marketplace-release-manifest.json'), '{}');
  const receipt = { candidateId: 'platform-1.2.3-rc.1', tag: 'platform-v1.2.3-rc.1', runId: '123', commit: 'a'.repeat(40) };
  const { bundleDigest } = createCandidateBundle({
    candidateId: receipt.candidateId, commit: receipt.commit, flow: 'platform', version: '1.2.3',
    channel: 'stable', gate: { policy: 'release-cases', result: 'passed', runId: receipt.runId },
    workflowRunId: receipt.runId, artifactsDir: npm, releaseIndexPath: index,
    marketplaceArtifactsDir: market, outputDir: bundle,
  });
  const check = (digest = bundleDigest) => verifyRcPayloads(receipt, digest, bundle + '.zip', market + '.zip');
  receipt.archiveDigest = zip(bundle);
  receipt.marketplaceArchiveDigest = zip(market);
  assert.throws(() => verifyRcPayloads(receipt, bundleDigest, bundle + '.zip', market + '.zip', '0'.repeat(64)), /Release index digest mismatch/);
  assert.throws(() => check('0'.repeat(64)), /trusted candidate digest|differs from trusted RC evidence/);
  assert.throws(() => check(), /Marketplace manifest does not match/);
  writeFileSync(join(market, 'manifest.json'), '[{}]');
  zip(market);
  assert.throws(() => check(), /ZIP checksum mismatch/);
  receipt.marketplaceArchiveDigest = zip(market);
  assert.throws(() => check(), /differs from its manifest/);
  writeFileSync(join(bundle, 'npm', tarball), 'mutated');
  receipt.archiveDigest = zip(bundle);
  assert.throws(() => check(), /payload digest differs/);
});

// case: S-377.3
test('RC extraction rejects traversal, links and duplicate members even in an anchored ZIP', t => {
  const root = mkdtempSync(join(tmpdir(), 'rc-zip-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [i, name] of ['../outside', 'link', 'duplicate'].entries()) {
    const zip = join(root, i + '.zip');
    execFileSync('python3', ['-c', [
      'import sys, zipfile, stat, warnings',
      'warnings.filterwarnings("ignore", message="Duplicate name")',
      'name = sys.argv[2]',
      'with zipfile.ZipFile(sys.argv[1], "w") as z:',
      '    info = zipfile.ZipInfo(name)',
      '    if name == "link": info.external_attr = (stat.S_IFLNK | 0o777) << 16',
      '    z.writestr(info, "data")',
      '    if name == "duplicate": z.writestr(name, "more")',
    ].join('\n'), zip, name]);
    assert.throws(() => verifyRcPayloads({ archiveDigest: sha(readFileSync(zip)) }, 'a'.repeat(64), zip, zip),
      /Invalid candidate ZIP member|FileExistsError/);
  }
});

// case: S-377.3
test('receipt index SHA-256 is computed from the extracted release index bytes', t => {
  const root = mkdtempSync(join(tmpdir(), 'rc-index-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const index = join(root, 'release-index.json');
  const bytes = '{"version":"1.2.3"}\n';
  writeFileSync(index, bytes);
  assert.equal(verifiedIndexDigest(root, sha(bytes)), sha(bytes));
  writeFileSync(index, bytes.trim());
  assert.throws(() => verifiedIndexDigest(root, sha(bytes)), /Release index digest mismatch/);
});
