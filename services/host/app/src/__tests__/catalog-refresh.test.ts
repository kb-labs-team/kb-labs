import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createPlatformCatalogRefresher,
  reconcilePlatformCatalogOnBoot,
} from "../catalog-refresh.js";
import { silentLogger } from "./testkit.js";

describe("createPlatformCatalogRefresher", () => {
  let platformRoot: string;

  beforeEach(async () => {
    platformRoot = await mkdtemp(join(tmpdir(), "kb-host-catalog-refresh-"));
    await mkdir(join(platformRoot, ".kb"), { recursive: true });
    await writeFile(
      join(platformRoot, ".kb", "marketplace.lock"),
      JSON.stringify({ schema: "kb.marketplace/3", plugins: {} }),
    );
  });

  afterEach(async () => {
    await rm(platformRoot, { recursive: true, force: true });
  });

  // case: S-426.7
  it("refreshes catalog and notifies callback only when platform lock fingerprint changes", async () => {
    const refresh = vi.fn(async () => undefined);
    const onRefreshed = vi.fn(async () => undefined);
    const refresher = createPlatformCatalogRefresher({
      platformRoot,
      catalog: { refresh },
      logger: silentLogger(),
      onRefreshed,
    });

    await refresher.captureBaseline();
    expect(await refresher.refreshIfChanged()).toBe(false);
    expect(refresh).not.toHaveBeenCalled();
    expect(onRefreshed).not.toHaveBeenCalled();

    await writeFile(
      join(platformRoot, ".kb", "marketplace.lock"),
      JSON.stringify({
        schema: "kb.marketplace/3",
        plugins: {
          "@vendor/live": { link: "/tmp/live", enabled: true, source: "local" },
        },
      }),
    );

    expect(await refresher.refreshIfChanged()).toBe(true);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(onRefreshed).toHaveBeenCalledTimes(1);

    expect(await refresher.refreshIfChanged()).toBe(false);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  // case: S-426.7
  it("coalesces concurrent refreshes and retries after a failed refresh", async () => {
    let shouldFail = true;
    let releaseRefresh!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    const refresh = vi.fn(async () => {
      if (shouldFail) {
        shouldFail = false;
        throw new Error("transient lock read error");
      }
      await gate;
    });
    const onRefreshed = vi.fn(async () => undefined);
    const refresher = createPlatformCatalogRefresher({
      platformRoot,
      catalog: { refresh },
      logger: silentLogger(),
      onRefreshed,
    });

    await refresher.captureBaseline();
    await writeFile(
      join(platformRoot, ".kb", "marketplace.lock"),
      JSON.stringify({
        schema: "kb.marketplace/3",
        plugins: {
          "@vendor/live": { link: "/tmp/live", enabled: true, source: "local" },
        },
      }),
    );

    expect(await refresher.refreshIfChanged()).toBe(false);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(onRefreshed).not.toHaveBeenCalled();

    const first = refresher.refreshIfChanged();
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));
    const second = refresher.refreshIfChanged();
    releaseRefresh();
    const [r1, r2] = await Promise.all([first, second]);

    expect(r1).toBe(true);
    expect(r2).toBe(true);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(onRefreshed).toHaveBeenCalledTimes(1);
  });

  // case: S-426.7
  it("retries when onRefreshed (RBAC sync) fails without committing the new fingerprint", async () => {
    let failSync = true;
    const refresh = vi.fn(async () => undefined);
    const onRefreshed = vi.fn(async () => {
      if (failSync) {
        failSync = false;
        throw new Error("transient RBAC database failure");
      }
    });
    const refresher = createPlatformCatalogRefresher({
      platformRoot,
      catalog: { refresh },
      logger: silentLogger(),
      onRefreshed,
    });

    await refresher.captureBaseline();
    await writeFile(
      join(platformRoot, ".kb", "marketplace.lock"),
      JSON.stringify({
        schema: "kb.marketplace/3",
        plugins: {
          "@vendor/live": { link: "/tmp/live", enabled: true, source: "local" },
        },
      }),
    );

    expect(await refresher.refreshIfChanged()).toBe(false);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(onRefreshed).toHaveBeenCalledTimes(1);

    // Fingerprint was not committed, so the next call retries both refresh and RBAC sync.
    expect(await refresher.refreshIfChanged()).toBe(true);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(onRefreshed).toHaveBeenCalledTimes(2);
    expect(await refresher.refreshIfChanged()).toBe(false);
  });

  // case: S-426.7
  it("runs a trailing refresh pass when a forced refresh arrives during an in-flight refresh", async () => {
    const seenLocks: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let callCount = 0;
    const refresh = vi.fn(async () => {
      callCount += 1;
      const content = await (await import("node:fs/promises")).readFile(
        join(platformRoot, ".kb", "marketplace.lock"),
        "utf8",
      );
      seenLocks.push(content);
      if (callCount === 1) {
        await firstGate;
      }
    });
    const onRefreshed = vi.fn(async () => undefined);
    const refresher = createPlatformCatalogRefresher({
      platformRoot,
      catalog: { refresh },
      logger: silentLogger(),
      onRefreshed,
    });

    await refresher.captureBaseline();
    const lockA = JSON.stringify({ schema: "kb.marketplace/3", plugins: { "@v/a": { link: "/a", enabled: true, source: "local" } } });
    const lockB = JSON.stringify({ schema: "kb.marketplace/3", plugins: { "@v/b": { link: "/b", enabled: true, source: "local" } } });
    await writeFile(join(platformRoot, ".kb", "marketplace.lock"), lockA);

    const first = refresher.refreshIfChanged();
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));

    await writeFile(join(platformRoot, ".kb", "marketplace.lock"), lockB);
    const forcedTrailing = refresher.refreshIfChanged(true);
    const forcedCoalesced = refresher.refreshIfChanged(true);

    releaseFirst();
    expect(await Promise.all([first, forcedTrailing, forcedCoalesced])).toEqual([true, true, true]);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(onRefreshed).toHaveBeenCalledTimes(2);
    expect(seenLocks).toEqual([lockA, lockB]);
  });

  // case: S-426.7
  it("invalidates fingerprint when a linked local plugin manifest or package.json changes", async () => {
    const linkedDir = join(platformRoot, "plugins", "linked-demo");
    await mkdir(linkedDir, { recursive: true });
    await writeFile(
      join(linkedDir, "package.json"),
      JSON.stringify({ name: "@vendor/linked-demo", version: "1.0.0", kb: { manifest: "./kb.plugin.json" } }),
    );
    await writeFile(
      join(linkedDir, "kb.plugin.json"),
      JSON.stringify({ schema: "kb.plugin/3", id: "@vendor/linked-demo", version: "1.0.0" }),
    );
    await writeFile(
      join(platformRoot, ".kb", "marketplace.lock"),
      JSON.stringify({
        schema: "kb.marketplace/3",
        plugins: {
          "@vendor/linked-demo": { link: linkedDir, enabled: true, source: "local" },
        },
      }),
    );

    const refresh = vi.fn(async () => undefined);
    const refresher = createPlatformCatalogRefresher({
      platformRoot,
      catalog: { refresh },
      logger: silentLogger(),
    });

    await refresher.captureBaseline();
    expect(await refresher.refreshIfChanged()).toBe(false);

    await writeFile(
      join(linkedDir, "kb.plugin.json"),
      JSON.stringify({ schema: "kb.plugin/3", id: "@vendor/linked-demo", version: "1.0.1" }),
    );
    expect(await refresher.refreshIfChanged()).toBe(true);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(await refresher.refreshIfChanged()).toBe(false);
  });

  // case: S-426.7
  it("invalidates fingerprint when only the adjacent manifest.json of a dist/manifest.js linked plugin changes", async () => {
    const linkedDir = join(platformRoot, "plugins", "linked-built");
    const distDir = join(linkedDir, "dist");
    await mkdir(distDir, { recursive: true });
    await writeFile(
      join(linkedDir, "package.json"),
      JSON.stringify({ name: "@vendor/linked-built", version: "1.0.0", kb: { manifest: "./dist/manifest.js" } }),
    );
    await writeFile(join(distDir, "manifest.js"), "export const manifest = {};");
    await writeFile(
      join(distDir, "manifest.json"),
      JSON.stringify({ schema: "kb.plugin/3", id: "@vendor/linked-built", version: "1.0.0" }),
    );
    await writeFile(
      join(platformRoot, ".kb", "marketplace.lock"),
      JSON.stringify({
        schema: "kb.marketplace/3",
        plugins: {
          "@vendor/linked-built": { link: linkedDir, enabled: true, source: "local" },
        },
      }),
    );

    const refresh = vi.fn(async () => undefined);
    const onRefreshed = vi.fn(async () => undefined);
    const refresher = createPlatformCatalogRefresher({
      platformRoot,
      catalog: { refresh },
      logger: silentLogger(),
      onRefreshed,
    });

    await refresher.captureBaseline();
    expect(await refresher.refreshIfChanged()).toBe(false);

    // Edit only the adjacent manifest.json loaded by core/discovery manifest-loader.ts.
    await writeFile(
      join(distDir, "manifest.json"),
      JSON.stringify({ schema: "kb.plugin/3", id: "@vendor/linked-built", version: "1.0.0", display: { name: "Updated" } }),
    );
    expect(await refresher.refreshIfChanged()).toBe(true);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(onRefreshed).toHaveBeenCalledTimes(1);
    expect(await refresher.refreshIfChanged()).toBe(false);
  });

  // case: S-426.7
  it("invalidates baseline after a failed boot reconciliation so the next ordinary refresh retries", async () => {
    let failFirst = true;
    const refresh = vi.fn(async () => {
      if (failFirst) {
        failFirst = false;
        throw new Error("boot refresh failed");
      }
    });
    const onRefreshed = vi.fn(async () => undefined);
    const refresher = createPlatformCatalogRefresher({
      platformRoot,
      catalog: { refresh },
      logger: silentLogger(),
      onRefreshed,
    });

    const reconciled = await reconcilePlatformCatalogOnBoot({
      refresher,
      bootDiscoveryFingerprint: "boot-fp-1",
      readDiscoveryFingerprint: async () => "post-boot-fp-2",
    });

    expect(reconciled).toBe(false);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(onRefreshed).not.toHaveBeenCalled();

    // Baseline was invalidated on failed boot reconciliation, so ordinary refresh retries.
    expect(await refresher.refreshIfChanged()).toBe(true);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(onRefreshed).toHaveBeenCalledTimes(1);
    expect(await refresher.refreshIfChanged()).toBe(false);
  });
});
