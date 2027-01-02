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
  SHARD_TIERS,
  SHARD_PLUGINS,
  aggregateTimingReports,
  buildCrossCompileCommands,
  buildNpmOnlyInstallRequest,
  formatMarkdownSummary,
  loadExcludedPlugins,
  loadShardsManifest,
  normalizeOsFilter,
  normalizeTierFilter,
  parseShardFilter,
  resolveCandidateInstallConfig,
  resolveCandidatePlatformChannel,
  restoreCandidateRegistrySources,
  selectMatrix,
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

test('selectShardsForOS returns all manifest shards for linux, 7 for macos, and throws for unknown OS', () => {
  const linux = selectShardsForOS('linux', ALL_SHARDS);
  assert.equal(linux.length, 21);
  assert.ok(linux.includes('plugin-finops'));
  assert.ok(linux.includes('workspace-harnesses'));
  assert.deepEqual(linux, [...ALL_SHARDS]);
  assert.notEqual(linux, ALL_SHARDS, 'should return a copy');

  const macos = selectShardsForOS('macos', ALL_SHARDS);
  assert.equal(macos.length, 7);
  assert.deepEqual(macos, [...MACOS_RELEASE1_SHARDS]);
  assert.deepEqual(macos, ['foundation', 'platform', 'platform-cli', 'foreign-repo-smoke', 'studio-live-agents', 'studio-live-ui', 'studio-live-ui-extended']);

  assert.deepEqual(selectShardsForOS('MACOS'), ['foundation', 'platform', 'platform-cli', 'foreign-repo-smoke', 'studio-live-agents', 'studio-live-ui', 'studio-live-ui-extended']);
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
  assert.equal(matrix.linux.length, ALL_SHARDS.length);
  assert.ok(matrix.linux.includes('plugin-finops'));
  assert.equal(matrix.macos.length, 7);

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
  assert.deepEqual(macOnly, ['foundation', 'platform', 'platform-cli', 'foreign-repo-smoke', 'studio-live-agents', 'studio-live-ui', 'studio-live-ui-extended']);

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

test('parseShardFilter and normalizeOsFilter handle defaults, CSV whitespace, dedupe, and invalid inputs', () => {
  assert.equal(parseShardFilter(undefined), null);
  assert.equal(parseShardFilter(null), null);
  assert.equal(parseShardFilter(''), null);
  assert.equal(parseShardFilter('   '), null);
  assert.equal(parseShardFilter(' , , '), null);
  assert.equal(parseShardFilter('all'), null);
  assert.equal(parseShardFilter('  ALL  '), null);

  assert.deepEqual(parseShardFilter('foundation'), ['foundation']);
  assert.deepEqual(parseShardFilter('  foundation , studio-live-ui , foundation '), [
    'foundation',
    'studio-live-ui',
  ]);
  assert.throws(() => parseShardFilter(true), /requires a string value/);

  assert.equal(normalizeOsFilter(undefined), 'all');
  assert.equal(normalizeOsFilter(null), 'all');
  assert.equal(normalizeOsFilter('all'), 'all');
  assert.equal(normalizeOsFilter('  LINUX '), 'linux');
  assert.equal(normalizeOsFilter('MacOS'), 'macos');
  assert.throws(() => normalizeOsFilter('windows'), /Unsupported --os-filter/);
  assert.throws(() => normalizeOsFilter(''), /Unsupported --os-filter/);
  assert.throws(() => normalizeOsFilter(true), /requires a string value/);
});

test('selectMatrix supports --os-filter and --shard-filter combinations and fails closed', () => {
  assert.deepEqual(selectMatrix(), {
    linux: [...ALL_SHARDS],
    macos: [...MACOS_RELEASE1_SHARDS],
  });

  assert.deepEqual(selectMatrix({ osFilter: 'all', shardFilter: 'all' }), {
    linux: [...ALL_SHARDS],
    macos: [...MACOS_RELEASE1_SHARDS],
  });

  assert.deepEqual(selectMatrix({ osFilter: 'linux' }), {
    linux: [...ALL_SHARDS],
    macos: [],
  });

  assert.deepEqual(selectMatrix({ osFilter: 'macos' }), {
    linux: [],
    macos: [...MACOS_RELEASE1_SHARDS],
  });

  assert.deepEqual(selectMatrix({ osFilter: 'all', shardFilter: '  studio-live-ui, marketplace ' }), {
    linux: ['marketplace', 'studio-live-ui'],
    macos: ['studio-live-ui'],
  });

  // Valid linux-only shard across --os-filter all selects it on linux and leaves macos empty.
  assert.deepEqual(selectMatrix({ osFilter: 'all', shardFilter: 'marketplace' }), {
    linux: ['marketplace'],
    macos: [],
  });

  // Valid shard ID that does not exist on the filtered OS fails closed.
  assert.throws(
    () => selectMatrix({ osFilter: 'macos', shardFilter: 'marketplace' }),
    /Unknown shard ID\(s\) for OS "macos": marketplace/,
  );

  // Unknown shard IDs fail closed listing all unknown values.
  assert.throws(
    () => selectMatrix({ osFilter: 'all', shardFilter: 'foundation, nope-1, nope-2' }),
    /Unknown shard ID\(s\) for manifest \(linux, macos\): nope-1, nope-2/,
  );

  assert.throws(
    () => selectMatrix({ osFilter: 'linux', shardFilter: 'all,foundation' }),
    /Unknown shard ID\(s\) for OS "linux": all/,
  );

  assert.throws(
    () => selectMatrix({ osFilter: 'bsd', shardFilter: 'foundation' }),
    /Unsupported --os-filter "bsd"/,
  );
});

test('CLI matrix enforces --os-filter and --shard-filter end-to-end', () => {
  const runMatrix = (args) =>
    execFileSync(process.execPath, [SCRIPT_PATH, 'matrix', ...args], { encoding: 'utf8' });

  const omitted = JSON.parse(runMatrix([]));
  assert.deepEqual(omitted.linux, [...ALL_SHARDS]);
  assert.deepEqual(omitted.macos, [...MACOS_RELEASE1_SHARDS]);

  const allFlag = JSON.parse(runMatrix(['--os-filter', 'all', '--shard-filter', 'all']));
  assert.deepEqual(allFlag, omitted);

  const emptyFilter = JSON.parse(runMatrix(['--shard-filter=']));
  assert.deepEqual(emptyFilter, omitted);

  const singleShard = JSON.parse(runMatrix(['--shard-filter', 'foundation']));
  assert.deepEqual(singleShard, { linux: ['foundation'], macos: ['foundation'] });

  const multiCsv = JSON.parse(runMatrix(['--shard-filter', ' studio-live-ui , auth-secured ']));
  assert.deepEqual(multiCsv, {
    linux: ['auth-secured', 'studio-live-ui'],
    macos: ['studio-live-ui'],
  });

  const linuxOnly = JSON.parse(runMatrix(['--os-filter', 'linux']));
  assert.deepEqual(linuxOnly, { linux: [...ALL_SHARDS], macos: [] });

  const macosOnly = JSON.parse(runMatrix(['--os-filter', 'macos']));
  assert.deepEqual(macosOnly, { linux: [], macos: [...MACOS_RELEASE1_SHARDS] });

  const ghFiltered = runMatrix(['--os-filter', 'macos', '--shard-filter', 'foundation', '--github-output']);
  assert.equal(ghFiltered, 'linux_shards=[]\nmacos_shards=["foundation"]\n');

  const osPlusShard = JSON.parse(runMatrix(['--os', 'macos', '--shard-filter', 'studio-live-ui, foundation']));
  assert.deepEqual(osPlusShard, ['foundation', 'studio-live-ui']);

  const osMatchingFilter = JSON.parse(
    runMatrix(['--os', 'linux', '--os-filter', 'linux', '--shard-filter', 'marketplace']),
  );
  assert.deepEqual(osMatchingFilter, ['marketplace']);

  const expectFail = (args, pattern) => {
    assert.throws(
      () => runMatrix(args),
      (err) => {
        assert.ok(err.status !== 0, `expected non-zero exit for args ${args.join(' ')}`);
        assert.match(String(err.stderr || err.message), pattern);
        return true;
      },
    );
  };

  expectFail(['--shard-filter', 'does-not-exist'], /Unknown shard ID\(s\).*does-not-exist/);
  expectFail(['--os-filter', 'macos', '--shard-filter', 'marketplace'], /Unknown shard ID\(s\) for OS "macos": marketplace/);
  expectFail(['--os', 'macos', '--shard-filter', 'marketplace'], /Unknown shard ID\(s\) for OS "macos": marketplace/);
  expectFail(['--os-filter', 'solaris'], /Unsupported --os-filter "solaris"/);
  expectFail(['--os', 'macos', '--os-filter', 'linux'], /Conflicting --os "macos" and --os-filter "linux"/);
  expectFail(['--shard-filter'], /--shard-filter requires a value/);
  expectFail(['--os-filter'], /--os-filter requires a value/);
  expectFail(['--tier-filter'], /--tier-filter requires a value/);
  expectFail(['--tier-filter', 'invalid'], /Unsupported --tier-filter "invalid"/);

  assert.equal(normalizeTierFilter(undefined), 'all');
  assert.equal(normalizeTierFilter('CORE'), 'core');
  assert.equal(normalizeTierFilter('plugin'), 'plugin');
  assert.equal(normalizeTierFilter('harness'), 'harness');
  assert.throws(() => normalizeTierFilter('bogus'), /Unsupported --tier-filter/);
  assert.equal(SHARD_TIERS['plugin-mind'], 'plugin');
  assert.equal(SHARD_TIERS['runtime-mcp'], 'core');
  assert.equal(SHARD_TIERS['workspace-harnesses'], 'harness');

  const harnessOnly = JSON.parse(runMatrix(['--tier-filter', 'harness']));
  assert.deepEqual(harnessOnly, {
    linux: ['workspace-harnesses'],
    macos: [],
  });

  const liveDefault = JSON.parse(runMatrix(['--os-filter', 'linux', '--exclude-harness', '--exclude-excluded-plugins']));
  assert.ok(!liveDefault.linux.includes('workspace-harnesses'));
  assert.ok(!liveDefault.linux.includes('plugin-finops'));
  assert.ok(liveDefault.linux.includes('foundation'));
  assert.ok(liveDefault.linux.includes('plugin-mind'));

  const coreOnly = JSON.parse(runMatrix(['--tier-filter', 'core']));
  assert.equal(coreOnly.linux.length, 13);
  assert.ok(!coreOnly.linux.includes('plugin-mind'));
  assert.deepEqual(coreOnly.macos, [...MACOS_RELEASE1_SHARDS]);

  const pluginOnly = JSON.parse(runMatrix(['--tier-filter', 'plugin']));
  assert.deepEqual(pluginOnly, {
    linux: [
      'plugin-mind',
      'plugin-commit',
      'plugin-agents',
      'plugin-release',
      'plugin-analytics',
      'plugin-ops',
      'plugin-finops',
    ],
    macos: [],
  });
});

test('loadShardsManifest parses shards.yaml and rejects invalid manifests', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-shards-manifest-'));
  try {
    const validPath = path.join(tmpDir, 'shards.yaml');
    fs.writeFileSync(
      validPath,
      [
        'schema: kb.journey-shards/v1',
        'shards:',
        '  - name: alpha',
        '    tier: core',
        '    specs:',
        '      - suites/alpha.journey.yaml',
        '  - name: plugin-beta',
        '    tier: plugin',
        '    plugin: "@kb-labs/beta"',
        '',
      ].join('\n'),
    );
    const parsed = loadShardsManifest(validPath);
    assert.deepEqual(parsed.allShards, ['alpha', 'plugin-beta']);
    assert.deepEqual(parsed.shardTiers, { alpha: 'core', 'plugin-beta': 'plugin' });
    assert.deepEqual(parsed.shardPlugins, { 'plugin-beta': '@kb-labs/beta' });

    const missingTierPath = path.join(tmpDir, 'missing-tier.yaml');
    fs.writeFileSync(missingTierPath, 'shards:\n  - name: orphan\n');
    assert.throws(() => loadShardsManifest(missingTierPath), /invalid tier/);

    const emptyPath = path.join(tmpDir, 'empty.yaml');
    fs.writeFileSync(emptyPath, 'schema: kb.journey-shards/v1\nshards:\n');
    assert.throws(() => loadShardsManifest(emptyPath), /No shards declared/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('selectMatrix skips marketplace.excludedPlugins shards when excludeExcludedPlugins is enabled', () => {
  const excluded = loadExcludedPlugins();
  assert.ok(excluded.has('@kb-labs/finops'));
  assert.equal(SHARD_PLUGINS['plugin-finops'], '@kb-labs/finops');

  const withExcluded = selectMatrix({ osFilter: 'linux', tierFilter: 'plugin', excludeExcludedPlugins: true });
  assert.ok(!withExcluded.linux.includes('plugin-finops'));
  assert.ok(withExcluded.linux.includes('plugin-mind'));
  assert.ok(withExcluded.linux.includes('plugin-commit'));

  const cliFiltered = JSON.parse(
    execFileSync(process.execPath, [SCRIPT_PATH, 'matrix', '--os-filter', 'linux', '--tier-filter', 'plugin', '--exclude-excluded-plugins'], {
      encoding: 'utf8',
    }),
  );
  assert.ok(!cliFiltered.linux.includes('plugin-finops'));
  assert.ok(cliFiltered.linux.includes('plugin-ops'));
});

test('resolveCandidateInstallConfig extracts sealed npm pin and gates /etc/hosts alias safely', () => {
  const empty = resolveCandidateInstallConfig({});
  assert.deepEqual(empty, {
    marketplaceNpmUrl: '',
    registryBindHost: '127.0.0.1',
    registryBindPort: 0,
    registryHostsAlias: '',
    registryPublicOrigin: '',
    platformChannel: 'stable',
    nonNpmSourceKinds: [],
  });

  const dockerPin = resolveCandidateInstallConfig({
    marketplaceDefaults: [
      { id: 'fs', source: { kind: 'npm', url: 'http://verdaccio:4873/' } },
      { id: 'sqlite', source: { kind: 'npm', url: 'http://user:pass@verdaccio:4873?foo=1#bar' } },
      { id: 'signed-plugin', source: { kind: 'registry', url: 'https://registry.example.test' } },
    ],
  });
  assert.deepEqual(dockerPin, {
    marketplaceNpmUrl: 'http://verdaccio:4873',
    registryBindHost: '127.0.0.1',
    registryBindPort: 4873,
    registryHostsAlias: 'verdaccio',
    registryPublicOrigin: 'http://verdaccio:4873',
    platformChannel: 'stable',
    nonNpmSourceKinds: ['registry'],
  });

  const loopbackPin = resolveCandidateInstallConfig({
    marketplaceDefaults: [
      { id: 'fs', source: { kind: 'npm', url: 'http://127.0.0.1:4999/' } },
    ],
  });
  assert.deepEqual(loopbackPin, {
    marketplaceNpmUrl: 'http://127.0.0.1:4999',
    registryBindHost: '127.0.0.1',
    registryBindPort: 4999,
    registryHostsAlias: '',
    registryPublicOrigin: 'http://127.0.0.1:4999',
    platformChannel: 'stable',
    nonNpmSourceKinds: [],
  });

  const localhostPin = resolveCandidateInstallConfig({
    marketplaceDefaults: [
      { id: 'fs', source: { kind: 'npm', url: 'http://localhost:4888' } },
    ],
  });
  assert.equal(localhostPin.registryHostsAlias, '');
  assert.equal(localhostPin.registryBindPort, 4888);
  assert.equal(localhostPin.registryPublicOrigin, 'http://localhost:4888');

  // Public HTTPS / multi-label HTTP / privileged port / IPv6 loopback must never emit a /etc/hosts alias.
  for (const unsafeUrl of [
    'https://registry.npmjs.org',
    'https://verdaccio:4873',
    'http://verdaccio.internal:4873',
    'http://verdaccio:80',
    'http://verdaccio',
    'http://[::1]:4873',
    'http://verdaccio:4873/subpath',
  ]) {
    const cfg = resolveCandidateInstallConfig({
      marketplaceDefaults: [{ id: 'fs', source: { kind: 'npm', url: unsafeUrl } }],
    });
    assert.equal(cfg.registryHostsAlias, '', `must not alias ${unsafeUrl}`);
    assert.equal(cfg.registryPublicOrigin, '', `must not set loopback public origin for ${unsafeUrl}`);
    assert.equal(cfg.registryBindPort, 0, `must keep ephemeral bind port for ${unsafeUrl}`);
    assert.ok(cfg.marketplaceNpmUrl.startsWith('http'), `expected normalized URL for ${unsafeUrl}`);
  }

  assert.throws(
    () => resolveCandidateInstallConfig({
      marketplaceDefaults: [
        { id: 'fs', source: { kind: 'npm', url: 'http://verdaccio:4873' } },
        { id: 'pino', source: { kind: 'npm', url: 'http://mirror:4874' } },
      ],
    }),
    /Multiple distinct pinned Marketplace npm source URLs/,
  );

  assert.throws(() => resolveCandidateInstallConfig(null), /JSON object/);
  assert.throws(() => resolveCandidateInstallConfig([]), /JSON object/);
  assert.throws(
    () => resolveCandidateInstallConfig({
      marketplaceDefaults: [{ id: 'fs', source: { kind: 'npm', url: 'ftp://verdaccio:4873' } }],
    }),
    /Unsupported pinned Marketplace source protocol/,
  );
});

test('CLI candidate-install-config emits json and github-output formats', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-journey-install-cfg-'));
  try {
    const indexPath = path.join(tmpDir, 'release-index.json');
    fs.writeFileSync(
      indexPath,
      JSON.stringify({
        marketplaceDefaults: [
          { id: 'fs', source: { kind: 'npm', url: 'http://verdaccio:4873' } },
        ],
      }),
    );

    const jsonOut = JSON.parse(
      execFileSync(
        process.execPath,
        [SCRIPT_PATH, 'candidate-install-config', '--index', indexPath, '--format', 'json'],
        { encoding: 'utf8' },
      ),
    );
    assert.equal(jsonOut.marketplaceNpmUrl, 'http://verdaccio:4873');
    assert.equal(jsonOut.registryBindPort, 4873);
    assert.equal(jsonOut.registryHostsAlias, 'verdaccio');
    assert.equal(jsonOut.registryPublicOrigin, 'http://verdaccio:4873');
    assert.equal(jsonOut.platformChannel, 'stable');

    const ghOut = execFileSync(
      process.execPath,
      [SCRIPT_PATH, 'candidate-install-config', '--index', indexPath, '--format', 'github-output'],
      { encoding: 'utf8' },
    );
    assert.equal(
      ghOut,
      [
        'marketplace_npm_url=http://verdaccio:4873',
        'registry_bind_host=127.0.0.1',
        'registry_bind_port=4873',
        'registry_hosts_alias=verdaccio',
        'registry_public_origin=http://verdaccio:4873',
        'platform_channel=stable',
        '',
      ].join('\n'),
    );

    assert.throws(
      () => execFileSync(process.execPath, [SCRIPT_PATH, 'candidate-install-config'], { encoding: 'utf8' }),
      /Missing required flag --index/,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('resolveCandidatePlatformChannel resolves canary/stable precedence and provenance', () => {
  assert.equal(
    resolveCandidatePlatformChannel({ channels: { canary: '2.125.0-canary.53377dfe1' } }),
    'canary',
  );
  assert.equal(
    resolveCandidatePlatformChannel({ channels: { stable: '2.125.0' } }),
    'stable',
  );
  assert.equal(
    resolveCandidatePlatformChannel(
      { channels: { stable: '2.125.0', canary: '2.125.0-canary.53377dfe1' } },
      { channel: 'canary' },
    ),
    'canary',
  );
  assert.equal(
    resolveCandidatePlatformChannel({
      channels: { stable: '2.125.0', canary: '2.125.0-canary.53377dfe1' },
    }),
    'stable',
  );
  assert.equal(
    resolveCandidatePlatformChannel({ channels: { stable: '2.125.0' } }, { channel: 'canary' }),
    'stable',
  );
  assert.equal(
    resolveCandidatePlatformChannel({}, { channel: 'canary' }),
    'canary',
  );
  assert.equal(resolveCandidatePlatformChannel({}), 'stable');
  assert.throws(() => resolveCandidatePlatformChannel(null), /JSON object/);
  assert.throws(() => resolveCandidatePlatformChannel([]), /JSON object/);

  const cfg = resolveCandidateInstallConfig(
    { channels: { stable: '2.125.0', canary: '2.125.0-canary.53377dfe1' } },
    { channel: 'canary' },
  );
  assert.equal(cfg.platformChannel, 'canary');
});

test('CLI candidate-install-config honors --provenance in json and github-output modes', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-journey-install-prov-'));
  try {
    const indexPath = path.join(tmpDir, 'release-index.json');
    const provPath = path.join(tmpDir, 'provenance.json');
    fs.writeFileSync(
      indexPath,
      JSON.stringify({
        channels: { stable: '2.125.0', canary: '2.125.0-canary.53377dfe1' },
      }),
    );
    fs.writeFileSync(provPath, JSON.stringify({ channel: 'canary' }));

    const jsonOut = JSON.parse(
      execFileSync(
        process.execPath,
        [SCRIPT_PATH, 'candidate-install-config', '--index', indexPath, '--provenance', provPath, '--format', 'json'],
        { encoding: 'utf8' },
      ),
    );
    assert.equal(jsonOut.platformChannel, 'canary');

    const ghOut = execFileSync(
      process.execPath,
      [SCRIPT_PATH, 'candidate-install-config', '--index', indexPath, '--provenance', provPath, '--format', 'github-output'],
      { encoding: 'utf8' },
    );
    assert.match(ghOut, /^platform_channel=canary$/m);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('kb-journey-create-base-snapshot.sh passes --platform-channel canary, stops host, and passes --sanitize-secrets', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-journey-snap-channel-'));
  try {
    const binDir = path.join(tmpDir, 'bin');
    const candDir = path.join(tmpDir, 'candidate');
    const marketDir = path.join(tmpDir, 'marketplace');
    const snapWork = path.join(tmpDir, 'snap-work');
    const snapTar = path.join(tmpDir, 'base-snapshot.tar');
    const createCallsLog = path.join(tmpDir, 'kb-create-calls.jsonl');
    const journeyCallsLog = path.join(tmpDir, 'kb-journey-calls.jsonl');
    const pkgSrc = path.join(tmpDir, 'pkg-src', 'package');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(path.join(candDir, 'npm'), { recursive: true });
    fs.mkdirSync(marketDir, { recursive: true });
    fs.mkdirSync(pkgSrc, { recursive: true });

    fs.writeFileSync(path.join(pkgSrc, 'package.json'), JSON.stringify({ name: '@kb-labs/stub', version: '2.125.0-canary.deadbeef1' }));
    execFileSync('tar', ['-czf', path.join(candDir, 'npm', 'stub.tgz'), '-C', path.join(tmpDir, 'pkg-src'), 'package']);
    execFileSync('tar', ['-czf', path.join(marketDir, 'market.tgz'), '-C', path.join(tmpDir, 'pkg-src'), 'package']);

    fs.writeFileSync(
      path.join(candDir, 'release-index.json'),
      JSON.stringify({ channels: { canary: '2.125.0-canary.deadbeef1' } }),
    );
    fs.writeFileSync(
      path.join(candDir, 'provenance.json'),
      JSON.stringify({ channel: 'canary' }),
    );

    const kbCreateStub = path.join(binDir, 'kb-create');
    fs.writeFileSync(
      kbCreateStub,
      `#!/usr/bin/env bash
set -euo pipefail
node -e '
  const fs = require("node:fs");
  const path = require("node:path");
  const args = process.argv.slice(2);
  fs.appendFileSync(process.argv[1], JSON.stringify(args) + "\\n");
  if (args[0] === "plan") {
    const idx = args.indexOf("--platform-root");
    const platformRoot = idx !== -1 ? args[idx + 1] : "";
    const chIdx = args.indexOf("--platform-channel");
    const channel = chIdx !== -1 ? args[chIdx + 1] : "stable";
    process.stdout.write(JSON.stringify({
      ok: true,
      data: {
        plan: {
          request: {
            schema: "kb.create/v2",
            platformRoot,
            platform: { channel },
            marketplaceSources: { npmUrl: "http://127.0.0.1:9999" },
            marketplaceInstallSpecs: ["@kb-labs/commit@canary"],
            values: { "gateway.access.mode": "\\"local\\"" },
          },
        },
      },
    }) + "\\n");
  } else if (args[0] === "install") {
    const inputIdx = args.indexOf("--input");
    const req = inputIdx !== -1 ? JSON.parse(fs.readFileSync(args[inputIdx + 1], "utf8")) : {};
    const root = req.platformRoot;
    if (root) {
      const receiptDir = path.join(root, "current", ".kb", "v2");
      fs.mkdirSync(receiptDir, { recursive: true });
      fs.writeFileSync(path.join(receiptDir, "receipt.json"), "{}");
    }
  }
' ${JSON.stringify(createCallsLog)} "$@"
`,
      { mode: 0o755 },
    );

    const kbJourneyStub = path.join(binDir, 'kb-journey');
    fs.writeFileSync(
      kbJourneyStub,
      `#!/usr/bin/env bash
set -euo pipefail
node -e '
  const fs = require("node:fs");
  fs.appendFileSync(process.argv[1], JSON.stringify(process.argv.slice(2)) + "\\n");
' ${JSON.stringify(journeyCallsLog)} "$@"
if [[ "\${1:-}" == "snapshot" && "\${2:-}" == "create" ]]; then
  out=""
  shift 2
  while [[ $# -gt 0 ]]; do
    if [[ "$1" == "--out" ]]; then
      out="$2"
      shift 2
    else
      shift
    fi
  done
  mkdir -p "$out"
  echo '{}' > "$out.manifest.json"
fi
echo '{"ok":true}'
`,
      { mode: 0o755 },
    );

    execFileSync('bash', ['scripts/ci/kb-journey-create-base-snapshot.sh'], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        BIN_DIR: binDir,
        CANDIDATE_DIR: candDir,
        MARKETPLACE_DIR: marketDir,
        SNAP_WORK: snapWork,
        SNAP_TAR: snapTar,
      },
      stdio: 'pipe',
    });

    const createCalls = fs.readFileSync(createCallsLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const planCall = createCalls.find((c) => c[0] === 'plan');
    const installCall = createCalls.find((c) => c[0] === 'install');
    const stopCall = createCalls.find((c) => c[0] === 'stop');
    assert.ok(planCall, `expected plan call in ${JSON.stringify(createCalls)}`);
    assert.ok(installCall, `expected install call in ${JSON.stringify(createCalls)}`);
    assert.ok(stopCall, `expected stop call in ${JSON.stringify(createCalls)}`);
    const channelIdx = planCall.indexOf('--platform-channel');
    assert.notEqual(channelIdx, -1, `expected --platform-channel in argv: ${JSON.stringify(planCall)}`);
    assert.equal(planCall[channelIdx + 1], 'canary');
    const inputIdx = installCall.indexOf('--input');
    assert.notEqual(inputIdx, -1, `expected --input in install argv: ${JSON.stringify(installCall)}`);
    const req = JSON.parse(fs.readFileSync(installCall[inputIdx + 1], 'utf8'));
    assert.equal(req.marketplaceSources, undefined);
    assert.equal(req.platform.channel, 'canary');
    const sources = JSON.parse(req.values['marketplace.sources']);
    assert.equal(sources.length, 1);
    assert.equal(sources[0].kind, 'npm');

    const journeyCalls = fs.readFileSync(journeyCallsLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const snapCreateCall = journeyCalls.find((c) => c[0] === 'snapshot' && c[1] === 'create');
    assert.ok(snapCreateCall, `expected snapshot create call in ${JSON.stringify(journeyCalls)}`);
    assert.ok(snapCreateCall.includes('--sanitize-secrets'), `expected --sanitize-secrets in ${JSON.stringify(snapCreateCall)}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('buildNpmOnlyInstallRequest parses NDJSON plans, strips marketplaceSources, and sets stringified marketplace.sources', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-npm-only-req-'));
  try {
    const planPath = path.join(tmpDir, 'plan.ndjson');
    const outPath = path.join(tmpDir, 'request.json');
    fs.writeFileSync(
      planPath,
      [
        JSON.stringify({ event: 'progress', message: 'resolving' }),
        JSON.stringify({
          ok: true,
          data: {
            plan: {
              request: {
                platformRoot: '/tmp/platform',
                platform: { channel: 'canary' },
                marketplaceSources: {
                  registryUrl: 'https://api.kblabs.ru/api/v1/registry',
                  npmUrl: 'http://127.0.0.1:49999',
                },
                marketplaceInstallSpecs: ['@kb-labs/commit@canary'],
                values: { 'gateway.access.mode': '"local"' },
              },
            },
          },
        }),
      ].join('\n') + '\n',
    );

    const request = buildNpmOnlyInstallRequest({
      planPath,
      npmUrl: 'http://127.0.0.1:49999/',
      outPath,
    });
    assert.equal(request.schema, 'kb.create/v2');
    assert.equal('marketplaceSources' in request, false);
    assert.equal(request.values['gateway.access.mode'], '"local"');
    assert.deepEqual(JSON.parse(request.values['marketplace.sources']), [
      { kind: 'npm', url: 'http://127.0.0.1:49999' },
    ]);

    const onDisk = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    assert.deepEqual(onDisk, request);

    const singleOutPath = path.join(tmpDir, 'single-request.json');
    execFileSync(
      process.execPath,
      [
        SCRIPT_PATH,
        'build-npm-only-install-request',
        '--plan',
        planPath,
        '--npm-url',
        'http://127.0.0.1:49998',
        '--out',
        singleOutPath,
      ],
      { encoding: 'utf8' },
    );
    const cliReq = JSON.parse(fs.readFileSync(singleOutPath, 'utf8'));
    assert.deepEqual(JSON.parse(cliReq.values['marketplace.sources']), [
      { kind: 'npm', url: 'http://127.0.0.1:49998' },
    ]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('restoreCandidateRegistrySources restores registry entries idempotently, no-ops without registry entries, and fails closed', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-restore-reg-'));
  try {
    const indexPath = path.join(tmpDir, 'release-index.json');
    const platformRoot = path.join(tmpDir, 'platform');
    const generatedConfigPath = path.join(platformRoot, 'current', '.kb', 'generated', 'platform.json');
    fs.mkdirSync(path.dirname(generatedConfigPath), { recursive: true });

    const registryEntry = {
      kind: 'registry',
      url: 'https://api.kblabs.ru/api/v1/registry',
      signingPublicKey: '-----BEGIN PUBLIC KEY-----\nTEST\n-----END PUBLIC KEY-----\n',
    };
    const npmEntry = { kind: 'npm', url: 'http://127.0.0.1:49999' };

    fs.writeFileSync(
      indexPath,
      JSON.stringify({
        platforms: [
          {
            version: '2.125.0-canary.abc123456',
            config: [
              {
                id: 'marketplace.sources',
                path: '/marketplace/sources',
                default: JSON.stringify([registryEntry, npmEntry]),
              },
            ],
          },
        ],
      }),
    );
    fs.writeFileSync(
      generatedConfigPath,
      JSON.stringify({ marketplace: { sources: [npmEntry] } }, null, 2),
    );

    const first = restoreCandidateRegistrySources({ indexPath, platformRoot });
    assert.equal(first.restored, 1);
    assert.deepEqual(first.filesUpdated, [generatedConfigPath]);
    const updated = JSON.parse(fs.readFileSync(generatedConfigPath, 'utf8'));
    assert.deepEqual(updated.marketplace.sources, [registryEntry, npmEntry]);

    // Idempotent second call does not duplicate.
    const second = restoreCandidateRegistrySources({ indexPath, platformRoot });
    assert.equal(second.restored, 0);
    assert.deepEqual(second.filesUpdated, []);
    const afterSecond = JSON.parse(fs.readFileSync(generatedConfigPath, 'utf8'));
    assert.deepEqual(afterSecond.marketplace.sources, [registryEntry, npmEntry]);

    // No-op when release-index.json has no registry entries.
    const noRegIndex = path.join(tmpDir, 'no-reg-index.json');
    fs.writeFileSync(noRegIndex, JSON.stringify({ platforms: [{ config: [] }] }));
    assert.deepEqual(
      restoreCandidateRegistrySources({ indexPath: noRegIndex, platformRoot: path.join(tmpDir, 'missing') }),
      { restored: 0, filesUpdated: [] },
    );

    // Fails closed when registry entries exist in index but generated config is missing.
    assert.throws(
      () => restoreCandidateRegistrySources({ indexPath, platformRoot: path.join(tmpDir, 'missing') }),
      /no config file containing marketplace\.sources/,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
