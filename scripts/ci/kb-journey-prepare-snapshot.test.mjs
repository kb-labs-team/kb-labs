import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ALL_SHARDS,
  DEFAULT_BASELINE_SECONDS,
  MACOS_RELEASE1_SHARDS,
  aggregateTimingReports,
  buildCrossCompileCommands,
  formatMarkdownSummary,
  selectShardsForOS,
} from './kb-journey-prepare-snapshot.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SCRIPT_PATH = path.join(__dirname, 'kb-journey-prepare-snapshot.mjs');
const REPO_ROOT = path.resolve(__dirname, '../..');

test('buildCrossCompileCommands emits linux/amd64 and darwin/arm64 static Go builds for verified module roots', () => {
  const plan = buildCrossCompileCommands('/tmp/out-bins/');
  assert.equal(plan.length, 4);

  const targets = new Set(plan.map((item) => item.target));
  assert.deepEqual(targets, new Set(['linux/amd64', 'darwin/arm64']));

  const binaries = new Set(plan.map((item) => item.name));
  assert.deepEqual(binaries, new Set(['kb-journey', 'kb-create']));

  for (const item of plan) {
    assert.equal(item.env.CGO_ENABLED, '0');
    assert.match(item.command, /CGO_ENABLED=0/);
    assert.match(item.command, new RegExp(`GOOS=${item.goos}`));
    assert.match(item.command, new RegExp(`GOARCH=${item.goarch}`));
    assert.match(item.command, /go build -trimpath/);
    assert.ok(item.args.includes('-trimpath'));
    assert.ok(!item.outputPath.includes('//'), `unexpected double slash in ${item.outputPath}`);

    const absWorkDir = path.join(REPO_ROOT, item.workDir);
    assert.ok(fs.existsSync(absWorkDir), `missing workDir: ${absWorkDir}`);
    assert.ok(fs.existsSync(path.join(absWorkDir, 'go.mod')), `missing go.mod in ${absWorkDir}`);
    const absPkg = path.resolve(absWorkDir, item.packagePath);
    assert.ok(fs.existsSync(absPkg), `missing packagePath: ${absPkg}`);
  }

  const kbJourneyLinux = plan.find((item) => item.name === 'kb-journey' && item.goos === 'linux');
  assert.equal(kbJourneyLinux.workDir, 'tools/kb-journey');
  assert.equal(kbJourneyLinux.packagePath, './cmd/kb-journey');
  assert.equal(kbJourneyLinux.outputPath, '/tmp/out-bins/linux/kb-journey');

  const kbCreateDarwin = plan.find((item) => item.name === 'kb-create' && item.goos === 'darwin');
  assert.equal(kbCreateDarwin.workDir, 'tools/kb-create');
  assert.equal(kbCreateDarwin.packagePath, '.');
  assert.equal(kbCreateDarwin.outputPath, '/tmp/out-bins/darwin/kb-create');

  assert.throws(() => buildCrossCompileCommands(''), /non-empty/);
});

test('selectShardsForOS returns 8 shards for linux, 3 for macos, and throws for unknown OS', () => {
  const linux = selectShardsForOS('linux', ALL_SHARDS);
  assert.equal(linux.length, 8);
  assert.deepEqual(linux, [...ALL_SHARDS]);
  assert.notEqual(linux, ALL_SHARDS, 'should return a copy');

  const macos = selectShardsForOS('macos', ALL_SHARDS);
  assert.equal(macos.length, 3);
  assert.deepEqual(macos, [...MACOS_RELEASE1_SHARDS]);
  assert.deepEqual(macos, ['foundation', 'foreign-repo-smoke', 'studio-live']);

  assert.deepEqual(selectShardsForOS('MACOS'), ['foundation', 'foreign-repo-smoke', 'studio-live']);
  assert.throws(() => selectShardsForOS('windows', ALL_SHARDS), /Unsupported OS/);
  assert.throws(() => selectShardsForOS('freebsd'), /Unsupported OS/);
  assert.throws(() => selectShardsForOS(''), /Unsupported OS/);
});

test('aggregateTimingReports computes critical path, speedup, and markdown table', () => {
  const reports = [
    {
      os: 'linux',
      shard: 'foundation',
      status: 'success',
      mode: 'shard-exec',
      provisionMs: 1000,
      bootMs: 2000,
      executeMs: 120000,
      teardownMs: 1000,
      totalMs: 124000,
    },
    {
      os: 'macos',
      shard: 'studio-live',
      status: 'success',
      mode: 'shard-exec',
      provisionMs: 1500,
      bootMs: 3500,
      executeMs: 530000,
      teardownMs: 5000,
      // omit totalMs to verify fallback sum
    },
    {
      os: 'linux',
      shard: 'marketplace',
      status: 'failure',
      mode: 'shard-exec',
      provisionMs: 1000,
      bootMs: 2000,
      executeMs: 300000,
      teardownMs: 2000,
      totalMs: 305000,
    },
  ];

  const summary = aggregateTimingReports(reports, DEFAULT_BASELINE_SECONDS, 60);
  assert.equal(summary.shardCount, 3);
  assert.equal(summary.failedShards, 1);
  assert.equal(summary.prepareSeconds, 60);
  assert.equal(summary.maxShardMs, 540000);
  assert.equal(summary.maxShardSeconds, 540);
  assert.equal(summary.criticalPathSeconds, 600);
  assert.equal(summary.speedupFactor, 10);
  assert.deepEqual(summary.slowestShard, {
    os: 'macos',
    shard: 'studio-live',
    totalMs: 540000,
  });

  const markdown = formatMarkdownSummary(summary);
  assert.match(markdown, /## kb-journey live-snapshot gate timing/);
  assert.match(markdown, /\*\*600\.00s\*\*/);
  assert.match(markdown, /\*\*10\.0x faster\*\*/);
  assert.match(markdown, /\| macos \| studio-live \| success \| shard-exec \| 1500 \| 3500 \| 530000 \| 5000 \| 540000 \| 540\.00 \|/);
  assert.match(markdown, /\| linux \| marketplace \| failure \|/);
});

test('aggregateTimingReports handles empty and missing inputs cleanly', () => {
  const empty = aggregateTimingReports([], 6000, 0);
  assert.equal(empty.shardCount, 0);
  assert.equal(empty.failedShards, 0);
  assert.equal(empty.maxShardSeconds, 0);
  assert.equal(empty.criticalPathSeconds, 0);
  assert.equal(empty.speedupFactor, null);
  assert.equal(empty.slowestShard, null);

  const emptyMarkdown = formatMarkdownSummary(empty);
  assert.match(emptyMarkdown, /_no timing reports found_/);
  assert.match(emptyMarkdown, /\*\*n\/a\*\*/);

  const undefinedSummary = aggregateTimingReports(undefined, 6000, 30);
  assert.equal(undefinedSummary.criticalPathSeconds, 30);
  assert.equal(undefinedSummary.speedupFactor, 200);
});

test('CLI matrix and summarize subcommands work end-to-end on tmp JSON files', () => {
  const matrixRaw = execFileSync(process.execPath, [SCRIPT_PATH, 'matrix'], {
    encoding: 'utf8',
  });
  const matrix = JSON.parse(matrixRaw);
  assert.equal(matrix.linux.length, 8);
  assert.equal(matrix.macos.length, 3);

  const ghOutput = execFileSync(process.execPath, [SCRIPT_PATH, 'matrix', '--github-output'], {
    encoding: 'utf8',
  });
  assert.match(ghOutput, /^linux_shards=\[/m);
  assert.match(ghOutput, /^macos_shards=\[/m);

  const macOnly = JSON.parse(
    execFileSync(process.execPath, [SCRIPT_PATH, 'matrix', '--os', 'macos'], {
      encoding: 'utf8',
    }),
  );
  assert.deepEqual(macOnly, ['foundation', 'foreign-repo-smoke', 'studio-live']);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-journey-timing-test-'));
  try {
    const nestedDir = path.join(tmpDir, 'timing-macos-foundation');
    fs.mkdirSync(nestedDir, { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'timing-linux-foundation.json'),
      JSON.stringify({
        os: 'linux',
        shard: 'foundation',
        status: 'success',
        mode: 'validate-only',
        provisionMs: 500,
        bootMs: 500,
        executeMs: 29000,
        teardownMs: 0,
        totalMs: 30000,
      }),
    );
    fs.writeFileSync(
      path.join(nestedDir, 'timing-macos-foundation.json'),
      JSON.stringify({
        os: 'macos',
        shard: 'foundation',
        status: 'success',
        mode: 'validate-only',
        provisionMs: 1000,
        bootMs: 1000,
        executeMs: 118000,
        teardownMs: 0,
        totalMs: 120000,
      }),
    );

    const markdown = execFileSync(
      process.execPath,
      [
        SCRIPT_PATH,
        'summarize',
        '--dir',
        tmpDir,
        '--prepare-seconds',
        '30',
        '--baseline-seconds',
        '6000',
      ],
      { encoding: 'utf8' },
    );
    assert.match(markdown, /Shards reported:\*\* 2/);
    assert.match(markdown, /Critical path.*150\.00s/);
    assert.match(markdown, /40\.0x faster/);

    const jsonSummary = JSON.parse(
      execFileSync(
        process.execPath,
        [
          SCRIPT_PATH,
          'summarize',
          '--dir',
          tmpDir,
          '--prepare-seconds',
          '30',
          '--baseline-seconds',
          '6000',
          '--format',
          'json',
        ],
        { encoding: 'utf8' },
      ),
    );
    assert.equal(jsonSummary.criticalPathSeconds, 150);
    assert.equal(jsonSummary.speedupFactor, 40);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
