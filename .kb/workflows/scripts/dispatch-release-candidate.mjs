#!/usr/bin/env node

// Dispatch the controlled CI candidate builder and wait for its immutable
// bundle. Release decisions stay in the workflow engine; GitHub Actions only
// executes the supplied intent and returns evidence.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { stageRcArtifacts } from './stage-rc-artifacts.mjs';
import { collectRcArtifactIdentities } from './collect-rc-artifact-identities.mjs';
import { fetchAllGitHubListPages, githubReader, verifyRcEvidence } from './verify-rc-evidence.mjs';

const args = process.argv.slice(2);
const value = name => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const required = name => {
  const result = value(name);
  if (!result) throw new Error(`${name} is required`);
  return result;
};

const candidateId = required('--candidate-id');
const commit = required('--commit');
const flow = required('--flow');
const version = required('--version');
const channel = required('--channel');
const workflow = value('--workflow') ?? 'release-build-candidate.yml';
const repository = value('--repository') ?? process.env.GITHUB_REPOSITORY;
const timeoutMs = Number(value('--timeout-ms') ?? 7_200_000);
if (!repository) throw new Error('--repository or GITHUB_REPOSITORY is required');

const run = (command, commandArgs, options = {}) => execFileSync(command, commandArgs, {
  encoding: 'utf8',
  maxBuffer: 16 * 1024 * 1024,
  timeout: 30_000,
  stdio: ['ignore', 'pipe', 'pipe'],
  ...options,
}).trim();
const isTransientPollError = error => {
  if (error?.killed === true) return true;
  if (['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN'].includes(error?.code)) return true;
  const text = `${error?.message ?? ''} ${error?.stderr?.toString?.() ?? ''}`;
  return /\b(?:429|5\d{2})\b|HTTP\s+5\d{2}|bad gateway|service unavailable|gateway timeout|timed?\s*out|connection reset|unexpected eof/i.test(text);
};
const MAX_CONSECUTIVE_POLL_ERRORS = 5;
const startedAt = Date.now();
const rcTag = value('--rc-tag');
if (rcTag && (flow !== 'platform' || channel !== 'stable' || rcTag !== `platform-v${version}-${candidateId.slice(`platform-${version}-`.length)}` || !/^platform-\d+\.\d+\.\d+-rc\.[1-9]\d*$/.test(candidateId))) throw new Error('Invalid RC dispatch identity');
const bundleDir = join('.kb', 'release', 'candidates', candidateId);
if (rcTag && existsSync(bundleDir)) throw new Error('RC candidate directory already exists: ' + bundleDir);
const resume = args.filter(arg => arg.startsWith('--resume-run-id'));
let runId;
if (resume.length) {
  runId = value('--resume-run-id');
  if (resume.length !== 1 || !rcTag || !/^[1-9]\d*$/.test(runId ?? '') ||
      repository !== 'kb-labs-team/kb-labs' || workflow !== 'release-build-candidate.yml') {
    throw new Error('Resume requires one exact GitHub run ID and the platform RC workflow');
  }
} else {
  const rcInputs = rcTag ? ['-f', `experimental_rc_tag=${rcTag}`, '-f', 'experimental_oci_sidecar=true'] : [];
  run('gh', ['workflow', 'run', workflow, '--repo', repository, '--ref', 'master', '-f', `candidate_id=${candidateId}`, '-f', `commit_sha=${commit}`, '-f', `flow=${flow}`, '-f', `version=${version}`, '-f', `channel=${channel}`, ...rcInputs]);
}
let pollErrors = 0;
while (!runId && Date.now() - startedAt < timeoutMs) {
  try {
    const runs = JSON.parse(run('gh', ['run', 'list', '--repo', repository, '--workflow', workflow, '--limit', '100', '--json', 'databaseId,displayTitle,status,createdAt,event']));
    pollErrors = 0;
    const matches = runs.filter(item => item.event === 'workflow_dispatch' && item.displayTitle === `release-candidate-${candidateId}` && Date.parse(item.createdAt) >= startedAt - 5_000);
    if (matches.length > 1) throw new Error('Ambiguous candidate workflow dispatch');
    const candidate = matches[0];
    if (candidate) runId = String(candidate.databaseId);
  } catch (error) {
    if (!isTransientPollError(error) || ++pollErrors >= MAX_CONSECUTIVE_POLL_ERRORS) throw error;
    console.error(`warning: transient error polling candidate dispatch (${pollErrors}/${MAX_CONSECUTIVE_POLL_ERRORS}): ${error.message}`);
  }
  if (!runId) execFileSync('sleep', ['5']);
}
if (!runId) throw new Error(`candidate workflow was not observed within ${timeoutMs}ms`);

if (rcTag) console.error(`RC ${candidateId} selected GitHub run ${runId}. To recover an interrupted download set sourceRun to "${runId}".`);
let result;
pollErrors = 0;
while (Date.now() - startedAt < timeoutMs) {
  try {
    result = JSON.parse(run('gh', ['run', 'view', runId, '--repo', repository, '--json', 'status,conclusion']));
    pollErrors = 0;
    if (result.status === 'completed') break;
  } catch (error) {
    if (!isTransientPollError(error) || ++pollErrors >= MAX_CONSECUTIVE_POLL_ERRORS) throw error;
    console.error(`warning: transient error polling candidate run ${runId} (${pollErrors}/${MAX_CONSECUTIVE_POLL_ERRORS}): ${error.message}`);
  }
  execFileSync('sleep', ['10']);
}
if (!result || result.status !== 'completed' || result.conclusion !== 'success') {
  throw new Error(`candidate workflow ${runId} did not succeed: ${JSON.stringify(result)}`);
}

if (rcTag) {
  const base = `repos/${repository}`;
  const listing = await fetchAllGitHubListPages(
    path => JSON.parse(run('gh', ['api', path])),
    `${base}/actions/runs/${runId}/artifacts`,
    'artifacts',
  );
  const identities = collectRcArtifactIdentities(listing, candidateId, runId);
  const records = listing.artifacts.filter(item => item.name === `rc-build-record-${candidateId}`);
  if (records.length !== 1 || !/^[1-9]\d*$/.test(String(records[0].id)) ||
      [identities.artifactId, identities.ociArtifactId, identities.marketplaceArtifactId, identities.smokeArtifactId].includes(String(records[0].id)) ||
      records[0].expired !== false || String(records[0].workflow_run?.id) !== runId || !/^sha256:[a-f0-9]{64}$/.test(records[0].digest ?? '')) throw new Error('Invalid RC build record');
  const zip = execFileSync('gh', ['api', `${base}/actions/artifacts/${records[0].id}/zip`], { maxBuffer: 16 * 1024 * 1024, timeout: 30_000 });
  const { createHash } = await import('node:crypto');
  if (`sha256:${createHash('sha256').update(zip).digest('hex')}` !== records[0].digest) throw new Error('Build record ZIP digest mismatch');
  const record = JSON.parse(execFileSync('python3', ['-c',
    'import sys,io,zipfile; z=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())); assert z.namelist()==["record.json"]; i=z.infolist()[0]; assert i.file_size<=65536; sys.stdout.buffer.write(z.read(i))'], { input: zip, encoding: 'utf8' }));
  const master = JSON.parse(run('gh', ['api', `${base}/branches/master`]));
  const request = { ...record, ...identities, repository, runId, tag: rcTag, commit, candidateId,
    masterSha: master.commit.sha, workflowBranch: 'master' };
  if (record.schema !== 1 || record.repository !== repository || record.runId !== runId || record.tag !== rcTag ||
      record.commit !== commit || record.candidateId !== candidateId || record.version !== version ||
      record.attempt !== 1 || !/^[a-f0-9]{64}$/.test(record.bundleDigest ?? '') ||
      Object.keys(identities).some(key => record[key] !== identities[key])) throw new Error('Build record identity mismatch');
  await verifyRcEvidence(request, githubReader(request));
  const { verifyRcOci } = await import('./verify-rc-oci.mjs');
  await stageRcArtifacts(bundleDir, request,
    (id, fd) => execFileSync('gh', ['api', `${base}/actions/artifacts/${id}/zip`], { stdio: ['ignore', fd, 'pipe'] }),
    (platform, oci, marketplace, smoke) => verifyRcOci(request, platform, oci, marketplace, githubReader(request), smoke));
} else {
  mkdirSync(bundleDir, { recursive: true });
  run('gh', ['run', 'download', runId, '--repo', repository, '--name', `release-candidate-${candidateId}`, '--dir', bundleDir], { timeout: 600_000 });
}
console.log(`::kb-output::${JSON.stringify({ candidateId, runId, bundleDir })}`);
