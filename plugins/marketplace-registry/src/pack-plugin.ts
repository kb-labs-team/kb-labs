import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { execa } from 'execa';

export interface DeclarativeRegistryDescriptor {
  schemaVersion: 1;
  packageName: string;
  version: string;
  identity: string;
  primaryKind: 'plugin' | 'adapter' | string;
  permissions?: string[];
  commands?: string[];
}

function isEnoent(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && 'code' in err && (err as { code?: string }).code === 'ENOENT');
}

/**
 * Runs `pnpm pack` (falling back to `npm pack` when `pnpm` is unavailable) in
 * an isolated temp directory and returns the tarball buffer. Always cleans up
 * the temp directory.
 */
export async function packPlugin(dir: string): Promise<Buffer> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-pack-'));
  try {
    let stdout: string;
    try {
      const res = await execa('pnpm', ['pack', '--pack-destination', tmpDir], { cwd: dir });
      stdout = res.stdout;
    } catch (err) {
      if (!isEnoent(err)) {
        throw err;
      }
      const res = await execa('npm', ['pack', '--pack-destination', tmpDir], { cwd: dir });
      stdout = res.stdout;
    }
    const line = stdout.trim().split('\n').at(-1)?.trim();
    if (!line) {
      throw new Error('Pack command did not output a tarball path.');
    }
    const tarballPath = path.isAbsolute(line) ? line : path.join(tmpDir, line);
    return await fs.readFile(tarballPath);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => { /* ignore cleanup failure */ });
  }
}

function buildTarHeader(name: string, size: number): Buffer {
  const header = Buffer.alloc(512);
  const writeStr = (str: string, offset: number, len: number) => {
    Buffer.from(str, 'utf8').copy(header, offset, 0, Math.min(Buffer.byteLength(str, 'utf8'), len));
  };
  writeStr(name, 0, 100);
  writeStr('0000644\0', 100, 8);
  writeStr('0000000\0', 108, 8);
  writeStr('0000000\0', 116, 8);
  writeStr(`${size.toString(8).padStart(11, '0')}\0`, 124, 12);
  writeStr(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 12);
  header.fill(0x20, 148, 156);
  header[156] = 0x30;
  writeStr('ustar\0', 257, 6);
  writeStr('00', 263, 2);
  let sum = 0;
  for (let i = 0; i < 512; i += 1) {
    sum += header[i]!;
  }
  writeStr(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8);
  return header;
}

function padTo512(buf: Buffer): Buffer {
  const rem = buf.length % 512;
  return rem === 0 ? buf : Buffer.concat([buf, Buffer.alloc(512 - rem)]);
}

/**
 * Non-destructively insert `<root>/kb.registry.json` into a gzipped tarball if
 * not already present, without mutating the author's working directory.
 */
export function embedRegistryDescriptor(
  tarball: Buffer,
  descriptor: DeclarativeRegistryDescriptor,
): Buffer {
  const tar = gunzipSync(tarball);
  let offset = 0;
  let rootPrefix = 'package';
  let hasDescriptor = false;

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    let allZero = true;
    for (let i = 0; i < 512; i += 1) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) {
      break;
    }
    const nameEnd = header.indexOf(0);
    const name = header.subarray(0, nameEnd >= 0 && nameEnd < 100 ? nameEnd : 100).toString('utf8');
    const prefixSlice = header.subarray(345, 500);
    const prefixEnd = prefixSlice.indexOf(0);
    const prefix = prefixSlice.subarray(0, prefixEnd >= 0 ? prefixEnd : prefixSlice.length).toString('utf8');
    const fullName = prefix ? `${prefix}/${name}` : name;
    const normalized = fullName.replace(/^\.\//, '');
    const slash = normalized.indexOf('/');
    if (slash > 0) {
      rootPrefix = normalized.slice(0, slash);
      if (normalized.slice(slash + 1) === 'kb.registry.json') {
        hasDescriptor = true;
      }
    }
    const sizeSlice = header.subarray(124, 136);
    const sizeEnd = sizeSlice.indexOf(0);
    const sizeStr = sizeSlice.subarray(0, sizeEnd >= 0 ? sizeEnd : sizeSlice.length).toString('utf8').trim();
    const size = sizeStr ? Number.parseInt(sizeStr, 8) : 0;
    const padded = Math.ceil(size / 512) * 512;
    offset += 512 + padded;
  }

  if (hasDescriptor) {
    return tarball;
  }

  const content = Buffer.from(`${JSON.stringify(descriptor, null, 2)}\n`, 'utf8');
  const entryHeader = buildTarHeader(`${rootPrefix}/kb.registry.json`, content.length);
  const nextTar = Buffer.concat([
    tar.subarray(0, offset),
    entryHeader,
    padTo512(content),
    Buffer.alloc(1024),
  ]);
  return gzipSync(nextTar);
}
