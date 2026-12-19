#!/usr/bin/env node

// Dispatch delivery for a previously built candidate. The caller supplies the
// trusted identity and digest recorded outside the downloaded bundle.
import { execFileSync } from 'node:child_process';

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

const candidateRunId = required('--candidate-run-id');
const candidateId = required('--candidate-id');
if (/^platform-\d+\.\d+\.\d+-rc\.[1-9]\d*$/.test(candidateId)) {
  throw new Error('RC candidates require a verified isolated release receipt');
}
const flow = required('--flow');
const version = required('--version');
const target = required('--target');
const commit = required('--commit');
const expectedDigest = required('--expected-digest');
const workflow = value('--workflow') ?? 'release-deliver-candidate.yml';
const repository = value('--repository') ?? process.env.GITHUB_REPOSITORY;
const timeoutMs = Number(value('--timeout-ms') ?? 3_600_000);
if (!repository) throw new Error('--repository or GITHUB_REPOSITORY is required');

const run = (command, commandArgs) => execFileSync(command, commandArgs, {
  encoding: 'utf8',
  maxBuffer: 16 * 1024 * 1024,
  timeout: 30_000,
  stdio: ['ignore', 'pipe', 'pipe'],
}).trim();
const isTransientPollError = error => {
  if (error?.killed === true) return true;
  if (['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN'].includes(error?.code)) return true;
  const text = `${error?.message ?? ''} ${error?.stderr?.toString?.() ?? ''}`;
  return /\b(?:429|5\d{2})\b|HTTP\s+5\d{2}|bad gateway|service unavailable|gateway timeout|timed?\s*out|connection reset|unexpected eof/i.test(text);
};
const MAX_CONSECUTIVE_POLL_ERRORS = 5;
const expectedTitle = `release-delivery-${candidateId}-${target}`;
const startedAt = Date.now();
run('gh', ['workflow', 'run', workflow, '--repo', repository, '--ref', 'master', '-f', `candidate_run_id=${candidateRunId}`, '-f', `candidate_id=${candidateId}`, '-f', `flow=${flow}`, '-f', `version=${version}`, '-f', `channel=${target}`, '-f', `commit_sha=${commit}`, '-f', `expected_digest=${expectedDigest}`]);

let runId;
let pollErrors = 0;
while (!runId && Date.now() - startedAt < timeoutMs) {
  try {
    const runs = JSON.parse(run('gh', ['run', 'list', '--repo', repository, '--workflow', workflow, '--limit', '20', '--json', 'databaseId,displayTitle,headSha,status,createdAt,event']));
    pollErrors = 0;
    const matches = runs.filter(item => item.event === 'workflow_dispatch' && item.displayTitle === expectedTitle && Date.parse(item.createdAt) >= startedAt - 5_000);
    if (matches.length > 1) throw new Error(`Ambiguous delivery workflow dispatch for ${expectedTitle}`);
    const candidate = matches[0];
    if (candidate) runId = String(candidate.databaseId);
  } catch (error) {
    if (!isTransientPollError(error) || ++pollErrors >= MAX_CONSECUTIVE_POLL_ERRORS) throw error;
    console.error(`warning: transient error polling delivery dispatch (${pollErrors}/${MAX_CONSECUTIVE_POLL_ERRORS}): ${error.message}`);
  }
  if (!runId) execFileSync('sleep', ['5']);
}
if (!runId) throw new Error(`delivery workflow was not observed within ${timeoutMs}ms`);

let result;
pollErrors = 0;
while (Date.now() - startedAt < timeoutMs) {
  try {
    result = JSON.parse(run('gh', ['run', 'view', runId, '--repo', repository, '--json', 'status,conclusion']));
    pollErrors = 0;
    if (result.status === 'completed') break;
  } catch (error) {
    if (!isTransientPollError(error) || ++pollErrors >= MAX_CONSECUTIVE_POLL_ERRORS) throw error;
    console.error(`warning: transient error polling delivery run ${runId} (${pollErrors}/${MAX_CONSECUTIVE_POLL_ERRORS}): ${error.message}`);
  }
  execFileSync('sleep', ['10']);
}
if (!result || result.status !== 'completed' || result.conclusion !== 'success') {
  throw new Error(`delivery workflow ${runId} did not succeed: ${JSON.stringify(result)}`);
}
console.log(`::kb-output::${JSON.stringify({ candidateId, candidateRunId, deliveryRunId: runId, target, commit, expectedDigest })}`);
