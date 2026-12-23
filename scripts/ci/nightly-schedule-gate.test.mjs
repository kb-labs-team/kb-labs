import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { decideNightlyPlan, formatNightlyOutputs } from './nightly-schedule-gate.mjs';

const scriptPath = fileURLToPath(new URL('./nightly-schedule-gate.mjs', import.meta.url));
const monUtc = Date.parse('2026-12-21T21:00:00Z'); // UTC day 1 (Tue 00:00 MSK)
const tueUtc = Date.parse('2026-12-22T21:00:00Z'); // UTC day 2 (Wed 00:00 MSK)
const thuUtc = Date.parse('2026-12-24T21:00:00Z'); // UTC day 4 (Fri 00:00 MSK)

test('workflow_dispatch runs requested mode, os_filter, and platform E2E toggle regardless of commit age', () => {
  assert.deepEqual(
    decideNightlyPlan({
      eventName: 'workflow_dispatch',
      nowMs: tueUtc,
      headCommitTsSec: Math.floor((tueUtc - 200 * 3600 * 1000) / 1000),
      inputJourneyMode: 'validate',
      inputOsFilter: 'linux',
      inputRunPlatformE2e: 'false',
    }),
    {
      shouldRun: true,
      runHeavyE2e: false,
      journeyMode: 'validate',
      osFilter: 'linux',
      reason: 'manual workflow_dispatch',
    },
  );

  assert.deepEqual(
    decideNightlyPlan({
      eventName: 'workflow_dispatch',
      nowMs: tueUtc,
      headCommitTsSec: undefined,
    }),
    {
      shouldRun: true,
      runHeavyE2e: true,
      journeyMode: 'live',
      osFilter: 'all',
      reason: 'manual workflow_dispatch',
    },
  );
});

test('daily schedule skips when master has no commits in last 25h and runs validate/linux when active', () => {
  const stale = decideNightlyPlan({
    eventName: 'schedule',
    nowMs: tueUtc,
    headCommitTsSec: Math.floor(tueUtc / 1000) - (25 * 3600 + 60),
  });
  assert.equal(stale.shouldRun, false);
  assert.equal(stale.runHeavyE2e, false);
  assert.equal(stale.journeyMode, 'validate');
  assert.equal(stale.osFilter, 'linux');
  assert.match(stale.reason, /25h/);

  const active = decideNightlyPlan({
    eventName: 'schedule',
    nowMs: tueUtc,
    headCommitTsSec: Math.floor(tueUtc / 1000) - 3600,
  });
  assert.deepEqual(active, {
    shouldRun: true,
    runHeavyE2e: false,
    journeyMode: 'validate',
    osFilter: 'linux',
    reason: 'daily lightweight slot (validate, Linux only)',
  });
});

test('heavy Monday and Thursday UTC schedule slots use 96h window and limit macOS to Thursday', () => {
  const monActive = decideNightlyPlan({
    eventName: 'schedule',
    nowMs: monUtc,
    headCommitTsSec: Math.floor(monUtc / 1000) - 48 * 3600,
  });
  assert.equal(monActive.shouldRun, true);
  assert.equal(monActive.runHeavyE2e, true);
  assert.equal(monActive.journeyMode, 'live');
  assert.equal(monActive.osFilter, 'linux');

  const thuActive = decideNightlyPlan({
    eventName: 'schedule',
    nowMs: thuUtc,
    headCommitTsSec: Math.floor(thuUtc / 1000) - 72 * 3600,
  });
  assert.equal(thuActive.shouldRun, true);
  assert.equal(thuActive.runHeavyE2e, true);
  assert.equal(thuActive.journeyMode, 'live');
  assert.equal(thuActive.osFilter, 'all');

  const monStale = decideNightlyPlan({
    eventName: 'schedule',
    nowMs: monUtc,
    headCommitTsSec: Math.floor(monUtc / 1000) - (96 * 3600 + 10),
  });
  assert.equal(monStale.shouldRun, false);
  assert.equal(monStale.runHeavyE2e, false);
  assert.match(monStale.reason, /96h/);
});

test('missing commit timestamp on schedule fails open to daily lightweight validate check', () => {
  const plan = decideNightlyPlan({
    eventName: 'schedule',
    nowMs: thuUtc,
    headCommitTsSec: '',
  });
  assert.equal(plan.shouldRun, true);
  assert.equal(plan.runHeavyE2e, false);
  assert.equal(plan.journeyMode, 'validate');
  assert.equal(plan.osFilter, 'linux');
  assert.match(plan.reason, /unavailable/);
});

test('CLI writes expected GITHUB_OUTPUT and GITHUB_STEP_SUMMARY fields', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'nightly-gate-'));
  const outputPath = path.join(dir, 'output');
  const summaryPath = path.join(dir, 'summary.md');
  try {
    const res = spawnSync(process.execPath, [scriptPath], {
      encoding: 'utf8',
      env: {
        ...process.env,
        EVENT_NAME: 'schedule',
        NOW_ISO: '2026-12-24T21:00:00Z',
        HEAD_COMMIT_TS: String(Math.floor(thuUtc / 1000) - 3600),
        GITHUB_OUTPUT: outputPath,
        GITHUB_STEP_SUMMARY: summaryPath,
      },
    });
    assert.equal(res.status, 0, res.stderr);
    const expected = formatNightlyOutputs(decideNightlyPlan({
      eventName: 'schedule',
      nowMs: thuUtc,
      headCommitTsSec: Math.floor(thuUtc / 1000) - 3600,
    }));
    assert.equal(readFileSync(outputPath, 'utf8'), expected);
    assert.match(readFileSync(summaryPath, 'utf8'), /Nightly schedule gate/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
