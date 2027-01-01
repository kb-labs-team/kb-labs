import { mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readLocalPluginReview } from "./local-plugin-review.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "kb-local-plugin-review-"));
  tempDirs.push(dir);
  return dir;
}

async function writePlugin(
  projectRoot: string,
  slug: string,
  options: {
    pkg?: unknown;
    manifest?: unknown;
    remote?: string;
    rawPkg?: string;
    rawManifest?: string;
  } = {},
) {
  const pluginDir = path.join(projectRoot, ".kb", "plugins", slug);
  await mkdir(path.join(pluginDir, "dist", "widgets"), { recursive: true });
  const pkgPath = path.join(pluginDir, "package.json");
  const manifestPath = path.join(pluginDir, "dist", "manifest.json");
  const remotePath = path.join(pluginDir, "dist", "widgets", "remoteEntry.js");

  await writeFile(
    pkgPath,
    options.rawPkg ?? JSON.stringify(options.pkg ?? { name: `@acme/${slug}`, version: "1.2.3" }),
    "utf8",
  );
  await writeFile(
    manifestPath,
    options.rawManifest ??
      JSON.stringify(
        options.manifest ?? {
          schema: "kb.plugin/3",
          id: `@acme/${slug}`,
          version: "1.2.3",
          studio: { pages: [{ route: `/p/${slug}/home` }] },
          permissions: { fs: { read: ["."] } },
        },
      ),
    "utf8",
  );
  await writeFile(remotePath, options.remote ?? "export default {};", "utf8");
  return { pluginDir, pkgPath, manifestPath, remotePath };
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("readLocalPluginReview", () => {
  it("reads valid inert plugin metadata and build timestamps", async () => {
    const root = await makeTempDir();
    const { pluginDir, manifestPath, remotePath } = await writePlugin(root, "sample-plugin");
    const [manifestStat, remoteStat, expectedPath] = await Promise.all([
      stat(manifestPath),
      stat(remotePath),
      realpath(pluginDir),
    ]);

    const review = await readLocalPluginReview(root, "sample-plugin");
    expect(review).toEqual({
      id: "@acme/sample-plugin",
      version: "1.2.3",
      path: expectedPath,
      route: "/p/sample-plugin/home",
      builtAt: Math.min(manifestStat.mtimeMs, remoteStat.mtimeMs),
      finishedAt: Math.max(manifestStat.mtimeMs, remoteStat.mtimeMs),
      permissions: { fs: { read: ["."] } },
    });
  });

  it("defaults permissions to an empty object when manifest omits permissions", async () => {
    const root = await makeTempDir();
    await writePlugin(root, "minimal-plugin", {
      pkg: { name: "minimal-plugin", version: "0.1.0" },
      manifest: {
        schema: "kb.plugin/3",
        id: "minimal-plugin",
        version: "0.1.0",
        studio: { pages: [{ route: "/p/minimal-plugin" }] },
      },
    });

    const review = await readLocalPluginReview(root, "minimal-plugin");
    expect(review?.permissions).toEqual({});
    expect(review?.id).toBe("minimal-plugin");
    expect(review?.route).toBe("/p/minimal-plugin");
  });

  it("rejects invalid slugs before reading the filesystem", async () => {
    const root = await makeTempDir();
    for (const slug of ["../escape", "Upper", "-leading", "has_underscore", "a".repeat(82), ""]) {
      expect(await readLocalPluginReview(root, slug)).toBeNull();
    }
  });

  it("rejects symlinks, empty files, missing files, and oversized JSON", async () => {
    const root = await makeTempDir();
    expect(await readLocalPluginReview(root, "missing")).toBeNull();

    const outside = path.join(root, "outside.json");
    await writeFile(outside, JSON.stringify({ name: "sym-plugin", version: "1.0.0" }), "utf8");
    const { pkgPath } = await writePlugin(root, "sym-plugin", {
      pkg: { name: "sym-plugin", version: "1.0.0" },
      manifest: {
        schema: "kb.plugin/3",
        id: "sym-plugin",
        version: "1.0.0",
        studio: { pages: [{ route: "/p/sym-plugin" }] },
      },
    });
    await rm(pkgPath);
    await symlink(outside, pkgPath);
    expect(await readLocalPluginReview(root, "sym-plugin")).toBeNull();

    await writePlugin(root, "empty-remote", { remote: "" });
    expect(await readLocalPluginReview(root, "empty-remote")).toBeNull();

    await writePlugin(root, "huge-manifest", {
      rawManifest: " ".repeat(1_048_577),
    });
    expect(await readLocalPluginReview(root, "huge-manifest")).toBeNull();
  });

  it("rejects mismatched metadata, wrong schema, invalid routes, and malformed JSON", async () => {
    const root = await makeTempDir();

    await writePlugin(root, "bad-json", { rawPkg: "{not json" });
    expect(await readLocalPluginReview(root, "bad-json")).toBeNull();

    await writePlugin(root, "name-mismatch", {
      pkg: { name: "@acme/other-name", version: "1.0.0" },
      manifest: {
        schema: "kb.plugin/3",
        id: "@acme/other-name",
        version: "1.0.0",
        studio: { pages: [{ route: "/p/name-mismatch" }] },
      },
    });
    expect(await readLocalPluginReview(root, "name-mismatch")).toBeNull();

    await writePlugin(root, "wrong-schema", {
      manifest: {
        schema: "kb.plugin/2",
        id: "@acme/wrong-schema",
        version: "1.2.3",
        studio: { pages: [{ route: "/p/wrong-schema" }] },
      },
    });
    expect(await readLocalPluginReview(root, "wrong-schema")).toBeNull();

    await writePlugin(root, "version-mismatch", {
      manifest: {
        schema: "kb.plugin/3",
        id: "@acme/version-mismatch",
        version: "9.9.9",
        studio: { pages: [{ route: "/p/version-mismatch" }] },
      },
    });
    expect(await readLocalPluginReview(root, "version-mismatch")).toBeNull();

    for (const badRoute of ["/wrong/path", "/p/Upper", "/p/bad?x=1", "/p/", ""]) {
      const slug = `bad-route-${badRoute.length}`;
      await writePlugin(root, slug, {
        pkg: { name: slug, version: "1.0.0" },
        manifest: {
          schema: "kb.plugin/3",
          id: slug,
          version: "1.0.0",
          studio: { pages: [{ route: badRoute }] },
        },
      });
      expect(await readLocalPluginReview(root, slug)).toBeNull();
    }
  });
});
