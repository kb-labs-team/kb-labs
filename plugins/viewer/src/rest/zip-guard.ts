import path from 'node:path';
import { ViewerInputError } from '../core/index.js';

export interface ZipSecurityLimits {
  maxEntries: number;
  maxFileBytes: number;
  maxTotalBytes: number;
  maxCompressionRatio: number;
  /** Minimum uncompressed entry size before enforcing compression ratio (avoids false positives on tiny text files). */
  ratioMinBytes?: number;
  rejectDuplicates?: boolean;
}

const EOCD_SIGNATURE = 0x06054b50;
const CDH_SIGNATURE = 0x02014b50;
const UNIX_OS_MADE_BY = 3;
const MACOS_OS_MADE_BY = 19;
const UNIX_FILE_TYPE_MASK = 0o170000;
const UNIX_SYMLINK_MODE = 0o120000;
const DISALLOWED_UNIX_TYPES = new Set([
  UNIX_SYMLINK_MODE,
  0o010000, // FIFO
  0o020000, // character device
  0o060000, // block device
  0o140000, // socket
]);

function findEndOfCentralDirectory(bytes: Buffer): number {
  const minOffset = Math.max(0, bytes.length - 22 - 65_535);
  for (let offset = bytes.length - 22; offset >= minOffset; offset--) {
    if (bytes.readUInt32LE(offset) === EOCD_SIGNATURE) {
      return offset;
    }
  }
  throw new ViewerInputError('Invalid ZIP archive structure: missing central directory');
}

function assertSafeZipEntryPath(rawName: string): string {
  if (rawName.includes('\0')) {
    throw new ViewerInputError('ZIP contains an unsafe path');
  }
  const normalized = rawName.replace(/\\/g, '/');
  if (
    path.posix.isAbsolute(normalized) ||
    /^[A-Za-z]:/.test(normalized) ||
    normalized.split('/').includes('..')
  ) {
    throw new ViewerInputError('ZIP contains an unsafe path');
  }
  return normalized;
}

/**
 * audit: F-PL-03 — Inspect ZIP Central Directory headers before extraction to reject
 * symlinks/special files, encrypted entries, path traversal, duplicate paths,
 * entry-count floods, oversized entries, and high-ratio compression bombs.
 */
export function inspectZipSecurity(bytes: Buffer, limits: ZipSecurityLimits): void {
  if (bytes.length < 22) {
    throw new ViewerInputError('Invalid ZIP archive structure');
  }
  const eocdOffset = findEndOfCentralDirectory(bytes);
  const commentLength = bytes.readUInt16LE(eocdOffset + 20);
  if (eocdOffset + 22 + commentLength !== bytes.length) {
    throw new ViewerInputError('Invalid ZIP archive structure: unexpected trailing bytes');
  }
  const totalEntries = bytes.readUInt16LE(eocdOffset + 10);
  const cdSize = bytes.readUInt32LE(eocdOffset + 12);
  const cdOffset = bytes.readUInt32LE(eocdOffset + 16);

  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new ViewerInputError('Unsupported ZIP64 archive format');
  }
  if (totalEntries > limits.maxEntries) {
    throw new ViewerInputError(`ZIP exceeds maximum entry count (${limits.maxEntries})`);
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new ViewerInputError('Invalid ZIP archive structure: corrupt central directory');
  }

  const ratioMinBytes = limits.ratioMinBytes ?? 64 * 1024;
  const seenPaths = new Set<string>();
  let totalUncompressedBytes = 0;
  let cursor = cdOffset;

  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > cdOffset + cdSize) {
      throw new ViewerInputError('Invalid ZIP archive structure: truncated central directory entry');
    }
    if (bytes.readUInt32LE(cursor) !== CDH_SIGNATURE) {
      throw new ViewerInputError('Invalid ZIP archive structure: bad central directory signature');
    }
    const versionMadeBy = bytes.readUInt16LE(cursor + 4);
    const flags = bytes.readUInt16LE(cursor + 8);
    const compressedSize = bytes.readUInt32LE(cursor + 20);
    const uncompressedSize = bytes.readUInt32LE(cursor + 24);
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff) {
      throw new ViewerInputError('Unsupported ZIP64 entry size sentinel');
    }
    const fileNameLength = bytes.readUInt16LE(cursor + 28);
    const extraFieldLength = bytes.readUInt16LE(cursor + 30);
    const fileCommentLength = bytes.readUInt16LE(cursor + 32);
    const externalFileAttributes = bytes.readUInt32LE(cursor + 38);

    const headerEnd = cursor + 46 + fileNameLength + extraFieldLength + fileCommentLength;
    if (headerEnd > cdOffset + cdSize) {
      throw new ViewerInputError('Invalid ZIP archive structure: truncated central directory metadata');
    }

    if ((flags & 0x0001) !== 0) {
      throw new ViewerInputError('Encrypted ZIP entries are not supported');
    }

    const osMadeBy = versionMadeBy >>> 8;
    if (osMadeBy === UNIX_OS_MADE_BY || osMadeBy === MACOS_OS_MADE_BY) {
      const fileType = (externalFileAttributes >>> 16) & UNIX_FILE_TYPE_MASK;
      if (DISALLOWED_UNIX_TYPES.has(fileType)) {
        throw new ViewerInputError('ZIP contains a symlink or special file entry');
      }
    }

    const rawName = bytes.subarray(cursor + 46, cursor + 46 + fileNameLength).toString('utf8');
    const safeName = assertSafeZipEntryPath(rawName);
    if (limits.rejectDuplicates !== false && !safeName.endsWith('/')) {
      if (seenPaths.has(safeName)) {
        throw new ViewerInputError('ZIP contains duplicate paths');
      }
      seenPaths.add(safeName);
    }

    if (uncompressedSize > limits.maxFileBytes) {
      throw new ViewerInputError(`ZIP contains a file larger than ${Math.floor(limits.maxFileBytes / (1024 * 1024))} MB`);
    }
    totalUncompressedBytes += uncompressedSize;
    if (totalUncompressedBytes > limits.maxTotalBytes) {
      throw new ViewerInputError('ZIP exceeds import limits');
    }
    if (uncompressedSize > 0 && compressedSize === 0) {
      throw new ViewerInputError('ZIP compression ratio exceeds safety limits');
    }
    if (uncompressedSize >= ratioMinBytes && uncompressedSize / Math.max(compressedSize, 1) > limits.maxCompressionRatio) {
      throw new ViewerInputError('ZIP compression ratio exceeds safety limits');
    }

    cursor = headerEnd;
  }
}
