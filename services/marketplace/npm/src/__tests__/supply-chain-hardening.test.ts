import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { gzipSync } from 'node:zlib';
import {
  DEFAULT_QUARANTINE_MIN_RELEASE_AGE_MINUTES,
  evaluateQuarantinePolicy,
  NpmPackageSource,
} from '../npm-source.js';
import { RegistryPackageSource } from '../registry-source.js';

const { execaMock } = vi.hoisted(() => ({
  execaMock: vi.fn<(...args: unknown[]) => Promise<{ stdout: string; stderr: string }>>(async () => ({
    stdout: '',
    stderr: '',
  })),
}));

vi.mock('execa', () => ({
  execa: execaMock,
}));

interface TarFixtureEntry {
  name: string;
  typeflag: '0' | '2' | '1'; // regular file, symlink, hardlink
  content?: string;
  linkname?: string;
}

function buildTarGz(entries: TarFixtureEntry[]): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const body = entry.typeflag === '0' ? Buffer.from(entry.content ?? '', 'utf8') : Buffer.alloc(0);
    const header = Buffer.alloc(512, 0);
    header.write(entry.name, 0, Math.min(entry.name.length, 100), 'utf8');
    header.write('0000644\0', 100, 'ascii');
    header.write('0000000\0', 108, 'ascii');
    header.write('0000000\0', 116, 'ascii');
    header.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
    header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 'ascii');
    header.write('        ', 148, 'ascii'); // checksum placeholder
    header.write(entry.typeflag, 156, 'ascii');
    if (entry.linkname) {
      header.write(entry.linkname, 157, Math.min(entry.linkname.length, 100), 'utf8');
    }
    header.write('ustar\0', 257, 'ascii');
    header.write('00', 263, 'ascii');
    let checksum = 0;
    for (let i = 0; i < 512; i++) {
      checksum += header[i]!;
    }
    header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
    blocks.push(header);
    if (body.length > 0) {
      blocks.push(body);
      const remainder = body.length % 512;
      if (remainder > 0) {
        blocks.push(Buffer.alloc(512 - remainder, 0));
      }
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(blocks));
}

function sha512Sri(bytes: Buffer): string {
  return `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
}

function sha1Sri(bytes: Buffer): string {
  return `sha1-${createHash('sha1').update(bytes).digest('base64')}`;
}

describe('INV-15 — Marketplace supply chain hardening', () => {
  let tmpRoot: string;

  beforeEach(async () => {
    execaMock.mockClear();
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-marketplace-supply-chain-'));
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  // audit: INV-15
  it('RegistryPackageSource rejects path traversal, absolute paths, symlinks, and hardlinks before extraction', async () => {
    const cases: Array<{ label: string; entries: TarFixtureEntry[]; pattern: RegExp }> = [
      {
        label: 'dot-dot traversal',
        entries: [{ name: 'package/../../escaped.txt', typeflag: '0', content: 'pwn' }],
        pattern: /traversal/i,
      },
      {
        label: 'absolute path',
        entries: [{ name: '/tmp/escaped.txt', typeflag: '0', content: 'pwn' }],
        pattern: /absolute/i,
      },
      {
        label: 'symlink escape',
        entries: [{ name: 'package/link', typeflag: '2', linkname: '/etc/passwd' }],
        pattern: /unsafe entry type/i,
      },
      {
        label: 'hardlink escape',
        entries: [{ name: 'package/hard', typeflag: '1', linkname: '../outside' }],
        pattern: /unsafe entry type/i,
      },
    ];

    for (const fixture of cases) {
      const archive = buildTarGz(fixture.entries);
      vi.stubGlobal('fetch', vi.fn(async () => new Response(archive, { status: 200 })));
      const source = new RegistryPackageSource({
        registryUrl: 'https://registry.test',
        signingPublicKey: 'fixture-key',
      });
      await expect(
        source.install(
          {
            id: '@vendor/malicious',
            version: '1.0.0',
            integrity: sha512Sri(archive),
            primaryKind: 'plugin',
            source: 'marketplace',
            downloadUrl: 'https://registry.test/malicious.tgz',
          },
          tmpRoot,
        ),
        fixture.label,
      ).rejects.toMatchObject({
        code: 'INTEGRITY_MISMATCH',
        message: expect.stringMatching(fixture.pattern),
      });
      await expect(fs.stat(path.join(tmpRoot, 'node_modules', '@vendor/malicious'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    }
  });

  // audit: INV-15
  it('RegistryPackageSource extracts a clean tarball safely', async () => {
    const archive = buildTarGz([
      { name: 'package/package.json', typeflag: '0', content: '{"name":"@vendor/safe","version":"1.0.0"}' },
      { name: 'package/index.js', typeflag: '0', content: 'export const ok = true;\n' },
    ]);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(archive, { status: 200 })));
    const source = new RegistryPackageSource({
      registryUrl: 'https://registry.test',
      signingPublicKey: 'fixture-key',
    });
    const installed = await source.install(
      {
        id: '@vendor/safe',
        version: '1.0.0',
        integrity: sha512Sri(archive),
        primaryKind: 'plugin',
        source: 'marketplace',
        downloadUrl: 'https://registry.test/safe.tgz',
      },
      tmpRoot,
    );
    expect(installed.version).toBe('1.0.0');
    expect(await fs.readFile(path.join(installed.packageRoot, 'index.js'), 'utf8')).toBe('export const ok = true;\n');
  });

  // audit: INV-15
  it('rejects sha1-only integrity hashes in both RegistryPackageSource and NpmPackageSource', async () => {
    const archive = buildTarGz([
      { name: 'package/package.json', typeflag: '0', content: '{"name":"@vendor/weak","version":"1.0.0"}' },
    ]);
    const weakIntegrity = sha1Sri(archive);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(archive, { status: 200 })));

    const registrySource = new RegistryPackageSource({
      registryUrl: 'https://registry.test',
      signingPublicKey: 'fixture-key',
    });
    await expect(
      registrySource.verifyArtifact(
        {
          id: '@vendor/weak',
          version: '1.0.0',
          integrity: weakIntegrity,
          primaryKind: 'plugin',
          source: 'marketplace',
          downloadUrl: 'https://registry.test/weak.tgz',
        },
        createHash('sha256').update(archive).digest('hex'),
      ),
    ).rejects.toMatchObject({ code: 'INTEGRITY_MISMATCH', message: expect.stringMatching(/sha-1-only/i) });

    const npmSource = new NpmPackageSource({ registryUrl: 'https://registry.test' });
    await expect(
      npmSource.verifyArtifact(
        {
          id: '@vendor/weak',
          version: '1.0.0',
          integrity: weakIntegrity,
          primaryKind: 'plugin',
          source: 'marketplace',
          downloadUrl: 'https://registry.test/weak.tgz',
        },
        createHash('sha256').update(archive).digest('hex'),
      ),
    ).rejects.toMatchObject({ code: 'INTEGRITY_MISMATCH', message: expect.stringMatching(/sha-1-only/i) });
  });

  // audit: INV-15
  it('passes --ignore-scripts when NpmPackageSource invokes pnpm add', async () => {
    const pkgDir = path.join(tmpRoot, 'node_modules', '@vendor/scripted');
    execaMock.mockImplementationOnce(async () => {
      await fs.mkdir(pkgDir, { recursive: true });
      await fs.writeFile(
        path.join(pkgDir, 'package.json'),
        JSON.stringify({ name: '@vendor/scripted', version: '1.0.0' }),
      );
      return { stdout: '', stderr: '' };
    });

    const source = new NpmPackageSource({ registryUrl: 'https://registry.test' });
    await source.install(
      {
        id: '@vendor/scripted',
        version: '1.0.0',
        integrity: '',
        primaryKind: 'plugin',
        source: 'marketplace',
      },
      tmpRoot,
    );

    expect(execaMock).toHaveBeenCalledTimes(1);
    const [cmd, args] = execaMock.mock.calls[0] as [string, string[]];
    expect(cmd).toBe('pnpm');
    expect(args).toContain('add');
    expect(args).toContain('--ignore-scripts');
  });

  // audit: INV-15
  it('supports off, warn, and enforce quarantine policy modes', () => {
    const nowMs = Date.parse('2026-12-27T12:00:00Z');
    const freshPublishedAt = '2026-12-27T10:00:00Z'; // 120 minutes old
    const maturePublishedAt = '2026-12-10T12:00:00Z'; // 17 days old

    expect(
      evaluateQuarantinePolicy({
        packageId: '@vendor/fresh',
        version: '1.0.0',
        publishedAt: freshPublishedAt,
        policy: { mode: 'off' },
        nowMs,
      }),
    ).toEqual({ allowed: true });

    const warnDecision = evaluateQuarantinePolicy({
      packageId: '@vendor/fresh',
      version: '1.0.0',
      publishedAt: freshPublishedAt,
      policy: { mode: 'warn', minReleaseAgeMinutes: DEFAULT_QUARANTINE_MIN_RELEASE_AGE_MINUTES },
      nowMs,
    });
    expect(warnDecision.allowed).toBe(true);
    expect(warnDecision.warning?.ageMinutes).toBe(120);

    const enforceFresh = evaluateQuarantinePolicy({
      packageId: '@vendor/fresh',
      version: '1.0.0',
      publishedAt: freshPublishedAt,
      policy: { mode: 'enforce', minReleaseAgeMinutes: 600 },
      nowMs,
    });
    expect(enforceFresh.allowed).toBe(false);
    expect(enforceFresh.reason).toMatch(/quarantine threshold/i);

    const enforceMissing = evaluateQuarantinePolicy({
      packageId: '@vendor/fresh',
      version: '1.0.0',
      policy: { mode: 'enforce' },
      nowMs,
    });
    expect(enforceMissing.allowed).toBe(false);
    expect(enforceMissing.reason).toMatch(/missing publish timestamp/i);

    expect(
      evaluateQuarantinePolicy({
        packageId: '@vendor/mature',
        version: '1.0.0',
        publishedAt: maturePublishedAt,
        policy: { mode: 'enforce' },
        nowMs,
      }),
    ).toEqual({ allowed: true });
  });
});
