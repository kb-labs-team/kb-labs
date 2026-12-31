import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { embedRegistryDescriptor, packPlugin, type DeclarativeRegistryDescriptor } from '../pack-plugin.js';

function listTarEntriesWithValidation(tarGz: Buffer): Map<string, string> {
  const tar = gunzipSync(tarGz);
  const out = new Map<string, string>();
  let offset = 0;
  let sawEof = false;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) {
      sawEof = true;
      break;
    }
    const storedChecksum = Number.parseInt(
      header.subarray(148, 156).toString('utf8').replace(/\0.*$/, '').trim(),
      8,
    );
    let sum = 0;
    for (let i = 0; i < 512; i += 1) {
      sum += i >= 148 && i < 156 ? 0x20 : header[i]!;
    }
    expect(sum).toBe(storedChecksum);

    const nameEnd = header.indexOf(0);
    const name = header.subarray(0, nameEnd >= 0 && nameEnd < 100 ? nameEnd : 100).toString('utf8');
    const sizeRaw = header.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim();
    const size = sizeRaw ? Number.parseInt(sizeRaw, 8) : 0;
    const content = tar.subarray(offset + 512, offset + 512 + size).toString('utf8');
    out.set(name.replace(/^\.\//, ''), content);
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  expect(sawEof).toBe(true);
  // Verify valid 1024-byte zero EOF terminator
  expect(tar.length - offset).toBeGreaterThanOrEqual(1024);
  expect(tar.subarray(offset, offset + 1024).every((b) => b === 0)).toBe(true);
  return out;
}

describe('packPlugin + embedRegistryDescriptor round-trip', () => {
  it('embeds kb.registry.json for real plugin and adapter packages, preserves exact file contents, verifies checksums/EOF, is idempotent, and leaves source dir untouched', async () => {
    const cases: Array<{ kind: 'plugin' | 'adapter'; pkg: Record<string, unknown>; descriptor: DeclarativeRegistryDescriptor }> = [
      {
        kind: 'plugin',
        pkg: {
          name: 'roundtrip-plugin',
          version: '1.2.3',
          type: 'module',
          files: ['dist'],
          kb: { manifest: './dist/manifest.js' },
        },
        descriptor: {
          schemaVersion: 1,
          packageName: 'roundtrip-plugin',
          version: '1.2.3',
          identity: '@alice/roundtrip-plugin',
          primaryKind: 'plugin',
          permissions: ['fs:read'],
          commands: ['demo:run'],
        },
      },
      {
        kind: 'adapter',
        pkg: {
          name: 'roundtrip-adapter',
          version: '0.4.0',
          type: 'module',
          files: ['dist'],
          kb: { adapter: { manifest: './dist/manifest.js' } },
        },
        descriptor: {
          schemaVersion: 1,
          packageName: 'roundtrip-adapter',
          version: '0.4.0',
          identity: '@alice/roundtrip-adapter',
          primaryKind: 'adapter',
          permissions: ['network:read'],
        },
      },
    ];

    for (const tc of cases) {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), `kb-pack-rt-${tc.kind}-`));
      try {
        await fs.mkdir(path.join(dir, 'dist'), { recursive: true });
        const pkgText = JSON.stringify(tc.pkg, null, 2);
        const manifestText = `export const manifest = ${JSON.stringify({ id: tc.descriptor.identity, version: tc.descriptor.version })};\n`;
        await fs.writeFile(path.join(dir, 'package.json'), pkgText, 'utf8');
        await fs.writeFile(path.join(dir, 'dist', 'manifest.js'), manifestText, 'utf8');

        const beforeFiles = (await fs.readdir(dir)).sort();
        const rawTar = await packPlugin(dir);
        const embedded = embedRegistryDescriptor(rawTar, tc.descriptor);
        const embeddedTwice = embedRegistryDescriptor(embedded, tc.descriptor);
        const afterFiles = (await fs.readdir(dir)).sort();

        expect(afterFiles).toEqual(beforeFiles);
        expect(afterFiles).not.toContain('kb.registry.json');
        expect(embeddedTwice.equals(embedded)).toBe(true);

        const entries = listTarEntriesWithValidation(embedded);
        expect(entries.get('package/package.json')).toBe(pkgText);
        expect(entries.get('package/dist/manifest.js')).toBe(manifestText);
        expect(JSON.parse(entries.get('package/kb.registry.json')!)).toEqual(tc.descriptor);
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  });
});
