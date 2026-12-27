import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { verifyAgainstRegistry } from '../../src/core/verdaccio-verify.js';
import {
  createFixtureTarball,
  createLoopbackRegistry,
  installPathShim,
  type LoopbackServer,
} from './helpers/fixture-helpers.js';

interface PackScenario {
  failBeforeSuccess?: number;
  alwaysFail?: boolean;
  stderr?: string;
  tarballPath?: string;
  defaultTarballPath?: string;
  callsLogPath: string;
}

let tmpDir: string;
let validTarball: string;
let tamperedTarball: string;
let brokenMainTarball: string;
let stateFile: string;
let callsLogPath: string;
let restorePath: () => void;
let server: LoopbackServer | undefined;

function writePackScenario(scenario: Omit<PackScenario, 'callsLogPath'>): void {
  writeFileSync(
    stateFile,
    JSON.stringify({
      attempts: 0,
      defaultTarballPath: validTarball,
      callsLogPath,
      ...scenario,
    }),
    'utf-8',
  );
}

function readPackCalls(): string[][] {
  try {
    return readFileSync(callsLogPath, 'utf-8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line) as string[]);
  } catch {
    return [];
  }
}

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'kb-verdaccio-verify-test-'));
  validTarball = join(tmpDir, 'fixture-1.0.0.tgz');
  tamperedTarball = join(tmpDir, 'tampered-1.0.0.tgz');
  brokenMainTarball = join(tmpDir, 'broken-main-1.0.0.tgz');
  stateFile = join(tmpDir, 'pack-state.json');
  callsLogPath = join(tmpDir, 'pack-calls.jsonl');

  createFixtureTarball(validTarball, { name: '@kb-labs/fixture', version: '1.0.0' });
  createFixtureTarball(tamperedTarball, {
    name: '@kb-labs/fixture',
    version: '1.0.0',
    files: { 'dist/index.js': 'export const tampered = true;\n' },
  });
  createFixtureTarball(brokenMainTarball, {
    name: '@kb-labs/fixture',
    version: '1.0.0',
    main: 'dist/missing.js',
  });

  writePackScenario({});

  restorePath = installPathShim(
    join(tmpDir, 'bin'),
    'npm',
    `
const { appendFileSync, copyFileSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const args = process.argv.slice(2);
const statePath = ${JSON.stringify(stateFile)};
const state = JSON.parse(readFileSync(statePath, 'utf-8'));
if (args[0] === 'pack') {
  appendFileSync(state.callsLogPath, JSON.stringify(args) + '\\n');
  state.attempts = (state.attempts || 0) + 1;
  writeFileSync(statePath, JSON.stringify(state), 'utf-8');
  if (state.alwaysFail || (state.failBeforeSuccess && state.attempts <= state.failBeforeSuccess)) {
    process.stderr.write(state.stderr || 'npm error notarget');
    process.exit(1);
  }
  const destIdx = args.indexOf('--pack-destination');
  const destDir = destIdx >= 0 ? args[destIdx + 1] : process.cwd();
  const srcTarball = state.tarballPath || state.defaultTarballPath;
  copyFileSync(srcTarball, join(destDir, 'fixture-1.0.0.tgz'));
  process.exit(0);
}
process.exit(1);
`,
  );
});

afterEach(async () => {
  restorePath();
  if (server) {
    await server.close();
    server = undefined;
  }
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('verifyAgainstRegistry', () => {
  it('fails immediately, without attempting npm pack, when the package is not found on the registry', async () => {
    server = await createLoopbackRegistry((_req, res) => {
      res.writeHead(404);
      res.end();
    });

    const results = await verifyAgainstRegistry(
      [{ name: '@kb-labs/fixture', version: '1.0.0', path: tmpDir }],
      { registry: server.url },
    );

    expect(results).toHaveLength(1);
    expect(results[0]!.success).toBe(false);
    expect(results[0]!.issues[0]).toContain('was not found on');
    expect(readPackCalls()).toHaveLength(0);
  });

  it('uses the delivery-owned visibility deadline rather than a fixed retry budget', async () => {
    let headCalls = 0;
    server = await createLoopbackRegistry((_req, res) => {
      headCalls += 1;
      res.writeHead(headCalls < 3 ? 404 : 200);
      res.end();
    });

    const results = await verifyAgainstRegistry(
      [{ name: '@kb-labs/fixture', version: '1.0.0', path: tmpDir }],
      { registry: server.url, retries: 0, visibilityDeadlineMs: 1_000, retryDelaysMs: [0] },
    );

    expect(headCalls).toBe(3);
    expect(results[0]!.success).toBe(true);
  });

  it('pulls the tarball back via npm pack against the given registry once confirmed published', async () => {
    server = await createLoopbackRegistry((_req, res) => {
      res.writeHead(200);
      res.end();
    });

    const results = await verifyAgainstRegistry(
      [{ name: '@kb-labs/fixture', version: '1.0.0', path: tmpDir }],
      { registry: server.url, timeout: 5000 },
    );

    expect(results[0]!.success).toBe(true);
    const packCalls = readPackCalls();
    expect(packCalls).toHaveLength(1);
    expect(packCalls[0]).toEqual(expect.arrayContaining(['pack', '@kb-labs/fixture@1.0.0', '--registry', server.url]));
  });

  it('reports a failure when npm pack cannot retrieve the package from the registry', async () => {
    server = await createLoopbackRegistry((_req, res) => {
      res.writeHead(200);
      res.end();
    });
    writePackScenario({ alwaysFail: true, stderr: '404 Not Found' });

    const results = await verifyAgainstRegistry(
      [{ name: '@kb-labs/fixture', version: '1.0.0', path: tmpDir }],
      { registry: server.url },
    );

    expect(results[0]!.success).toBe(false);
    expect(results[0]!.issues[0]).toContain('Could not pull');
  });

  it('retries npm pack (not just the published-visibility check) before giving up', async () => {
    server = await createLoopbackRegistry((_req, res) => {
      res.writeHead(200);
      res.end();
    });
    writePackScenario({ failBeforeSuccess: 2, stderr: 'npm error notarget' });

    const results = await verifyAgainstRegistry(
      [{ name: '@kb-labs/fixture', version: '1.0.0', path: tmpDir }],
      { registry: server.url, retries: 5, retryDelaysMs: [0, 0, 0, 0, 0] },
    );

    expect(readPackCalls()).toHaveLength(3);
    expect(results[0]!.success).toBe(true);
  });

  it('retries npm pack under the shared visibilityDeadlineMs even when retries is 0', async () => {
    server = await createLoopbackRegistry((_req, res) => {
      res.writeHead(200);
      res.end();
    });
    writePackScenario({ failBeforeSuccess: 2, stderr: 'npm error notarget' });

    const results = await verifyAgainstRegistry(
      [{ name: '@kb-labs/fixture', version: '1.0.0', path: tmpDir }],
      { registry: server.url, retries: 0, visibilityDeadlineMs: 1_000, retryDelaysMs: [0] },
    );

    expect(readPackCalls()).toHaveLength(3);
    expect(results[0]!.success).toBe(true);
  });

  it('reports failure after exhausting the npm pack retry budget', async () => {
    server = await createLoopbackRegistry((_req, res) => {
      res.writeHead(200);
      res.end();
    });
    writePackScenario({ alwaysFail: true, stderr: 'npm error notarget' });

    const results = await verifyAgainstRegistry(
      [{ name: '@kb-labs/fixture', version: '1.0.0', path: tmpDir }],
      { registry: server.url, retries: 2, retryDelaysMs: [0, 0] },
    );

    expect(readPackCalls()).toHaveLength(3);
    expect(results[0]!.success).toBe(false);
    expect(results[0]!.issues[0]).toContain('Could not pull');
  });

  it('verifies packages in bounded parallel batches while preserving order', async () => {
    let active = 0;
    let peak = 0;
    server = await createLoopbackRegistry((_req, res) => {
      active += 1;
      peak = Math.max(peak, active);
      setTimeout(() => {
        active -= 1;
        res.writeHead(200);
        res.end();
      }, 20);
    });

    const packages = Array.from({ length: 6 }, (_, i) => ({
      name: `@kb-labs/pkg-${i}`,
      version: '1.0.0',
      path: tmpDir,
    }));

    const results = await verifyAgainstRegistry(packages, {
      registry: server.url,
      concurrency: 3,
    });

    expect(results.map(r => r.name)).toEqual(packages.map(p => p.name));
    expect(results.every(r => r.success)).toBe(true);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(3);
  });

  it('fails when downloaded tarball SHA-256 differs from expectedDigests', async () => {
    server = await createLoopbackRegistry((_req, res) => {
      res.writeHead(200);
      res.end();
    });
    writePackScenario({ tarballPath: tamperedTarball });
    const wrongExpected = createHash('sha256').update('expected tarball bytes').digest('hex');

    const results = await verifyAgainstRegistry(
      [{ name: '@kb-labs/fixture', version: '1.0.0', path: tmpDir }],
      {
        registry: server.url,
        expectedDigests: { '@kb-labs/fixture@1.0.0': wrongExpected },
      },
    );

    expect(results[0]!.success).toBe(false);
    expect(results[0]!.issues[0]).toContain('SHA-256 mismatch');
  });

  it('re-runs the static tarball checks after pulling the artifact back from the registry', async () => {
    server = await createLoopbackRegistry((_req, res) => {
      res.writeHead(200);
      res.end();
    });
    writePackScenario({ tarballPath: brokenMainTarball });

    const results = await verifyAgainstRegistry(
      [{ name: '@kb-labs/fixture', version: '1.0.0', path: tmpDir }],
      { registry: server.url },
    );

    expect(results[0]!.success).toBe(false);
    expect(results[0]!.issues.some(i => i.includes('does not exist in published package'))).toBe(true);
  });
});
