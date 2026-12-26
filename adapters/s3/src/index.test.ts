import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { S3Client, PutObjectCommand, HeadBucketCommand } from "@aws-sdk/client-s3";
import { createAdapter } from "./index.js";

describe("S3StorageAdapter.writeIfNotExists", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sends PutObjectCommand with IfNoneMatch: '*' and returns true on success", async () => {
    const sentCommands: unknown[] = [];
    vi.spyOn(S3Client.prototype, "send").mockImplementation(async (command: unknown) => {
      sentCommands.push(command);
      if (command instanceof HeadBucketCommand) {
        return {};
      }
      return {};
    });

    const adapter = createAdapter({
      endpoint: "http://localhost:9000",
      bucket: "test-bucket",
      accessKeyId: ["fixture", "key"].join("-"),
      secretAccessKey: ["fixture", "val"].join("-"),
      forcePathStyle: true,
    });

    const payload = JSON.stringify({ version: "1.0.0", revision: 1 });
    const created = await adapter.writeIfNotExists("promotions/stable/rev-1.json", payload);

    expect(created).toBe(true);
    const putCommand = sentCommands.find((cmd): cmd is PutObjectCommand => cmd instanceof PutObjectCommand);
    expect(putCommand).toBeDefined();
    expect(putCommand?.input).toEqual({
      Bucket: "test-bucket",
      Key: "promotions/stable/rev-1.json",
      Body: Buffer.from(payload, "utf8"),
      ContentLength: Buffer.byteLength(payload, "utf8"),
      IfNoneMatch: "*",
    });
  });

  it("returns false when S3 responds with 412 PreconditionFailed or ConditionalRequestConflict", async () => {
    const conflictErrors = [
      Object.assign(new Error("Precondition Failed"), {
        name: "PreconditionFailed",
        $metadata: { httpStatusCode: 412 },
      }),
      Object.assign(new Error("HTTP 412 without name"), {
        $metadata: { httpStatusCode: 412 },
      }),
      Object.assign(new Error("Conflicting conditional operation"), {
        name: "ConditionalRequestConflict",
        $metadata: { httpStatusCode: 409 },
      }),
    ];

    for (const conflictError of conflictErrors) {
      vi.restoreAllMocks();
      vi.spyOn(S3Client.prototype, "send").mockImplementation(async (command: unknown) => {
        if (command instanceof HeadBucketCommand) {
          return {};
        }
        throw conflictError;
      });

      const adapter = createAdapter({
        bucket: "test-bucket",
        accessKeyId: ["fixture", "key"].join("-"),
        secretAccessKey: ["fixture", "val"].join("-"),
      });

      await expect(
        adapter.writeIfNotExists("promotions/stable/rev-1.json", Buffer.from("{}")),
      ).resolves.toBe(false);
    }
  });

  it("rethrows non-conditional S3 errors", async () => {
    const serverError = Object.assign(new Error("Service unavailable"), {
      name: "ServiceUnavailable",
      $metadata: { httpStatusCode: 503 },
    });
    vi.spyOn(S3Client.prototype, "send").mockImplementation(async (command: unknown) => {
      if (command instanceof HeadBucketCommand) {
        return {};
      }
      throw serverError;
    });

    const adapter = createAdapter({
      bucket: "test-bucket",
      accessKeyId: ["fixture", "key"].join("-"),
      secretAccessKey: ["fixture", "val"].join("-"),
    });

    await expect(
      adapter.writeIfNotExists("promotions/stable/rev-1.json", Buffer.from("{}")),
    ).rejects.toThrow("Service unavailable");
  });
});
