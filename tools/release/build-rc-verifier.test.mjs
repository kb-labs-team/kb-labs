import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cliEsbuildPath, prepareContext, validatePins } from './build-rc-verifier.mjs';

const base = 'docker.io/library/node@sha256:' + 'a'.repeat(64);
const ghDigest = createHash('sha256').update('fixture').digest('hex');

test('rejects floating runtime images, malformed pins and substituted gh bytes', t => {
  for (const ref of ['node:24', 'node@sha256:11', base + ' AS other', 'registry.example/node@sha256:' + 'a'.repeat(64)]) {
    assert.throws(() => validatePins(ref, ghDigest));
  }
  assert.throws(() => validatePins(base, ''));
  const tmp = mkdtempSync(join(tmpdir(), 'rc-img-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const gh = join(tmp, 'gh');
  writeFileSync(gh, 'different');
  assert.throws(() => prepareContext(join(tmp, 'context'), base, gh, ghDigest), /gh checksum/);
});

// case: S-377.3
test('isolated verifier context runs the artifact tests without workspace imports', t => {
  const tmp = mkdtempSync(join(tmpdir(), 'rc-img-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const gh = join(tmp, 'gh');
  writeFileSync(gh, 'fixture');
  const context = join(tmp, 'context');
  prepareContext(context, base, gh, ghDigest);
  assert.equal(existsSync(join(context, 'app/.kb/kb.config.json')), false);
  assert.equal(existsSync(join(context, 'app/.git')), false);
  for (const module of ['verify-rc-phase.mjs', 'verify-rc-evidence.mjs']) {
    assert.equal(existsSync(join(context, 'app/.kb/workflows/scripts', module)), true, module);
  }
  execFileSync(process.execPath, ['--test', '.kb/workflows/scripts/verify-rc-payloads.test.mjs',
    '.kb/workflows/scripts/verify-rc-oci.test.mjs', 'tools/release/verify-oci-sidecar.test.mjs'],
    { cwd: join(context, 'app'), env: { PATH: process.env.PATH }, stdio: 'inherit' });
});

test('uses the CLI package esbuild shim and rejects missing or mismatched versions without fallback', t => {
  const tmp = mkdtempSync(join(tmpdir(), 'rc-build-tool-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  for (const prefix of ['', 'cli/bin']) mkdirSync(join(tmp, prefix, 'node_modules/.bin'), { recursive: true });
  writeFileSync(join(tmp, 'node_modules/.bin/esbuild'), '#!/bin/sh\necho 0.28.1\n', { mode: 0o755 });
  assert.throws(() => cliEsbuildPath(tmp, '0.28.1'), { code: 'ENOENT' });
  const cli = join(tmp, 'cli/bin/node_modules/.bin/esbuild');
  writeFileSync(cli, '#!/bin/sh\necho 0.28.1\n', { mode: 0o755 });
  assert.equal(cliEsbuildPath(tmp, '0.28.1'), cli);
  assert.throws(() => cliEsbuildPath(tmp, '0.28.2'), /esbuild version/);
});
