import { execFileSync } from 'node:child_process';
import { planRcIdentity } from './plan-rc-identity.mjs';

const repository = 'kb-labs-team/kb-labs';
const gh = (...args) => JSON.parse(execFileSync('gh', ['api', ...args], { encoding: 'utf8' }));
const identity = planRcIdentity({ version: process.env.RC_VERSION,
  number: /^[1-9]\d*$/.test(process.env.RC_NUMBER ?? '') ? Number(process.env.RC_NUMBER) : NaN,
  commit: process.env.RC_COMMIT });
const sourceRun = process.env.RC_SOURCE_RUN;
if (sourceRun !== 'new' && !/^[1-9]\d*$/.test(sourceRun ?? '')) throw new Error('Expected new or an exact RC run ID');
const base = `repos/${repository}`;
const master = gh(`${base}/branches/master`);
if (!master.protected || !/^[a-f0-9]{40}$/.test(master.commit?.sha ?? '')) throw new Error('Protected master required');
const comparison = gh(`${base}/compare/${identity.commit}...${master.commit.sha}`);
if (!['ahead', 'identical'].includes(comparison.status) || comparison.merge_base_commit?.sha !== identity.commit) throw new Error('Commit must be on master');
let object = gh(`${base}/git/ref/tags/${identity.tag}`).object;
for (let depth = 0; object?.type === 'tag' && depth < 5; depth++) {
  if (!/^[a-f0-9]{40}$/.test(object.sha ?? '')) throw new Error('Invalid tag');
  object = gh(`${base}/git/tags/${object.sha}`).object;
}
if (object?.type !== 'commit' || object.sha !== identity.commit) throw new Error('RC tag does not match commit');
if (process.argv.includes('--dispatch')) {
  execFileSync('node', ['.kb/workflows/scripts/dispatch-release-candidate.mjs', '--candidate-id', identity.candidateId,
    '--commit', identity.commit, '--flow', 'platform', '--version', identity.version, '--channel', 'stable',
    '--rc-tag', identity.tag, '--repository', repository,
    ...(sourceRun === 'new' ? [] : ['--resume-run-id', sourceRun])], { stdio: 'inherit' });
} else console.log(JSON.stringify({ ...identity, sourceRun }));
