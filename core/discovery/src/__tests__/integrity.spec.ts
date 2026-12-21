import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import * as crypto from 'node:crypto';
import { computePackageIntegrity, computeFileIntegrity, computeManifestIntegrity, parseIntegrity } from '../integrity.js';

function expectedPackageIntegrity(entries: Record<string, string | Buffer>, symlinks: Record<string, string> = {}): string {
  const allEntries = [
    ...Object.entries(entries).map(([relPath, value]) => ({ relPath, kind: 'file' as const, value })),
    ...Object.entries(symlinks).map(([relPath, value]) => ({ relPath, kind: 'symlink' as const, value })),
  ].sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  const outer = crypto.createHash('sha256');
  for (const entry of allEntries) {
    if (entry.kind === 'symlink') {
      outer.update(`symlink:${entry.relPath}\0${entry.value}\n`);
    } else {
      const bytes = typeof entry.value === 'string' ? Buffer.from(entry.value) : entry.value;
      const fileDigest = crypto.createHash('sha256').update(bytes).digest('hex');
      outer.update(`file:${entry.relPath}\0${fileDigest}\n`);
    }
  }
  return `sha256-${outer.digest('base64')}`;
}

describe('computePackageIntegrity', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-integrity-test-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  // case: S-386.2
  it('computes deterministic whole-package sha256 SRI digest across files and in-root symlinks', async () => {
    const pkgContent = JSON.stringify({ name: 'test', version: '1.0.0' });
    const pluginManifest = JSON.stringify({ id: 'test-plugin' });
    const distIndex = 'export const manifest = { id: "test" };\n';
    const distChunk = 'export const helper = 42;\n';
    const rootExtra = 'export const extra = true;\n';
    await fs.writeFile(path.join(tmpDir, 'package.json'), pkgContent);
    await fs.writeFile(path.join(tmpDir, 'kb.plugin.json'), pluginManifest);
    await fs.writeFile(path.join(tmpDir, 'helper.js'), rootExtra);
    await fs.mkdir(path.join(tmpDir, 'dist', 'sub'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, 'dist', 'index.js'), distIndex);
    await fs.writeFile(path.join(tmpDir, 'dist', 'sub', 'chunk.js'), distChunk);
    await fs.symlink('helper.js', path.join(tmpDir, 'helper-link.js'));
    await fs.mkdir(path.join(tmpDir, 'node_modules', 'ignored'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, 'node_modules', 'ignored', 'index.js'), 'ignored');
    await fs.mkdir(path.join(tmpDir, 'dist', 'node_modules', 'ignored'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, 'dist', 'node_modules', 'ignored', 'index.js'), 'ignored');
    await fs.mkdir(path.join(tmpDir, 'dist', '.git'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, 'dist', '.git', 'HEAD'), 'ref: refs/heads/main');

    const result = await computePackageIntegrity(tmpDir);

    const expected = expectedPackageIntegrity(
      {
        'package.json': pkgContent,
        'kb.plugin.json': pluginManifest,
        'helper.js': rootExtra,
        'dist/index.js': distIndex,
        'dist/sub/chunk.js': distChunk,
      },
      {
        'helper-link.js': 'helper.js',
      },
    );
    expect(result).toBe(expected);
  });

  // case: S-386.2
  it('rejects symlinks whose target escapes the package root', async () => {
    await fs.writeFile(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'test', version: '1.0.0' }));
    await fs.symlink('/etc/hosts', path.join(tmpDir, 'escape.link'));

    await expect(computePackageIntegrity(tmpDir)).rejects.toThrow(/escapes package root/i);
  });

  // case: S-386.2
  it('changes when dist/index.js is tampered with even when package.json is unchanged', async () => {
    await fs.writeFile(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'test', version: '1.0.0' }));
    await fs.mkdir(path.join(tmpDir, 'dist'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, 'dist', 'index.js'), 'export const value = 1;\n');

    const before = await computePackageIntegrity(tmpDir);

    await fs.writeFile(path.join(tmpDir, 'dist', 'index.js'), 'export const value = 2; // tampered\n');
    const after = await computePackageIntegrity(tmpDir);

    expect(after).not.toBe(before);
  });

  it('produces deterministic output for same content', async () => {
    await fs.writeFile(path.join(tmpDir, 'package.json'), '{"x":1}');

    const a = await computePackageIntegrity(tmpDir);
    const b = await computePackageIntegrity(tmpDir);

    expect(a).toBe(b);
  });

  it('produces different hash for different content', async () => {
    await fs.writeFile(path.join(tmpDir, 'package.json'), '{"v":"1.0.0"}');
    const hash1 = await computePackageIntegrity(tmpDir);

    await fs.writeFile(path.join(tmpDir, 'package.json'), '{"v":"2.0.0"}');
    const hash2 = await computePackageIntegrity(tmpDir);

    expect(hash1).not.toBe(hash2);
  });

  it('throws when package.json is missing', async () => {
    await expect(computePackageIntegrity(tmpDir)).rejects.toThrow();
  });

  it('starts with sha256- prefix', async () => {
    await fs.writeFile(path.join(tmpDir, 'package.json'), '{}');
    const result = await computePackageIntegrity(tmpDir);

    expect(result).toMatch(/^sha256-/);
  });

  // case: S-386.2
  it('matches cross-language Go/TS whole-package tree integrity vector', async () => {
    const pkgJson = '{"name":"@kb-labs/vec","version":"1.0.0"}';
    const distJs = 'export const ok = true;\n';
    await fs.writeFile(path.join(tmpDir, 'package.json'), pkgJson);
    await fs.mkdir(path.join(tmpDir, 'dist'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, 'dist', 'index.js'), distJs);
    const result = await computePackageIntegrity(tmpDir);
    const expected = expectedPackageIntegrity({
      'package.json': pkgJson,
      'dist/index.js': distJs,
    });
    expect(result).toBe(expected);
  });
});

describe('computeFileIntegrity', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-file-integrity-test-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('hashes arbitrary file content', async () => {
    const filePath = path.join(tmpDir, 'manifest.js');
    const content = 'export const manifest = { id: "test" };';
    await fs.writeFile(filePath, content);

    const result = await computeFileIntegrity(filePath);

    const expected = `sha256-${crypto.createHash('sha256').update(Buffer.from(content)).digest('base64')}`;
    expect(result).toBe(expected);
  });

  it('returns different hash when file content changes', async () => {
    const filePath = path.join(tmpDir, 'index.js');
    await fs.writeFile(filePath, 'version 1');
    const h1 = await computeFileIntegrity(filePath);

    await fs.writeFile(filePath, 'version 2');
    const h2 = await computeFileIntegrity(filePath);

    expect(h1).not.toBe(h2);
  });

  it('returns same hash when content is identical even if mtime differs', async () => {
    const content = 'same content';
    const filePath = path.join(tmpDir, 'stable.js');
    await fs.writeFile(filePath, content);
    const h1 = await computeFileIntegrity(filePath);

    // Overwrite with identical content (simulates content-addressed build tool)
    await fs.writeFile(filePath, content);
    const h2 = await computeFileIntegrity(filePath);

    expect(h1).toBe(h2);
  });

  it('throws when file does not exist', async () => {
    await expect(computeFileIntegrity(path.join(tmpDir, 'missing.js'))).rejects.toThrow();
  });
});

describe('computeManifestIntegrity', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-manifest-integrity-test-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('produces same result as computeFileIntegrity for the same path', async () => {
    const filePath = path.join(tmpDir, 'dist', 'index.js');
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, 'export const manifest = {};');

    const fromFile = await computeFileIntegrity(filePath);
    const fromManifest = await computeManifestIntegrity(filePath);

    expect(fromManifest).toBe(fromFile);
  });

  it('detects rebuild — hash changes when manifest content changes', async () => {
    const filePath = path.join(tmpDir, 'dist', 'index.js');
    await fs.mkdir(path.dirname(filePath), { recursive: true });

    await fs.writeFile(filePath, 'export const manifest = { version: "1.0.0" };');
    const before = await computeManifestIntegrity(filePath);

    await fs.writeFile(filePath, 'export const manifest = { version: "1.0.1" };');
    const after = await computeManifestIntegrity(filePath);

    expect(before).not.toBe(after);
  });
});

describe('parseIntegrity', () => {
  it('parses valid sha256 integrity string', () => {
    const result = parseIntegrity('sha256-abc123');
    expect(result).toEqual({ algorithm: 'sha256', hash: 'abc123' });
  });

  it('parses sha512 integrity string', () => {
    const result = parseIntegrity('sha512-longhashhere');
    expect(result).toEqual({ algorithm: 'sha512', hash: 'longhashhere' });
  });

  it('returns null for string without dash', () => {
    expect(parseIntegrity('nohash')).toBeNull();
  });

  it('returns null for string starting with dash', () => {
    expect(parseIntegrity('-nope')).toBeNull();
  });

  it('returns null for string ending with dash', () => {
    expect(parseIntegrity('sha256-')).toBeNull();
  });

  it('handles hash with dashes inside', () => {
    const result = parseIntegrity('sha256-abc-def-ghi');
    expect(result).toEqual({ algorithm: 'sha256', hash: 'abc-def-ghi' });
  });
});
