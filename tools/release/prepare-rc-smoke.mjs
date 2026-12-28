import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { verifyCandidateBundle } from '../../plugins/release/dist/shared/candidate-bundle.js';
import { verifyMarketplaceBundleBinding } from '../../tools/kb-create/scripts/deliver-marketplace-candidate.mjs';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

export function prepareRcSmoke({bundle, marketplace, output, intent}) {
  if (!/^[a-f0-9]{64}$/.test(intent.bundleDigest ?? '') ||
      !/^platform-\d+\.\d+\.\d+-rc\.[1-9]\d*$/.test(intent.candidateId ?? '') ||
      !/^[a-f0-9]{40}$/.test(intent.commit ?? '') || !/^\d+$/.test(intent.runId ?? ''))
    throw new Error('Verified build identity required');
  const version = /^platform-(\d+\.\d+\.\d+)-rc\./.exec(intent.candidateId)[1];
  const verified = verifyCandidateBundle(bundle, {expectedDigest:intent.bundleDigest, candidateId:intent.candidateId,
    commit:intent.commit, flow:'platform', version}, {targetKind:'test', promotionChannel:'stable',
    rcEvidence:{workflowRunId:intent.runId,gateRunId:intent.runId}});
  verifyMarketplaceBundleBinding(bundle, marketplace);
  mkdirSync(output, {mode:0o700});
  mkdirSync(join(output,'packages'));
  mkdirSync(join(output,'candidate'));
  mkdirSync(join(output,'candidate','binaries'));
  const copyChecked = (source, dest, expected) => {
    const bytes=readFileSync(source);
    if (!/^[a-f0-9]{64}$/.test(expected ?? '') || hash(bytes)!==expected) throw new Error('Artifact checksum mismatch');
    writeFileSync(dest,bytes,{flag:'wx',mode:0o600});
  };
  for (const row of verified.artifacts) {
    if (basename(row.tarball)!==row.tarball) throw new Error('Invalid package path');
    copyChecked(join(verified.artifactsDir,row.tarball),join(output,'packages',row.sha256+'.tgz'),row.sha256);
  }
  const marketRows=JSON.parse(readFileSync(join(marketplace,'manifest.json'),'utf8'));
  for (const row of marketRows) {
    if (basename(row.tarball)!==row.tarball) throw new Error('Invalid Marketplace path');
    copyChecked(join(marketplace,row.tarball),join(output,'packages',row.sha256+'.tgz'),row.sha256);
  }
  const index=readFileSync(join(bundle,'release-index.json'));
  const signaturePath=join(bundle,'release-index.json.sig');
  let indexSignatureSha256;
  if (existsSync(signaturePath)) {
    const signature=readFileSync(signaturePath);
    if (signature.length===0) throw new Error('Release index signature is empty');
    writeFileSync(join(output,'release-index.json.sig'),signature,{flag:'wx'});
    writeFileSync(join(output,'candidate','release-index.json.sig'),signature,{flag:'wx'});
    indexSignatureSha256=hash(signature);
  } else if (process.env.KB_CREATE_RELEASE_INDEX_PUBLIC_KEY) {
    throw new Error('Candidate bundle is missing release-index.json.sig required by KB_CREATE_RELEASE_INDEX_PUBLIC_KEY');
  }
  const binaries=JSON.parse(readFileSync(join(bundle,'binary-manifest.json'),'utf8')).binaries;
  const launchers=binaries.filter(row=>row.id==='kb-create' && row.os==='linux' && row.arch==='amd64');
  if (launchers.length!==1) throw new Error('Linux amd64 launcher missing');
  const binaryFiles = (directory, row) => readdirSync(directory, {withFileTypes:true}).flatMap(entry => {
    const path=join(directory,entry.name);
    if (entry.isDirectory()) return binaryFiles(path,row);
    if (!entry.isFile() || ![row.filename,row.id].includes(entry.name)) return [];
    return hash(readFileSync(path))===row.sha256 ? [path] : [];
  });
  const sources = new Map();
  for (const row of binaries) {
    if (basename(row.filename)!==row.filename) throw new Error('Invalid binary path');
    const matches=binaryFiles(join(bundle,'binaries'),row);
    if (!matches.length) throw new Error('Sealed binary missing: '+row.filename);
    sources.set(row.filename,matches[0]);
    copyChecked(matches[0],join(output,'candidate','binaries',row.filename),row.sha256);
  }
  const launcher=launchers[0];
  copyChecked(sources.get(launcher.filename),join(output,'kb-create'),launcher.sha256);
  chmodSync(join(output,'kb-create'),0o700);
  writeFileSync(join(output,'release-index.json'),index,{flag:'wx'});
  writeFileSync(join(output,'candidate','release-index.json'),index,{flag:'wx'});
  return {
    binarySha256:launcher.sha256,
    indexSha256:hash(index),
    ...(indexSignatureSha256 ? {indexSignatureSha256} : {}),
    packageTag:'candidate-platform-'+version+'-rc.'+intent.candidateId.split('.').at(-1)+'-stable-'+intent.commit.slice(0,12),
  };
}
