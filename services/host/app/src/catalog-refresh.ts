/**
 * @module @kb-labs/host-app/catalog-refresh
 *
 * Lightweight fingerprint watcher for platform-level marketplace state so Host
 * endpoints (`/api/v1/studio/registry`, `/api/v1/plugins/registry`, RBAC
 * metadata) reflect installed/updated/removed plugins without restarting
 * `kb-host`.
 */

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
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

async function computePlatformStateFingerprint(platformRoot: string): Promise<string> {
  const hash = createHash("sha256");
  for (const relativePath of PLATFORM_STATE_FILES) {
    const filePath = join(platformRoot, relativePath);
    hash.update(relativePath);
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
  return hash.digest("hex");
}

export function createPlatformCatalogRefresher(
  options: PlatformCatalogRefresherOptions,
): PlatformCatalogRefresher {
  let baselineCaptured = false;
  let lastFingerprint: string | undefined;
  let inflight: Promise<boolean> | undefined;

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
    if (inflight && !force) {
      return inflight;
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
      return inflight;
    }
    inflight = (async () => {
      try {
        await options.catalog.refresh();
        lastFingerprint = currentFingerprint;
        baselineCaptured = true;
        await options.onRefreshed?.();
        return true;
      } catch (error) {
        options.logger.warn("Could not refresh platform plugin catalog", {
          error: error instanceof Error ? error.message : String(error),
        });
        return false;
      } finally {
        inflight = undefined;
      }
    })();
    return inflight;
  }

  return {
    captureBaseline,
    refreshIfChanged,
  };
}
