/**
 * @module @kb-labs/host-app/catalog-refresh
 *
 * Lightweight fingerprint watcher for platform-level marketplace state and
 * linked local plugin manifests so Host endpoints (`/api/v1/studio/registry`,
 * `/api/v1/plugins/registry`, RBAC metadata) reflect installed, updated, or
 * removed plugins without restarting `kb-host`.
 */

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import type { IContextLogger } from "@kb-labs/core-platform";

const PLATFORM_STATE_FILES = [
  join(".kb", "marketplace.lock"),
  join(".kb", "marketplace-trust.json"),
  join(".kb", "kb.config.json"),
] as const;

export interface PlatformCatalogRefresherOptions {
  platformRoot: string;
  catalog: { refresh(): Promise<void> };
  logger: IContextLogger;
  onRefreshed?: () => Promise<void> | void;
}

export interface PlatformCatalogRefresher {
  captureBaseline(): Promise<void>;
  refreshIfChanged(force?: boolean): Promise<boolean>;
}

async function hashFileOrMissing(
  hash: ReturnType<typeof createHash>,
  label: string,
  filePath: string,
): Promise<void> {
  hash.update(label);
  hash.update("\0");
  try {
    const content = await readFile(filePath);
    hash.update("present\0");
    hash.update(content);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      hash.update("missing");
    } else {
      throw error;
    }
  }
  hash.update("\0");
}

async function collectLinkedPluginFiles(platformRoot: string): Promise<string[]> {
  const lockPath = join(platformRoot, ".kb", "marketplace.lock");
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(lockPath, "utf8"));
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object" || !("plugins" in parsed)) {
    return [];
  }
  const plugins = (parsed as { plugins?: unknown }).plugins;
  if (!plugins || typeof plugins !== "object") {
    return [];
  }
  const files = new Set<string>();
  for (const rawEntry of Object.values(plugins as Record<string, unknown>)) {
    if (!rawEntry || typeof rawEntry !== "object") {
      continue;
    }
    const entry = rawEntry as {
      source?: unknown;
      link?: unknown;
      resolvedPath?: unknown;
    };
    if (entry.source !== "local") {
      continue;
    }
    const rawDir =
      typeof entry.link === "string" && entry.link.trim()
        ? entry.link.trim()
        : typeof entry.resolvedPath === "string" && entry.resolvedPath.trim()
          ? entry.resolvedPath.trim()
          : undefined;
    if (!rawDir) {
      continue;
    }
    const pluginDir = isAbsolute(rawDir) ? rawDir : resolve(platformRoot, rawDir);
    const pkgPath = join(pluginDir, "package.json");
    files.add(pkgPath);
    files.add(join(pluginDir, "kb.plugin.json"));
    try {
      const pkg = JSON.parse(await readFile(pkgPath, "utf8")) as {
        kb?: { manifest?: unknown };
      };
      if (typeof pkg.kb?.manifest === "string" && pkg.kb.manifest.trim()) {
        const declared = pkg.kb.manifest.trim();
        files.add(isAbsolute(declared) ? declared : resolve(pluginDir, declared));
      }
    } catch {
      // Missing or invalid package.json is still hashed as bytes / missing below.
    }
  }
  return [...files].sort();
}

async function computePlatformStateFingerprint(platformRoot: string): Promise<string> {
  const hash = createHash("sha256");
  for (const relativePath of PLATFORM_STATE_FILES) {
    await hashFileOrMissing(hash, relativePath, join(platformRoot, relativePath));
  }
  const linkedFiles = await collectLinkedPluginFiles(platformRoot);
  for (const linkedFile of linkedFiles) {
    await hashFileOrMissing(hash, `linked:${linkedFile}`, linkedFile);
  }
  return hash.digest("hex");
}

export function createPlatformCatalogRefresher(
  options: PlatformCatalogRefresherOptions,
): PlatformCatalogRefresher {
  let baselineCaptured = false;
  let lastFingerprint: string | undefined;
  let inflight: Promise<boolean> | undefined;
  let trailing:
    | { promise: Promise<boolean>; resolve: (ok: boolean) => void }
    | undefined;

  function ensureTrailing(): Promise<boolean> {
    if (!trailing) {
      let resolveTrailing!: (ok: boolean) => void;
      const promise = new Promise<boolean>((res) => {
        resolveTrailing = res;
      });
      trailing = { promise, resolve: resolveTrailing };
    }
    return trailing.promise;
  }

  async function runPass(targetFingerprint: string): Promise<boolean> {
    try {
      await options.catalog.refresh();
      await options.onRefreshed?.();
      // Commit fingerprint only after BOTH catalog refresh and RBAC sync succeed.
      lastFingerprint = targetFingerprint;
      baselineCaptured = true;
      return true;
    } catch (error) {
      options.logger.warn("Could not refresh platform plugin catalog", {
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  async function executeLoop(initialFingerprint: string): Promise<boolean> {
    try {
      let result = await runPass(initialFingerprint);
      while (trailing) {
        const pending = trailing;
        trailing = undefined;
        let nextFingerprint: string;
        try {
          nextFingerprint = await computePlatformStateFingerprint(options.platformRoot);
        } catch (error) {
          options.logger.warn("Could not read platform catalog fingerprint", {
            error: error instanceof Error ? error.message : String(error),
          });
          result = false;
          pending.resolve(false);
          continue;
        }
        result = await runPass(nextFingerprint);
        pending.resolve(result);
      }
      return result;
    } finally {
      inflight = undefined;
      if (trailing) {
        const dangling = trailing;
        trailing = undefined;
        dangling.resolve(false);
      }
    }
  }

  async function captureBaseline(): Promise<void> {
    try {
      lastFingerprint = await computePlatformStateFingerprint(options.platformRoot);
      baselineCaptured = true;
    } catch (error) {
      options.logger.warn("Could not capture initial platform catalog fingerprint", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async function refreshIfChanged(force = false): Promise<boolean> {
    if (inflight) {
      return force ? ensureTrailing() : inflight;
    }
    let currentFingerprint: string;
    try {
      currentFingerprint = await computePlatformStateFingerprint(options.platformRoot);
    } catch (error) {
      options.logger.warn("Could not read platform catalog fingerprint", {
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
    if (!force && baselineCaptured && currentFingerprint === lastFingerprint) {
      return false;
    }
    if (inflight) {
      return force ? ensureTrailing() : inflight;
    }
    inflight = executeLoop(currentFingerprint);
    return inflight;
  }

  return {
    captureBaseline,
    refreshIfChanged,
  };
}
