import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { releaseFlowRoots } from './release-flow-roots.mjs';
import { readPlatformReleaseConfig, releaseFlowRootPackages } from './platform-release-config.mjs';

const script = fileURLToPath(new URL('./release-flow-roots.mjs', import.meta.url));
const configPath = fileURLToPath(new URL('../config/platform-release.jsonc', import.meta.url));
const platformReleaseConfig = readPlatformReleaseConfig(configPath);

test('the platform flow roots come from production release configuration', () => {
  const roots = releaseFlowRoots({ configPath, flow: 'platform' });
  for (const name of ['@kb-labs/cli-bin', '@kb-labs/core-workspace', '@kb-labs/host-agent-app', '@kb-labs/core-runtime', '@kb-labs/sdk', '@kb-labs/gateway-app', '@kb-labs/core-state-daemon']) {
    assert.ok(roots.includes(name), `${name} is a root of the platform flow`);
  }
  assert.equal(new Set(roots).size, roots.length, 'roots are unique');
  assert.ok(!roots.some(name => name.includes('web-site') || name.includes('docs-site')), 'product apps are never roots');
  assert.ok(!roots.some(name => name.startsWith('@kb-labs/adapters-')), 'Marketplace adapters are not platform roots');
});

test('Marketplace build roots are configured adapter and product plugin roots', () => {
  const roots = releaseFlowRoots({ configPath, flow: 'marketplace' });
  for (const name of platformReleaseConfig.marketplacePackages) assert.ok(roots.includes(name), `${name} root is included`);
  for (const name of platformReleaseConfig.marketplacePlugins) assert.ok(roots.includes(name), `${name} plugin root is included`);
  assert.ok(roots.includes('@kb-labs/adapters-fs'));
  assert.ok(roots.includes('@kb-labs/commit'));
  assert.ok(roots.includes('@kb-labs/shared-http'), 'the adapter transport closure is included in the Marketplace stage');
  assert.ok(roots.includes('@kb-labs/core-runtime'), 'shared runtime dependencies may appear in both package sets');
  assert.ok(!roots.includes('@kb-labs/e2e-analytics-emitter'), 'Journey-only plugin fixtures are not Marketplace roots');
  assert.equal(new Set(roots).size, roots.length);
});

test('platform roots exclude Marketplace adapters and plugins while retaining shared platform roots', () => {
  const roots = releaseFlowRootPackages({
    platformMembers: ['@kb-labs/platform-feature'],
    platformServices: { api: '@kb-labs/platform-api' },
    adapters: { storage: '@kb-labs/marketplace-fs' },
  });

  assert.ok(roots.includes('@kb-labs/platform-api'));
  assert.ok(roots.includes('@kb-labs/platform-feature'));
  assert.ok(!roots.includes('@kb-labs/marketplace-fs'), 'adapter pins must not become platform artifact roots');
  assert.ok(!roots.includes('@kb-labs/marketplace-plugin'), 'Journey/plugin metadata must not become a platform artifact root');
  assert.ok(roots.includes('@kb-labs/core-runtime'), 'the platform root remains included');
});

test('an undeclared flow exits non-zero and lists the declared flows', () => {
  const result = spawnSync(process.execPath, [script, 'no-such-flow'], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /"no-such-flow" is not declared/);
  assert.match(result.stderr, /declared flows: marketplace, platform/);
});

test('the command prints the roots as one comma-separated line for --packages', () => {
  const result = spawnSync(process.execPath, [script, 'platform'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const names = result.stdout.trim().split(',');
  assert.ok(names.includes('@kb-labs/cli-bin'));
  assert.deepEqual(names, releaseFlowRoots({ configPath, flow: 'platform' }));
});
