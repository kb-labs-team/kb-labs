#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const shaPattern = /^[0-9a-f]{40}$/;
const draftPathPattern = /^docs\/plans\/agents\/[^/]+\.md$/;

export function isDocsPlanDraftDiff({ cwd, eventName, sha, prHeadSha, forceCodeCi }) {
  if (eventName !== 'pull_request' || forceCodeCi !== false) return false;
  if (!shaPattern.test(sha ?? '') || !shaPattern.test(prHeadSha ?? '')) return false;

  try {
    const head = git(cwd, 'rev-parse', 'HEAD');
    if (head !== sha) return false;

    const parents = git(cwd, 'rev-list', '--parents', '-n', '1', sha).split(' ');
    if (parents.length !== 3 || parents[0] !== sha || parents[2] !== prHeadSha) return false;
    const baseSha = parents[1];
    if (!shaPattern.test(baseSha)) return false;

    const raw = execFileSync('git', ['diff', '--raw', '--full-index', '--abbrev=40', '--no-renames', '-z', baseSha, sha], { cwd });
    const entries = raw.toString('utf8').split('\0');
    if (entries.at(-1) !== '') return false;
    entries.pop();
    if (entries.length === 0 || entries.length % 2 !== 0) return false;

    for (let index = 0; index < entries.length; index += 2) {
      const metadata = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z])$/.exec(entries[index]);
      const path = entries[index + 1];
      if (!metadata || !draftPathPattern.test(path)) return false;
      if (!['000000', '100644'].includes(metadata[1]) || !['000000', '100644'].includes(metadata[2])) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const docsOnly = isDocsPlanDraftDiff({
    cwd: process.cwd(),
    eventName: process.env.GITHUB_EVENT_NAME,
    sha: process.env.GITHUB_SHA,
    prHeadSha: process.env.PR_HEAD_SHA,
    forceCodeCi: process.env.FORCE_CODE_CI === 'true',
  });
  if (!process.env.GITHUB_OUTPUT) throw new Error('GITHUB_OUTPUT is required');
  appendFileSync(process.env.GITHUB_OUTPUT, `docs_only=${docsOnly}\n`);
  if (docsOnly) console.log('Draft-only Markdown diff. Workspace dependency preflight and optional warm build are skipped.');
}
