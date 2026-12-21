/**
 * @module @kb-labs/core-extension-store/store
 * The shared per-machine store of installed plugin/adapter versions
 * (ADR-0048 D2). One directory per exact version; the package tree is immutable
 * after publish. A missing verified archive digest may be backfilled once in
 * entry metadata under the store lock.
 */

import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { withFileLock, type FileLockOptions } from '@kb-labs/core-project-registry';
import { STORE_ENTRY_SCHEMA, type StoreEntry, type InstallPackageRequest, type PackageInstaller, type ResolvedStoreEntry, type StoreEntryRef } from './types.js';
import { readStoreEntry, serializeStoreEntry } from './entry.js';
import { readStaticManifest } from './manifest.js';
import { PnpmInstaller } from './pnpm-installer.js';
import { IntegrityMismatchError, StoreInstallError } from './errors.js';
import {
  entryPackagePath,
  resolveEntryDir,
  resolveStoreRoot,
  storeCasDir,
  storeEntriesDir,
  storeLockPath,
  storeTmpDir,
  type StoreRootOptions,
} from './store-paths.js';

/** How often the `.used` mtime marker is refreshed on a hit — at most once a day (ADR-0048 D2). */
const USED_MARKER_REFRESH_MS = 24 * 60 * 60 * 1000;

function isAbsoluteHttpArtifactURL(spec: string | undefined): boolean {
  if (!spec || !/^https?:\/\//i.test(spec)) { return false; }
  try {
    const url = new URL(spec);
    return (url.protocol === 'http:' || url.protocol === 'https:') &&
      url.hostname.length > 0 &&
      url.username.length === 0 &&
      url.password.length === 0;
  } catch {
    return false;
  }
}

export interface ExtensionStoreOptions extends StoreRootOptions {
  /** Installed platform root whose cached package artifacts may back local file dependencies. */
  platformRoot?: string;
  /** Package installer. Defaults to a real `pnpm install`. Tests may substitute a fake. */
  installer?: PackageInstaller;
  now?: () => Date;
  lock?: FileLockOptions;
}

export interface IExtensionStore {
  readonly root: string;
  readonly casDir: string;
  readonly entriesDir: string;

  /**
   * Read-only lookup: returns the entry if it is already in the store, never
   * installs. Verifies integrity against `expectedIntegrity` when given (a
   * project's pin) and throws `IntegrityMismatchError` on mismatch.
   */
  lookup(ref: StoreEntryRef & { expectedIntegrity?: string }): Promise<ResolvedStoreEntry | undefined>;

  /**
   * Version resolution (ADR-0048 D4 step 3-4): returns the on-disk path for
   * `name`@`version`, installing it into the store first if it is not already
   * present. Concurrent callers racing for the same version install it once.
   */
  resolve(request: InstallPackageRequest): Promise<ResolvedStoreEntry>;

  /** One-time monotonic metadata backfill after the exact installed tree has been matched to a verified archive. */
  backfillArtifactSha256?(request: StoreEntryRef & { expectedIntegrity: string; artifactSha256: string }): Promise<ResolvedStoreEntry>;

  /** Every published entry (`entry.json` present) — the read side a future `kb plugin gc` mark phase needs. */
  listEntries(): Promise<StoreEntry[]>;
}

export function createExtensionStore(options: ExtensionStoreOptions = {}): IExtensionStore {
  const root = resolveStoreRoot(options);
  const entriesDir = storeEntriesDir(root);
  const casDir = storeCasDir(root);
  const tmpDir = storeTmpDir(root);
  const lockPath = storeLockPath(root);
  const installer = options.installer ?? new PnpmInstaller();
  const now = options.now ?? (() => new Date());

  const entryJsonPath = (name: string, version: string): { entryDir: string; entryJsonPath: string } => {
    const entryDir = resolveEntryDir(root, name, version);
    return { entryDir, entryJsonPath: join(entryDir, 'entry.json') };
  };

  const toResolved = (entry: StoreEntry, entryDir: string): ResolvedStoreEntry => ({
    entry,
    entryDir,
    packageRoot: entryPackagePath(entryDir, entry.name),
  });

  const verifyIntegrity = (name: string, entry: StoreEntry, expectedIntegrity: string | undefined): void => {
    if (expectedIntegrity && entry.integrity !== expectedIntegrity) {
      throw new IntegrityMismatchError({ plugin: name, expected: expectedIntegrity, actual: entry.integrity });
    }
  };

  /** Touches `<entryDir>/.used`, but at most once a day, so a light load path never becomes a write storm. */
  const touchUsed = async (entryDir: string): Promise<void> => {
    const markerPath = join(entryDir, '.used');
    try {
      const stat = await fs.stat(markerPath);
      if (now().getTime() - stat.mtimeMs < USED_MARKER_REFRESH_MS) {return;}
    } catch {
      // No marker yet — fall through and create one.
    }
    await fs.writeFile(markerPath, '').catch(() => undefined); // best-effort: never fails a resolution
  };

  const lookup: IExtensionStore['lookup'] = async ({ name, version, expectedIntegrity }) => {
    const { entryDir, entryJsonPath: file } = entryJsonPath(name, version);
    const entry = await readStoreEntry(file);
    if (!entry) {return undefined;}
    verifyIntegrity(name, entry, expectedIntegrity);
    await touchUsed(entryDir);
    return toResolved(entry, entryDir);
  };

  const install = async (request: InstallPackageRequest): Promise<ResolvedStoreEntry> => {
    const { name, version, kind, spec, expectedIntegrity, registryUrl, usePlatformNpmrc, requireExplicitSpec, artifactHeaders } = request;
    if (requireExplicitSpec && !isAbsoluteHttpArtifactURL(spec)) {
      throw new StoreInstallError(
        { plugin: `${name}@${version}` },
        'Package source did not provide an absolute HTTP(S) artifact URL; refusing to fetch the package from a dependency registry.',
      );
    }
    const staging = join(tmpDir, randomUUID());
    try {
      const result = await installer.install({
        name,
        version,
        spec,
        expectedIntegrity,
        registryUrl,
        usePlatformNpmrc,
        artifactHeaders,
        projectDir: staging,
        casDir,
        ...(options.platformRoot ? { platformRoot: options.platformRoot } : {}),
      });
      if (expectedIntegrity && result.integrity !== expectedIntegrity) {
        throw new IntegrityMismatchError({ plugin: name, expected: expectedIntegrity, actual: result.integrity });
      }
      const manifest = await readStaticManifest(result.packageRoot);
      const entry: StoreEntry = {
        schema: STORE_ENTRY_SCHEMA,
        name,
        version,
        kind,
        integrity: result.integrity,
        ...(result.treeIntegrity ? { treeIntegrity: result.treeIntegrity } : {}),
        artifactSha256: result.artifactSha256,
        manifest,
        installedAt: now().toISOString(),
      };
      // entry.json is written last inside the staging dir: its presence marks
      // the entry complete (ADR-0048 D2). The whole directory is then published
      // by a single atomic rename.
      await fs.writeFile(join(staging, 'entry.json'), serializeStoreEntry(entry), 'utf-8');

      const { entryDir } = entryJsonPath(name, version);
      await fs.mkdir(entriesDir, { recursive: true });
      await fs.rename(staging, entryDir);
      await touchUsed(entryDir);
      return toResolved(entry, entryDir);
    } catch (err) {
      await fs.rm(staging, { recursive: true, force: true }).catch(() => undefined);
      throw err;
    }
  };

  const resolve: IExtensionStore['resolve'] = async (request) => {
    const existing = await lookup(request);
    if (existing) {return existing;}

    await fs.mkdir(root, { recursive: true, mode: 0o700 });
    return withFileLock(
      lockPath,
      async () => {
        // Re-check inside the lock: another process may have installed this
        // exact version while we were waiting for it (ADR-0048 "two installs racing").
        const raced = await lookup(request);
        return raced ?? install(request);
      },
      options.lock,
    );
  };

  const backfillArtifactSha256: IExtensionStore['backfillArtifactSha256'] = async ({ name, version, expectedIntegrity, artifactSha256 }) => {
    if (!/^[a-f0-9]{64}$/.test(artifactSha256)) {
      throw new StoreInstallError({ plugin: `${name}@${version}` }, 'A verified lowercase SHA-256 digest is required to backfill extension-store metadata.');
    }
    await fs.mkdir(root, { recursive: true, mode: 0o700 });
    return withFileLock(lockPath, async () => {
      const { entryDir, entryJsonPath: file } = entryJsonPath(name, version);
      const entry = await readStoreEntry(file);
      if (!entry || entry.name !== name || entry.version !== version) {
        throw new StoreInstallError({ plugin: `${name}@${version}` }, 'The exact immutable extension-store entry disappeared before its verified archive digest could be recorded.');
      }
      verifyIntegrity(name, entry, expectedIntegrity);
      if (entry.artifactSha256 && entry.artifactSha256 !== artifactSha256) {
        throw new IntegrityMismatchError({ plugin: name, expected: artifactSha256, actual: entry.artifactSha256 });
      }
      if (entry.artifactSha256) { return toResolved(entry, entryDir); }

      // The package directory remains immutable. Only this absent digest field
      // can be added, once, after Marketplace verified the archive and matched
      // its unpacked files against this exact store object.
      const updated: StoreEntry = { ...entry, artifactSha256 };
      const temporaryPath = `${file}.tmp.${randomUUID()}`;
      try {
        await fs.writeFile(temporaryPath, serializeStoreEntry(updated), { mode: 0o600 });
        await fs.rename(temporaryPath, file);
      } catch (error) {
        await fs.rm(temporaryPath, { force: true }).catch(() => undefined);
        throw error;
      }
      return toResolved(updated, entryDir);
    }, options.lock);
  };

  const listEntries: IExtensionStore['listEntries'] = async () => {
    let dirs: string[];
    try {
      dirs = await fs.readdir(entriesDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {return [];}
      throw err;
    }
    const entries: StoreEntry[] = [];
    for (const dir of dirs) {
      const entry = await readStoreEntry(join(entriesDir, dir, 'entry.json'));
      if (entry) {entries.push(entry);}
    }
    return entries;
  };

  return { root, casDir, entriesDir, lookup, resolve, backfillArtifactSha256, listEntries };
}
