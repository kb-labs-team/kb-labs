import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function verifyCandidatePhase(receipt, intent) {
  const required = ['source-bundle-binding', 'isolated-install-update'];
  if (receipt?.schema !== 2 || receipt.result !== 'passed' || receipt.attempt !== 1 ||
      !/^platform-\d+\.\d+\.\d+-rc\.[1-9]\d*$/.test(intent?.candidateId ?? '') ||
      !/^[a-f0-9]{40}$/.test(intent.commit ?? '') || !/^\d+$/.test(intent.runId ?? '') ||
      !/^[a-f0-9]{64}$/.test(intent.bundleDigest ?? '') || !/^[a-f0-9]{64}$/.test(intent.indexDigest ?? '') ||
      ['candidateId', 'commit', 'runId', 'bundleDigest', 'indexDigest'].some(key => receipt[key] !== intent[key]) ||
      !Array.isArray(receipt.checks) || receipt.checks.length !== required.length ||
      required.some(check => !receipt.checks.includes(check))) {
    throw new Error('Missing or mismatched S-377 candidate phase evidence');
  }
  return true;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const receipt = JSON.parse(readFileSync(process.argv[2], 'utf8'));
  verifyCandidatePhase(receipt, { candidateId: process.env.CANDIDATE, commit: process.env.SOURCE,
    runId: process.env.GITHUB_RUN_ID, bundleDigest: process.env.BUNDLE, indexDigest: process.env.INDEX });
}
