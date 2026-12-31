import { gzipSync } from 'node:zlib';
import type { PublishRequest } from '@kb-labs/marketplace-registry-contracts';

export interface TarTestEntry {
  name: string;
  content?: Buffer | string;
  type?: string;
  linkname?: string;
}

function writeAscii(buf: Buffer, str: string, offset: number, len: number): void {
  Buffer.from(str, 'utf8').copy(buf, offset, 0, Math.min(Buffer.byteLength(str, 'utf8'), len));
}

function padTo512(buf: Buffer): Buffer {
  const rem = buf.length % 512;
  return rem === 0 ? buf : Buffer.concat([buf, Buffer.alloc(512 - rem)]);
}

export function buildRawTar(entries: readonly TarTestEntry[], options: { omitEof?: boolean } = {}): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const type = entry.type ?? '0';
    const content = entry.content === undefined
      ? Buffer.alloc(0)
      : Buffer.isBuffer(entry.content)
        ? entry.content
        : Buffer.from(entry.content, 'utf8');
    const header = Buffer.alloc(512);
    writeAscii(header, entry.name, 0, 100);
    writeAscii(header, '0000644\0', 100, 8);
    writeAscii(header, '0000000\0', 108, 8);
    writeAscii(header, '0000000\0', 116, 8);
    writeAscii(header, `${content.length.toString(8).padStart(11, '0')}\0`, 124, 12);
    writeAscii(header, `${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 12);
    header.fill(0x20, 148, 156);
    header[156] = type.charCodeAt(0);
    if (entry.linkname) {
      writeAscii(header, entry.linkname, 157, 100);
    }
    writeAscii(header, 'ustar\0', 257, 6);
    writeAscii(header, '00', 263, 2);
    let sum = 0;
    for (let i = 0; i < 512; i += 1) {
      sum += header[i]!;
    }
    writeAscii(header, `${sum.toString(8).padStart(6, '0')}\0 `, 148, 8);
    blocks.push(header);
    if (content.length > 0 && type === '0') {
      blocks.push(padTo512(content));
    }
  }
  if (!options.omitEof) {
    blocks.push(Buffer.alloc(1024));
  }
  return Buffer.concat(blocks);
}

export function buildTarGz(entries: readonly TarTestEntry[], options: { omitEof?: boolean } = {}): Buffer {
  return gzipSync(buildRawTar(entries, options));
}

export function makeValidTarballForPublish(
  req: Pick<PublishRequest, 'meta' | 'primaryKind'>,
  extraFiles: readonly TarTestEntry[] = [],
): Buffer {
  const isAdapter = req.primaryKind === 'adapter';
  const pkgJson: Record<string, unknown> = {
    name: req.meta.name,
    version: req.meta.version,
    type: 'module',
    kb: isAdapter
      ? { adapter: { manifest: './dist/manifest.js' } }
      : { manifest: './dist/manifest.js' },
  };
  const manifestCode = `export const manifest = ${JSON.stringify({
    id: req.meta.identity,
    version: req.meta.version,
  })};\n`;
  const descriptor = {
    schemaVersion: 1,
    packageName: req.meta.name,
    version: req.meta.version,
    identity: req.meta.identity,
    primaryKind: req.primaryKind,
    ...(req.meta.permissions ? { permissions: req.meta.permissions } : {}),
    ...(req.meta.commands ? { commands: req.meta.commands } : {}),
  };
  return buildTarGz([
    { name: 'package/package.json', content: JSON.stringify(pkgJson, null, 2) },
    { name: 'package/dist/manifest.js', content: manifestCode },
    { name: 'package/kb.registry.json', content: JSON.stringify(descriptor, null, 2) },
    ...extraFiles,
  ]);
}
