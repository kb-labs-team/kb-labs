import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const binary = process.env.KB_DEVKIT_BIN;

test('kb-devkit affected accepts the filtered JSON path manifest used by CI', { skip: !binary }, () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'affected-cli-json-'));
  try {
    const manifest = path.join(directory, 'paths.json');
    writeFileSync(manifest, JSON.stringify(['core/tenant/src/index.ts']));
    const result = spawnSync(binary, ['--config', 'devkit.yaml', 'affected', '--changed-files-file', manifest, '--json'], {
      cwd: process.cwd(), encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.ok(Array.isArray(payload.data?.buildPackages), 'real CLI must return buildPackages');

    writeFileSync(manifest, 'core/tenant/src/index.ts\n');
    const malformed = spawnSync(binary, ['--config', 'devkit.yaml', 'affected', '--changed-files-file', manifest, '--json'], {
      cwd: process.cwd(), encoding: 'utf8',
    });
    assert.notEqual(malformed.status, 0, 'newline-delimited paths must be rejected instead of silently changing scope');
    assert.match(malformed.stderr, /parse changed-file manifest/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
