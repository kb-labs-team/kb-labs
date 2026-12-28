import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { zipSync, strToU8 } from 'fflate';
import { describe, expect, it } from 'vitest';
import type { PluginContextV3, RestInput } from '@kb-labs/sdk';
import handler from '../../src/rest/handlers/import-handler.js';

const context = {} as unknown as PluginContextV3;

function tamperZipUncompressedSize(zip: Uint8Array, spoofedSize: number): Uint8Array {
  const copy = new Uint8Array(zip);
  const view = new DataView(copy.buffer, copy.byteOffset, copy.byteLength);
  for (let i = 0; i <= copy.length - 4; i++) {
    const sig = view.getUint32(i, true);
    if (sig === 0x04034b50 && i + 26 <= copy.length) {
      view.setUint32(i + 22, spoofedSize, true);
    } else if (sig === 0x02014b50 && i + 28 <= copy.length) {
      view.setUint32(i + 24, spoofedSize, true);
    }
  }
  return copy;
}

// case: S-205.7
it('rejects an empty import body before creating a managed source', async () => {
  const input = { body: undefined } as RestInput<never, { fileName: string; data: string }>;
  await expect(handler.execute(context, input)).rejects.toMatchObject({ code: 'KB_RUNTIME_INPUT_INVALID' });
});

describe('viewer import validation', () => {
  // case: S-205.7
  it('rejects an unsafe archive name before writing any files', async () => {
    const input = { body: { fileName: '../unsafe.zip', data: 'eA==' } } as RestInput<never, { fileName: string; data: string }>;
    await expect(handler.execute(context, input)).rejects.toMatchObject({ code: 'KB_RUNTIME_INPUT_INVALID' });
  });

  // case: S-205.7
  it('rejects non-base64 archive data before writing any files', async () => {
    const input = { body: { fileName: 'architecture.zip', data: 'not-base64' } } as RestInput<never, { fileName: string; data: string }>;
    await expect(handler.execute(context, input)).rejects.toMatchObject({ code: 'KB_RUNTIME_INPUT_INVALID' });
  });

  // case: S-381.6
  it('rejects a ZIP archive containing a file larger than MAX_FILE_BYTES and refuses spoofed-header expansion', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'viewer-zip-bomb-'));
    try {
      const oversized = new Uint8Array(31 * 1024 * 1024);
      const validArch = strToU8('title: test\nroot: a\nnodes:\n  - id: a\n    label: A\n    children: []\n    documents: []\n');
      const rawZip = zipSync({ 'big.md': oversized, 'architecture.yaml': validArch }, { level: 9 });
      const ctx = { cwd } as unknown as PluginContextV3;
      const input = {
        body: {
          fileName: 'bomb.zip',
          data: Buffer.from(rawZip).toString('base64'),
        },
      } as RestInput<never, { fileName: string; data: string }>;
      await expect(handler.execute(ctx, input)).rejects.toThrow(/larger than 30 MB/i);

      // Tampering only big.md's header size to 16 bytes must not expand beyond 16 bytes in fflate
      const onlyBigZip = zipSync({ 'big.md': oversized }, { level: 9 });
      const spoofed = tamperZipUncompressedSize(onlyBigZip, 16);
      const spoofedInput = {
        body: {
          fileName: 'spoofed.zip',
          data: Buffer.from(spoofed).toString('base64'),
        },
      } as RestInput<never, { fileName: string; data: string }>;
      await expect(handler.execute(ctx, spoofedInput)).rejects.toThrow(/architecture\.yaml/i);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  // audit: F-PL-03 — compression ratio bomb, symlink entry, traversal entry, and entry count limit
  it('rejects high compression ratio bombs, traversal entries, Unix symlink entries, and excessive entry counts', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'viewer-zip-guard-'));
    try {
      const ctx = { cwd } as unknown as PluginContextV3;

      // 1. High compression ratio bomb (5 MB of zeros under MAX_FILE_BYTES, ratio >> 100)
      const bombZip = zipSync({ 'bomb.md': new Uint8Array(5 * 1024 * 1024) }, { level: 9 });
      await expect(
        handler.execute(ctx, {
          body: { fileName: 'ratio.zip', data: Buffer.from(bombZip).toString('base64') },
        } as RestInput<never, { fileName: string; data: string }>),
      ).rejects.toThrow(/compression ratio/i);

      // 2. Path traversal entry
      const traversalZip = zipSync({ '../escape.md': strToU8('bad') });
      await expect(
        handler.execute(ctx, {
          body: { fileName: 'traversal.zip', data: Buffer.from(traversalZip).toString('base64') },
        } as RestInput<never, { fileName: string; data: string }>),
      ).rejects.toThrow(/unsafe path/i);

      // 3. Unix symlink entry (patch Central Directory versionMadeBy=Unix & mode=0o120777)
      const symlinkZip = new Uint8Array(zipSync({ 'link.md': strToU8('/etc/passwd') }));
      const view = new DataView(symlinkZip.buffer, symlinkZip.byteOffset, symlinkZip.byteLength);
      for (let i = 0; i <= symlinkZip.length - 46; i++) {
        if (view.getUint32(i, true) === 0x02014b50) {
          view.setUint16(i + 4, (3 << 8) | 20, true); // Unix
          view.setUint32(i + 38, (0o120777 << 16) >>> 0, true); // S_IFLNK
        }
      }
      await expect(
        handler.execute(ctx, {
          body: { fileName: 'symlink.zip', data: Buffer.from(symlinkZip).toString('base64') },
        } as RestInput<never, { fileName: string; data: string }>),
      ).rejects.toThrow(/symlink/i);

      // 4. Excessive entry count (> 2000 entries)
      const manyEntries: Record<string, Uint8Array> = {};
      for (let i = 0; i < 2001; i++) {
        manyEntries[`d/${i}.md`] = strToU8('x');
      }
      const floodZip = zipSync(manyEntries);
      await expect(
        handler.execute(ctx, {
          body: { fileName: 'flood.zip', data: Buffer.from(floodZip).toString('base64') },
        } as RestInput<never, { fileName: string; data: string }>),
      ).rejects.toThrow(/maximum entry count/i);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});
