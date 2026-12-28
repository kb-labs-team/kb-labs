import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPlatformCatalogRefresher } from "../catalog-refresh.js";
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
});
