import { execFileSync } from 'node:child_process';

/** @typedef {object} RcEvidenceRequest
 * @property {string} repository
 * @property {string} runId
 * @property {number} attempt
 * @property {string} tag
 * @property {string} commit
 * @property {string} candidateId
 * @property {string} workflowSha
 * @property {string} workflowBranch
 * @property {string} masterSha
 * @property {string} artifactId
 * @property {string} archiveDigest
 * @property {string} ociArtifactId
 * @property {string} ociArchiveDigest
 * @property {string} marketplaceArtifactId
 * @property {string} marketplaceArchiveDigest
 */

/** Read-only GitHub evidence check. The sealed bundle must also be verified
 * against its independent payload digest and source commit by the caller. */
/** @param {RcEvidenceRequest} request */
export async function verifyRcEvidence(request, get) {
  const { repository, runId, attempt, tag, commit, candidateId, artifactId, archiveDigest, workflowSha, workflowBranch, masterSha, ociArtifactId, ociArchiveDigest, marketplaceArtifactId, marketplaceArchiveDigest, smokeArtifactId, smokeArchiveDigest } = request;
  // Require the workflow revision to be the current protected master revision.
  // Advancing master invalidates this evidence and requires a fresh candidate run.
  if (workflowSha !== masterSha) throw new Error('Workflow revision must match current protected master; rerun the candidate');
  if (repository !== 'kb-labs-team/kb-labs' || !/^[a-f0-9]{40}$/.test(masterSha ?? '') ||
      !/^\d+$/.test(ociArtifactId ?? '') || !/^\d+$/.test(marketplaceArtifactId ?? '') ||
      !/^\d+$/.test(smokeArtifactId ?? '') || !/^[a-f0-9]{64}$/.test(smokeArchiveDigest ?? '') ||
      new Set([artifactId, ociArtifactId, marketplaceArtifactId, smokeArtifactId]).size !== 4 ||
      !/^[a-f0-9]{64}$/.test(ociArchiveDigest ?? '') || !/^[a-f0-9]{64}$/.test(marketplaceArchiveDigest ?? '') || !/^[a-f0-9]{40}$/.test(workflowSha ?? '') || workflowBranch !== 'master' || !/^\d+$/.test(runId) ||
      !/^\d+$/.test(artifactId) || attempt !== 1 ||
      !/^[a-f0-9]{40}$/.test(commit) || !/^[a-f0-9]{64}$/.test(archiveDigest)) {
    throw new Error('Invalid RC evidence request or unsupported run attempt');
  }
  const match = /^platform-v(\d+\.\d+\.\d+)-rc\.([1-9]\d*)$/.exec(tag);
  if (!match || candidateId !== `platform-${match[1]}-rc.${match[2]}`) throw new Error('RC tag and candidate ID mismatch');
  const ref = await get('ref');
  let object = ref?.object;
  for (let depth = 0; object?.type === 'tag' && depth < 5; depth++) {
    if (!/^[a-f0-9]{40}$/.test(object.sha ?? '')) throw new Error('Invalid annotated tag');
    object = (await get('tag', object.sha))?.object;
  }
  if (object?.type !== 'commit' || object.sha !== commit) throw new Error('RC tag commit mismatch');
  const master = await get('master');
  if (master?.protected !== true || master.commit?.sha !== masterSha) throw new Error('Protected master identity mismatch');
  const compare = await get('compare');
  if (!['ahead', 'identical'].includes(compare?.status) ||
      compare.base_commit?.sha !== commit || compare.merge_base_commit?.sha !== commit) {
    throw new Error('RC commit is not an ancestor of protected master');
  }
  const run = await get('run');
  if (String(run?.id) !== runId || run.run_attempt !== attempt || run.event !== 'workflow_dispatch' ||
      run.status !== 'completed' || run.conclusion !== 'success' ||
      run.head_sha !== workflowSha || run.head_branch !== workflowBranch ||
      run.path !== '.github/workflows/release-build-candidate.yml' || run.repository?.full_name !== repository) {
    throw new Error('Candidate workflow run mismatch');
  }
  const jobs = await get('jobs');
  if (!Array.isArray(jobs?.jobs) || jobs.total_count !== jobs.jobs.length) throw new Error('Incomplete gate job listing');
  // Require an aggregate gate job. Nested reusable jobs alone cannot prove
  // the entire gate passed. Until the workflow exposes it this fails closed.
  const gates = jobs.jobs.filter(job => job.name === 'RC aggregate release gate');
  if (gates.length !== 1 || gates[0].status !== 'completed' || gates[0].conclusion !== 'success') {
    throw new Error('Successful aggregate release gate not found');
  }
  const artifacts = await get('artifacts');
  if (!Array.isArray(artifacts?.artifacts) || artifacts.total_count !== artifacts.artifacts.length) throw new Error('Incomplete artifact listing');
  const matches = artifacts.artifacts.filter(a => a.name === `release-candidate-${candidateId}`);
  if (matches.length !== 1 || String(matches[0].id) !== artifactId || matches[0].expired !== false ||
      matches[0].digest !== `sha256:${archiveDigest}` || String(matches[0].workflow_run?.id) !== runId) {
    throw new Error('Candidate artifact identity mismatch');
  }
  const sidecars = artifacts.artifacts.filter(a => a.name === `oci-candidate-${candidateId}`);
  if (sidecars.length !== 1 || String(sidecars[0].id) !== ociArtifactId || sidecars[0].expired !== false ||
      sidecars[0].digest !== `sha256:${ociArchiveDigest}` || String(sidecars[0].workflow_run?.id) !== runId) {
    throw new Error('OCI sidecar artifact identity mismatch');
  }
  const marketplace = artifacts.artifacts.filter(a => a.name === `marketplace-candidate-${candidateId}`);
  if (marketplace.length !== 1 || String(marketplace[0].id) !== marketplaceArtifactId ||
      marketplace[0].expired !== false || marketplace[0].digest !== `sha256:${marketplaceArchiveDigest}` ||
      String(marketplace[0].workflow_run?.id) !== runId) {
    throw new Error('Marketplace artifact identity mismatch');
  }
  const smoke = artifacts.artifacts.filter(a => a.name === `rc-smoke-${candidateId}`);
  if (smoke.length !== 1 || String(smoke[0].id) !== smokeArtifactId || smoke[0].expired !== false ||
      smoke[0].digest !== `sha256:${smokeArchiveDigest}` || String(smoke[0].workflow_run?.id) !== runId) {
    throw new Error('Smoke artifact identity mismatch');
  }
  const records = artifacts.artifacts.filter(a => a.name === `rc-build-record-${candidateId}`);
  const record = records[0];
  if (records.length !== 1 || record.expired !== false || String(record.workflow_run?.id) !== runId ||
      !/^[1-9]\d*$/.test(String(record.id)) || !/^sha256:[a-f0-9]{64}$/.test(record.digest ?? '') ||
      [artifactId, ociArtifactId, marketplaceArtifactId, smokeArtifactId].includes(String(record.id))) throw new Error('Invalid build record identity');
  const bytes = await get('buildRecordZip', String(record.id));
  if (`sha256:${(await import('node:crypto')).createHash('sha256').update(bytes).digest('hex')}` !== record.digest) throw new Error('Build record digest mismatch');
  const recordJson = execFileSync('python3', ['-c', 'import sys,io,zipfile; z=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())); assert z.namelist()==["record.json"]; i=z.infolist()[0]; assert i.file_size<=65536; sys.stdout.buffer.write(z.read(i))'], { input: bytes, encoding: 'utf8' });
  const build = JSON.parse(recordJson);
  if (build.schema !== 1 || build.workflowSha !== workflowSha || build.version !== match[1] || build.repository !== repository || build.runId !== runId || build.attempt !== attempt ||
      build.tag !== tag || build.commit !== commit || build.candidateId !== candidateId ||
      build.artifactId !== artifactId || build.archiveDigest !== archiveDigest ||
      build.ociArtifactId !== ociArtifactId || build.ociArchiveDigest !== ociArchiveDigest ||
      build.marketplaceArtifactId !== marketplaceArtifactId || build.marketplaceArchiveDigest !== marketplaceArchiveDigest ||
      build.smokeArtifactId !== smokeArtifactId || build.smokeArchiveDigest !== smokeArchiveDigest ||
      !/^sha256:[a-f0-9]{64}$/.test(build.smokeImageId ?? '') ||
      !/^[a-f0-9]{64}$/.test(build.captureManifestSha256 ?? '') ||
      !/^[a-f0-9]{64}$/.test(build.captureLockSha256 ?? '')) throw new Error('Invalid authenticated capture record');
  return { buildBundleDigest: build.bundleDigest, buildIndexDigest: build.indexDigest, buildImages: build.images,
    smokeImageId: build.smokeImageId, captureManifestSha256: build.captureManifestSha256, captureLockSha256: build.captureLockSha256,
    tag, commit, candidateId, runId, attempt, artifactId, archiveDigest,
    ociArtifactId, ociArchiveDigest, marketplaceArtifactId, marketplaceArchiveDigest, smokeArtifactId, smokeArchiveDigest };

}

/** Fetch every page of a GitHub Actions list endpoint and fail closed on incomplete or inconsistent listings. */
export async function fetchAllGitHubListPages(fetchPage, basePath, listKey) {
  const items = [];
  let totalCount;
  for (let page = 1; ; page += 1) {
    const separator = basePath.includes('?') ? '&' : '?';
    const payload = await fetchPage(`${basePath}${separator}per_page=100&page=${page}`);
    if (!Array.isArray(payload?.[listKey]) || !Number.isInteger(payload.total_count) || payload.total_count < 0) {
      throw new Error(`Incomplete ${listKey} listing`);
    }
    if (totalCount === undefined) {
      totalCount = payload.total_count;
    } else if (payload.total_count !== totalCount) {
      throw new Error(`Incomplete ${listKey} listing`);
    }
    items.push(...payload[listKey]);
    if (items.length === totalCount) {
      return { total_count: totalCount, [listKey]: items };
    }
    if (items.length > totalCount || payload[listKey].length === 0) {
      throw new Error(`Incomplete ${listKey} listing`);
    }
  }
}

/** Adapter for authenticated, read-only GitHub API requests. */
export function githubReader(request) {
  const base = `repos/${request.repository}`;
  const fetchJson = path => JSON.parse(execFileSync('gh', ['api', path], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] }));
  return async (key, sha) => {
    if (key === 'buildRecordZip') {
      if (!/^[1-9]\d*$/.test(sha ?? '')) throw new Error('Invalid build record ID');
      return execFileSync('gh', ['api', `${base}/actions/artifacts/${sha}/zip`], { maxBuffer: 1024 * 1024, timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] });
    }
    if (key === 'jobs') {
      return fetchAllGitHubListPages(fetchJson, `${base}/actions/runs/${request.runId}/attempts/${request.attempt}/jobs`, 'jobs');
    }
    if (key === 'artifacts') {
      return fetchAllGitHubListPages(fetchJson, `${base}/actions/runs/${request.runId}/artifacts`, 'artifacts');
    }
    const paths = {
      master: `${base}/branches/master`,
      compare: `${base}/compare/${request.commit}...${request.masterSha}`,
      ref: `${base}/git/ref/tags/${encodeURIComponent(request.tag)}`,
      tag: `${base}/git/tags/${sha}`,
      run: `${base}/actions/runs/${request.runId}`,
    };
    if (!Object.hasOwn(paths, key)) throw new Error('Unknown GitHub evidence request');
    return fetchJson(paths[key]);
  };
}

/** Bind metadata to provenance returned by verifyCandidateBundle.
 * Call only after verifying the sealed payload against a trusted digest.
 */
export function verifyRcPayload(evidence, provenance) {
  const match = /^platform-v(\d+\.\d+\.\d+)-rc\.([1-9]\d*)$/.exec(evidence?.tag ?? '');
  if (!match || evidence.candidateId !== `platform-${match[1]}-rc.${match[2]}` ||
      provenance?.schema !== 'kb.release-provenance/3' ||
      provenance.flow !== 'platform' || provenance.channel !== 'stable' ||
      provenance.version !== match[1] || provenance.candidateId !== evidence.candidateId ||
      provenance.commit !== evidence.commit || provenance.workflowRunId !== evidence.runId ||
      provenance.gate?.runId !== evidence.runId || provenance.gate?.policy !== 'release-cases' ||
      provenance.gate?.result !== 'passed') {
    throw new Error('Sealed RC payload does not match hosted evidence');
  }
  return true;
}
