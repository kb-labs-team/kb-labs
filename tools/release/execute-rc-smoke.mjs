import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { prepareRcSmoke } from './prepare-rc-smoke.mjs';
import { dockerSmokeArgs } from './run-isolated-rc.mjs';

// Run only in the trusted build job. The job supplies the bundle digest and
// the local Docker image ID from its own build steps.
const [bundle, marketplace, lock, receiptPath, image] = process.argv.slice(2);
const intent = {candidateId:process.env.RC_CANDIDATE_ID, commit:process.env.RC_COMMIT,
  runId:process.env.RC_RUN_ID, attempt:Number(process.env.RC_RUN_ATTEMPT), bundleDigest:process.env.RC_BUNDLE_DIGEST};
if (!bundle || !marketplace || !lock || !receiptPath || intent.attempt !== 1 || !/^sha256:[a-f0-9]{64}$/.test(image ?? ''))
  throw new Error('Verified build inputs and local image ID required');
const temp=mkdtempSync(join(tmpdir(),'kb-rc-smoke-'));
try {
  const inputs=join(temp,'inputs');
  const contract=prepareRcSmoke({bundle,marketplace,output:inputs,intent});
  const indexDigest=process.env.RC_INDEX_DIGEST;
  const images=JSON.parse(process.env.RC_IMAGES ?? 'null');
  const sidecar=JSON.parse(readFileSync('.kb/release/oci-sidecar/oci-sidecar.json','utf8'));
  const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
  if (!/^[a-f0-9]{64}$/.test(indexDigest ?? '') || contract.indexSha256 !== indexDigest ||
      !images || JSON.stringify(images)!==JSON.stringify(sidecar.images) ||
      sidecar.source?.commit!==intent.commit || sidecar.candidateId!==intent.candidateId ||
      sidecar.bundleDigest!==intent.bundleDigest || String(sidecar.candidateRunId)!==intent.runId)
    throw new Error('Smoke inputs do not match the candidate image record');
  const capture={lockSha256:process.env.RC_LOCK_SHA256,manifestSha256:process.env.RC_MANIFEST_SHA256};
  const digestFile=path=>hash(readFileSync(path));
  const offline=process.env.RC_OFFLINE_DIRECTORY;
  if (!offline || !/^[a-f0-9]{64}$/.test(capture.lockSha256 ?? '') ||
      !/^[a-f0-9]{64}$/.test(capture.manifestSha256 ?? '') ||
      digestFile(lock)!==capture.lockSha256 || digestFile(join(offline,'manifest.json'))!==capture.manifestSha256)
    throw new Error('Captured dependencies do not match the trusted preparation step');
  const releaseIndexPublicKey = process.env.KB_CREATE_RELEASE_INDEX_PUBLIC_KEY;
  if (releaseIndexPublicKey && !contract.indexSignatureSha256) {
    throw new Error('Isolated RC smoke requires release-index.json.sig when KB_CREATE_RELEASE_INDEX_PUBLIC_KEY is configured');
  }
  renameSync(offline,join(inputs,'offline'));
  copyFileSync(lock,join(inputs,'pnpm-lock.yaml'));
  writeFileSync(join(inputs,'contract.json'),JSON.stringify({
    ...contract,
    ...capture,
    ...(releaseIndexPublicKey ? {releaseIndexPublicKey} : {}),
  }),{flag:'wx',mode:0o600});
  execFileSync('docker',dockerSmokeArgs({image,inputs}),{stdio:'inherit'});
  writeFileSync(receiptPath,JSON.stringify({schema:2,checks:['source-bundle-binding','isolated-install-update'],...intent,...contract,...capture,image,indexDigest,images,
    result:'passed'}),{flag:'wx',mode:0o600});
} finally {
  rmSync(temp,{recursive:true,force:true});
}
