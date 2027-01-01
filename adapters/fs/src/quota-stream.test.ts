import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { isQuotaExceededError } from "@kb-labs/sdk/adapters";
import {
  FSStorage,
  QuotaByteCountingTransform,
  resolveEffectiveByteLimit,
  createAdapter,
} from "./index.js";

describe("FSStorage quota capabilities & QuotaByteCountingTransform", () => {
  let tmpDir: string;
  let storage: FSStorage;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "kb-fs-quota-"));
    storage = createAdapter({ baseDir: tmpDir });
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it("exposes hard accounting capabilities for storedBytes, maxObjectBytes, and writeBytes", () => {
    expect(storage.getAccountingCapabilities()).toEqual({
      storedBytes: "hard",
      maxObjectBytes: "hard",
      writeBytes: "hard",
    });
  });

  it("resolves min(maxObjectBytes, availableStoredBytes, availableWriteBytes) accurately", () => {
    expect(resolveEffectiveByteLimit(undefined)).toBeUndefined();
    expect(resolveEffectiveByteLimit({})).toBeUndefined();

    expect(
      resolveEffectiveByteLimit({
        maxObjectBytes: 100,
        availableStoredBytes: 50,
        availableWriteBytes: 80,
      }),
    ).toEqual({
      limit: 50n,
      metric: "storage.stored_bytes",
      window: "gauge",
    });

    expect(
      resolveEffectiveByteLimit({
        maxObjectBytes: 30,
        availableStoredBytes: 50,
        availableWriteBytes: 80,
      }),
    ).toEqual({
      limit: 30n,
      metric: "storage.max_object_bytes",
      window: "per_call",
    });

    expect(
      resolveEffectiveByteLimit({
        maxObjectBytes: 100,
        availableStoredBytes: 50,
        availableWriteBytes: 20,
      }),
    ).toEqual({
      limit: 20n,
      metric: "storage.write_bytes",
      window: "day",
    });

    // Negative headroom clamps to 0n.
    expect(
      resolveEffectiveByteLimit({
        availableStoredBytes: -5,
      })?.limit,
    ).toBe(0n);
  });

  it("allows stream writes exactly at the effective limit", async () => {
    const data = Buffer.from("0123456789");
    await storage.writeStream(
      "exact.bin",
      Readable.from([data.subarray(0, 4), data.subarray(4)]),
      {
        quota: {
          maxObjectBytes: 10,
          availableStoredBytes: 20,
          availableWriteBytes: 15,
        },
      },
    );

    expect(await storage.read("exact.bin")).toEqual(data);
    expect(await readdir(tmpDir)).toEqual(["exact.bin"]);
  });

  it("aborts stream immediately, removes temp files, and throws KB_QUOTA_EXCEEDED on breach", async () => {
    const chunks = [Buffer.from("12345"), Buffer.from("67890"), Buffer.from("extra")];
    let yielded = 0;
    const source = new Readable({
      read() {
        if (yielded < chunks.length) {
          this.push(chunks[yielded++]!);
        } else {
          this.push(null);
        }
      },
    });

    let caught: unknown;
    try {
      await storage.writeStream("over.bin", source, {
        quota: {
          maxObjectBytes: 100,
          availableStoredBytes: 8,
          availableWriteBytes: 50,
          scopeType: "project",
          scopeId: "proj-1",
        },
      });
    } catch (err) {
      caught = err;
    }

    expect(isQuotaExceededError(caught)).toBe(true);
    if (isQuotaExceededError(caught)) {
      const env = "envelope" in caught ? caught.envelope : caught;
      expect(env.details.metric).toBe("storage.stored_bytes");
      expect(env.details.effectiveLimit).toBe("8");
      expect(env.details.retryable).toBe(false);
    }

    expect(await storage.exists("over.bin")).toBe(false);
    expect(await readdir(tmpDir)).toEqual([]);
  });

  it("leaves pre-existing target file intact and deletes temp file on quota breach", async () => {
    const original = Buffer.from("original-content");
    await storage.write("keep.txt", original);

    await expect(
      storage.writeStream(
        "keep.txt",
        Readable.from([Buffer.from("12345"), Buffer.from("678901")]),
        { quota: { maxObjectBytes: 10 } },
      ),
    ).rejects.toSatisfy(isQuotaExceededError);

    expect(await storage.read("keep.txt")).toEqual(original);
    expect(await readdir(tmpDir)).toEqual(["keep.txt"]);
  });

  it("QuotaByteCountingTransform tracks forwarded bytes and records breachedMetric", async () => {
    const tx = new QuotaByteCountingTransform({ availableWriteBytes: 6 });
    const received: Buffer[] = [];
    tx.on("data", (chunk: Buffer) => { received.push(chunk); });

    const errorPromise = new Promise<unknown>((resolve) => {
      tx.once("error", resolve);
    });

    tx.write(Buffer.from("abc"));
    expect(tx.bytesCount).toBe(3);
    tx.write(Buffer.from("defg"));

    const err = await errorPromise;
    expect(isQuotaExceededError(err)).toBe(true);
    expect(tx.breachedMetric).toBe("storage.write_bytes");
    expect(Buffer.concat(received).toString("utf8")).toBe("abc");
  });
});
