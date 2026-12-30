import { appendFileSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resourcePeaks, sampleRunnerResources } from './remote-build-resources.mjs';
import { devkitCasSizeBytes } from './devkit-cas-size.mjs';
import { buildPrerequisitesForTestPackages } from './affected-test-shards.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const profile = JSON.parse(readFileSync(new URL('./verification-profile.json', import.meta.url), 'utf8'));
const stageDefinitions = Object.entries(profile.stages).map(([id, definition]) => ({ id, ...definition }));

function failingNames(log) {
  return log.split(/\r?\n/).filter((line) => /(^FAIL\s|^--- FAIL:|Tests\s+\d+ failed|ERR_PNPM|^✖\s|^FAILED\s)/.test(line)).slice(-40);
}

export function boundedTail(log) {
  return log.split(/\r?\n/).slice(-80).join('\n').slice(-12_000);
}

function testFixtureBuildFailure(result, expectedPackages) {
  let envelope;
  try {
    envelope = JSON.parse(result.stdout ?? '');
  } catch (error) {
    return `kb-devkit fixture build returned invalid JSON: ${error.message}`;
  }
  const summary = envelope?.data?.summary;
  const results = envelope?.data?.results;
  if (result.status !== 0 || envelope?.ok !== true || !Array.isArray(results)
      || !summary || summary.failed !== 0 || summary.blocked !== 0) {
    return `kb-devkit fixture build failed for ${expectedPackages.join(', ')}.`;
  }
  for (const packageName of expectedPackages) {
    if (!results.some((item) => item?.Package === packageName && item?.Task === 'build' && item.OK === true)) {
      return `kb-devkit fixture build omitted a successful build task for ${packageName}.`;
    }
  }
  return undefined;
}

function internalToolCommandOutput(outcome) {
  let envelope;
  try {
    envelope = JSON.parse(outcome.stdout ?? '');
  } catch {
    return [outcome.stderr, outcome.stdout, outcome.error?.message].filter(Boolean).join('\n');
  }
  const failedTasks = envelope?.data?.results?.filter((task) => task?.OK === false) ?? [];
  const taskOutput = failedTasks.flatMap((task) => [task.Stderr, task.Stdout]).filter((text) => typeof text === 'string' && text.trim());
  return [outcome.stderr, ...taskOutput, ...(taskOutput.length ? [] : [outcome.stdout]), outcome.error?.message].filter(Boolean).join('\n');
}

function cacheStatus(value) {
  if (value === 'true') return 'exact-hit';
  if (value === 'false') return 'miss-or-restore-prefix';
  return 'unavailable';
}

function devkitCacheStatus(cache) {
  if (cache.devkitMode === 'off') return 'disabled';
  if (cache.devkit === 'true') return 'exact-hit';
  if (cache.devkit === 'false') return 'restore-prefix-hit';
  if (cache.devkit === '') return 'miss';
  return 'unavailable';
}

export async function runStage({
  stage, packageNames, packages, selectedPackageCount, shard, runCommand, now = Date.now, cache = {},
  resourceSamplePath, partialResultPath, sampleIntervalMs = 30_000,
  sampleResources = () => sampleRunnerResources({ workspaceRoot: root, now }),
  affectedBuild = false, devkitExecutable = './tools/kb-devkit/kb-devkit', devkitCacheStorePath,
}) {
  const definition = stageDefinitions.find((entry) => entry.id === stage);
  if (!definition) throw new Error(`Unknown verification stage ${stage}; use the registered stages in scripts/ci/verification-profile.json.`);
  if (!Number.isSafeInteger(selectedPackageCount) || selectedPackageCount < 0) throw new Error(`${stage} requires the selected package count from the remote verification plan.`);
  const startedAt = now();
  let command;
  let args;
  let name = stage;
  const internalToolStage = stage === 'internal-tool-tests';
  if (stage === profile.buildStage) {
    name = stage;
    const selected = packages ?? [];
    if (selected.length === 0 && !affectedBuild) {
      const at = now();
      return {
        name, status: 'pass', failures: [], logTail: 'kb-devkit selected no affected workspace packages; build had no work.',
        selectedPackageCount: 0,
        startedAt: new Date(at).toISOString(), finishedAt: new Date(at).toISOString(), durationMs: 0,
        cache: cacheRecord(cache),
        devkitTaskCache: {
          scheduled: 0, cached: 0, executed: 0, blocked: 0, notAffected: 0, skippedManual: 0, skippedBuildPackages: null,
        },
        devkitCasSizeBytes: devkitCasSizeBytes(devkitCacheStorePath),
      };
    }
    command = devkitExecutable;
  } else if (stage === profile.packageTestStage) {
    if (!Array.isArray(packageNames) || packageNames.length === 0 || packageNames.some((packageName) => typeof packageName !== 'string' || !packageName)) throw new Error(`${profile.packageTestStage} requires packages selected by kb-devkit affected --json.`);
    if (!Number.isSafeInteger(shard) || shard < 1) throw new Error(`${profile.packageTestStage} requires a positive shard number from the remote verification plan.`);
    command = './tools/kb-devkit/kb-devkit';
    const prebuiltDist = process.env.REMOTE_PREBUILT_DIST === '1';
    args = prebuiltDist
      ? ['run', 'test', '--packages', packageNames.join(','), '--no-deps', '--concurrency', '2', '--json']
      : ['run', 'test', '--packages', packageNames.join(','), '--concurrency', '1', '--json'];
    name = `${stage}:shard-${shard}`;
  } else if (internalToolStage) {
    if (!Array.isArray(packageNames) || packageNames.length === 0 || packageNames.some((packageName) => typeof packageName !== 'string' || !packageName)) throw new Error('internal-tool-tests requires packages selected by the kb-devkit release classification.');
    if (!Number.isSafeInteger(shard) || shard < 1) throw new Error('internal-tool-tests requires a positive shard number from the remote verification plan.');
    command = './tools/kb-devkit/kb-devkit';
    args = [];
    name = `${stage}:shard-${shard}`;
  } else {
    [command, args] = commandFor(definition);
  }
  const buildSamples = [];
  const sampleFailures = [];
  const persistPartial = (status = 'running') => {
    if (!partialResultPath) return;
    const partial = {
      name, status, selectedPackageCount: stage === profile.packageTestStage || internalToolStage ? packageNames.length : selectedPackageCount,
      failures: [...sampleFailures], logTail: '', startedAt: new Date(startedAt).toISOString(),
      finishedAt: null, durationMs: Math.max(0, now() - startedAt),
      ...(stage === profile.buildStage ? { resourcePeaks: resourcePeaks(buildSamples), lastResourceSample: buildSamples.at(-1) } : {}),
      cache: cacheRecord(cache),
      ...(stage === profile.buildStage ? { devkitTaskCache: null } : {}),
      ...(stage === profile.buildStage ? { devkitCasSizeBytes: null } : {}),
    };
    writeAtomicJSON(partialResultPath, partial);
  };
  if (stage === profile.buildStage) {
    persistPartial();
    args = affectedBuild
      ? ['run', 'build', '--affected', '--json']
      : ['run', 'build', '--packages', (packages ?? []).join(','), '--json'];
  }
  const captureResourceSample = () => {
    try {
      const sample = sampleResources();
      buildSamples.push(sample);
      if (resourceSamplePath) appendFileSync(resourceSamplePath, `${JSON.stringify(sample)}\n`);
      process.stdout.write(`workspace-build resource sample: ${JSON.stringify(sample)}\n`);
      persistPartial();
    } catch (error) {
      const failure = `resource sampling failed: ${error.message}`;
      sampleFailures.push(failure);
      process.stderr.write(`${failure}\n`);
      persistPartial();
    }
  };
  const isBuild = stage === profile.buildStage && Boolean(resourceSamplePath && partialResultPath);
  if (isBuild) captureResourceSample();
  const timer = isBuild ? setInterval(captureResourceSample, sampleIntervalMs) : undefined;
  persistPartial();
  let result;
  try {
    if (stage === profile.packageTestStage && process.env.REMOTE_PREBUILT_DIST !== '1') {
      const prerequisites = buildPrerequisitesForTestPackages(packageNames);
      if (prerequisites.length > 0) {
        const fixtureBuild = await runCommand(devkitExecutable ?? './tools/kb-devkit/kb-devkit', [
          'run', 'build', '--packages', prerequisites.join(','), '--concurrency', '2', '--json',
        ], { cwd: root, env: {} });
        const fixtureBuildFailure = testFixtureBuildFailure(fixtureBuild, prerequisites);
        if (fixtureBuildFailure) {
          result = {
            status: 1,
            stdout: fixtureBuild.stdout ?? '',
            stderr: `FAILED test fixture prerequisite build: ${fixtureBuildFailure}${fixtureBuild.stderr ? `\n${fixtureBuild.stderr}` : ''}`,
          };
        }
      }
    }
    if (result === undefined && internalToolStage) {
      const commands = [
        ['internal-tool build', './tools/kb-devkit/kb-devkit', ['run', 'build', '--packages', packageNames.join(','), '--concurrency', '1', '--json']],
        ['internal-tool test', './tools/kb-devkit/kb-devkit', ['run', 'test', '--packages', packageNames.join(','), '--concurrency', '1', '--json']],
        ...packageNames.map((packageName) => [`internal-tool check ${packageName}`, './tools/kb-devkit/kb-devkit', ['check', '--internal-tool-package', packageName, '--json']]),
      ];
      const outcomes = [];
      for (const [label, executable, commandArgs] of commands) {
        const outcome = await runCommand(executable, commandArgs, { cwd: root, env: {} });
        outcomes.push({ label, ...outcome });
      }
      result = {
        status: outcomes.every((outcome) => outcome.status === 0) ? 0 : 1,
        stdout: outcomes.map((outcome) => `${outcome.label} (exit ${outcome.status})\n${outcome.stdout ?? ''}`).join('\n'),
        stderr: outcomes.map((outcome) => `${outcome.label} (exit ${outcome.status})\n${outcome.stderr ?? outcome.error?.message ?? ''}`).filter((output) => output.trim()).join('\n'),
        internalToolFailures: outcomes.filter((outcome) => outcome.status !== 0).map((outcome) => `${outcome.label} exited ${outcome.status}: ${boundedTail(internalToolCommandOutput(outcome))}`),
      };
    } else if (result === undefined) {
      result = await runCommand(command, args, { cwd: root, env: {} });
    }
  } finally {
    if (timer) clearInterval(timer);
  }
  if (isBuild) captureResourceSample();
  const finishedAt = now();
  const log = [result.stdout, result.stderr, result.error?.message].filter(Boolean).join('\n');
  const taskFailures = devkitTaskFailures(stage, result, stage === profile.buildStage ? packages : packageNames);
  const taskLogOutput = taskFailures.map((failure) => {
    const label = [failure.package, failure.task].filter(Boolean).join(':');
    return [label, failure.logPath, failure.logTail || failure.error].filter(Boolean).join('\n');
  }).join('\n\n');
  const isDevkitStage = stage === profile.buildStage || stage === profile.packageTestStage || internalToolStage;
  const devkitTaskCache = stage === profile.buildStage ? devkitTaskCacheRecord(result.stdout) : undefined;
  const visibleLog = taskFailures.length ? taskLogOutput : isDevkitStage ? (result.stderr || '') : log;
  const failures = internalToolStage
    ? result.internalToolFailures
    : stage === profile.buildStage
    ? taskFailures.map(formatBuildTaskFailure)
    : [...failingNames(log), ...taskFailures.flatMap((failure) => (failure.logTail || failure.error || '').split(/\r?\n/).filter(Boolean)), ...sampleFailures];
  const stageResult = {
    name,
    status: result.status === 0 && taskFailures.length === 0 && sampleFailures.length === 0 ? 'pass' : 'fail',
    selectedPackageCount: stage === profile.packageTestStage || internalToolStage
      ? packageNames.length
      : affectedBuild ? JSON.parse(result.stdout).data.results.length : selectedPackageCount,
    failures: [...failures, ...sampleFailures],
    taskFailures,
    logTail: boundedTail(visibleLog),
    startedAt: new Date(startedAt).toISOString(),
    finishedAt: new Date(finishedAt).toISOString(),
    durationMs: Math.max(0, finishedAt - startedAt),
    ...(stage === profile.packageTestStage || internalToolStage ? { packages: packageNames } : {}),
    cache: cacheRecord(cache),
    ...(stage === profile.buildStage ? { devkitTaskCache } : {}),
    ...(stage === profile.buildStage ? { devkitCasSizeBytes: devkitCasSizeBytes(devkitCacheStorePath) } : {}),
    ...(stage === profile.buildStage ? {
      resourcePeaks: resourcePeaks(buildSamples),
      lastResourceSample: buildSamples.at(-1),
    } : {}),
  };
  if (partialResultPath) writeAtomicJSON(partialResultPath, stageResult);
  return stageResult;
}

function devkitTaskCacheRecord(stdout) {
  try {
    const envelope = JSON.parse(stdout);
    const summary = envelope?.data?.summary;
    if (!summary || !Number.isSafeInteger(summary.scheduled) || !Number.isSafeInteger(summary.cached)
      || !Number.isSafeInteger(summary.passed) || !Number.isSafeInteger(summary.failed)) return null;
    return {
      scheduled: summary.scheduled,
      cached: summary.cached,
      executed: summary.passed + summary.failed,
      blocked: Number.isSafeInteger(summary.blocked) ? summary.blocked : null,
      notAffected: Number.isSafeInteger(summary.notAffected) ? summary.notAffected : null,
      skippedManual: Number.isSafeInteger(summary.skippedManual) ? summary.skippedManual : null,
      skippedBuildPackages: Array.isArray(envelope.data.skippedBuilds) ? envelope.data.skippedBuilds.length : null,
    };
  } catch {
    return null;
  }
}

function writeAtomicJSON(file, value) {
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(temporary, file);
}

function devkitTaskFailures(stage, result, selectedPackages = []) {
  const taskStage = stage === profile.buildStage || stage === profile.packageTestStage;
  if (!taskStage) return [];
  let envelope;
  try {
    envelope = JSON.parse(result.stdout);
  } catch (error) {
    return [{ error: `kb-devkit run --json returned invalid JSON: ${error.message}` }];
  }
  const results = envelope?.data?.results;
  if (!Array.isArray(results)) {
    if (envelope?.ok === true && envelope?.data?.summary?.scheduled === 0) {
      const packageList = selectedPackages.length > 0 ? `: ${selectedPackages.join(', ')}` : '';
      const taskKind = stage === profile.packageTestStage ? 'test tasks' : 'tasks';
      return [{ error: `kb-devkit scheduled no ${taskKind} for the selected package${selectedPackages.length === 1 ? '' : 's'}${packageList}.` }];
    }
    return [{ error: 'kb-devkit run --json returned no structured task results.' }];
  }
  if (result.status === 0 && envelope?.ok !== true) {
    return [{ error: 'kb-devkit run --json reported a non-passing envelope for a successful process.' }];
  }
  if (results.length === 0) {
    return [{ error: 'kb-devkit run --json completed without executing any tasks.' }];
  }
  if (result.status !== 0 && envelope?.ok !== false) {
    return [{ error: 'kb-devkit run --json returned no structured task results for a failed stage.' }];
  }
  return results.filter((task) => task?.OK === false).map((task) => {
    const failure = {
      package: task.Package,
      task: task.Task,
      exitCode: task.ExitCode,
      structuredResult: { ...task, Stdout: boundedTail(task.Stdout ?? ''), Stderr: boundedTail(task.Stderr ?? '') },
      errorLine: firstStructuredErrorLine(task),
      logPath: task.logPath,
    };
    if (typeof task.logPath !== 'string' || task.logPath.length === 0) {
      return { ...failure, error: 'failed task result did not include its structured logPath.' };
    }
    try {
      failure.logTail = boundedTail(readFileSync(task.logPath, 'utf8'));
    } catch (error) {
      failure.error = `could not read task log: ${error.message}`;
    }
    return failure;
  });
}

function firstStructuredErrorLine(task) {
  for (const value of [task.Stderr, task.Error]) {
    if (typeof value !== 'string') continue;
    const firstLine = value.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
    if (firstLine) return firstLine;
  }
  return `task exited with code ${String(task.ExitCode)}`;
}

function formatBuildTaskFailure(failure) {
  const identity = [failure.package, failure.task].filter((part) => typeof part === 'string' && part.length > 0).join(':') || 'kb-devkit build';
  return `${identity} — ${failure.errorLine ?? failure.error ?? `task exited with code ${String(failure.exitCode)}`}`;
}

function commandFor(definition) {
  if (definition.runner === 'node-test-directory') {
    const files = readdirSync(path.join(root, definition.directory), { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.test.mjs'))
      .map((entry) => path.join(definition.directory, entry.name))
      .sort();
    return [process.execPath, ['--test', ...files]];
  }
  if (definition.runner === 'node-script') return [process.execPath, [definition.script, ...definition.args]];
  if (definition.runner === 'process' || definition.runner === 'executable') return [definition.command, definition.args];
  throw new Error(`Unsupported verification runner ${definition.runner}; declare a supported runner in scripts/ci/verification-profile.json.`);
}

export function cacheRecord(cache) {
  return {
    pnpm: cacheStatus(cache.pnpm),
    go: cacheStatus(cache.go),
    devkit: devkitCacheStatus(cache),
  };
}
