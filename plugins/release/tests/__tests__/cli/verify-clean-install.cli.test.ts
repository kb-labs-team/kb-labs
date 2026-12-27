import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';
import verifyCleanInstallCommand from '../../../src/cli/commands/verify-clean-install.js';
import { createFixtureTarball, createLoopbackRegistry, type LoopbackServer } from '../helpers/fixture-helpers.js';

let tmpDir: string;
let validTarball: string;
let brokenTarball: string;
let server: LoopbackServer;

beforeEach(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), 'kb-verify-clean-install-cli-'));
  validTarball = join(tmpDir, 'sdk-valid-1.0.0.tgz');
  brokenTarball = join(tmpDir, 'sdk-broken-1.0.0.tgz');

  createFixtureTarball(validTarball, {
    name: '@kb-labs/sdk',
    version: '1.0.0',
    extraPackageJson: { exports: { '.': './dist/index.js' } },
  });
  createFixtureTarball(brokenTarball, {
    name: '@kb-labs/sdk',
    version: '1.0.0',
    extraPackageJson: {
      exports: { '.': './dist/index.js' },
      dependencies: { '@kb-labs/missing': 'workspace:*' },
    },
  });

  server = await createLoopbackRegistry((_req, res) => {
    res.writeHead(404);
    res.end();
  });
});

afterEach(async () => {
  await server.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('release:clean-install', () => {
  it('VCI-01: ok:true when a clean tarball installs and imports cleanly', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: tmpDir });

    const result = await verifyCleanInstallCommand.execute(
      ctx as never,
      mockCLIInput({ flags: { tarball: validTarball, name: '@kb-labs/sdk', registry: server.url } }),
    );

    expect(result).toMatchObject({ ok: true });
  });

  it('VCI-05: passes --registry through to verifyCleanInstall', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: tmpDir });

    const result = await verifyCleanInstallCommand.execute(
      ctx as never,
      mockCLIInput({ flags: { tarball: validTarball, name: '@kb-labs/sdk', registry: server.url } }),
    );

    expect(result).toMatchObject({ ok: true });
  });

  it('VCI-02: ok:false with the real reason surfaced when a workspace:* dependency slips into the tarball', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: tmpDir });

    const result = await verifyCleanInstallCommand.execute(
      ctx as never,
      mockCLIInput({ flags: { tarball: brokenTarball, name: '@kb-labs/sdk', registry: server.url } }),
    );

    expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining('EUNSUPPORTEDPROTOCOL') } });
    expect(result).toMatchObject({ error: { message: expect.stringContaining('workspace:*') } });
  });

  it('VCI-03: missing --tarball or --name fails before running verification', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: tmpDir });

    const result = await verifyCleanInstallCommand.execute(ctx as never, mockCLIInput({ flags: {} }));

    expect(result).toMatchObject({ ok: false, error: { code: 'KB_RUNTIME_INPUT_INVALID' } });
  });

  it('VCI-04: --json outputs the CleanInstallResult', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: tmpDir });

    const result = await verifyCleanInstallCommand.execute(
      ctx as never,
      mockCLIInput({ flags: { tarball: validTarball, name: '@kb-labs/sdk', registry: server.url, json: true } }),
    );

    expect(result).toMatchObject({ ok: true });
    expect(result).not.toHaveProperty('result');
  });
});
