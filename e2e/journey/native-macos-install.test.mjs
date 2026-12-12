import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  cases, nativeInstallCommands, nativeCaseReport, redactCommandOutput,
  verifyMarketplaceInstall, verifyNativeReleaseCandidateIdentity,
} from './native-macos-install.mjs';

test('native Marketplace journey uses the kb-create managed launcher for the installed platform', () => {
  assert.deepEqual(cases, []);
  const commands = nativeInstallCommands({
    workspace: '/workspace',
    tempRoot: '/tmp/native',
    platformRoot: '/tmp/platform',
    registryUrl: 'http://127.0.0.1:49183',
    binarySource: 'http://127.0.0.1:49184',
  });
  const install = commands[1];
  assert.equal(install.args[install.args.indexOf('--platform-root') + 1], '/tmp/platform');
  assert.equal(install.args[install.args.indexOf('--binary-source') + 1], 'http://127.0.0.1:49184');
  assert.equal(commands[2].command, '/tmp/native/kb');
  assert.equal(commands[2].cwd, '/tmp/native');
  assert.ok(commands.slice(2).every(command => command.cwd === '/tmp/native'));
  assert.ok(commands.some(command => command.command === '/tmp/native/kb'
    && command.args.join(' ') === 'commit --help'));
  assert.ok(commands.some(command => command.command === '/tmp/native/kb'
    && command.args.join(' ') === 'marketplace plugins doctor --scope platform --json'));
  assert.ok(!commands.some(command => command.args.join(' ') === 'qa cases list --json'));
});

test('native command logs redact secret environment values and secret fields', () => {
  const token = 'native-journey-secret-token-12345';
  const output = redactCommandOutput(JSON.stringify({
    authorization: `Bearer ${token}`,
    gateway: { bootstrapPassword: token },
    text: `TOKEN=${token}`,
  }), { JOURNEY_TOKEN: token });
  assert.doesNotMatch(output, new RegExp(token));
  assert.match(output, /\[REDACTED\]/);
});

test('native Marketplace check accepts the kb-create receipt contract and pinned Corepack package', () => {
  const installRoot = mkdtempSync(path.join(os.tmpdir(), 'native-macos-contract-'));
  try {
    const version = '2.120.1';
    const receiptPath = path.join(installRoot, 'current/.kb/v2/receipt.json');
    const entryPath = path.join(installRoot, 'state/home/store/entries/@kb-labs+commit@2.120.1/entry.json');
    const pnpmPath = path.join(installRoot, 'state/home/store/cas/.corepack/v1/pnpm/11.4.0/package.json');
    mkdirSync(path.dirname(receiptPath), { recursive: true });
    mkdirSync(path.dirname(entryPath), { recursive: true });
    mkdirSync(path.dirname(pnpmPath), { recursive: true });
    writeFileSync(receiptPath, JSON.stringify({ marketplaceInstalls: [{
      id: '@kb-labs/commit', spec: '@kb-labs/commit', version, source: 'npm',
    }] }));
    writeFileSync(entryPath, '{}');
    writeFileSync(pnpmPath, JSON.stringify({ name: 'pnpm', version: '11.4.0' }));

    assert.doesNotThrow(() => verifyMarketplaceInstall(installRoot));
  } finally {
    rmSync(installRoot, { recursive: true, force: true });
  }
});

test('native macOS smoke binds the candidate but does not publish product Journey claims', () => {
  const indexBytes = Buffer.from('{"schema":"kb.create.release-index/v1"}\n');
  const indexSha256 = createHash('sha256').update(indexBytes).digest('hex');
  const identity = verifyNativeReleaseCandidateIdentity({
    expectedSourceCommit: 'a'.repeat(40),
    actualSourceCommit: 'a'.repeat(40),
    expectedReleaseIndexSha256: indexSha256,
    releaseIndexBytes: indexBytes,
  });
  const report = nativeCaseReport('FAIL', 'fixture failure', identity);
  assert.equal(report.case_run.mode, 'supplemental');
  assert.deepEqual(report.case_run.claims, []);

  assert.deepEqual(report.case_run.profile, { os: 'darwin', surface: 'native-installed-cli' });
  assert.deepEqual(report.case_run.releaseCandidate, identity);
  assert.deepEqual(report.case_run.claims, []);
});

test('native macOS candidate identity rejects source or sealed index mismatch', () => {
  const indexBytes = Buffer.from('{"schema":"kb.create.release-index/v1"}\n');
  const indexSha256 = createHash('sha256').update(indexBytes).digest('hex');
  assert.throws(() => verifyNativeReleaseCandidateIdentity({
    expectedSourceCommit: 'a'.repeat(40),
    actualSourceCommit: 'b'.repeat(40),
    expectedReleaseIndexSha256: indexSha256,
    releaseIndexBytes: indexBytes,
  }), /source commit/);
  assert.throws(() => verifyNativeReleaseCandidateIdentity({
    expectedSourceCommit: 'a'.repeat(40),
    actualSourceCommit: 'a'.repeat(40),
    expectedReleaseIndexSha256: 'c'.repeat(64),
    releaseIndexBytes: indexBytes,
  }), /release index/);
});

// case: S-285.7
test('native install sends configured loopback binary source alongside the npm registry', () => {
  const install = nativeInstallCommands({
    workspace: '/workspace', tempRoot: '/tmp/native', platformRoot: '/tmp/platform',
    registryUrl: 'http://127.0.0.1:49183', binarySource: 'http://127.0.0.1:49184',
  })[1];
  assert.equal(install.args[install.args.indexOf('--registry') + 1], 'http://127.0.0.1:49183');
  assert.equal(install.args[install.args.indexOf('--binary-source') + 1], 'http://127.0.0.1:49184');
});
