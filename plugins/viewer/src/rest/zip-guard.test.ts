import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { inspectZipSecurity, type ZipSecurityLimits } from './zip-guard.js';

const EOCD_SIGNATURE = 0x06054b50;
const CDH_SIGNATURE = 0x02014b50;

const DEFAULT_LIMITS: ZipSecurityLimits = {
  maxEntries: 10,
  maxFileBytes: 4 * 1024 * 1024,
  maxTotalBytes: 8 * 1024 * 1024,
  maxCompressionRatio: 50,
  ratioMinBytes: 1024,
};

function makeZip(entries: Record<string, Uint8Array>, level: 0 | 9 = 0): Buffer {
  return Buffer.from(zipSync(entries, { level }));
}

function findEocdOffset(bytes: Buffer): number {
  for (let offset = bytes.length - 22; offset >= 0; offset--) {
    if (bytes.readUInt32LE(offset) === EOCD_SIGNATURE) {
      return offset;
    }
  }
  throw new Error('EOCD not found in test fixture');
}

function mutateFirstCentralHeader(zip: Buffer, mutate: (buf: Buffer, offset: number) => void): Buffer {
  const copy = Buffer.from(zip);
  const eocdOffset = findEocdOffset(copy);
  const cdOffset = copy.readUInt32LE(eocdOffset + 16);
  if (copy.readUInt32LE(cdOffset) !== CDH_SIGNATURE) {
    throw new Error('CDH not found at central directory offset');
  }
  mutate(copy, cdOffset);
  return copy;
}

function buildSingleEntryCentralDir(options: {
  name: string;
  versionMadeBy?: number;
  flags?: number;
  compressedSize?: number;
  uncompressedSize?: number;
  externalFileAttributes?: number;
}): Buffer {
  const nameBytes = Buffer.from(options.name, 'utf8');
  const cd = Buffer.alloc(46 + nameBytes.length);
  cd.writeUInt32LE(CDH_SIGNATURE, 0);
  cd.writeUInt16LE(options.versionMadeBy ?? 20, 4);
  cd.writeUInt16LE(options.flags ?? 0, 8);
  cd.writeUInt32LE(options.compressedSize ?? 1, 20);
  cd.writeUInt32LE(options.uncompressedSize ?? 1, 24);
  cd.writeUInt16LE(nameBytes.length, 28);
  cd.writeUInt32LE(options.externalFileAttributes ?? 0, 38);
  nameBytes.copy(cd, 46);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIGNATURE, 0);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(0, 16);
  return Buffer.concat([cd, eocd]);
}

describe('inspectZipSecurity', () => {
  it('accepts a valid minimal ZIP archive and an archive with a matching EOCD comment', () => {
    const zip = makeZip({ 'docs/readme.md': strToU8('# Hello\n') });
    expect(() => inspectZipSecurity(zip, DEFAULT_LIMITS)).not.toThrow();

    const comment = Buffer.from('ok');
    const withComment = Buffer.from(zip);
    const eocdOffset = findEocdOffset(withComment);
    withComment.writeUInt16LE(comment.length, eocdOffset + 20);
    expect(() => inspectZipSecurity(Buffer.concat([withComment, comment]), DEFAULT_LIMITS)).not.toThrow();
  });

  it('rejects truncated buffers, missing EOCD, and unexpected trailing bytes', () => {
    expect(() => inspectZipSecurity(Buffer.alloc(10), DEFAULT_LIMITS)).toThrow(/invalid zip archive structure/i);
    expect(() => inspectZipSecurity(Buffer.alloc(32), DEFAULT_LIMITS)).toThrow(/missing central directory/i);

    const zip = makeZip({ 'a.md': strToU8('ok') });
    const withTrailing = Buffer.concat([zip, Buffer.from([0xde, 0xad])]);
    expect(() => inspectZipSecurity(withTrailing, DEFAULT_LIMITS)).toThrow(/unexpected trailing bytes/i);
  });

  it('rejects ZIP64 archive sentinels and ZIP64 entry size sentinels', () => {
    const zip = makeZip({ 'a.md': strToU8('ok') });

    const zip64Count = Buffer.from(zip);
    zip64Count.writeUInt16LE(0xffff, findEocdOffset(zip64Count) + 10);
    expect(() => inspectZipSecurity(zip64Count, DEFAULT_LIMITS)).toThrow(/zip64/i);

    const zip64CdSize = Buffer.from(zip);
    zip64CdSize.writeUInt32LE(0xffffffff, findEocdOffset(zip64CdSize) + 12);
    expect(() => inspectZipSecurity(zip64CdSize, DEFAULT_LIMITS)).toThrow(/zip64/i);

    const zip64Uncompressed = mutateFirstCentralHeader(zip, (buf, offset) => {
      buf.writeUInt32LE(0xffffffff, offset + 24);
    });
    expect(() => inspectZipSecurity(zip64Uncompressed, DEFAULT_LIMITS)).toThrow(/zip64 entry size sentinel/i);

    const zip64Compressed = mutateFirstCentralHeader(zip, (buf, offset) => {
      buf.writeUInt32LE(0xffffffff, offset + 20);
    });
    expect(() => inspectZipSecurity(zip64Compressed, DEFAULT_LIMITS)).toThrow(/zip64 entry size sentinel/i);
  });

  it('rejects corrupt central directory bounds and encrypted entries', () => {
    const zip = makeZip({ 'a.md': strToU8('ok') });
    const corrupt = Buffer.from(zip);
    const eocdOffset = findEocdOffset(corrupt);
    corrupt.writeUInt32LE(eocdOffset + 10, eocdOffset + 16);
    expect(() => inspectZipSecurity(corrupt, DEFAULT_LIMITS)).toThrow(/corrupt central directory/i);

    const encrypted = mutateFirstCentralHeader(zip, (buf, offset) => {
      buf.writeUInt16LE(0x0001, offset + 8);
    });
    expect(() => inspectZipSecurity(encrypted, DEFAULT_LIMITS)).toThrow(/encrypted/i);
  });

  it('rejects Unix and macOS symlinks and special file entries', () => {
    const zip = makeZip({ 'link.md': strToU8('/etc/passwd') });

    const unixSymlink = mutateFirstCentralHeader(zip, (buf, offset) => {
      buf.writeUInt16LE((3 << 8) | 20, offset + 4);
      buf.writeUInt32LE((0o120777 << 16) >>> 0, offset + 38);
    });
    expect(() => inspectZipSecurity(unixSymlink, DEFAULT_LIMITS)).toThrow(/symlink or special file/i);

    const macFifo = mutateFirstCentralHeader(zip, (buf, offset) => {
      buf.writeUInt16LE((19 << 8) | 20, offset + 4);
      buf.writeUInt32LE((0o010644 << 16) >>> 0, offset + 38);
    });
    expect(() => inspectZipSecurity(macFifo, DEFAULT_LIMITS)).toThrow(/symlink or special file/i);
  });

  it('rejects path traversal, absolute paths, drive prefixes, and NUL bytes', () => {
    for (const unsafeName of ['../escape.md', '/etc/passwd', 'C:/windows/win.ini', 'a\\..\\b.md', 'bad\0.md']) {
      const archive = buildSingleEntryCentralDir({ name: unsafeName });
      expect(() => inspectZipSecurity(archive, DEFAULT_LIMITS)).toThrow(/unsafe path/i);
    }
  });

  it('rejects duplicate paths by default and allows them when rejectDuplicates is false', () => {
    const one = buildSingleEntryCentralDir({ name: 'dup.md' });
    const cdSize = one.readUInt32LE(one.length - 10);
    const cdEntry = one.subarray(0, cdSize);
    const dupCd = Buffer.concat([cdEntry, cdEntry]);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(EOCD_SIGNATURE, 0);
    eocd.writeUInt16LE(2, 10);
    eocd.writeUInt32LE(dupCd.length, 12);
    eocd.writeUInt32LE(0, 16);
    const dupZip = Buffer.concat([dupCd, eocd]);

    expect(() => inspectZipSecurity(dupZip, DEFAULT_LIMITS)).toThrow(/duplicate paths/i);
    expect(() => inspectZipSecurity(dupZip, { ...DEFAULT_LIMITS, rejectDuplicates: false })).not.toThrow();
  });

  it('enforces maxEntries, maxFileBytes, maxTotalBytes, and compression ratio limits', () => {
    const tooMany = makeZip({ '1.md': strToU8('a'), '2.md': strToU8('b') });
    expect(() => inspectZipSecurity(tooMany, { ...DEFAULT_LIMITS, maxEntries: 1 })).toThrow(/maximum entry count/i);

    const single = makeZip({ 'big.md': new Uint8Array(2 * 1024 * 1024) }, 9);
    expect(() => inspectZipSecurity(single, { ...DEFAULT_LIMITS, maxFileBytes: 1024 * 1024 })).toThrow(/larger than 1 MB/i);

    const two = makeZip({ 'a.md': strToU8('123456'), 'b.md': strToU8('123456') });
    expect(() => inspectZipSecurity(two, { ...DEFAULT_LIMITS, maxTotalBytes: 8 })).toThrow(/import limits/i);

    const bomb = makeZip({ 'bomb.md': new Uint8Array(512 * 1024) }, 9);
    expect(() => inspectZipSecurity(bomb, DEFAULT_LIMITS)).toThrow(/compression ratio/i);

    const zeroCompressed = buildSingleEntryCentralDir({
      name: 'fake.md',
      compressedSize: 0,
      uncompressedSize: 100,
    });
    expect(() => inspectZipSecurity(zeroCompressed, DEFAULT_LIMITS)).toThrow(/compression ratio/i);
  });
});
