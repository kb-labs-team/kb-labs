/**
 * Ed25519 provenance verification and immutable runtime staging for cloud
 * container executions (`P0-6`, `ADR-0064`).
 *
 * Security invariants:
 * - Zero trust-on-first-use: cloud execution requires an explicit Ed25519
 *   SPKI PEM public key, a signed runner provenance attestation covering the
 *   digest-pinned container image + bootstrap digest + optional platform digest,
 *   a verified `marketplace.lock` (`kb.marketplace/3`) Ed25519 entry, and a
 *   signed `approvedPluginPin` binding `(package, version, integrity,
 *   artifactSha256, treeIntegrity)`.
 * - Full runtime dependency materialization: every byte mounted at `/kb-plugin`
 *   (including `node_modules` and pnpm virtual-store dependencies) is copied
 *   into a fresh per-execution host-owned staging directory as read-only
 *   regular files (`0o444`) and directories (`0o555`) with zero symlinks, and
 *   its full SHA-256 SRI digest is verified *after* staging.
 * - Zero ignored directories during verification: `.git`, escaping symlinks,
 *   sockets, FIFOs, and device nodes are rejected.
 */

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';

const SHA256_SRI_RE = /^sha256-[A-Za-z0-9+/]+=*$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isWithinRoot(rootReal: string, candidateReal: string): boolean {
  const rel = relative(rootReal, candidateReal);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function isSha256Sri(value: string | undefined): value is string {
  return typeof value === 'string' && SHA256_SRI_RE.test(value.trim());
}

/** Parse and validate an Ed25519 SPKI PEM public key. */
export function parseTrustedEd25519PublicKey(publicKeyPem: string): KeyObject {
  const trimmed = publicKeyPem?.trim();
  if (!trimmed) {
    throw new Error('Cloud execution requires a trusted Ed25519 public key (trustedPublicKeyPem).');
  }
  let key: KeyObject;
  try {
    key = createPublicKey({ key: trimmed, format: 'pem' });
  } catch (err) {
    throw new Error(
      `Invalid trustedPublicKeyPem: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (key.type !== 'public' || key.asymmetricKeyType !== 'ed25519') {
    throw new Error(
      `trustedPublicKeyPem must be an Ed25519 public key (got ${key.asymmetricKeyType ?? key.type}).`,
    );
  }
  return key;
}

function coerceEd25519PrivateKey(privateKey: KeyObject | string): KeyObject {
  const key =
    typeof privateKey === 'string'
      ? createPrivateKey({ key: privateKey.trim(), format: 'pem' })
      : privateKey;
  if (key.type !== 'private' || key.asymmetricKeyType !== 'ed25519') {
    throw new Error('Signing key must be an Ed25519 private key.');
  }
  return key;
}

export interface RunnerProvenanceStatement {
  readonly containerImage: string;
  readonly runtimeBootstrapIntegrity: string;
  readonly platformIntegrity?: string | null;
}

export interface PluginRuntimeProvenanceStatement {
  readonly package: string;
  readonly version: string;
  readonly integrity: string;
  readonly artifactSha256: string;
  readonly treeIntegrity: string;
}

export interface MarketplaceLockSignatureStatement {
  readonly integrity: string;
  readonly signatureSubject: string;
  readonly version: string;
}

export function buildRunnerProvenancePayload(statement: RunnerProvenanceStatement): Buffer {
  return Buffer.from(
    JSON.stringify({
      schema: 'kb.runner-provenance/1',
      containerImage: statement.containerImage,
      runtimeBootstrapIntegrity: statement.runtimeBootstrapIntegrity,
      platformIntegrity: statement.platformIntegrity ?? null,
    }),
    'utf-8',
  );
}

export function buildPluginRuntimeProvenancePayload(
  statement: PluginRuntimeProvenanceStatement,
): Buffer {
  return Buffer.from(
    JSON.stringify({
      schema: 'kb.plugin-runtime-provenance/1',
      package: statement.package,
      version: statement.version,
      integrity: statement.integrity,
      artifactSha256: statement.artifactSha256,
      treeIntegrity: statement.treeIntegrity,
    }),
    'utf-8',
  );
}

/**
 * Matches the exact canonical payload signed by `@kb-labs/marketplace-core`
 * (`services/marketplace/core/src/marketplace-service.ts`).
 */
export function buildMarketplaceLockSignaturePayload(
  statement: MarketplaceLockSignatureStatement,
): Buffer {
  return Buffer.from(
    JSON.stringify({
      integrity: statement.integrity,
      pkg: `${statement.signatureSubject}@${statement.version}`,
    }),
    'utf-8',
  );
}

export function verifyEd25519Signature(
  payload: Buffer,
  signatureBase64: string,
  publicKey: KeyObject,
  label: string,
): void {
  const trimmed = typeof signatureBase64 === 'string' ? signatureBase64.trim() : '';
  if (!trimmed || !STRICT_BASE64_RE.test(trimmed)) {
    throw new Error(`Invalid ${label} Ed25519 signature: malformed base64.`);
  }
  const sigBuf = Buffer.from(trimmed, 'base64');
  if (sigBuf.byteLength !== 64) {
    throw new Error(`Invalid ${label} Ed25519 signature: expected 64 raw bytes.`);
  }
  let valid = false;
  try {
    valid = cryptoVerify(null, payload, publicKey, sigBuf);
  } catch {
    valid = false;
  }
  if (!valid) {
    throw new Error(`Invalid ${label} Ed25519 signature.`);
  }
}

export function signRunnerProvenance(
  statement: RunnerProvenanceStatement,
  privateKey: KeyObject | string,
): string {
  const key = coerceEd25519PrivateKey(privateKey);
  return cryptoSign(null, buildRunnerProvenancePayload(statement), key).toString('base64');
}

export function signPluginRuntimeProvenance(
  statement: PluginRuntimeProvenanceStatement,
  privateKey: KeyObject | string,
): string {
  const key = coerceEd25519PrivateKey(privateKey);
  return cryptoSign(null, buildPluginRuntimeProvenancePayload(statement), key).toString('base64');
}

export function signMarketplaceLockEntry(
  statement: MarketplaceLockSignatureStatement,
  privateKey: KeyObject | string,
): string {
  const key = coerceEd25519PrivateKey(privateKey);
  return cryptoSign(null, buildMarketplaceLockSignaturePayload(statement), key).toString('base64');
}

export interface VerifiedMarketplaceLockEntry {
  readonly artifactSha256: string;
  readonly signatureSubject: string;
}

/**
 * Verify that `lockPath` (`kb.marketplace/3`) is a regular non-symlink file
 * containing an enabled, Ed25519-verified entry matching the exact plugin
 * `(pluginId, expectedVersion, expectedIntegrity)`.
 */
export async function verifyPluginInMarketplaceLock(
  lockPath: string,
  pluginId: string,
  expectedVersion: string,
  expectedIntegrity: string,
  publicKey: KeyObject,
): Promise<VerifiedMarketplaceLockEntry> {
  let info;
  try {
    info = await lstat(lockPath);
  } catch {
    throw new Error(`Required marketplace.lock not found for cloud plugin verification: ${lockPath}`);
  }
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new Error(`marketplace.lock must be a regular non-symlink file: ${lockPath}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(lockPath, 'utf-8'));
  } catch (err) {
    throw new Error(
      `Invalid JSON in marketplace.lock (${lockPath}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!isPlainRecord(parsed) || parsed.schema !== 'kb.marketplace/3' || !isPlainRecord(parsed.plugins)) {
    throw new Error(`marketplace.lock must use schema kb.marketplace/3 with a plugins object: ${lockPath}`);
  }

  const rawEntry = parsed.plugins[pluginId];
  if (!isPlainRecord(rawEntry)) {
    throw new Error(`Cloud plugin "${pluginId}" is missing from marketplace.lock: ${lockPath}`);
  }
  return verifyMarketplaceLockEntryRecord(rawEntry, pluginId, expectedVersion, expectedIntegrity, publicKey, lockPath);
}

function verifyMarketplaceLockEntryRecord(
  entry: Record<string, unknown>,
  pluginId: string,
  expectedVersion: string,
  expectedIntegrity: string,
  publicKey: KeyObject,
  lockPath: string,
): VerifiedMarketplaceLockEntry {
  if (entry.enabled !== true || entry.source !== 'marketplace' || entry.package !== pluginId) {
    throw new Error(
      `Cloud plugin "${pluginId}" is not enabled as a marketplace entry in ${lockPath}.`,
    );
  }
  if (entry.version !== expectedVersion) {
    throw new Error(
      `marketplace.lock version mismatch for "${pluginId}": expected ${expectedVersion}, got ${String(entry.version)}.`,
    );
  }
  if (entry.integrity !== expectedIntegrity) {
    throw new Error(
      `marketplace.lock integrity mismatch for "${pluginId}@${expectedVersion}".`,
    );
  }
  if (typeof entry.artifactSha256 !== 'string' || !SHA256_HEX_RE.test(entry.artifactSha256)) {
    throw new Error(
      `marketplace.lock entry "${pluginId}@${expectedVersion}" is missing a valid lowercase SHA-256 artifactSha256.`,
    );
  }
  if (entry.signatureStatus !== 'verified' || !isPlainRecord(entry.signature)) {
    throw new Error(
      `marketplace.lock entry "${pluginId}@${expectedVersion}" must have signatureStatus "verified" and an Ed25519 signature.`,
    );
  }
  if (entry.signature.algorithm !== 'ed25519' || typeof entry.signature.value !== 'string') {
    throw new Error(
      `marketplace.lock entry "${pluginId}@${expectedVersion}" must use an Ed25519 signature.`,
    );
  }

  const signatureSubject =
    typeof entry.marketplaceSignatureSubject === 'string' &&
    entry.marketplaceSignatureSubject.trim().length > 0
      ? entry.marketplaceSignatureSubject.trim()
      : pluginId;

  verifyEd25519Signature(
    buildMarketplaceLockSignaturePayload({
      integrity: expectedIntegrity,
      signatureSubject,
      version: expectedVersion,
    }),
    entry.signature.value,
    publicKey,
    `marketplace.lock entry ${pluginId}@${expectedVersion}`,
  );

  return { artifactSha256: entry.artifactSha256, signatureSubject };
}

/**
 * If a workspace happens to contain `.kb/marketplace.lock` or
 * `.kb/marketplace.project.lock`, ensure it is not a symlink and does not
 * downgrade or contradict the verified cloud plugin pin.
 */
export async function verifyWorkspaceMarketplaceLockConsistency(
  workspaceDir: string,
  pluginId: string,
  expectedVersion: string,
  expectedIntegrity: string,
  publicKey: KeyObject,
): Promise<void> {
  for (const rel of [join('.kb', 'marketplace.lock'), join('.kb', 'marketplace.project.lock')]) {
    const lockPath = join(workspaceDir, rel);
    let info;
    try {
      info = await lstat(lockPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        continue;
      }
      throw err;
    }
    if (!info.isFile() || info.isSymbolicLink()) {
      throw new Error(`Workspace lock file must be a regular non-symlink file: ${lockPath}`);
    }
    const parsed = JSON.parse(await readFile(lockPath, 'utf-8')) as unknown;
    if (!isPlainRecord(parsed) || parsed.schema !== 'kb.marketplace/3' || !isPlainRecord(parsed.plugins)) {
      throw new Error(`Workspace marketplace.lock is invalid: ${lockPath}`);
    }
    const rawEntry = parsed.plugins[pluginId];
    if (rawEntry !== undefined) {
      if (!isPlainRecord(rawEntry)) {
        throw new Error(`Workspace marketplace.lock entry for "${pluginId}" is invalid: ${lockPath}`);
      }
      verifyMarketplaceLockEntryRecord(
        rawEntry,
        pluginId,
        expectedVersion,
        expectedIntegrity,
        publicKey,
        lockPath,
      );
    }
  }
}

interface FullTreeEntry {
  readonly relPath: string;
  readonly kind: 'file' | 'symlink';
  readonly absPath: string;
}

async function collectAllTreeEntries(
  baseDir: string,
  relativePrefix: string,
  rootReal: string,
  output: FullTreeEntry[],
): Promise<void> {
  const entries = await readdir(baseDir);
  entries.sort(compareCodeUnits);
  for (const name of entries) {
    if (name === '.git') {
      throw new Error(`Forbidden .git directory inside verified runtime tree: ${join(baseDir, name)}`);
    }
    const absPath = join(baseDir, name);
    const relPath = relativePrefix ? posix.join(relativePrefix, name) : name;
    const info = await lstat(absPath);
    if (info.isSymbolicLink()) {
      const target = await readlink(absPath);
      const resolvedTarget = isAbsolute(target)
        ? resolve(target)
        : resolve(rootReal, relativePrefix, target);
      if (!isWithinRoot(rootReal, resolvedTarget)) {
        throw new Error(`Symlink "${relPath}" escapes verified runtime root: ${target}`);
      }
      output.push({ relPath, kind: 'symlink', absPath });
    } else if (info.isDirectory()) {
      await collectAllTreeEntries(absPath, relPath, rootReal, output);
    } else if (info.isFile()) {
      output.push({ relPath, kind: 'file', absPath });
    } else {
      throw new Error(`Unsupported special filesystem entry "${relPath}" inside verified runtime tree.`);
    }
  }
}

/**
 * Deterministic SHA-256 SRI integrity over EVERY file in `rootDir`, including
 * `node_modules`. Rejects `.git`, escaping symlinks, and special files.
 */
export async function computeFullDirectoryIntegrity(
  rootDir: string,
  options?: { requirePackageJson?: boolean },
): Promise<string> {
  const dirInfo = await lstat(rootDir);
  if (!dirInfo.isDirectory() || dirInfo.isSymbolicLink()) {
    throw new Error(`Verified runtime directory must be a non-symlink directory: ${rootDir}`);
  }
  if (options?.requirePackageJson !== false) {
    const pkgInfo = await lstat(join(rootDir, 'package.json'));
    if (!pkgInfo.isFile() || pkgInfo.isSymbolicLink()) {
      throw new Error(`Verified runtime directory is missing a regular package.json: ${rootDir}`);
    }
  }

  const rootReal = await realpath(rootDir);
  const entries: FullTreeEntry[] = [];
  await collectAllTreeEntries(rootReal, '', rootReal, entries);
  entries.sort((a, b) => compareCodeUnits(a.relPath, b.relPath));

  const outer = createHash('sha256');
  for (const entry of entries) {
    if (entry.kind === 'symlink') {
      const target = await readlink(entry.absPath);
      outer.update(`symlink:${entry.relPath}\0${target}\n`);
    } else {
      const content = await readFile(entry.absPath);
      const fileDigest = createHash('sha256').update(content).digest('hex');
      outer.update(`file:${entry.relPath}\0${fileDigest}\n`);
    }
  }
  return `sha256-${outer.digest('base64')}`;
}

async function lockTreeReadOnly(dir: string): Promise<void> {
  const entries = await readdir(dir);
  for (const name of entries) {
    const full = join(dir, name);
    const info = await lstat(full);
    if (info.isDirectory()) {
      await lockTreeReadOnly(full);
      await chmod(full, 0o555);
    } else if (info.isFile()) {
      await chmod(full, 0o444);
    }
  }
}

async function unlockTreeWritable(dir: string): Promise<void> {
  let info;
  try {
    info = await lstat(dir);
  } catch {
    return;
  }
  if (info.isDirectory() && !info.isSymbolicLink()) {
    await chmod(dir, 0o700).catch(() => {});
    const entries = await readdir(dir).catch(() => []);
    for (const name of entries) {
      await unlockTreeWritable(join(dir, name));
    }
  } else if (info.isFile()) {
    await chmod(dir, 0o600).catch(() => {});
  }
}

export async function cleanupImmutableStagedDir(stagingHolderDir: string | undefined): Promise<void> {
  if (!stagingHolderDir) {
    return;
  }
  await unlockTreeWritable(stagingHolderDir);
  try {
    await rm(stagingHolderDir, { recursive: true, force: true });
  } catch (err) {
    console.warn(
      `[host-agent] Failed to clean up staged runtime directory "${stagingHolderDir}": ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

async function copyDirectoryBounded(
  srcDir: string,
  destDir: string,
  exactEntryRoot: string,
  activeRealDirs: Set<string>,
): Promise<void> {
  const srcReal = await realpath(srcDir);
  if (!isWithinRoot(exactEntryRoot, srcReal)) {
    throw new Error(`Runtime source directory escapes pinned extension entry: ${srcDir}`);
  }
  if (activeRealDirs.has(srcReal)) {
    throw new Error(`Symlink cycle detected while staging runtime directory: ${srcDir}`);
  }
  activeRealDirs.add(srcReal);
  try {
    await mkdir(destDir, { recursive: true });
    const entries = await readdir(srcReal);
    entries.sort(compareCodeUnits);
    for (const name of entries) {
      if (name === '.git') {
        throw new Error(`Forbidden .git directory inside runtime source: ${join(srcReal, name)}`);
      }
      const srcPath = join(srcReal, name);
      const destPath = join(destDir, name);
      const info = await lstat(srcPath);
      if (info.isSymbolicLink()) {
        const targetReal = await realpath(srcPath);
        if (!isWithinRoot(exactEntryRoot, targetReal)) {
          throw new Error(`Runtime symlink "${srcPath}" escapes pinned extension entry.`);
        }
        const targetInfo = await lstat(targetReal);
        if (targetInfo.isDirectory()) {
          await copyDirectoryBounded(targetReal, destPath, exactEntryRoot, activeRealDirs);
        } else if (targetInfo.isFile()) {
          const bytes = await readFile(targetReal);
          await writeFile(destPath, bytes);
        } else {
          throw new Error(`Unsupported symlink target type in runtime source: ${srcPath}`);
        }
      } else if (info.isDirectory()) {
        await copyDirectoryBounded(srcPath, destPath, exactEntryRoot, activeRealDirs);
      } else if (info.isFile()) {
        const bytes = await readFile(srcPath);
        await writeFile(destPath, bytes);
      } else {
        throw new Error(`Unsupported special entry in runtime source: ${srcPath}`);
      }
    }
  } finally {
    activeRealDirs.delete(srcReal);
  }
}

async function listNodeModulesPackages(nmDir: string): Promise<Array<{ pkgName: string; fullPath: string }>> {
  const result: Array<{ pkgName: string; fullPath: string }> = [];
  let entries: string[];
  try {
    entries = await readdir(nmDir);
  } catch {
    return result;
  }
  entries.sort(compareCodeUnits);
  for (const name of entries) {
    if (name.startsWith('.') || name === 'node_modules') {
      continue;
    }
    const full = join(nmDir, name);
    if (name.startsWith('@')) {
      let scopedEntries: string[];
      try {
        scopedEntries = await readdir(full);
      } catch {
        continue;
      }
      scopedEntries.sort(compareCodeUnits);
      for (const sub of scopedEntries) {
        if (sub.startsWith('.')) {
          continue;
        }
        result.push({ pkgName: `${name}/${sub}`, fullPath: join(full, sub) });
      }
    } else {
      result.push({ pkgName: name, fullPath: full });
    }
  }
  return result;
}

async function materializePnpmSiblingDeps(
  srcPackageRoot: string,
  destPackageRoot: string,
  srcPackageId: string,
  exactEntryRoot: string,
  activePkgRealPaths: Set<string>,
): Promise<void> {
  const srcPkgReal = await realpath(srcPackageRoot);
  if (activePkgRealPaths.has(srcPkgReal)) {
    return;
  }
  const virtualNm = srcPackageId.startsWith('@')
    ? dirname(dirname(srcPkgReal))
    : dirname(srcPkgReal);
  if (basename(virtualNm) !== 'node_modules' || !isWithinRoot(exactEntryRoot, virtualNm)) {
    return;
  }

  activePkgRealPaths.add(srcPkgReal);
  try {
    const siblings = await listNodeModulesPackages(virtualNm);
    for (const sibling of siblings) {
      if (sibling.pkgName === srcPackageId) {
        continue;
      }
      const depDest = join(destPackageRoot, 'node_modules', ...sibling.pkgName.split('/'));
      try {
        await lstat(depDest);
        // Already present directly in destPackageRoot/node_modules.
        continue;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw err;
        }
      }
      const depReal = await realpath(sibling.fullPath);
      if (!isWithinRoot(exactEntryRoot, depReal)) {
        throw new Error(
          `Runtime dependency "${sibling.pkgName}" escapes pinned extension entry.`,
        );
      }
      await copyDirectoryBounded(depReal, depDest, exactEntryRoot, new Set());
      await materializePnpmSiblingDeps(
        depReal,
        depDest,
        sibling.pkgName,
        exactEntryRoot,
        activePkgRealPaths,
      );
    }
  } finally {
    activePkgRealPaths.delete(srcPkgReal);
  }
}

export interface StageImmutablePluginResult {
  readonly stagingHolderDir: string;
  readonly stagedPluginRoot: string;
  readonly runtimeTreeIntegrity: string;
}

/**
 * Materialize a plugin package and all of its runtime dependencies (including
 * `node_modules` and pnpm virtual-store siblings) into a fresh per-execution
 * immutable staging directory (`0o444` files / `0o555` dirs, zero symlinks)
 * and compute its full SHA-256 SRI digest *after* staging.
 */
export async function stageImmutablePluginRuntimeTree(options: {
  exactEntryRoot: string;
  pluginRoot: string;
  pluginId: string;
  stagingParentDir?: string;
}): Promise<StageImmutablePluginResult> {
  const exactEntryReal = await realpath(options.exactEntryRoot);
  const pluginReal = await realpath(options.pluginRoot);
  if (!isWithinRoot(exactEntryReal, pluginReal)) {
    throw new Error(`Plugin root escapes pinned extension entry: ${options.pluginRoot}`);
  }

  const rawHolderDir = await mkdtemp(join(options.stagingParentDir ?? tmpdir(), 'kb-cloud-plugin-'));
  try {
    const stagingHolderDir = await realpath(rawHolderDir);
    await chmod(stagingHolderDir, 0o700);
    const stagedPluginRoot = join(stagingHolderDir, 'plugin');
    await copyDirectoryBounded(pluginReal, stagedPluginRoot, exactEntryReal, new Set());
    await materializePnpmSiblingDeps(
      pluginReal,
      stagedPluginRoot,
      options.pluginId,
      exactEntryReal,
      new Set(),
    );
    await lockTreeReadOnly(stagedPluginRoot);
    await chmod(stagedPluginRoot, 0o555);
    const runtimeTreeIntegrity = await computeFullDirectoryIntegrity(stagedPluginRoot);
    return {
      stagingHolderDir,
      stagedPluginRoot,
      runtimeTreeIntegrity,
    };
  } catch (err) {
    await cleanupImmutableStagedDir(rawHolderDir);
    throw err;
  }
}

/**
 * Compute the exact full-runtime SHA-256 SRI digest (including `node_modules`
 * and pnpm virtual-store siblings) for a plugin installed in an extension store.
 */
export async function computeStorePluginRuntimeIntegrity(options: {
  exactEntryRoot: string;
  pluginRoot: string;
  pluginId: string;
}): Promise<string> {
  const staged = await stageImmutablePluginRuntimeTree(options);
  try {
    return staged.runtimeTreeIntegrity;
  } finally {
    await cleanupImmutableStagedDir(staged.stagingHolderDir);
  }
}

export interface StageImmutableBootstrapResult {
  readonly stagingHolderDir: string;
  readonly stagedBootstrapDir: string;
  readonly actualIntegrity: string;
}

async function readPluginRuntimePackageManifest(bootstrapDir: string): Promise<string> {
  let current = bootstrapDir;
  for (;;) {
    const candidate = join(current, 'package.json');
    let info;
    try {
      info = await lstat(candidate);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw err;
      }
      const parent = dirname(current);
      if (parent === current) {
        break;
      }
      current = parent;
      continue;
    }
    if (!info.isFile() || info.isSymbolicLink()) {
      throw new Error(`Runtime package manifest must be a regular non-symlink file: ${candidate}`);
    }
    const parsed = JSON.parse(await readFile(candidate, 'utf-8')) as {
      name?: unknown;
      version?: unknown;
      type?: unknown;
      engines?: { node?: unknown };
    };
    if (parsed.name === '@kb-labs/plugin-runtime') {
      if (typeof parsed.engines?.node !== 'string' || parsed.engines.node.trim().length === 0) {
        throw new Error(`@kb-labs/plugin-runtime package.json is missing engines.node: ${candidate}`);
      }
      return JSON.stringify(
        {
          name: '@kb-labs/plugin-runtime',
          version: typeof parsed.version === 'string' ? parsed.version : '0.0.0',
          type: 'module',
          engines: { node: parsed.engines.node },
        },
        null,
        2,
      ) + '\n';
    }
    const parent = dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  throw new Error(
    `Cannot locate @kb-labs/plugin-runtime/package.json from bootstrap directory: ${bootstrapDir}`,
  );
}

/**
 * Compute the canonical SHA-256 SRI digest covering `bootstrap.js` and its
 * companion `esm-loader-hooks.js` (so tampering with either file fails closed).
 */
export function computeRuntimeBootstrapIntegrity(
  bootstrapBytes: Uint8Array,
  esmLoaderHooksBytes: Uint8Array,
): string {
  const hash = createHash('sha256');
  hash.update('bootstrap.js\0');
  hash.update(String(bootstrapBytes.byteLength));
  hash.update('\0');
  hash.update(bootstrapBytes);
  hash.update('\0esm-loader-hooks.js\0');
  hash.update(String(esmLoaderHooksBytes.byteLength));
  hash.update('\0');
  hash.update(esmLoaderHooksBytes);
  return `sha256-${hash.digest('base64')}`;
}

/**
 * Copy `bootstrap.js`, its companion `esm-loader-hooks.js`, and its minimal
 * `@kb-labs/plugin-runtime` `package.json` (so `node-engine.mjs` resolves
 * `engines.node` inside `/kb-runtime`) into a fresh immutable staging directory
 * (`0o555` dir, `0o444` files) and verify the *staged* bytes against
 * `expectedIntegrity` (`P1-12`, `P2-7`).
 */
export async function stageImmutableBootstrapDir(
  bootstrapFilePath: string,
  expectedIntegrity?: string,
): Promise<StageImmutableBootstrapResult> {
  const bootstrapDir = dirname(bootstrapFilePath);
  const dirStat = await lstat(bootstrapDir);
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    throw new Error('Runtime bootstrap directory must be a non-symlink directory');
  }
  const canonicalBootstrapDir = await realpath(bootstrapDir);
  const fileStat = await lstat(bootstrapFilePath);
  if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
    throw new Error('Runtime bootstrap file must be a regular non-symlink file');
  }
  const canonicalBootstrapFile = await realpath(bootstrapFilePath);
  if (!canonicalBootstrapFile.startsWith(canonicalBootstrapDir + sep)) {
    throw new Error('Runtime bootstrap file escapes its canonical directory');
  }
  const hooksSourcePath = join(canonicalBootstrapDir, 'esm-loader-hooks.js');
  let hooksStat;
  try {
    hooksStat = await lstat(hooksSourcePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(
        `Required runtime ESM loader hooks file is missing next to bootstrap.js: ${hooksSourcePath}`,
      );
    }
    throw err;
  }
  if (!hooksStat.isFile() || hooksStat.isSymbolicLink()) {
    throw new Error('Runtime ESM loader hooks file must be a regular non-symlink file');
  }
  const canonicalHooksFile = await realpath(hooksSourcePath);
  if (!canonicalHooksFile.startsWith(canonicalBootstrapDir + sep)) {
    throw new Error('Runtime ESM loader hooks file escapes its canonical directory');
  }
  const runtimeManifestJson = await readPluginRuntimePackageManifest(canonicalBootstrapDir);

  const rawHolderDir = await mkdtemp(join(tmpdir(), 'kb-cloud-bootstrap-'));
  try {
    const stagingHolderDir = await realpath(rawHolderDir);
    await chmod(stagingHolderDir, 0o700);
    const stagedBootstrapDir = join(stagingHolderDir, 'runtime');
    await mkdir(stagedBootstrapDir, { recursive: true });
    const srcBytes = await readFile(canonicalBootstrapFile);
    const hooksBytes = await readFile(canonicalHooksFile);
    const stagedFile = join(stagedBootstrapDir, 'bootstrap.js');
    const stagedHooksFile = join(stagedBootstrapDir, 'esm-loader-hooks.js');
    const stagedManifest = join(stagedBootstrapDir, 'package.json');
    await writeFile(stagedFile, srcBytes);
    await writeFile(stagedHooksFile, hooksBytes);
    await writeFile(stagedManifest, runtimeManifestJson, 'utf-8');
    await chmod(stagedFile, 0o444);
    await chmod(stagedHooksFile, 0o444);
    await chmod(stagedManifest, 0o444);
    await chmod(stagedBootstrapDir, 0o555);
    const verifiedBytes = await readFile(stagedFile);
    const verifiedHooksBytes = await readFile(stagedHooksFile);
    const actualIntegrity = computeRuntimeBootstrapIntegrity(verifiedBytes, verifiedHooksBytes);
    if (expectedIntegrity && actualIntegrity !== expectedIntegrity) {
      throw new Error(
        `Runtime bootstrap integrity mismatch: expected ${expectedIntegrity}, got ${actualIntegrity}`,
      );
    }
    return {
      stagingHolderDir,
      stagedBootstrapDir,
      actualIntegrity,
    };
  } catch (err) {
    await cleanupImmutableStagedDir(rawHolderDir);
    throw err;
  }
}

export interface StageImmutablePlatformResult {
  readonly stagingHolderDir: string;
  readonly stagedPlatformDir: string;
  readonly actualIntegrity: string;
}

/**
 * Materialize an optional host `platformRoot` directory into a fresh
 * per-execution immutable staging directory (`0o555` dirs, `0o444` files, zero
 * symlinks, no `.git`) and verify its full SHA-256 SRI digest *after* staging
 * so host-side mutations after verification cannot alter `/kb-platform`.
 */
export async function stageImmutablePlatformDir(
  platformRoot: string,
  expectedIntegrity: string,
): Promise<StageImmutablePlatformResult> {
  const dirStat = await lstat(platformRoot);
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    throw new Error(`platformRoot must be a non-symlink directory: ${platformRoot}`);
  }
  const canonicalPlatformRoot = await realpath(platformRoot);
  const rawHolderDir = await mkdtemp(join(tmpdir(), 'kb-cloud-platform-'));
  try {
    const stagingHolderDir = await realpath(rawHolderDir);
    await chmod(stagingHolderDir, 0o700);
    const stagedPlatformDir = join(stagingHolderDir, 'platform');
    await copyDirectoryBounded(
      canonicalPlatformRoot,
      stagedPlatformDir,
      canonicalPlatformRoot,
      new Set(),
    );
    await lockTreeReadOnly(stagedPlatformDir);
    await chmod(stagedPlatformDir, 0o555);
    const actualIntegrity = await computeFullDirectoryIntegrity(stagedPlatformDir, {
      requirePackageJson: false,
    });
    if (actualIntegrity !== expectedIntegrity) {
      throw new Error(
        `Platform root integrity mismatch: expected ${expectedIntegrity}, got ${actualIntegrity}`,
      );
    }
    return {
      stagingHolderDir,
      stagedPlatformDir,
      actualIntegrity,
    };
  } catch (err) {
    await cleanupImmutableStagedDir(rawHolderDir);
    throw err;
  }
}
