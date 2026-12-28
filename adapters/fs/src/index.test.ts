/**
 * @module @kb-labs/adapters-fs/__tests__
 * Unit tests for FilesystemStorageAdapter
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs-extra";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { Readable } from "node:stream";
import { createAdapter } from "./index.js";
import { manifest } from "./manifest.js";
import { resolveRuntimeStatePath } from "@kb-labs/sdk/adapters";

describe("FilesystemStorageAdapter manifest", () => {
  it("declares storage as a built-in provider default", () => {
    expect(manifest.defaultFor).toEqual({ storage: [] });
  });
});

describe("FilesystemStorageAdapter", () => {
  let tmpDir: string;
  let storage: ReturnType<typeof createAdapter>;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "kb-test-fs-"));
    storage = createAdapter({ baseDir: tmpDir });
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it("stores default data under the platform state directory for an unregistered project", async () => {
    const previousCwd = process.cwd();
    const previousKbHome = process.env.KB_HOME;
    const kbHome = join(tmpDir, "platform-state");
    process.env.KB_HOME = kbHome;
    process.chdir(tmpDir);
    try {
      const defaultStorage = createAdapter();
      await defaultStorage.write("default-path.txt", Buffer.from("state"));

      const stateFile = resolveRuntimeStatePath(tmpDir, ["storage", "default-path.txt"], { root: kbHome });
      expect(existsSync(stateFile)).toBe(true);
      expect(await defaultStorage.read("default-path.txt")).toEqual(Buffer.from("state"));
      expect(existsSync(join(tmpDir, ".kb"))).toBe(false);
    } finally {
      process.chdir(previousCwd);
      if (previousKbHome === undefined) {
        delete process.env.KB_HOME;
      } else {
        process.env.KB_HOME = previousKbHome;
      }
    }
  });

  describe("Basic Operations", () => {
    it("should write and read a file", async () => {
      const content = Buffer.from("Hello, World!");

      await storage.write("test.txt", content);
      const result = await storage.read("test.txt");

      expect(result).toEqual(content);
      expect(result?.toString()).toBe("Hello, World!");
    });

    // case: S-344.1
    it("keeps the previous complete file when atomic replacement fails", async () => {
      const previous = Buffer.from('{"version":1}');
      await storage.write("registry/meta.json", previous);
      const rename = vi.spyOn(fs, "rename").mockRejectedValueOnce(new Error("simulated rename failure"));

      try {
        await expect(storage.write("registry/meta.json", Buffer.from('{"version":2}')))
          .rejects.toThrow("simulated rename failure");
      } finally {
        rename.mockRestore();
      }

      expect(await storage.read("registry/meta.json")).toEqual(previous);
      expect(await readdir(join(tmpDir, "registry"))).toEqual(["meta.json"]);
    });

    // case: S-344.2
    it("publishes a complete replacement with a same-directory rename", async () => {
      await storage.write("registry/meta.json", Buffer.from('{"version":1}'));
      await fs.chmod(join(tmpDir, "registry/meta.json"), 0o640);
      const next = Buffer.from('{"version":2}');
      const rename = vi.spyOn(fs, "rename");
      let renameCalls: typeof rename.mock.calls = [];

      try {
        await storage.write("registry/meta.json", next);
      } finally {
        renameCalls = [...rename.mock.calls];
        rename.mockRestore();
      }

      expect(await storage.read("registry/meta.json")).toEqual(next);
      expect((await fs.stat(join(tmpDir, "registry/meta.json"))).mode & 0o777).toBe(0o640);
      expect(renameCalls).toHaveLength(1);
      const [temporaryPath, targetPath] = renameCalls[0] ?? [];
      expect(temporaryPath).toBeDefined();
      expect(targetPath).toBe(join(tmpDir, "registry/meta.json"));
      expect(dirname(String(temporaryPath))).toBe(dirname(String(targetPath)));
      expect(await readdir(join(tmpDir, "registry"))).toEqual(["meta.json"]);
    });

    // case: S-344.3
    it("writes valid long filenames using a bounded temporary name", async () => {
      const filepath = `${"f".repeat(240)}.json`;
      const content = Buffer.from("complete");

      await storage.write(filepath, content);

      expect(await storage.read(filepath)).toEqual(content);
      expect(await readdir(tmpDir)).toEqual([filepath]);
    });

    it("continues writing through an existing symbolic link", async () => {
      const target = join(tmpDir, "target.txt");
      const alias = join(tmpDir, "alias.txt");
      await fs.writeFile(target, "previous");
      await fs.symlink(target, alias);

      await storage.write("alias.txt", Buffer.from("updated"));

      expect(await fs.readFile(target, "utf8")).toBe("updated");
      expect((await fs.lstat(alias)).isSymbolicLink()).toBe(true);
    });

    it("should return null when reading nonexistent file", async () => {
      const result = await storage.read("nonexistent.txt");

      expect(result).toBeNull();
    });

    it("should write file in nested directory", async () => {
      const content = Buffer.from("Nested content");

      await storage.write("docs/nested/file.txt", content);
      const result = await storage.read("docs/nested/file.txt");

      expect(result).toEqual(content);
    });

    it("should check if file exists", async () => {
      await storage.write("exists.txt", Buffer.from("test"));

      expect(await storage.exists("exists.txt")).toBe(true);
      expect(await storage.exists("nonexistent.txt")).toBe(false);
    });

    it("should delete a file", async () => {
      await storage.write("to-delete.txt", Buffer.from("test"));
      expect(await storage.exists("to-delete.txt")).toBe(true);

      await storage.delete("to-delete.txt");

      expect(await storage.exists("to-delete.txt")).toBe(false);
    });

    it("should not throw when deleting nonexistent file", async () => {
      await expect(storage.delete("nonexistent.txt")).resolves.not.toThrow();
    });
  });

  describe("writeIfNotExists (P1-4 atomic no-replace publication)", () => {
    it("allows exactly one winner under concurrent writers with complete JSON and no leftover temp files", async () => {
      const target = "promotions/stable/rev-1.json";
      const contenders = Array.from({ length: 24 }, (_, idx) => {
        const payload = JSON.stringify({
          writer: `writer-${idx}`,
          version: "1.0.0",
          padding: "x".repeat(4096),
        });
        return payload;
      });

      const stopReaders = { value: false };
      const readErrors: string[] = [];
      const readerLoop = async () => {
        while (!stopReaders.value) {
          const buf = await storage.read(target);
          if (buf !== null) {
            if (buf.length === 0) {
              readErrors.push("observed 0-byte file");
              return;
            }
            try {
              const parsed = JSON.parse(buf.toString("utf8")) as { writer?: string; version?: string };
              if (parsed.version !== "1.0.0" || !parsed.writer?.startsWith("writer-")) {
                readErrors.push(`unexpected payload: ${buf.toString("utf8").slice(0, 80)}`);
                return;
              }
            } catch (err) {
              readErrors.push(err instanceof Error ? err.message : String(err));
              return;
            }
          }
        }
      };

      const readers = Array.from({ length: 4 }, () => readerLoop());
      const results = await Promise.all(
        contenders.map((payload) => storage.writeIfNotExists(target, payload)),
      );
      stopReaders.value = true;
      await Promise.all(readers);

      expect(readErrors).toEqual([]);
      expect(results.filter(Boolean)).toHaveLength(1);
      expect(results.filter((r) => !r)).toHaveLength(contenders.length - 1);

      const winnerIndex = results.indexOf(true);
      const stored = await storage.read(target);
      expect(stored?.toString("utf8")).toBe(contenders[winnerIndex]);

      const files = await readdir(join(tmpDir, "promotions/stable"));
      expect(files).toEqual(["rev-1.json"]);
      expect(files.some((f) => f.startsWith(".tmp-"))).toBe(false);
    });

    it("returns false on EEXIST without replacing existing file contents", async () => {
      const target = "markers/existing.json";
      const original = JSON.stringify({ owner: "first", complete: true });
      expect(await storage.writeIfNotExists(target, original)).toBe(true);
      expect(await storage.writeIfNotExists(target, JSON.stringify({ owner: "second" }))).toBe(false);
      expect((await storage.read(target))?.toString("utf8")).toBe(original);
      expect(await readdir(join(tmpDir, "markers"))).toEqual(["existing.json"]);
    });

    it("publishes valid long filenames using a bounded temp filename with no leftover temp files", async () => {
      const longTarget = `${"m".repeat(235)}.json`;
      const longPayload = Buffer.from(JSON.stringify({ ok: true }));
      expect(await storage.writeIfNotExists(longTarget, longPayload)).toBe(true);
      expect(await storage.read(longTarget)).toEqual(longPayload);
      expect(await readdir(tmpDir)).toEqual([longTarget]);
    });

    it("leaves destination absent and cleans up temp file when target path is a directory", async () => {
      const dirTarget = "markers/is-a-dir";
      await fs.ensureDir(join(tmpDir, dirTarget));

      // On POSIX link(file, existingDir) returns EEXIST — must return false and clean temp.
      expect(await storage.writeIfNotExists(dirTarget, Buffer.from("data"))).toBe(false);
      const entries = await readdir(join(tmpDir, "markers"));
      expect(entries).toEqual(["is-a-dir"]);
      expect(entries.some((f) => f.startsWith(".tmp-"))).toBe(false);
    });
  });

  describe("List Operations", () => {
    it("should list files with prefix", async () => {
      await storage.write("docs/file1.txt", Buffer.from("1"));
      await storage.write("docs/file2.txt", Buffer.from("2"));
      await storage.write("other/file3.txt", Buffer.from("3"));

      const files = await storage.list("docs/");

      expect(files).toHaveLength(2);
      expect(files).toContain("docs/file1.txt");
      expect(files).toContain("docs/file2.txt");
    });

    it("should return empty array when no files match prefix", async () => {
      const files = await storage.list("nonexistent/");

      expect(files).toEqual([]);
    });
  });

  describe("Security", () => {
    // case: S-335.1
    it("rejects sibling paths whose names share the configured root prefix", async () => {
      const baseDir = join(tmpDir, "storage");
      const siblingDir = join(tmpDir, "storage-evil");
      const confinedStorage = createAdapter({ baseDir });

      await expect(
        confinedStorage.write("../storage-evil/escape.txt", Buffer.from("outside")),
      ).rejects.toThrow("Path traversal detected");
      expect(existsSync(join(siblingDir, "escape.txt"))).toBe(false);
    });

    it("should prevent directory traversal attacks", async () => {
      await expect(
        storage.write("../outside.txt", Buffer.from("bad")),
      ).rejects.toThrow("Path traversal detected");
    });

    it("should prevent absolute path escaping baseDir", async () => {
      await expect(
        storage.write("/etc/passwd", Buffer.from("bad")),
      ).rejects.toThrow("Path traversal detected");
    });
  });

  describe("Extended Methods - stat()", () => {
    it("should return file metadata", async () => {
      const content = Buffer.from("Test content");
      await storage.write("test.txt", content);

      const metadata = await storage.stat("test.txt");

      expect(metadata).not.toBeNull();
      expect(metadata?.path).toBe("test.txt");
      expect(metadata?.size).toBe(content.length);
      expect(metadata?.contentType).toBe("text/plain");
      expect(metadata?.lastModified).toBeDefined();
    });

    it("should return null for nonexistent file", async () => {
      const metadata = await storage.stat("nonexistent.txt");

      expect(metadata).toBeNull();
    });

    it("should detect content types correctly", async () => {
      await storage.write("test.json", Buffer.from("{}"));
      await storage.write("test.md", Buffer.from("# Title"));
      await storage.write("test.png", Buffer.from("fake-png"));

      expect((await storage.stat("test.json"))?.contentType).toBe(
        "application/json",
      );
      expect((await storage.stat("test.md"))?.contentType).toBe(
        "text/markdown",
      );
      expect((await storage.stat("test.png"))?.contentType).toBe("image/png");
    });

    it("should return octet-stream for unknown extensions", async () => {
      await storage.write("test.unknown", Buffer.from("data"));

      const metadata = await storage.stat("test.unknown");

      expect(metadata?.contentType).toBe("application/octet-stream");
    });
  });

  describe("Extended Methods - copy()", () => {
    it("should copy file", async () => {
      const content = Buffer.from("Original content");
      await storage.write("source.txt", content);

      await storage.copy("source.txt", "destination.txt");

      const sourceStat = await storage.stat("source.txt");
      const destStat = await storage.stat("destination.txt");

      expect(sourceStat).not.toBeNull();
      expect(destStat).not.toBeNull();
      expect(destStat?.size).toBe(sourceStat?.size);

      const destContent = await storage.read("destination.txt");
      expect(destContent).toEqual(content);
    });

    it("should copy to nested directory", async () => {
      await storage.write("source.txt", Buffer.from("test"));

      await storage.copy("source.txt", "nested/dir/copy.txt");

      expect(await storage.exists("nested/dir/copy.txt")).toBe(true);
    });
  });

  describe("Extended Methods - move()", () => {
    it("should move file", async () => {
      const content = Buffer.from("Content to move");
      await storage.write("source.txt", content);

      await storage.move("source.txt", "destination.txt");

      expect(await storage.exists("source.txt")).toBe(false);
      expect(await storage.exists("destination.txt")).toBe(true);

      const movedContent = await storage.read("destination.txt");
      expect(movedContent).toEqual(content);
    });

    it("should move to nested directory", async () => {
      await storage.write("source.txt", Buffer.from("test"));

      await storage.move("source.txt", "nested/dir/moved.txt");

      expect(await storage.exists("source.txt")).toBe(false);
      expect(await storage.exists("nested/dir/moved.txt")).toBe(true);
    });

    it("should overwrite existing file when moving", async () => {
      await storage.write("source.txt", Buffer.from("new content"));
      await storage.write("destination.txt", Buffer.from("old content"));

      await storage.move("source.txt", "destination.txt");

      const content = await storage.read("destination.txt");
      expect(content?.toString()).toBe("new content");
    });
  });

  describe("Extended Methods - listWithMetadata()", () => {
    it("should list files with metadata", async () => {
      await storage.write("docs/file1.txt", Buffer.from("content1"));
      await storage.write("docs/file2.md", Buffer.from("content2"));

      const files = await storage.listWithMetadata("docs/");

      expect(files).toHaveLength(2);
      expect(files[0]!.path).toBeDefined();
      expect(files[0]!.size).toBeGreaterThan(0);
      expect(files[0]!.lastModified).toBeDefined();
      expect(files[0]!.contentType).toBeDefined();
    });

    it("should return empty array when no files match", async () => {
      const files = await storage.listWithMetadata("nonexistent/");

      expect(files).toEqual([]);
    });

    it("should include correct content types", async () => {
      await storage.write("docs/file.json", Buffer.from("{}"));
      await storage.write("docs/file.txt", Buffer.from("text"));

      const files = await storage.listWithMetadata("docs/");

      const jsonFile = files.find((f) => f.path.endsWith(".json"));
      const txtFile = files.find((f) => f.path.endsWith(".txt"));

      expect(jsonFile?.contentType).toBe("application/json");
      expect(txtFile?.contentType).toBe("text/plain");
    });

    it("lists nested files recursively matching list() parity", async () => {
      await storage.write("docs/top.txt", Buffer.from("top"));
      await storage.write("docs/nested/deep/file.md", Buffer.from("deep"));

      const listed = (await storage.list("docs/")).sort();
      const withMeta = (await storage.listWithMetadata("docs/"))
        .map((entry) => entry.path)
        .sort();

      expect(withMeta).toEqual(listed);
      expect(withMeta).toContain("docs/nested/deep/file.md");
    });
  });

  describe("Streaming Operations", () => {
    it("writes and reads files via streams with atomic temp-file publish", async () => {
      const source = Readable.from(["chunk-1-", Buffer.from("chunk-2")]);
      await storage.writeStream("streams/data.txt", source);

      const readable = await storage.readStream("streams/data.txt");
      expect(readable).not.toBeNull();
      const chunks: Buffer[] = [];
      for await (const chunk of readable!) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
      }
      expect(Buffer.concat(chunks).toString("utf8")).toBe("chunk-1-chunk-2");
      expect(await readdir(join(tmpDir, "streams"))).toEqual(["data.txt"]);
    });

    it("returns null from readStream for nonexistent files", async () => {
      expect(await storage.readStream("streams/missing.txt")).toBeNull();
    });

    it("cleans up temp file and preserves existing content when writeStream source fails", async () => {
      await storage.write("streams/safe.txt", Buffer.from("original"));
      const failingStream = new Readable({
        read() {
          this.push(Buffer.from("partial"));
          this.destroy(new Error("stream aborted"));
        },
      });

      await expect(storage.writeStream("streams/safe.txt", failingStream)).rejects.toThrow("stream aborted");
      expect((await storage.read("streams/safe.txt"))?.toString("utf8")).toBe("original");
      expect(await readdir(join(tmpDir, "streams"))).toEqual(["safe.txt"]);
    });

    it("rejects traversal paths in readStream and writeStream", async () => {
      await expect(storage.readStream("../outside.txt")).rejects.toThrow("Path traversal detected");
      await expect(
        storage.writeStream("../outside.txt", Readable.from(["bad"])),
      ).rejects.toThrow("Path traversal detected");
    });
  });
});
