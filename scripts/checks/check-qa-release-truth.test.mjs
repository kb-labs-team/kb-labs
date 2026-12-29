import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { checkQaReleaseTruth } from './check-qa-release-truth.mjs';

function withTempWorkspace(files, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'kb-qa-release-truth-'));
  try {
    mkdirSync(join(dir, 'docs/qa/scenarios'), { recursive: true });
    mkdirSync(join(dir, 'scripts/checks'), { recursive: true });
    for (const [relPath, content] of Object.entries(files)) {
      writeFileSync(join(dir, relPath), content, 'utf8');
    }
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('passes on valid P0 release: true scenario', () => {
  withTempWorkspace(
    {
      'docs/qa/scenarios/S-900-demo.md': '---\nid: S-900\npriority: P0\nrelease: true\nstatus: planned\n---\n# Demo\n',
      'scripts/checks/qa-release-false-baseline.json': JSON.stringify({ entries: [] }),
    },
    (dir) => {
      assert.deepEqual(checkQaReleaseTruth(dir), []);
    },
  );
});

test('fails on new P0 release: false scenario not in baseline', () => {
  withTempWorkspace(
    {
      'docs/qa/scenarios/S-901-new-p0.md': '---\nid: S-901\npriority: P0\nrelease: false\nstatus: planned\n---\n# New\n',
      'scripts/checks/qa-release-false-baseline.json': JSON.stringify({ entries: [] }),
    },
    (dir) => {
      const issues = checkQaReleaseTruth(dir);
      assert.equal(issues.length, 1);
      assert.equal(issues[0].severity, 'error');
      assert.match(issues[0].message, /S-901/);
      assert.match(issues[0].message, /release: false/);
    },
  );
});

test('allows grandfathered P0 release: false entry in baseline', () => {
  withTempWorkspace(
    {
      'docs/qa/scenarios/S-902-legacy.md': '---\nid: S-902\npriority: P0\nrelease: false\nstatus: active\n---\n# Legacy\n',
      'scripts/checks/qa-release-false-baseline.json': JSON.stringify({ entries: ['S-902'] }),
    },
    (dir) => {
      assert.deepEqual(checkQaReleaseTruth(dir), []);
    },
  );
});

test('fails on stale baseline entry when promoted to release: true', () => {
  withTempWorkspace(
    {
      'docs/qa/scenarios/S-903-promoted.md': '---\nid: S-903\npriority: P0\nrelease: true\nstatus: active\n---\n# Promoted\n',
      'scripts/checks/qa-release-false-baseline.json': JSON.stringify({ entries: ['S-903'] }),
    },
    (dir) => {
      const issues = checkQaReleaseTruth(dir);
      assert.equal(issues.length, 1);
      assert.match(issues[0].message, /Stale qa-release-false-baseline entry "S-903"/);
    },
  );
});

test('fails on missing or non-boolean release frontmatter', () => {
  withTempWorkspace(
    {
      'docs/qa/scenarios/S-904-missing.md': '---\nid: S-904\npriority: P1\nstatus: planned\n---\n# Missing\n',
      'docs/qa/scenarios/S-905-bad.md': '---\nid: S-905\npriority: P1\nrelease: maybe\nstatus: planned\n---\n# Bad\n',
      'scripts/checks/qa-release-false-baseline.json': JSON.stringify({ entries: [] }),
    },
    (dir) => {
      const issues = checkQaReleaseTruth(dir);
      assert.equal(issues.length, 2);
      assert.match(issues[0].message, /S-904/);
      assert.match(issues[1].message, /S-905/);
    },
  );
});

test('strips matching quotes around priority and release values', () => {
  withTempWorkspace(
    {
      'docs/qa/scenarios/S-906-quoted.md': '---\nid: "S-906"\npriority: "P0"\nrelease: "false"\nstatus: planned\n---\n# Quoted\n',
      'scripts/checks/qa-release-false-baseline.json': JSON.stringify({ entries: [] }),
    },
    (dir) => {
      const issues = checkQaReleaseTruth(dir);
      assert.equal(issues.length, 1);
      assert.match(issues[0].message, /S-906/);
      assert.match(issues[0].message, /release: false/);
    },
  );
});

test('scans non-standard filenames with valid frontmatter id', () => {
  withTempWorkspace(
    {
      'docs/qa/scenarios/custom-scenario-name.md': '---\nid: S-907\npriority: P0\nrelease: false\nstatus: planned\n---\n# Custom\n',
      'scripts/checks/qa-release-false-baseline.json': JSON.stringify({ entries: [] }),
    },
    (dir) => {
      const issues = checkQaReleaseTruth(dir);
      assert.equal(issues.length, 1);
      assert.match(issues[0].message, /S-907/);
      assert.match(issues[0].message, /release: false/);
    },
  );
});

test('fails when filename prefix disagrees with frontmatter id', () => {
  withTempWorkspace(
    {
      'docs/qa/scenarios/S-908-mismatch.md': '---\nid: S-909\npriority: P1\nrelease: true\nstatus: planned\n---\n# Mismatch\n',
      'scripts/checks/qa-release-false-baseline.json': JSON.stringify({ entries: [] }),
    },
    (dir) => {
      const issues = checkQaReleaseTruth(dir);
      assert.equal(issues.length, 1);
      assert.match(issues[0].message, /S-908/);
      assert.match(issues[0].message, /S-909/);
    },
  );
});

test('passes on real workspace root', () => {
  const repoRoot = resolve(import.meta.dirname, '../..');
  assert.deepEqual(checkQaReleaseTruth(repoRoot), []);
});
