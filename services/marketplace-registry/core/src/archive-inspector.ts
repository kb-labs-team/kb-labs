/**
 * @module @kb-labs/marketplace-registry-core/archive-inspector
 *
 * Bounded, strictly non-executing server-side archive inspector for published
 * Registry tarballs (P0.4, `S-026.10`).
 *
 * Parses gzip + USTAR/PAX tar streams in pure TypeScript without spawning any
 * subprocess, touching the filesystem, or calling `import()` / `require()` /
 * `eval()` on publisher code.
 */

import { createGunzip } from 'node:zlib';
import type {
  PublishRequest,
  RegistryArchiveDescriptor,
} from '@kb-labs/marketplace-registry-contracts';

export interface ArchiveInspectionLimits {
  readonly maxCompressedBytes: number;
  readonly maxUncompressedBytes: number;
  readonly maxEntries: number;
  readonly maxEntryBytes: number;
  readonly maxDescriptorBytes: number;
  readonly maxPathLength: number;
}

export const ARCHIVE_INSPECTOR_LIMITS: ArchiveInspectionLimits = Object.freeze({
  maxCompressedBytes: 50 * 1024 * 1024,
  maxUncompressedBytes: 128 * 1024 * 1024,
  maxEntries: 5_000,
  maxEntryBytes: 32 * 1024 * 1024,
  maxDescriptorBytes: 512 * 1024,
  maxPathLength: 512,
});

export interface ArchiveInspectionOptions {
  readonly limits?: Partial<ArchiveInspectionLimits>;
}

export interface InspectedArchive {
  readonly rootPrefix: string;
  readonly entryCount: number;
  readonly uncompressedBytes: number;
  readonly files: string[];
  readonly packageJson: Record<string, unknown>;
  readonly descriptor?: RegistryArchiveDescriptor;
  readonly pluginManifest?: Record<string, unknown>;
}

const DEFAULT_HINT =
  'Rebuild the package, remove unresolved `workspace:*` / `link:` / `file:` dependencies, remove symlinks or unsafe paths, and verify `package.json` entrypoints before publishing again.';

function archiveInvalid(message: string, hint: string = DEFAULT_HINT): Error {
  return Object.assign(new Error(message), {
    code: 'ARCHIVE_INVALID',
    statusCode: 422,
    hint,
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Inflate a gzip buffer with a strict hard uncompressed byte cap so zip-bombs
 * abort immediately inside the stream instead of exhausting memory.
 */
async function gunzipBounded(
  compressed: Buffer,
  limits: ArchiveInspectionLimits,
): Promise<Buffer> {
  if (compressed.length === 0) {
    throw archiveInvalid('Archive is empty.');
  }
  if (compressed.length > limits.maxCompressedBytes) {
    throw Object.assign(
      new Error(`Tarball exceeds ${limits.maxCompressedBytes} bytes compressed limit.`),
      { code: 'TARBALL_TOO_LARGE', statusCode: 422, hint: 'Reduce packaged files or exclude unnecessary artifacts.' },
    );
  }
  if (compressed.length < 2 || compressed[0] !== 0x1f || compressed[1] !== 0x8b) {
    throw archiveInvalid('Archive is not a valid gzip-compressed tarball.');
  }

  return new Promise<Buffer>((resolve, reject) => {
    const gunzip = createGunzip();
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      gunzip.destroy();
      reject(err);
    };

    gunzip.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > limits.maxUncompressedBytes) {
        fail(archiveInvalid(
          `Archive exceeds uncompressed limit (${limits.maxUncompressedBytes} bytes).`,
          'Exclude large build caches or fixtures from the published tarball.',
        ));
        return;
      }
      chunks.push(chunk);
    });

    gunzip.on('error', () => {
      fail(archiveInvalid('Archive gzip stream is corrupt or truncated.'));
    });

    gunzip.on('end', () => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(Buffer.concat(chunks));
    });

    gunzip.end(compressed);
  });
}

function readNullTerminatedAscii(buf: Buffer, start: number, len: number): string {
  const slice = buf.subarray(start, start + len);
  const zero = slice.indexOf(0);
  const end = zero === -1 ? slice.length : zero;
  return slice.subarray(0, end).toString('utf8');
}

function parseOctal(buf: Buffer, start: number, len: number): number {
  const raw = readNullTerminatedAscii(buf, start, len).trim();
  if (!raw) {
    return 0;
  }
  if (!/^[0-7]+$/.test(raw)) {
    throw archiveInvalid(`Invalid tar numeric header field "${raw}".`);
  }
  return Number.parseInt(raw, 8);
}

function verifyTarChecksum(header: Buffer): void {
  const storedRaw = readNullTerminatedAscii(header, 148, 8).trim();
  if (!/^[0-7]+$/.test(storedRaw)) {
    throw archiveInvalid('Invalid tar header checksum.');
  }
  const stored = Number.parseInt(storedRaw, 8);
  let unsignedSum = 0;
  for (let i = 0; i < 512; i += 1) {
    unsignedSum += i >= 148 && i < 156 ? 0x20 : header[i]!;
  }
  if (unsignedSum !== stored) {
    throw archiveInvalid('Tar header checksum mismatch (corrupt archive).');
  }
}

function parsePaxHeaders(data: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let offset = 0;
  while (offset < data.length) {
    const spaceIdx = data.indexOf(0x20, offset);
    if (spaceIdx === -1) {
      throw archiveInvalid('Malformed PAX extended header.');
    }
    const lenStr = data.subarray(offset, spaceIdx).toString('ascii');
    if (!/^\d+$/.test(lenStr)) {
      throw archiveInvalid('Invalid PAX extended header length.');
    }
    const recordLen = Number.parseInt(lenStr, 10);
    if (recordLen < 5 || offset + recordLen > data.length) {
      throw archiveInvalid('Truncated PAX extended header record.');
    }
    const record = data.subarray(spaceIdx + 1, offset + recordLen).toString('utf8');
    if (!record.endsWith('\n')) {
      throw archiveInvalid('Unterminated PAX extended header record.');
    }
    const body = record.slice(0, -1);
    const eqIdx = body.indexOf('=');
    if (eqIdx === -1) {
      throw archiveInvalid('Malformed PAX extended header key/value.');
    }
    out[body.slice(0, eqIdx)] = body.slice(eqIdx + 1);
    offset += recordLen;
  }
  return out;
}

function normalizeAndValidatePath(rawPath: string, maxPathLength: number): string {
  if (!rawPath || rawPath.length > maxPathLength) {
    throw archiveInvalid(`Archive entry path is empty or exceeds ${maxPathLength} chars.`);
  }
  if (rawPath.includes('\0') || rawPath.includes('\\')) {
    throw archiveInvalid(`Archive entry path "${rawPath}" contains forbidden characters.`);
  }
  if (rawPath.startsWith('/')) {
    throw archiveInvalid(`Archive entry path "${rawPath}" must not be absolute.`);
  }
  const trimmed = rawPath.replace(/^\.\//, '').replace(/\/+$/, '');
  if (!trimmed) {
    throw archiveInvalid(`Archive entry path "${rawPath}" is empty after normalization.`);
  }
  const parts = trimmed.split('/');
  const normalized: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') {
      continue;
    }
    if (part === '..') {
      throw archiveInvalid(`Archive entry path "${rawPath}" contains path traversal ("..").`);
    }
    normalized.push(part);
  }
  if (normalized.length === 0) {
    throw archiveInvalid(`Archive entry path "${rawPath}" resolves to empty path.`);
  }
  return normalized.join('/');
}

function normalizeRelativeSpec(spec: string, label: string): string {
  if (spec.includes('\0') || spec.includes('\\') || spec.startsWith('/')) {
    throw archiveInvalid(`Declared ${label} path "${spec}" must be a relative path inside the package root.`);
  }
  const trimmed = spec.replace(/^\.\//, '').replace(/\/+$/, '');
  if (!trimmed) {
    throw archiveInvalid(`Declared ${label} path "${spec}" is empty.`);
  }
  const parts = trimmed.split('/');
  for (const part of parts) {
    if (part === '..') {
      throw archiveInvalid(`Declared ${label} path "${spec}" escapes the package root.`);
    }
  }
  return parts.filter((p) => p && p !== '.').join('/');
}

function sortedUniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function checkForbiddenDependencySpecs(pkgJson: Record<string, unknown>): void {
  for (const section of ['dependencies', 'optionalDependencies', 'peerDependencies'] as const) {
    const deps = pkgJson[section];
    if (!isPlainObject(deps)) {
      continue;
    }
    for (const [depName, depSpec] of Object.entries(deps)) {
      if (typeof depSpec !== 'string') {
        continue;
      }
      const trimmed = depSpec.trim();
      if (
        trimmed.startsWith('workspace:')
        || trimmed.startsWith('link:')
        || trimmed.startsWith('file:')
      ) {
        throw archiveInvalid(
          `Unresolved local dependency "${depName}": "${trimmed}" in package.json ${section}.`,
          `Replace "${trimmed}" with a published SemVer range before publishing (standalone packages cannot reference workspace:, link:, or file: dependencies).`,
        );
      }
    }
  }
}

function parseJsonBounded(raw: Buffer | undefined, label: string, maxBytes: number): Record<string, unknown> {
  if (!raw) {
    throw archiveInvalid(`Missing required ${label} in archive.`);
  }
  if (raw.length > maxBytes) {
    throw archiveInvalid(`${label} exceeds maximum size of ${maxBytes} bytes.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    throw archiveInvalid(`${label} is not valid JSON.`);
  }
  if (!isPlainObject(parsed)) {
    throw archiveInvalid(`${label} must be a JSON object.`);
  }
  return parsed;
}

function validateDescriptorObject(
  descriptor: Record<string, unknown>,
  req: PublishRequest,
  sourceLabel: string,
): RegistryArchiveDescriptor {
  if (descriptor.schemaVersion !== 1) {
    throw archiveInvalid(`${sourceLabel} schemaVersion must be 1.`);
  }
  if (descriptor.packageName !== req.meta.name) {
    throw archiveInvalid(
      `${sourceLabel} packageName "${String(descriptor.packageName)}" does not match meta.name "${req.meta.name}".`,
    );
  }
  if (descriptor.version !== req.meta.version) {
    throw archiveInvalid(
      `${sourceLabel} version "${String(descriptor.version)}" does not match meta.version "${req.meta.version}".`,
    );
  }
  if (descriptor.identity !== req.meta.identity) {
    throw archiveInvalid(
      `${sourceLabel} identity "${String(descriptor.identity)}" does not match meta.identity "${req.meta.identity}".`,
    );
  }
  const effectivePrimaryKind = req.primaryKind ?? 'plugin';
  if (descriptor.primaryKind !== effectivePrimaryKind) {
    throw archiveInvalid(
      `${sourceLabel} primaryKind "${String(descriptor.primaryKind)}" does not match publish primaryKind "${effectivePrimaryKind}".`,
    );
  }
  if (descriptor.permissions !== undefined) {
    if (!Array.isArray(descriptor.permissions) || !descriptor.permissions.every((p) => typeof p === 'string')) {
      throw archiveInvalid(`${sourceLabel} permissions must be an array of strings.`);
    }
    if (Array.isArray(req.meta.permissions)) {
      const descPerms = sortedUniqueStrings(descriptor.permissions);
      const reqPerms = sortedUniqueStrings(req.meta.permissions);
      if (descPerms.length !== reqPerms.length || descPerms.some((p, i) => p !== reqPerms[i])) {
        throw archiveInvalid(`${sourceLabel} permissions do not match publish meta.permissions.`);
      }
    }
  }
  if (descriptor.commands !== undefined) {
    if (!Array.isArray(descriptor.commands) || !descriptor.commands.every((c) => typeof c === 'string')) {
      throw archiveInvalid(`${sourceLabel} commands must be an array of strings.`);
    }
  }
  return descriptor as unknown as RegistryArchiveDescriptor;
}

/**
 * Inspect and validate a gzipped tarball completely in memory without executing
 * any publisher JavaScript or touching the host filesystem.
 */
export async function inspectRegistryArchive(
  tarball: Buffer,
  req: PublishRequest,
  options: ArchiveInspectionOptions = {},
): Promise<InspectedArchive> {
  const limits: ArchiveInspectionLimits = {
    ...ARCHIVE_INSPECTOR_LIMITS,
    ...options.limits,
  };

  const tarBuf = await gunzipBounded(tarball, limits);
  if (tarBuf.length === 0 || tarBuf.length % 512 !== 0) {
    throw archiveInvalid('Archive tar stream is corrupt or misaligned (not a multiple of 512 bytes).');
  }

  let offset = 0;
  let entryCount = 0;
  let sawEndOfArchive = false;
  let paxHeaders: Record<string, string> = {};
  let globalPaxHeaders: Record<string, string> = {};

  const filePaths = new Set<string>();
  const normalizedCasePaths = new Set<string>();
  const capturedSpecial = new Map<string, Buffer>();
  let rootPrefix: string | null = null;

  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512);
    offset += 512;

    let allZero = true;
    for (let i = 0; i < 512; i += 1) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) {
      sawEndOfArchive = true;
      break;
    }

    verifyTarChecksum(header);

    const typeByte = header[156]!;
    const typeChar = typeByte === 0 ? '0' : String.fromCharCode(typeByte);
    const headerSize = parseOctal(header, 124, 12);
    const paxSizeRaw = paxHeaders.size;
    const size = paxSizeRaw !== undefined ? Number.parseInt(paxSizeRaw, 10) : headerSize;
    if (!Number.isFinite(size) || size < 0) {
      throw archiveInvalid('Invalid tar entry size.');
    }
    if (size > limits.maxEntryBytes) {
      throw archiveInvalid(`Archive entry exceeds max entry size (${limits.maxEntryBytes} bytes).`);
    }

    const paddedSize = Math.ceil(size / 512) * 512;
    if (offset + paddedSize > tarBuf.length) {
      throw archiveInvalid('Archive tar stream is truncated before entry data completes.');
    }

    const data = tarBuf.subarray(offset, offset + size);
    offset += paddedSize;

    // Handle PAX extended headers safely (bounded by maxDescriptorBytes)
    if (typeChar === 'x' || typeChar === 'g') {
      if (size > limits.maxDescriptorBytes) {
        throw archiveInvalid('PAX extended header exceeds size limit.');
      }
      const parsed = parsePaxHeaders(data);
      if (typeChar === 'g') {
        globalPaxHeaders = { ...globalPaxHeaders, ...parsed };
      } else {
        paxHeaders = { ...paxHeaders, ...parsed };
      }
      continue;
    }

    const namePart = readNullTerminatedAscii(header, 0, 100);
    const prefixPart = readNullTerminatedAscii(header, 345, 155);
    const rawName = paxHeaders.path ?? globalPaxHeaders.path ?? (prefixPart ? `${prefixPart}/${namePart}` : namePart);
    paxHeaders = {};

    // Strictly allow only regular files ('0') and directories ('5').
    if (typeChar !== '0' && typeChar !== '5') {
      const label =
        typeChar === '2' ? 'symlink'
          : typeChar === '1' ? 'hardlink'
            : typeChar === '3' || typeChar === '4' ? 'device node'
              : typeChar === '6' ? 'FIFO'
                : `unsupported entry type "${typeChar}"`;
      throw archiveInvalid(
        `Archive contains forbidden ${label} at "${rawName}".`,
        'Remove symlinks, hardlinks, and special filesystem entries before packing.',
      );
    }

    entryCount += 1;
    if (entryCount > limits.maxEntries) {
      throw archiveInvalid(`Archive exceeds maximum entry count (${limits.maxEntries}).`);
    }

    const normalized = normalizeAndValidatePath(rawName, limits.maxPathLength);
    if (typeChar === '5') {
      const top = normalized.split('/')[0]!;
      if (rootPrefix === null) {
        rootPrefix = top;
      } else if (rootPrefix !== top) {
        throw archiveInvalid(`Archive contains multiple top-level directories ("${rootPrefix}" and "${top}").`);
      }
      continue;
    }

    const slashIdx = normalized.indexOf('/');
    if (slashIdx <= 0) {
      throw archiveInvalid(`Archive file "${normalized}" must reside inside a single top-level package directory.`);
    }
    const top = normalized.slice(0, slashIdx);
    if (rootPrefix === null) {
      rootPrefix = top;
    } else if (rootPrefix !== top) {
      throw archiveInvalid(`Archive contains multiple top-level directories ("${rootPrefix}" and "${top}").`);
    }

    const relPath = normalized.slice(slashIdx + 1);
    const caseKey = relPath.toLowerCase();
    if (normalizedCasePaths.has(caseKey)) {
      throw archiveInvalid(`Archive contains duplicate normalized path "${relPath}".`);
    }
    normalizedCasePaths.add(caseKey);
    filePaths.add(relPath);

    if (relPath === 'package.json' || relPath === 'kb.registry.json' || relPath === 'kb.plugin.json') {
      if (size > limits.maxDescriptorBytes) {
        throw archiveInvalid(`${relPath} exceeds maximum descriptor size (${limits.maxDescriptorBytes} bytes).`);
      }
      capturedSpecial.set(relPath, Buffer.from(data));
    }
  }

  if (!sawEndOfArchive) {
    throw archiveInvalid('Archive is missing tar end-of-archive marker (truncated tarball).');
  }
  if (!rootPrefix) {
    throw archiveInvalid('Archive contains no files.');
  }

  const packageJson = parseJsonBounded(capturedSpecial.get('package.json'), 'package.json', limits.maxDescriptorBytes);
  if (packageJson.name !== req.meta.name) {
    throw archiveInvalid(
      `Archive package.json name "${String(packageJson.name)}" does not match publish metadata "${req.meta.name}".`,
    );
  }
  if (packageJson.version !== req.meta.version) {
    throw archiveInvalid(
      `Archive package.json version "${String(packageJson.version)}" does not match publish metadata "${req.meta.version}".`,
    );
  }

  checkForbiddenDependencySpecs(packageJson);

  // Verify declared entrypoints exist inside the archive
  if (typeof packageJson.main === 'string' && packageJson.main.trim().length > 0) {
    const mainRel = normalizeRelativeSpec(packageJson.main, 'package.json main');
    if (!filePaths.has(mainRel)) {
      throw archiveInvalid(`Declared package.json main entrypoint "${mainRel}" is missing from the archive.`);
    }
  }

  const kb = isPlainObject(packageJson.kb) ? packageJson.kb : undefined;
  const adapterCfg = kb && isPlainObject(kb.adapter) ? kb.adapter : undefined;
  const hasPluginManifestObj = Boolean(kb && isPlainObject(kb.manifest));
  const pluginManifestPath = kb && typeof kb.manifest === 'string' && kb.manifest.trim().length > 0
    ? normalizeRelativeSpec(kb.manifest, 'kb.manifest')
    : undefined;
  const adapterManifestPath = adapterCfg && typeof adapterCfg.manifest === 'string' && adapterCfg.manifest.trim().length > 0
    ? normalizeRelativeSpec(adapterCfg.manifest, 'kb.adapter.manifest')
    : undefined;

  if (pluginManifestPath && !filePaths.has(pluginManifestPath)) {
    throw archiveInvalid(
      `Declared kb.manifest entrypoint "${pluginManifestPath}" is missing from the archive.`,
      'Run the package build command before publishing so compiled dist/ files are included.',
    );
  }
  if (adapterManifestPath && !filePaths.has(adapterManifestPath)) {
    throw archiveInvalid(
      `Declared kb.adapter.manifest entrypoint "${adapterManifestPath}" is missing from the archive.`,
      'Run the package build command before publishing so compiled dist/ files are included.',
    );
  }

  const hasPluginJson = capturedSpecial.has('kb.plugin.json');
  if (req.primaryKind === 'adapter') {
    if (!adapterManifestPath) {
      throw archiveInvalid(
        'Adapter packages must declare kb.adapter.manifest pointing to a compiled file inside the archive.',
      );
    }
  } else if (!pluginManifestPath && !hasPluginManifestObj && !hasPluginJson) {
    throw archiveInvalid(
      'Plugin packages must declare kb.manifest or include kb.plugin.json inside the archive.',
    );
  }

  let pluginManifest: Record<string, unknown> | undefined;
  if (hasPluginJson) {
    pluginManifest = parseJsonBounded(capturedSpecial.get('kb.plugin.json'), 'kb.plugin.json', limits.maxDescriptorBytes);
    if (pluginManifest.id !== undefined && pluginManifest.id !== req.meta.identity) {
      throw archiveInvalid(
        `Archive kb.plugin.json id "${String(pluginManifest.id)}" does not match publish identity "${req.meta.identity}".`,
      );
    }
    if (pluginManifest.version !== undefined && pluginManifest.version !== req.meta.version) {
      throw archiveInvalid(
        `Archive kb.plugin.json version "${String(pluginManifest.version)}" does not match publish version "${req.meta.version}".`,
      );
    }
  }

  let descriptor: RegistryArchiveDescriptor | undefined;
  if (capturedSpecial.has('kb.registry.json')) {
    const rawDesc = parseJsonBounded(
      capturedSpecial.get('kb.registry.json'),
      'kb.registry.json',
      limits.maxDescriptorBytes,
    );
    descriptor = validateDescriptorObject(rawDesc, req, 'kb.registry.json');
  }

  if (req.descriptor !== undefined) {
    if (!isPlainObject(req.descriptor)) {
      throw archiveInvalid('Publish request descriptor must be a JSON object.');
    }
    const reqDesc = validateDescriptorObject(
      req.descriptor as unknown as Record<string, unknown>,
      req,
      'publish request descriptor',
    );
    if (!descriptor) {
      descriptor = reqDesc;
    }
  }

  return {
    rootPrefix,
    entryCount,
    uncompressedBytes: tarBuf.length,
    files: [...filePaths],
    packageJson,
    ...(descriptor ? { descriptor } : {}),
    ...(pluginManifest ? { pluginManifest } : {}),
  };
}
