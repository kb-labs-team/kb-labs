import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadPnpmSecurityPolicy, verifyPnpmSecurityPolicy } from './sync-pnpm-security-policy.mjs';

function makeFixtureRepo({
  workspaceYaml,
  installerTs,
  pnpmGo,
}) {
  const root = mkdtempSync(join(tmpdir(), 'kb-pnpm-policy-'));
  mkdirSync(join(root, 'scripts/ci'), { recursive: true });
  mkdirSync(join(root, 'core/extension-store/src'), { recursive: true });
  mkdirSync(join(root, 'tools/kb-create/v2/artifacts'), { recursive: true });
  writeFileSync(
    join(root, 'scripts/ci/pnpm-security-policy.json'),
    readFileSync(new URL('./pnpm-security-policy.json', import.meta.url), 'utf8'),
  );
  writeFileSync(join(root, 'pnpm-workspace.yaml'), workspaceYaml);
  writeFileSync(join(root, 'core/extension-store/src/pnpm-installer.ts'), installerTs);
  writeFileSync(join(root, 'tools/kb-create/v2/artifacts/pnpm.go'), pnpmGo);
  return root;
}

const validWorkspace = `minimumReleaseAge: 10080
strictDepBuilds: true
blockExoticSubdeps: true
allowBuilds:
  '@parcel/watcher': true
  '@swc/core': true
  better-sqlite3: true
  esbuild: true
  unrs-resolver: true
`;

const validInstaller = `
const installArgs = ['install', '--ignore-scripts', '--store-dir', casDir];
const yaml = \`autoInstallPeers: false
minimumReleaseAge: 10080
strictDepBuilds: true
blockExoticSubdeps: true
trustPolicy: no-downgrade
allowBuilds: {}
\`;
`;

const validGo = `
buf.WriteString("autoInstallPeers: false\\n")
buf.WriteString("minimumReleaseAge: 10080\\n")
buf.WriteString("strictDepBuilds: true\\n")
buf.WriteString("blockExoticSubdeps: true\\n")
`;

// case: S-386.1
test('repository pnpm security policy matches all enforced surfaces', async () => {
  const repoRoot = join(new URL('../..', import.meta.url).pathname);
  const result = await verifyPnpmSecurityPolicy({ cwd: repoRoot });
  assert.equal(result.ok, true, result.errors.join('\n'));
  assert.deepEqual(result.errors, []);
});

// case: S-386.1
test('fails when root workspace, synthetic installer, or kb-create pnpm config drifts', async () => {
  const root = makeFixtureRepo({
    workspaceYaml: 'minimumReleaseAge: 0\nstrictDepBuilds: false\nblockExoticSubdeps: false\nallowBuilds: {}\n',
    installerTs: 'autoInstallPeers: true\n',
    pnpmGo: 'buf.WriteString("autoInstallPeers: false\\n")\n',
  });
  try {
    const result = await verifyPnpmSecurityPolicy({ cwd: root });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.includes('pnpm-workspace.yaml: expected minimumReleaseAge=10080')));
    assert.ok(result.errors.some((e) => e.includes('pnpm-workspace.yaml: expected strictDepBuilds=true')));
    assert.ok(result.errors.some((e) => e.includes('pnpm-workspace.yaml: expected blockExoticSubdeps=true')));
    assert.ok(result.errors.some((e) => e.includes('pnpm-workspace.yaml: allowBuilds missing boolean entry for esbuild')));
    assert.ok(result.errors.some((e) => e.includes('pnpm-installer.ts: missing "trustPolicy: no-downgrade"')));
    assert.ok(result.errors.some((e) => e.includes('pnpm-installer.ts: missing "\'--ignore-scripts\'"')));
    assert.ok(result.errors.some((e) => e.includes('pnpm.go: missing "minimumReleaseAge: 10080"')));
    assert.ok(result.errors.some((e) => e.includes('pnpm.go: missing "strictDepBuilds: true"')));
    assert.ok(result.errors.some((e) => e.includes('pnpm.go: missing "blockExoticSubdeps: true"')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// case: S-386.1
test('accepts synchronized fixture and validates policy schema', async () => {
  const root = makeFixtureRepo({
    workspaceYaml: validWorkspace,
    installerTs: validInstaller,
    pnpmGo: validGo,
  });
  try {
    const result = await verifyPnpmSecurityPolicy({ cwd: root });
    assert.equal(result.ok, true, result.errors.join('\n'));
    assert.throws(() => loadPnpmSecurityPolicy('{"minimumReleaseAge":-1}'), /minimumReleaseAge/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
