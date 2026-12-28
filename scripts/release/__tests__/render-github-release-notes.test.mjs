import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  buildFallbackNotes,
  renderReleaseNotesMarkdown,
  selectPreviousReleaseTag,
} from '../render-github-release-notes.mjs';

const SCRIPT_PATH = resolve(import.meta.dirname, '../render-github-release-notes.mjs');

function git(cwd, args, env = {}) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      ...env,
    },
  }).trim();
}

test('selectPreviousReleaseTag skips canary, drafts, and current tag for stable', () => {
  const releases = [
    { tag_name: 'v2.124.0-binaries', draft: false, prerelease: false },
    { tag_name: 'v2.124.0-canary.abc123-binaries', draft: false, prerelease: true },
    { tag_name: 'v2.123.5-binaries', draft: true, prerelease: false },
    { tag_name: 'v2.123.0-binaries', draft: false, prerelease: false },
  ];
  assert.equal(
    selectPreviousReleaseTag(releases, { channel: 'stable', currentTag: 'v2.124.0-binaries' }),
    'v2.123.0-binaries',
  );
  assert.equal(
    selectPreviousReleaseTag(releases, { channel: 'canary', currentTag: 'v2.124.0-binaries' }),
    'v2.124.0-canary.abc123-binaries',
  );
});

test('selectPreviousReleaseTag falls back to platform-v* tags', () => {
  const tags = ['platform-v2.122.0', 'platform-v2.121.0-rc.1'];
  assert.equal(
    selectPreviousReleaseTag(tags, { channel: 'stable', currentTag: 'platform-v2.123.0' }),
    'platform-v2.122.0',
  );
});

test('renderReleaseNotesMarkdown groups commits, filters bump/merge, and includes metadata', () => {
  const md = renderReleaseNotesMarkdown({
    repo: 'kb-labs-team/kb-labs',
    version: '2.124.0',
    channel: 'stable',
    tag: 'v2.124.0-binaries',
    prevTag: 'v2.123.0-binaries',
    commit: '70903a12a6a68646eed6608cdd26ec521065ea26',
    candidateId: 'cand-5dfc9b252d20',
    digest: 'abc123',
    commits: [
      { sha: '1111111aaaa', subject: 'feat(events): plugin domain events (#1152)' },
      { sha: '2222222bbbb', subject: 'fix(studio): immediate loading state (#1156)' },
      { sha: '3333333cccc', subject: 'perf(runtime): eliminate SQLite starvation (#1150)' },
      { sha: '4444444dddd', subject: 'chore(release): prepare platform and marketplace v2.124.0 (#1157)' },
      { sha: '5555555eeee', subject: 'Merge pull request #1158 from foo/bar' },
      { sha: '6666666ffff', subject: 'chore(adapters): audit 27 -> 21 (#1153)' },
    ],
  });

  assert.match(md, /### Features/);
  assert.match(md, /\*\*events:\*\* plugin domain events \(#1152\) \(`1111111`\)/);
  assert.match(md, /### Bug Fixes/);
  assert.match(md, /\*\*studio:\*\* immediate loading state \(#1156\) \(`2222222`\)/);
  assert.match(md, /### Performance/);
  assert.match(md, /### Other Changes/);
  assert.doesNotMatch(md, /prepare platform and marketplace v2\.124\.0/);
  assert.doesNotMatch(md, /Merge pull request #1158/);
  assert.match(md, /https:\/\/github\.com\/kb-labs-team\/kb-labs\/compare\/v2\.123\.0-binaries\.\.\.v2\.124\.0-binaries/);
  assert.match(md, /`cand-5dfc9b252d20`/);
  assert.match(md, /`abc123`/);
  assert.match(md, /@kb-labs\/release/);
});

test('renderReleaseNotesMarkdown handles empty commits and fallback notes', () => {
  const empty = renderReleaseNotesMarkdown({
    repo: 'kb-labs-team/kb-labs',
    version: '2.124.0',
    channel: 'stable',
    tag: 'v2.124.0-binaries',
    commits: [],
  });
  assert.match(empty, /No user-facing commit entries found/);
  const fb = buildFallbackNotes({
    version: '2.124.0',
    channel: 'stable',
    commit: 'deadbeef',
    candidateId: 'cand-1',
  });
  assert.match(fb, /cand-1/);
  assert.match(fb, /@kb-labs\/release/);
});

test('CLI --source git generates notes from a real temporary git repo', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-release-notes-'));
  try {
    git(dir, ['init', '-b', 'master']);
    writeFileSync(join(dir, 'a.txt'), '1\n');
    git(dir, ['add', 'a.txt']);
    git(dir, ['commit', '-m', 'feat: initial'], { GIT_AUTHOR_DATE: '2026-12-20T00:00:00Z', GIT_COMMITTER_DATE: '2026-12-20T00:00:00Z' });
    git(dir, ['tag', 'v2.123.0-binaries']);

    writeFileSync(join(dir, 'b.txt'), '2\n');
    git(dir, ['add', 'b.txt']);
    git(dir, ['commit', '-m', 'fix(studio): refresh plugins cache'], { GIT_AUTHOR_DATE: '2026-12-21T00:00:00Z', GIT_COMMITTER_DATE: '2026-12-21T00:00:00Z' });
    const head = git(dir, ['rev-parse', 'HEAD']);

    const outPath = join(dir, 'notes.md');
    execFileSync(
      process.execPath,
      [
        SCRIPT_PATH,
        '--repo', 'kb-labs-team/kb-labs',
        '--version', '2.124.0',
        '--channel', 'stable',
        '--tag', 'v2.124.0-binaries',
        '--commit', head,
        '--candidate-id', 'cand-xyz',
        '--source', 'git',
        '--out', outPath,
      ],
      { cwd: dir },
    );
    const content = readFileSync(outPath, 'utf8');
    assert.match(content, /## KB Labs v2\.124\.0 \(stable\)/);
    assert.match(content, /\*\*studio:\*\* refresh plugins cache/);
    assert.match(content, /compare\/v2\.123\.0-binaries\.\.\.v2\.124\.0-binaries/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI --source github uses --jq projection on releases and compare calls', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-release-notes-gh-'));
  try {
    const fakeGh = join(dir, 'gh');
    const callsLog = join(dir, 'calls.log');
    writeFileSync(
      fakeGh,
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify(args) + '\\n');
const jqIdx = args.indexOf('--jq');
if (jqIdx === -1 || !args[jqIdx + 1]) {
  process.stderr.write('expected --jq projection argument\\n');
  process.exit(2);
}
const endpoint = args[1] || '';
if (endpoint.includes('/releases?')) {
  process.stdout.write(JSON.stringify([
    { tag_name: 'v2.124.0-binaries', draft: false, prerelease: false },
    { tag_name: 'v2.123.0-binaries', draft: false, prerelease: false },
  ]));
} else if (endpoint.includes('/compare/')) {
  process.stdout.write(JSON.stringify([
    { sha: '1111111aaaa', subject: 'feat(release): projected compare notes (#1162)' },
    { sha: '2222222bbbb', subject: 'fix(smoke): pass channel explicitly (#1162)' },
  ]));
} else {
  process.stderr.write('unexpected endpoint: ' + endpoint + '\\n');
  process.exit(3);
}
`,
      'utf8',
    );
    chmodSync(fakeGh, 0o755);

    const outPath = join(dir, 'notes.md');
    execFileSync(
      process.execPath,
      [
        SCRIPT_PATH,
        '--repo', 'kb-labs-team/kb-labs',
        '--version', '2.124.0',
        '--channel', 'stable',
        '--tag', 'v2.124.0-binaries',
        '--commit', '8b45a5976ed809686331b62c0c6bf8a89f6b93f5',
        '--candidate-id', 'cand-3e42939e8eba',
        '--source', 'github',
        '--out', outPath,
      ],
      {
        cwd: dir,
        env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ''}` },
      },
    );

    const calls = readFileSync(callsLog, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(calls.length, 2);
    assert.ok(calls[0].includes('--jq'), 'releases call must include --jq');
    assert.ok(calls[1].includes('--jq'), 'compare call must include --jq');

    const content = readFileSync(outPath, 'utf8');
    assert.match(content, /### Features/);
    assert.match(content, /\*\*release:\*\* projected compare notes \(#1162\) \(`1111111`\)/);
    assert.match(content, /### Bug Fixes/);
    assert.match(content, /\*\*smoke:\*\* pass channel explicitly \(#1162\) \(`2222222`\)/);
    assert.match(content, /compare\/v2\.123\.0-binaries\.\.\.v2\.124\.0-binaries/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
