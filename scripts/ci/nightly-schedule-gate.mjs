#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const DAILY_WINDOW_SEC = 25 * 3600;
const HEAVY_WINDOW_SEC = 96 * 3600;
const VALID_MODES = new Set(['validate', 'live']);
const VALID_OS = new Set(['all', 'linux', 'macos']);

function parseBool(value, fallback = true) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    if (lower === 'true' || lower === '1') return true;
    if (lower === 'false' || lower === '0') return false;
  }
  return fallback;
}

export function decideNightlyPlan({
  eventName,
  nowMs = Date.now(),
  headCommitTsSec,
  inputJourneyMode,
  inputOsFilter,
  inputRunPlatformE2e,
}) {
  if (eventName !== 'schedule') {
    const journeyMode = VALID_MODES.has(inputJourneyMode) ? inputJourneyMode : 'live';
    const osFilter = VALID_OS.has(inputOsFilter) ? inputOsFilter : 'all';
    const runHeavyE2e = parseBool(inputRunPlatformE2e, true);
    return {
      shouldRun: true,
      runHeavyE2e,
      journeyMode,
      osFilter,
      reason: 'manual workflow_dispatch',
    };
  }

  const utcDay = new Date(nowMs).getUTCDay();
  const isHeavyLinuxSlot = utcDay === 1; // Mon 21:00 UTC = Tue 00:00 MSK
  const isHeavyFullSlot = utcDay === 4;  // Thu 21:00 UTC = Fri 00:00 MSK
  const isHeavySlot = isHeavyLinuxSlot || isHeavyFullSlot;

  const ts = typeof headCommitTsSec === 'string' && headCommitTsSec.trim() !== ''
    ? Number(headCommitTsSec)
    : headCommitTsSec;
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) {
    return {
      shouldRun: true,
      runHeavyE2e: false,
      journeyMode: 'validate',
      osFilter: 'linux',
      reason: 'commit timestamp unavailable; running daily lightweight check',
    };
  }

  const ageSec = Math.max(0, Math.floor(nowMs / 1000) - Math.floor(ts));
  if (isHeavySlot) {
    if (ageSec > HEAVY_WINDOW_SEC) {
      return {
        shouldRun: false,
        runHeavyE2e: false,
        journeyMode: 'validate',
        osFilter: 'linux',
        reason: 'no master commits in last 96h',
      };
    }
    return {
      shouldRun: true,
      runHeavyE2e: true,
      journeyMode: 'live',
      osFilter: isHeavyFullSlot ? 'all' : 'linux',
      reason: isHeavyFullSlot
        ? 'weekly heavy slot (live + platform E2E + macOS)'
        : 'twice-weekly heavy slot (live + platform E2E, Linux)',
    };
  }

  if (ageSec > DAILY_WINDOW_SEC) {
    return {
      shouldRun: false,
      runHeavyE2e: false,
      journeyMode: 'validate',
      osFilter: 'linux',
      reason: 'no master commits in last 25h',
    };
  }

  return {
    shouldRun: true,
    runHeavyE2e: false,
    journeyMode: 'validate',
    osFilter: 'linux',
    reason: 'daily lightweight slot (validate, Linux only)',
  };
}

export function formatNightlyOutputs(plan) {
  return [
    `should_run=${plan.shouldRun}`,
    `run_heavy_e2e=${plan.runHeavyE2e}`,
    `journey_mode=${plan.journeyMode}`,
    `os_filter=${plan.osFilter}`,
    `reason=${plan.reason}`,
  ].join('\n') + '\n';
}

function main() {
  const plan = decideNightlyPlan({
    eventName: process.env.EVENT_NAME || 'schedule',
    nowMs: process.env.NOW_ISO ? Date.parse(process.env.NOW_ISO) : Date.now(),
    headCommitTsSec: process.env.HEAD_COMMIT_TS,
    inputJourneyMode: process.env.INPUT_JOURNEY_MODE,
    inputOsFilter: process.env.INPUT_OS_FILTER,
    inputRunPlatformE2e: process.env.INPUT_RUN_PLATFORM_E2E,
  });

  const formatted = formatNightlyOutputs(plan);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, formatted);
  }
  const summary = [
    '## Nightly schedule gate',
    '',
    `- Should run: \`${plan.shouldRun}\``,
    `- Heavy platform E2E: \`${plan.runHeavyE2e}\``,
    `- Journey mode: \`${plan.journeyMode}\``,
    `- OS filter: \`${plan.osFilter}\``,
    `- Reason: ${plan.reason}`,
    '',
  ].join('\n');
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  }
  process.stdout.write(formatted);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
