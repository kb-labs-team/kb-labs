import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const isSha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();

/** Validate immutable event revisions before using them to select or accept checks. */
export function readAffectedSource() {
  const { GITHUB_EVENT_NAME: event, GITHUB_EVENT_PATH: eventPath, GITHUB_SHA: sha, GITHUB_RUN_ID: run } = process.env;
  const payload = JSON.parse(readFileSync(eventPath, 'utf8'));
  const group = event === 'merge_group';
  if (!group && event !== 'pull_request') throw new Error(`Unsupported affected CI event: ${event}`);
  const eventBase = group ? payload.merge_group?.base_sha : payload.pull_request?.base?.sha;
  const base = group ? eventBase : git('rev-parse', 'HEAD^1');
  const head = group ? payload.merge_group?.head_sha : payload.pull_request?.head?.sha;
  if (![eventBase, base, head, sha].every(isSha) || (group && head !== sha) || git('rev-parse', 'HEAD') !== sha) {
    throw new Error('Missing or mismatched affected CI revisions');
  }
  if (group) {
    if (base === sha || git('merge-base', base, sha) !== base) throw new Error('Merge group base is not an ancestor of the tested head');
  } else {
    if (git('rev-parse', 'HEAD^2') !== head) throw new Error('Pull request head does not match the tested merge second parent');
    if (git('merge-base', eventBase, base) !== eventBase) throw new Error('Pull request event base is not an ancestor of the tested merge base');
  }
  const expectedRange = group ? `${base}...${sha}` : `${sha}^1...${sha}`;
  if (process.env.KB_DEVKIT_BASE_REF !== expectedRange) throw new Error('Affected diff does not match the tested source revisions');
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `effective_base=${base}\n`);
  return { sha, base, head, run, pr: group ? null : String(payload.number), event };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  console.log(JSON.stringify(readAffectedSource()));
}
