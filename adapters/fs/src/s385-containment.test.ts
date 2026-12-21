/**
 * @module @kb-labs/adapters-fs/s385-containment.test
 * Security containment tests for FilesystemStorageAdapter and SecureStorageAdapter.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAdapter } from "./index.js";
import {
  SecureStorageAdapter,
  StoragePermissionError,
} from "./secure-storage.js";

describe("S-385.1 filesystem and SecureStorageAdapter containment", () => {
  let rootDir: string;
  let baseDir: string;
  let outsideDir: string;
  let baseStorage: ReturnType<typeof createAdapter>;

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), "kb-s385-fs-"));
    baseDir = join(rootDir, "base");
    outsideDir = join(rootDir, "outside");
    baseStorage = createAdapter({ baseDir });
    await baseStorage.write("docs/hello.txt", Buffer.from("hello"));
    await writeFile(join(rootDir, "outside-secret.txt"), "top-secret");
  });

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true });
  });

  // case: S-385.1
  it("SecureStorageAdapter rejects non-string, null-byte, backslash, traversal, and unauthorized absolute paths", async () => {
    const secure = new SecureStorageAdapter(baseStorage, {
      allowlist: ["docs/"],
      read: true,
      write: true,
      delete: true,
    });

    await expect(
      secure.read(null as unknown as string),
    ).rejects.toThrow(StoragePermissionError);
    await expect(
      secure.read("docs/hello.txt\0.md"),
    ).rejects.toThrow(StoragePermissionError);
    await expect(
      secure.write("docs\\..\\outside.txt", Buffer.from("x")),
    ).rejects.toThrow(StoragePermissionError);
    await expect(
      secure.read("docs/../secret.txt"),
    ).rejects.toThrow(StoragePermissionError);
    await expect(
      secure.read("docs/./hello.txt"),
    ).rejects.toThrow(StoragePermissionError);
    await expect(
      secure.read("/etc/passwd"),
    ).rejects.toThrow(StoragePermissionError);
    await expect(
      secure.write("/tmp/escape.txt", Buffer.from("x")),
    ).rejects.toThrow(StoragePermissionError);
    expect(await secure.exists("docs/../secret.txt")).toBe(false);
    expect(await secure.exists("/etc/passwd")).toBe(false);
  });

  // case: S-385.1
  it("SecureStorageAdapter allows absolute paths only when allowlist explicitly starts with /", async () => {
    const seen: string[] = [];
    const stubStorage = {
      read: async (p: string) => {
        seen.push(p);
        return Buffer.from("ok");
      },
      write: async () => {},
      delete: async () => {},
      list: async () => [],
      exists: async () => true,
    };
    const secure = new SecureStorageAdapter(stubStorage, {
      allowlist: ["/safe/"],
      read: true,
    });

    expect((await secure.read("/safe/item.txt"))?.toString()).toBe("ok");
    await expect(secure.read("/safe/../etc/passwd")).rejects.toThrow(
      StoragePermissionError,
    );
    await expect(secure.read("/other/item.txt")).rejects.toThrow(
      StoragePermissionError,
    );
    expect(seen).toEqual(["/safe/item.txt"]);
  });

  // case: S-385.1
  it("FilesystemStorageAdapter rejects null bytes and backslashes before touching the disk", async () => {
    await expect(
      baseStorage.read("docs/hello.txt\0.png"),
    ).rejects.toThrow("Path traversal detected");
    await expect(
      baseStorage.write("docs\\..\\escape.txt", Buffer.from("bad")),
    ).rejects.toThrow("Path traversal detected");
    await expect(
      baseStorage.list("../"),
    ).rejects.toThrow("Path traversal detected");
  });

  // case: S-385.1
  it("FilesystemStorageAdapter rejects symlink escapes for read, write, delete, copy, and dangling targets", async () => {
    const secretFile = join(rootDir, "outside-secret.txt");
    const escapeLink = join(baseDir, "escape-link.txt");
    const danglingEscape = join(baseDir, "dangling-escape.txt");
    const outsideNewFile = join(rootDir, "created-outside.txt");
    const escapeDirLink = join(baseDir, "escape-dir");

    await symlink(secretFile, escapeLink);
    await symlink(outsideNewFile, danglingEscape);
    await symlink(rootDir, escapeDirLink);

    await expect(baseStorage.read("escape-link.txt")).rejects.toThrow(
      "Path traversal detected",
    );
    await expect(
      baseStorage.write("escape-link.txt", Buffer.from("overwrite")),
    ).rejects.toThrow("Path traversal detected");
    await expect(
      baseStorage.write("dangling-escape.txt", Buffer.from("escape")),
    ).rejects.toThrow("Path traversal detected");
    await expect(baseStorage.delete("escape-link.txt")).rejects.toThrow(
      "Path traversal detected",
    );
    await expect(
      baseStorage.read("escape-dir/outside-secret.txt"),
    ).rejects.toThrow("Path traversal detected");
    await expect(
      baseStorage.copy("docs/hello.txt", "dangling-escape.txt"),
    ).rejects.toThrow("Path traversal detected");
    await expect(
      baseStorage.list("escape-dir/"),
    ).rejects.toThrow("Path traversal detected");

    expect(await readFile(secretFile, "utf8")).toBe("top-secret");
    expect(existsSync(outsideNewFile)).toBe(false);
    expect(existsSync(outsideDir)).toBe(false);
  });

  // case: S-385.1
  it("FilesystemStorageAdapter still allows symlinks whose realpath stays inside baseDir", async () => {
    const internalTarget = join(baseDir, "docs", "hello.txt");
    const internalAlias = join(baseDir, "alias.txt");
    await symlink(internalTarget, internalAlias);

    expect((await baseStorage.read("alias.txt"))?.toString()).toBe("hello");
    await baseStorage.write("alias.txt", Buffer.from("updated"));
    expect((await baseStorage.read("docs/hello.txt"))?.toString()).toBe(
      "updated",
    );
  });
});
