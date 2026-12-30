import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { stageCanary, retainCanaries } from './canary-delivery.mjs';
import { platformFlowPolicies } from '../plugins/release/src/core/platform-flow-policy.mjs';
const hash = b => createHash('sha256').update(b).digest('hex');
test('canary registry is a declared test delivery target', () => {
  assert.deepEqual(platformFlowPolicies.platform.deliveryTargets.canary, {registry:'https://npm.kblabs.ru', kind:'test'});
});
test('stages exact manifest bytes, index, checksums, and pointer', () => {
  const root=mkdtempSync(join(tmpdir(),'canary-stage-'));
  const bundle=join(root,'bundle'), output=join(root,'output');
  mkdirSync(join(bundle,'binaries','nested'),{recursive:true});
  const bytes=Buffer.from('binary payload'), index=Buffer.from('{"sealed":true}\n');
  writeFileSync(join(bundle,'binaries','nested','binary'), bytes);
  writeFileSync(join(bundle,'binaries','checksums.txt'), `${hash(bytes)}  kb-create-linux-amd64\n`);
  writeFileSync(join(bundle,'binary-manifest.json'), JSON.stringify({binaries:[{filename:'kb-create-linux-amd64',sha256:hash(bytes)}]}));
  writeFileSync(join(bundle,'release-index.json'), index);
  const tag='v2.121.0-canary.abcdef123-binaries';
  stageCanary(bundle, output, tag, 'candidate-1', []);
  assert.deepEqual(readFileSync(join(output,tag,'kb-create-linux-amd64')),bytes);
  assert.deepEqual(readFileSync(join(output,tag,'release-index.json')),index);
  assert.equal(readFileSync(join(output,tag,'checksums.txt'),'utf8'), `${hash(bytes)}  kb-create-linux-amd64\n${hash(index)}  release-index.json\n`);
  assert.deepEqual(JSON.parse(readFileSync(join(output,'binaries-canary','channel.json'))), {schema:2,channel:'canary',tag,candidateId:'candidate-1',indexDigest:hash(index),history:[tag]});
});
test('retention selects three latest delivered versions with retry deduplication', () => {
  assert.deepEqual(retainCanaries(['v3','v2','v1'],'v4'),{keep:['v4','v3','v2'],remove:['v1']});
  assert.deepEqual(retainCanaries(['v3','v2','v1'],'v3'),{keep:['v3','v2','v1'],remove:[]});
});

test('candidate workflow makes delivery opt-in after immutable upload', async () => {
  const yaml = (await import('js-yaml')).default;
  const workflow = yaml.load(readFileSync(new URL('../.github/workflows/release-build-candidate.yml', import.meta.url), 'utf8'));
  assert.equal(workflow.on.workflow_dispatch.inputs.deliver_canary.default, false);
  assert.ok(workflow.jobs.build.steps.some(step => step.id === 'upload-candidate'));
  const deliverJob = workflow.jobs['deliver-canary'];
  assert.ok(deliverJob, 'deliver-canary job must exist');
  assert.ok(deliverJob.needs.includes('build'));
  assert.ok(deliverJob.needs.includes('live-journey-gate'));
  assert.match(deliverJob.if, /inputs\.deliver_canary/);
  assert.match(deliverJob.if, /needs\.build\.result == 'success'/);
  assert.match(deliverJob.if, /needs\.live-journey-gate\.result == 'success'/);
  const delivery = deliverJob.steps.find(step => step.name === 'Deliver canary');
  assert.ok(delivery, 'Deliver canary step must exist inside deliver-canary job');
  assert.equal(delivery.env.MARKETPLACE_ARTIFACTS_DIR, '.kb/release/marketplace-artifacts');
  assert.equal(delivery.env.NPM_TOKEN, '${{ secrets.CANARY_NPM_TOKEN }}');
  assert.equal(delivery.env.CANARY_RELEASES_SSH_KEY, '${{ secrets.CANARY_RELEASES_SSH_KEY }}');
  assert.equal(delivery.env.CANARY_RELEASES_KNOWN_HOSTS, '${{ secrets.CANARY_RELEASES_KNOWN_HOSTS }}');
  assert.equal(delivery.run, 'bash scripts/deliver-canary-ci.sh');
});

// case: S-407.6
test('deliver-canary-ci.sh passes --allow-canary-registry and release-deliver-canary.yml delivers existing immutable candidates', async () => {
  const script = readFileSync(new URL('./deliver-canary-ci.sh', import.meta.url), 'utf8');
  assert.match(script, /deliver-marketplace-candidate\.mjs[\s\S]*--allow-canary-registry/);

  const yaml = (await import('js-yaml')).default;
  const workflow = yaml.load(readFileSync(new URL('../.github/workflows/release-deliver-canary.yml', import.meta.url), 'utf8'));
  assert.equal(workflow.name, 'Release — deliver immutable canary');
  for (const input of ['candidate_run_id', 'candidate_id', 'expected_digest', 'commit_sha', 'flow', 'version', 'channel']) {
    assert.ok(workflow.on.workflow_dispatch.inputs[input], `missing input ${input}`);
  }
  const job = workflow.jobs['deliver-canary'];
  assert.ok(job, 'deliver-canary job must exist');
  const checkoutIdx = job.steps.findIndex(step => String(step.uses ?? '').startsWith('actions/checkout@'));
  assert.ok(checkoutIdx >= 0, 'checkout step must exist');
  assert.equal(job.steps[checkoutIdx].with.ref, '${{ github.sha }}', 'delivery code must come from trusted workflow ref');
  const verifyRunIdx = job.steps.findIndex(step => step.name === 'Verify producing candidate build run (fail closed)');
  const downloadIdx = job.steps.findIndex(step => String(step.uses ?? '').startsWith('actions/download-artifact@'));
  assert.ok(verifyRunIdx >= 0 && verifyRunIdx < downloadIdx, 'producing run verification must run before artifact download');
  assert.match(job.steps[verifyRunIdx].run, /head_branch !== 'master'/);
  assert.match(job.steps[verifyRunIdx].run, /\/compare\/\$\{producing_head\}\.\.\.\$\{GITHUB_SHA\}/);
  assert.match(job.steps[verifyRunIdx].run, /\/compare\/\$\{COMMIT_SHA\}\.\.\.\$\{GITHUB_SHA\}/);
  assert.doesNotMatch(job.steps[verifyRunIdx].run, /--slurp[^\n]*\n?[^\n]*--jq/, 'gh api --slurp cannot be combined with --jq');
  assert.match(job.steps[verifyRunIdx].run, /--paginate --slurp[\s\S]*\|\s*jq\b/);
  const verifyProvIdx = job.steps.findIndex(step => step.name === 'Verify bundle digest and run provenance (fail closed)');
  assert.ok(verifyProvIdx > downloadIdx, 'provenance check must run after artifact download');
  assert.match(job.steps[verifyProvIdx].run, /prov\.channel !== 'canary'/);
  const delivery = job.steps.find(step => step.name === 'Deliver canary');
  assert.ok(delivery, 'Deliver canary step must exist');
  assert.equal(delivery.env.KB_PLATFORM_ADAPTERS, 'builtin');
  assert.equal(delivery.env.NPM_TOKEN, '${{ secrets.CANARY_NPM_TOKEN }}');
  assert.equal(delivery.env.CANARY_RELEASES_SSH_KEY, '${{ secrets.CANARY_RELEASES_SSH_KEY }}');
  assert.equal(delivery.env.CANARY_RELEASES_KNOWN_HOSTS, '${{ secrets.CANARY_RELEASES_KNOWN_HOSTS }}');
  assert.equal(delivery.env.CANARY_STAGED_EXPORT_DIR, '.kb/release/github-staged');
  assert.equal(delivery.env.RUN_ID, '${{ inputs.candidate_run_id }}');
  assert.equal(delivery.run, 'bash scripts/deliver-canary-ci.sh');

  assert.equal(workflow.permissions.contents, 'write');
  const deliverIdx = job.steps.findIndex(step => step.name === 'Deliver canary');
  const publishIdx = job.steps.findIndex(step => step.name === 'Publish canary binaries to GitHub Releases');
  assert.ok(publishIdx > deliverIdx, 'GitHub Releases prerelease publish must run after Deliver canary');
  const publishStep = job.steps[publishIdx];
  assert.match(publishStep.run, /--prerelease/);
  assert.match(publishStep.run, /immutable canary binary asset differs/);
  assert.match(publishStep.run, /gh release upload binaries-canary "\$channel_file" --clobber/);
  assert.doesNotMatch(publishStep.run, /gh release upload "\$binary_tag"[^\n]*--clobber/);
});

// case: S-375.10
test('real delivery script preserves active tags and binary pointer when Marketplace delivery fails', async () => {
  const {spawnSync} = await import('node:child_process');
  const {copyFileSync, chmodSync, existsSync} = await import('node:fs');
  const root=mkdtempSync(join(tmpdir(),'canary-e2e-'));
  const remote=join(root,'remote'), bin=join(root,'bin'), bundle=join(root,'.kb/release/bundle');
  mkdirSync(join(bundle,'binaries'),{recursive:true}); mkdirSync(remote); mkdirSync(bin); mkdirSync(join(root,'scripts'));
  copyFileSync(fileURLToPath(new URL('./canary-delivery.mjs',import.meta.url)),join(root,'scripts/canary-delivery.mjs'));
  const bytes=Buffer.from('executable'), digest=hash(bytes);
  writeFileSync(join(bundle,'binaries','file'),bytes);
  writeFileSync(join(bundle,'binaries','checksums.txt'),`${digest}  kb-create-linux-amd64\n`);
  writeFileSync(join(bundle,'binary-manifest.json'),JSON.stringify({binaries:[{filename:'kb-create-linux-amd64',sha256:digest}]}));
  writeFileSync(join(bundle,'release-index.json'),'{}');
  writeFileSync(join(bundle,'provenance.json'),JSON.stringify({bundleDigest:'digest'}));
  const old=['v2.0.3-canary.abc-binaries','v2.0.2-canary.abc-binaries','v2.0.1-canary.abc-binaries'];
  for (const tag of old) {mkdirSync(join(remote,tag));writeFileSync(join(remote,tag,'file'),'old');}
  mkdirSync(join(remote,'binaries-canary'));
  writeFileSync(join(remote,'binaries-canary/channel.json'),JSON.stringify({history:old}));
  mkdirSync(join(remote,'unrelated'));writeFileSync(join(remote,'unrelated/file'),'keep');
  const policyDir = join(root, 'plugins/release/src/core');
  mkdirSync(policyDir, { recursive: true });
  copyFileSync(fileURLToPath(new URL('../plugins/release/src/core/platform-flow-policy.mjs', import.meta.url)), join(policyDir, 'platform-flow-policy.mjs'));
  const activeTags = join(root, 'active-tags.json');
  const nextTags = join(root, 'next-tags.json');
  const previousTags = { '@kb-labs/core': '2.0.3', '@kb-labs/adapters-fs': '2.0.3', '@kb-labs/mind': '2.0.3' };
  const candidateTags = { '@kb-labs/core': '2.0.4', '@kb-labs/adapters-fs': '2.0.4', '@kb-labs/mind': '2.0.4' };
  writeFileSync(activeTags, JSON.stringify(previousTags));
  writeFileSync(nextTags, JSON.stringify(candidateTags));
  writeFileSync(join(bin,'timeout'), `#!/bin/sh
printf '%s\n' "$*" >> "$RSYNC_LOG"
case "$*" in
  *'release artifact publish'*)
    case " $* " in
      *' --tag candidate-'*) ;;
      *) cp "$NEXT_TAGS" "$ACTIVE_TAGS" ;;
    esac ;;
  *deliver-marketplace-candidate.mjs*)
    if [ "\${FAIL_MARKETPLACE:-}" = 1 ]; then exit 7; fi ;;
  *promote-canary-candidate.mjs*) cp "$NEXT_TAGS" "$ACTIVE_TAGS" ;;
esac
`);
  writeFileSync(join(bin,'rsync'),`#!/bin/bash\nprintf '%s\\n' "$*" >> "$RSYNC_LOG"\nargs=()\nfor arg in "$@"; do\n  case "$arg" in --chmod=D755,F644) continue;; kb-releases@releases.kblabs.ru:./*) arg="${remote}/\${arg#kb-releases@releases.kblabs.ru:./}";; esac\n  args+=("$arg")\ndone\nexec /usr/bin/rsync "\${args[@]}"\n`);
  for (const name of ['timeout','rsync']) chmodSync(join(bin,name),0o755);
  const env={...process.env,PATH:`${bin}:${process.env.PATH}`,HOME:root,RUNNER_TEMP:root,NPM_TOKEN:'secret-token',NODE_AUTH_TOKEN:'secret-token',CANARY_RELEASES_SSH_KEY:'secret-key',CANARY_RELEASES_KNOWN_HOSTS:'secret-host',CANDIDATE_ID:'candidate',RUN_ID:'17',COMMIT_SHA:'0123',FLOW:'platform',CHANNEL:'canary',VERSION:'2.0.4-canary.abc',RSYNC_LOG:join(root,'rsync.log'),ACTIVE_TAGS:activeTags,NEXT_TAGS:nextTags};
  const previousPointer = readFileSync(join(remote,'binaries-canary/channel.json'), 'utf8');
  const marketplaceFailed = spawnSync('bash',[fileURLToPath(new URL('./deliver-canary-ci.sh',import.meta.url))],{cwd:root,env:{...env,FAIL_MARKETPLACE:'1'},encoding:'utf8'});
  assert.equal(marketplaceFailed.status,7,marketplaceFailed.stderr);
  assert.match(marketplaceFailed.stderr,/Canary Marketplace publish failed/);
  assert.deepEqual(JSON.parse(readFileSync(activeTags,'utf8')),previousTags);
  assert.equal(readFileSync(join(remote,'binaries-canary/channel.json'), 'utf8'),previousPointer);
  assert.doesNotMatch(readFileSync(env.RSYNC_LOG,'utf8'),/promote-canary-candidate\.mjs|\/staged\//);
  writeFileSync(env.RSYNC_LOG,'');

  const result=spawnSync('bash',[fileURLToPath(new URL('./deliver-canary-ci.sh',import.meta.url))],{cwd:root,env,encoding:'utf8'});
  assert.equal(result.status,0,result.stderr);
  const operations=readFileSync(join(root,'rsync.log'),'utf8').trim().split('\n');
  const upload=operations.findIndex(line => line.includes('/staged/v2.0.4-canary.abc-binaries '));
  const pointer=operations.findIndex(line => line.includes('/staged/binaries-canary '));
  const marketplacePublish = operations.findIndex(line => line.includes('deliver-marketplace-candidate.mjs'));
  const platformPublish = operations.findIndex(line => line.includes('release artifact publish'));
  const promote = operations.findIndex(line => line.includes('promote-canary-candidate.mjs'));
  assert.ok(platformPublish >= 0 && marketplacePublish > platformPublish);
  assert.match(operations[platformPublish],/--tag candidate-candidate(?: |$)/);
  assert.match(operations[marketplacePublish],/--tag candidate-candidate(?: |$)/);
  assert.ok(marketplacePublish < upload && upload < promote && promote < pointer);
  assert.deepEqual(JSON.parse(readFileSync(activeTags,'utf8')),candidateTags);
  assert.ok(operations[upload].includes('--chmod=D755,F644'));
  assert.ok(operations[pointer].includes('--chmod=D755,F644'));
  assert.equal(existsSync(join(remote,old[2])),false);
  assert.equal(readFileSync(join(remote,'unrelated/file'),'utf8'),'keep');
  assert.deepEqual(JSON.parse(readFileSync(join(remote,'binaries-canary/channel.json'))).history,['v2.0.4-canary.abc-binaries',...old.slice(0,2)]);
  writeFileSync(join(bin,'timeout'), '#!/bin/sh\nprintf "registry failed: %s\\n" "$NPM_TOKEN" >&2\nexit 7\n');
  const failed=spawnSync('bash',[fileURLToPath(new URL('./deliver-canary-ci.sh',import.meta.url))],{cwd:root,env,encoding:'utf8'});
  assert.equal(failed.status,7);
  assert.match(failed.stderr,/Canary publish failed/);
  assert.doesNotMatch(failed.stderr,/secret-token/);
  assert.match(failed.stderr,/\[redacted\]/);
});

test('staging refuses a checksum file that disagrees with the binary manifest', () => {
  const root=mkdtempSync(join(tmpdir(),'canary-sums-')), bundle=join(root,'bundle');
  mkdirSync(join(bundle,'binaries'),{recursive:true});
  const bytes=Buffer.from('binary');
  writeFileSync(join(bundle,'binaries','binary'),bytes);
  writeFileSync(join(bundle,'binaries','checksums.txt'), `${'0'.repeat(64)}  kb-create-linux-amd64\n`);
  writeFileSync(join(bundle,'binary-manifest.json'), JSON.stringify({binaries:[{filename:'kb-create-linux-amd64',sha256:hash(bytes)}]}));
  writeFileSync(join(bundle,'release-index.json'),'{}');
  assert.throws(()=>stageCanary(bundle,join(root,'out'),'v2.0.0-canary.abc-binaries','candidate',[]),/checksum/);
});

// case: S-469.6
test('staging copies optional signed v3 assets when present and omits them in frozen v2 compat mode', async () => {
  const { existsSync } = await import('node:fs');
  const root = mkdtempSync(join(tmpdir(), 'canary-v3-'));
  const bundle = join(root, 'bundle');
  const out = join(root, 'out');
  mkdirSync(join(bundle, 'binaries'), { recursive: true });
  const bytes = Buffer.from('binary payload');
  const index = Buffer.from('{"frozen":"v2"}\n');
  const indexSig = Buffer.from('index-sig\n');
  const indexV3 = Buffer.from('{"schema":3}\n');
  const indexV3Sig = Buffer.from('index-v3-sig\n');
  const bootstrap = Buffer.from('{"bootstrap":true}\n');
  const bootstrapSig = Buffer.from('bootstrap-sig\n');
  writeFileSync(join(bundle, 'binaries', 'binary'), bytes);
  writeFileSync(join(bundle, 'binaries', 'checksums.txt'), `${hash(bytes)}  kb-create-linux-amd64\n`);
  writeFileSync(join(bundle, 'binary-manifest.json'), JSON.stringify({ binaries: [{ filename: 'kb-create-linux-amd64', sha256: hash(bytes) }] }));
  writeFileSync(join(bundle, 'release-index.json'), index);
  const tag = 'v2.121.0-canary.v3test-binaries';

  // Frozen v2 compat mode: no .sig / v3 files emitted.
  stageCanary(bundle, out, tag, 'candidate-v2', []);
  assert.equal(existsSync(join(out, tag, 'release-index.json.sig')), false);
  assert.equal(existsSync(join(out, tag, 'release-index.v3.json')), false);
  assert.equal(existsSync(join(out, tag, 'launcher-bootstrap.json')), false);
  assert.equal(existsSync(join(out, tag, 'channel.v3.json')), false);

  // Signed v3 mode: optional v3 files copied and checksummed alongside frozen v2 release-index.json.
  writeFileSync(join(bundle, 'release-index.json.sig'), indexSig);
  writeFileSync(join(bundle, 'release-index.v3.json'), indexV3);
  writeFileSync(join(bundle, 'release-index.v3.json.sig'), indexV3Sig);
  writeFileSync(join(bundle, 'launcher-bootstrap.json'), bootstrap);
  writeFileSync(join(bundle, 'launcher-bootstrap.json.sig'), bootstrapSig);
  const outSigned = join(root, 'out-signed');
  stageCanary(bundle, outSigned, tag, 'candidate-v3', []);
  assert.deepEqual(readFileSync(join(outSigned, tag, 'release-index.json')), index);
  assert.deepEqual(readFileSync(join(outSigned, tag, 'release-index.json.sig')), indexSig);
  assert.deepEqual(readFileSync(join(outSigned, tag, 'release-index.v3.json')), indexV3);
  assert.deepEqual(readFileSync(join(outSigned, tag, 'release-index.v3.json.sig')), indexV3Sig);
  assert.deepEqual(readFileSync(join(outSigned, tag, 'launcher-bootstrap.json')), bootstrap);
  assert.deepEqual(readFileSync(join(outSigned, tag, 'launcher-bootstrap.json.sig')), bootstrapSig);
  const sums = readFileSync(join(outSigned, tag, 'checksums.txt'), 'utf8');
  assert.match(sums, new RegExp(`${hash(indexV3)}  release-index\\.v3\\.json`));
  assert.match(sums, new RegExp(`${hash(bootstrap)}  launcher-bootstrap\\.json`));
});
