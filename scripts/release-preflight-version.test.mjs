import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import {
  canaryMarketplaceVersion,
  rewriteCanaryPlanVersions,
  stampCanaryMarketplacePackageVersions,
} from './release-preflight-version.mjs';

const require = createRequire(new URL('../tools/kb-create/scripts/deliver-marketplace-candidate.mjs', import.meta.url));
const semver = require('semver');

test('rewriteCanaryPlanVersions handles normal and leading-zero SHA prefixes', () => {
  const plan = { packages: [{ name: '@kb-labs/cli-bin', nextVersion: '2.123.0-canary.old' }] };
  rewriteCanaryPlanVersions(plan, '464944eb82f01b43e1667941c89a2f57a6e630e0', 'candidate');
  assert.equal(plan.packages[0].nextVersion, '2.123.0-canary.464944eb8');

  const leadingZero = { packages: [{ name: '@kb-labs/cli-bin', nextVersion: '2.123.0-canary.old' }] };
  rewriteCanaryPlanVersions(leadingZero, '012345678abcdef', 'candidate');
  assert.equal(leadingZero.packages[0].nextVersion, '2.123.0-canary.sha012345678');

  const preflight = { packages: [{ name: '@kb-labs/cli-bin', nextVersion: '2.123.0-canary.old' }] };
  rewriteCanaryPlanVersions(preflight, '464944eb82f01b43e1667941c89a2f57a6e630e0', 'preflight');
  assert.equal(preflight.packages[0].nextVersion, '2.123.0-preflight.sha464944eb8');
});

test('canaryMarketplaceVersion bumps patch+1 with canary prerelease isolation', () => {
  const candidate = canaryMarketplaceVersion('2.121.0', '464944eb82f01b43e1667941c89a2f57a6e630e0', 'candidate');
  assert.equal(candidate, '2.121.1-canary.464944eb8');
  assert.equal(semver.gt(candidate, '2.121.0'), true);
  assert.equal(semver.lt(candidate, '2.121.1'), true);
  assert.equal(semver.satisfies(candidate, '^2.121.0', { includePrerelease: true }), true);

  assert.equal(
    canaryMarketplaceVersion('2.121.0-canary.oldsha', '012345678abcdef', 'candidate'),
    '2.121.1-canary.sha012345678',
  );
  assert.equal(
    canaryMarketplaceVersion('2.121.0', '464944eb82f01b43e1667941c89a2f57a6e630e0', 'preflight'),
    '2.121.1-preflight.sha464944eb8',
  );
  assert.throws(() => canaryMarketplaceVersion('invalid', '464944eb8', 'candidate'), /Invalid SemVer/);
});

test('stampCanaryMarketplacePackageVersions stamps Marketplace closure, skips platform packages, and keeps workspace ranges', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-canary-mkt-stamp-'));
  try {
    const writePkg = (rel, json) => {
      const dir = path.join(root, rel);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'package.json'), `${JSON.stringify(json, null, 2)}\n`);
    };
    const configPath = path.join(root, 'platform-release.jsonc');
    fs.writeFileSync(configPath, JSON.stringify({
      platform: {
        adapters: {
          demo: '@kb-labs/adapters-demo',
        },
      },
      marketplace: {
        sources: [{ id: 'official', kind: 'npm', url: 'https://npm.kblabs.ru' }],
        packages: ['@kb-labs/adapters-demo'],
        plugins: ['@kb-labs/plugin-demo'],
      },
      profiles: [{
        id: 'default',
        products: {
          release: {
            flows: {
              platform: {
                platformMembers: ['@kb-labs/core-platform'],
              },
            },
          },
        },
      }],
    }, null, 2));

    writePkg('adapters/demo', {
      name: '@kb-labs/adapters-demo',
      version: '2.121.0',
      dependencies: {
        '@kb-labs/core-platform': 'workspace:*',
        '@kb-labs/mkt-helper': 'workspace:*',
      },
    });
    writePkg('plugins/demo', {
      name: '@kb-labs/plugin-demo',
      version: '2.121.0',
      dependencies: {
        '@kb-labs/core-platform': 'workspace:*',
      },
    });
    writePkg('shared/mkt-helper', {
      name: '@kb-labs/mkt-helper',
      version: '2.121.0',
    });
    writePkg('core/platform', {
      name: '@kb-labs/core-platform',
      version: '2.123.0-canary.464944eb8',
    });

    const stamped = stampCanaryMarketplacePackageVersions({
      repoRoot: root,
      commitSha: '464944eb82f01b43e1667941c89a2f57a6e630e0',
      mode: 'candidate',
      platformPackages: new Set(['@kb-labs/core-platform']),
      configPath,
    });

    assert.deepEqual(
      stamped.map(item => [item.name, item.previousVersion, item.nextVersion]),
      [
        ['@kb-labs/adapters-demo', '2.121.0', '2.121.1-canary.464944eb8'],
        ['@kb-labs/mkt-helper', '2.121.0', '2.121.1-canary.464944eb8'],
        ['@kb-labs/plugin-demo', '2.121.0', '2.121.1-canary.464944eb8'],
      ],
    );

    const adapterPkg = JSON.parse(fs.readFileSync(path.join(root, 'adapters/demo/package.json'), 'utf8'));
    assert.equal(adapterPkg.version, '2.121.1-canary.464944eb8');
    assert.equal(adapterPkg.dependencies['@kb-labs/core-platform'], 'workspace:*');
    assert.equal(adapterPkg.dependencies['@kb-labs/mkt-helper'], 'workspace:*');

    const platformPkg = JSON.parse(fs.readFileSync(path.join(root, 'core/platform/package.json'), 'utf8'));
    assert.equal(platformPkg.version, '2.123.0-canary.464944eb8');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
