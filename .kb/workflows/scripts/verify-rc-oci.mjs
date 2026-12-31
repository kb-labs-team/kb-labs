import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyCandidateBundle } from '../../../plugins/release/dist/shared/candidate-bundle.js';
import { verifyMarketplaceBundleBinding } from '../../../tools/kb-create/scripts/deliver-marketplace-candidate.mjs';
import { readMarketplaceReleaseManifest } from '../../../tools/kb-create/scripts/marketplace-release-manifest.mjs';
import { readPlatformReleaseConfig } from '../../../tools/kb-create/scripts/platform-release-config.mjs';
import { validateMarketplaceArtifact } from '../../../tools/release/verify_release_candidate_artifacts.mjs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { verifyCandidatePhase } from './verify-rc-phase.mjs';
import { githubReader, verifyRcEvidence, verifyRcPayload } from './verify-rc-evidence.mjs';

const tool = name => fileURLToPath(new URL(`../../../tools/release/${name}`, import.meta.url));

export function verifiedIndexDigest(bundle, expected) {
  const actual = createHash('sha256').update(readFileSync(join(bundle, 'release-index.json'))).digest('hex');
  if (expected !== undefined && actual !== expected) throw new Error('Release index digest mismatch');
  return actual;
}

// The caller supplies the independently approved payload digest in addition to
// the authenticated GitHub archive digests. Never execute downloaded files.
export function verifyRcPayloads(receipt, bundleDigest, candidateZip, marketplaceZip, indexDigest) {
  if (!/^[a-f0-9]{64}$/.test(bundleDigest ?? '')) throw new Error('Missing trusted candidate digest');
  const root = mkdtempSync(join(tmpdir(), 'kb-rc-artifacts-'));
  try {
    const bundle = join(root, 'platform');
    const market = join(root, 'marketplace');
    const extract = (zip, digest, target) => execFileSync('python3',
      [tool('extract-anchored-rc-zip.py'), zip, digest, target], { stdio: 'pipe' });
    extract(candidateZip, receipt.archiveDigest, bundle);
    const actualIndexDigest = verifiedIndexDigest(bundle, indexDigest);
    const { commit, candidateId, runId } = receipt;
    const version = /^platform-v(\d+\.\d+\.\d+)-rc\.[1-9]\d*$/.exec(receipt.tag)?.[1];
    if (!version) throw new Error('Invalid RC tag');
    const { provenance, artifacts } = verifyCandidateBundle(bundle, {
      expectedDigest: bundleDigest, candidateId, commit, flow: 'platform', version,
    }, { targetKind: 'test', promotionChannel: 'stable', rcEvidence: { workflowRunId: runId, gateRunId: runId } });
    verifyRcPayload(receipt, provenance);
    extract(marketplaceZip, receipt.marketplaceArchiveDigest, market);
    verifyMarketplaceBundleBinding(bundle, market);
    const rows = JSON.parse(readFileSync(join(market, 'manifest.json'), 'utf8'));
    const allowed = new Set(['manifest.json', 'marketplace-release-manifest.json', ...rows.map(row => row.tarball)]);
    if (allowed.size !== rows.length + 2 || readdirSync(market).some(file => !allowed.has(file))) {
      throw new Error('Unexpected Marketplace artifact file set');
    }
    const config = readPlatformReleaseConfig(tool('../kb-create/config/platform-release.jsonc'));
    validateMarketplaceArtifact(market, bundle, { candidateId, commitSha: commit, runId, version },
      config, new Set(artifacts.map(row => row.name)), provenance, { readMarketplaceReleaseManifest });
    return { provenance, indexDigest: actualIndexDigest };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export function verifySmokeReceipt(smoke, receipt, provenance, indexDigest, images) {
  verifyCandidatePhase(smoke, { candidateId: receipt.candidateId, commit: receipt.commit, runId: receipt.runId, bundleDigest: provenance.bundleDigest, indexDigest });
  if (smoke.schema !== 2 || smoke.attempt !== receipt.attempt || smoke.result !== 'passed' || smoke.candidateId !== receipt.candidateId ||
      smoke.commit !== receipt.commit || smoke.runId !== receipt.runId ||
      smoke.bundleDigest !== provenance.bundleDigest || smoke.indexDigest !== indexDigest ||
      !isDeepStrictEqual(smoke.images, images) || !/^sha256:[a-f0-9]{64}$/.test(smoke.image ?? '') ||
      !/^[a-f0-9]{64}$/.test(smoke.manifestSha256 ?? '') || !/^[a-f0-9]{64}$/.test(smoke.lockSha256 ?? '') ||
      smoke.image !== receipt.smokeImageId || smoke.manifestSha256 !== receipt.captureManifestSha256 || smoke.lockSha256 !== receipt.captureLockSha256 ||
      smoke.indexSha256 !== indexDigest) throw new Error('Smoke receipt identity mismatch');
  return true;
}

// get is injectable for offline tests. The CLI always uses the authenticated GitHub API.
export async function verifyRcOci(request, candidateZip, ociZip, marketplaceZip, get, smokeZip) {
  const receipt = await verifyRcEvidence(request, get);
  if (!/^[a-f0-9]{64}$/.test(request.indexDigest ?? '') || !request.images) throw new Error('Missing build record digests');
  const { provenance, indexDigest } = verifyRcPayloads(receipt, request.bundleDigest, candidateZip, marketplaceZip, request.indexDigest);
  if (receipt.buildBundleDigest !== provenance.bundleDigest || receipt.buildIndexDigest !== indexDigest ||
      !isDeepStrictEqual(receipt.buildImages, request.images)) throw new Error('Authenticated build record mismatch');
  const evidence = { repository: request.repository, commit: receipt.commit, candidateId: receipt.candidateId,
    version: provenance.version, candidateRunId: receipt.runId, runAttempt: String(receipt.attempt),
    bundleDigest: provenance.bundleDigest, zipSha256: receipt.ociArchiveDigest, images: request.images };
  // Pass evidence through stdin so no caller-provided evidence file can replace the receipt.
  const result = execFileSync('python3', [tool('verify-github-oci-artifact.py'), ociZip, '-'],
    { input: JSON.stringify(evidence), encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
  const { images, archives } = JSON.parse(result);
  if (!images || !archives) throw new Error('Missing verified OCI inventory');
  if (!smokeZip) throw new Error('Missing authenticated smoke ZIP');
  const smokeBytes = readFileSync(smokeZip);
  if (createHash('sha256').update(smokeBytes).digest('hex') !== receipt.smokeArchiveDigest) throw new Error('Smoke ZIP digest mismatch');
  const smoke = JSON.parse(execFileSync('python3', ['-c',
    'import sys,io,zipfile; z=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())); assert z.namelist()==["rc-smoke-receipt.json"]; i=z.infolist()[0]; assert i.file_size<=65536; sys.stdout.buffer.write(z.read(i))'],
    { input: smokeBytes, encoding: 'utf8', maxBuffer: 131072, stdio: ['pipe', 'pipe', 'pipe'] }));
  verifySmokeReceipt(smoke, receipt, provenance, indexDigest, images);
  return { ...receipt, bundleDigest: provenance.bundleDigest, indexDigest, images, archives };

}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [requestPath, candidateZip, ociZip, marketplaceZip, smokeZip] = process.argv.slice(2);
  if (!requestPath || !candidateZip || !ociZip || !marketplaceZip || !smokeZip) throw new Error('Usage: verify-rc-oci.mjs <release-intent.json> <candidate.zip> <oci.zip> <marketplace.zip> <smoke.zip>');
  const request = JSON.parse(readFileSync(requestPath, 'utf8'));
  const receipt = await verifyRcOci(request, candidateZip, ociZip, marketplaceZip, githubReader(request), smokeZip);
  console.log(JSON.stringify(receipt));
}
