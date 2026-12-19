import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { collectRcArtifactIdentities } from './collect-rc-artifact-identities.mjs';
import { stageRcArtifacts } from './stage-rc-artifacts.mjs';
import { fetchAllGitHubListPages, githubReader } from './verify-rc-evidence.mjs';
import { verifyRcOci } from './verify-rc-oci.mjs';

const [runId, candidateId, directory, output] = process.argv.slice(2);
const repository = 'kb-labs-team/kb-labs';
if (!/^[1-9][0-9]*$/.test(runId ?? '') || !/^platform-\d+\.\d+\.\d+-rc\.[1-9]\d*$/.test(candidateId ?? '') ||
    !directory || !output || process.env.GITHUB_REPOSITORY !== repository ||
    process.env.GITHUB_REF !== 'refs/heads/master' || process.env.GITHUB_RUN_ATTEMPT !== '1' ||
    !/^[a-f0-9]{40}$/.test(process.env.GITHUB_SHA ?? '')) throw new Error('Trusted stage workflow and exact RC identity required');

const base = `repos/${repository}`;
const api = path => JSON.parse(execFileSync('gh', ['api', path], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] }));
const listing = await fetchAllGitHubListPages(api, `${base}/actions/runs/${runId}/artifacts`, 'artifacts');
const identities = collectRcArtifactIdentities(listing, candidateId, runId);
const records = listing.artifacts.filter(item => item.name === `rc-build-record-${candidateId}`);
const record = records[0];
if (records.length !== 1 || !/^[1-9][0-9]*$/.test(String(record.id)) || record.expired !== false ||
    String(record.workflow_run?.id) !== runId || !/^sha256:[a-f0-9]{64}$/.test(record.digest ?? '')) {
  throw new Error('Invalid RC build record');
}
const zip = execFileSync('gh', ['api', `${base}/actions/artifacts/${record.id}/zip`], { maxBuffer: 16 * 1024 * 1024, timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] });
if (`sha256:${createHash('sha256').update(zip).digest('hex')}` !== record.digest) throw new Error('Build record checksum mismatch');
const build = JSON.parse(execFileSync('python3', ['-c',
  'import sys,io,zipfile; z=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())); assert z.namelist()==["record.json"]; i=z.infolist()[0]; assert i.file_size<=65536; sys.stdout.buffer.write(z.read(i))'],
  { input: zip, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }));
const request = { ...build, ...identities, repository, runId, candidateId, masterSha: process.env.GITHUB_SHA, workflowBranch: 'master' };
if (build.schema !== 1 || build.repository !== repository || build.runId !== runId || build.candidateId !== candidateId ||
    build.workflowSha !== process.env.GITHUB_SHA || build.attempt !== 1 ||
    Object.keys(identities).some(key => build[key] !== identities[key])) throw new Error('Build record mismatch');

await stageRcArtifacts(directory, request,
  (artifactId, fd) => execFileSync('gh', ['api', `${base}/actions/artifacts/${artifactId}/zip`], { stdio: ['ignore', fd, 'pipe'] }),
  async (platform, oci, marketplace, smoke) => {
    const verified = await verifyRcOci(request, platform, oci, marketplace, githubReader(request), smoke);
    writeFileSync(output, JSON.stringify({ ...verified, version: build.version, sourceRecordArtifactId: String(record.id),
      sourceRecordArchiveDigest: record.digest.slice(7) }), { flag: 'wx', mode: 0o600 });
  });
