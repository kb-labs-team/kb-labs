import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Readable } from "node:stream";
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  CreateBucketCommand,
} from "@aws-sdk/client-s3";
import { createAdapter, manifest } from "./index.js";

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
        if (command instanceof HeadBucketCommand || command instanceof HeadObjectCommand) {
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

describe("S3StorageAdapter hardening", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const baseConfig = {
    bucket: "test-bucket",
    accessKeyId: ["fixture", "key"].join("-"),
    secretAccessKey: ["fixture", "val"].join("-"),
  };

  it("uses single-flight ensureBucket and retries after transient failure", async () => {
    let headCalls = 0;
    let createCalls = 0;
    let failFirstHead = true;

    vi.spyOn(S3Client.prototype, "send").mockImplementation(async (command: unknown) => {
      if (command instanceof HeadBucketCommand) {
        headCalls++;
        if (failFirstHead) {
          throw Object.assign(new Error("Access Denied"), {
            name: "AccessDenied",
            $metadata: { httpStatusCode: 403 },
          });
        }
        throw Object.assign(new Error("Not Found"), {
          name: "NotFound",
          $metadata: { httpStatusCode: 404 },
        });
      }
      if (command instanceof CreateBucketCommand) {
        createCalls++;
        await new Promise<void>((r) => { setTimeout(r, 15); });
        return {};
      }
      return {};
    });

    const adapter = createAdapter(baseConfig);

    // First call propagates auth error and does NOT latch bucketEnsured.
    await expect(adapter.exists("a")).rejects.toThrow("Access Denied");
    expect(headCalls).toBe(1);
    expect(createCalls).toBe(0);

    // Concurrent calls share a single HeadBucket + CreateBucket flight.
    failFirstHead = false;
    await Promise.all([adapter.exists("a"), adapter.exists("b"), adapter.exists("c")]);
    expect(headCalls).toBe(2);
    expect(createCalls).toBe(1);
  });

  it("treats BucketAlreadyOwnedByYou/BucketAlreadyExists as benign but propagates other create errors", async () => {
    vi.spyOn(S3Client.prototype, "send").mockImplementation(async (command: unknown) => {
      if (command instanceof HeadBucketCommand) {
        throw Object.assign(new Error("Missing"), {
          name: "NoSuchBucket",
          $metadata: { httpStatusCode: 404 },
        });
      }
      if (command instanceof CreateBucketCommand) {
        throw Object.assign(new Error("Already owned"), {
          name: "BucketAlreadyOwnedByYou",
        });
      }
      return {};
    });

    const okAdapter = createAdapter(baseConfig);
    await expect(okAdapter.exists("doc")).resolves.toBe(true);

    vi.restoreAllMocks();
    vi.spyOn(S3Client.prototype, "send").mockImplementation(async (command: unknown) => {
      if (command instanceof HeadBucketCommand) {
        throw Object.assign(new Error("Missing"), {
          name: "NoSuchBucket",
          $metadata: { httpStatusCode: 404 },
        });
      }
      if (command instanceof CreateBucketCommand) {
        throw Object.assign(new Error("Forbidden"), {
          name: "AccessDenied",
          $metadata: { httpStatusCode: 403 },
        });
      }
      return {};
    });

    const errAdapter = createAdapter(baseConfig);
    await expect(errAdapter.exists("doc")).rejects.toThrow("Forbidden");
  });

  it("propagates NoSuchBucket instead of returning null or false", async () => {
    vi.spyOn(S3Client.prototype, "send").mockImplementation(async (command: unknown) => {
      if (command instanceof HeadBucketCommand) {
        return {};
      }
      throw Object.assign(new Error("Bucket gone"), {
        name: "NoSuchBucket",
        $metadata: { httpStatusCode: 404 },
      });
    });

    const adapter = createAdapter(baseConfig);
    await expect(adapter.read("a.txt")).rejects.toThrow("Bucket gone");
    await expect(adapter.exists("a.txt")).rejects.toThrow("Bucket gone");
    await expect(adapter.stat("a.txt")).rejects.toThrow("Bucket gone");
  });

  it("reads Web ReadableStream bodies in read()", async () => {
    const webStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Buffer.from("hello "));
        controller.enqueue(Buffer.from("web"));
        controller.close();
      },
    });

    vi.spyOn(S3Client.prototype, "send").mockImplementation(async (command: unknown) => {
      if (command instanceof HeadBucketCommand) {
        return {};
      }
      if (command instanceof GetObjectCommand) {
        return { Body: webStream };
      }
      return {};
    });

    const adapter = createAdapter(baseConfig);
    const data = await adapter.read("greeting.txt");
    expect(data?.toString("utf8")).toBe("hello web");
  });

  it("enforces maxStreamBytes cap in writeStream()", async () => {
    const sent: unknown[] = [];
    vi.spyOn(S3Client.prototype, "send").mockImplementation(async (command: unknown) => {
      sent.push(command);
      return {};
    });

    const adapter = createAdapter({ ...baseConfig, maxStreamBytes: 8 });

    await expect(
      adapter.writeStream("big.bin", Readable.from([Buffer.from("12345"), Buffer.from("67890")])),
    ).rejects.toThrow(/exceeded maximum allowed size of 8 bytes/);

    await adapter.writeStream("ok.bin", Readable.from([Buffer.from("12345678")]));
    const put = sent.find((cmd): cmd is PutObjectCommand => cmd instanceof PutObjectCommand);
    expect(put?.input.Key).toBe("ok.bin");
    expect(put?.input.ContentLength).toBe(8);
  });

  it("destroys S3Client idempotently on close/dispose", () => {
    const destroySpy = vi.spyOn(S3Client.prototype, "destroy").mockImplementation(() => undefined);
    const adapter = createAdapter(baseConfig);

    adapter.dispose();
    adapter.close();
    expect(destroySpy).toHaveBeenCalledTimes(1);
  });

  it("marks required/secret fields and syncs manifest version", () => {
    expect(manifest.version).toBe("2.123.0");
    expect(manifest.configSchema?.bucket).toMatchObject({ required: true });
    expect(manifest.configSchema?.accessKeyId).toMatchObject({ required: true, secret: true });
    expect(manifest.configSchema?.secretAccessKey).toMatchObject({ required: true, secret: true });
    expect(manifest.configSchema?.maxStreamBytes).toMatchObject({ type: "number", default: 67108864 });
  });

  it("verifies object existence on 409 ConditionalRequestConflict in writeIfNotExists()", async () => {
    let existsResult = true;
    vi.spyOn(S3Client.prototype, "send").mockImplementation(async (command: unknown) => {
      if (command instanceof HeadBucketCommand) { return {}; }
      if (command instanceof PutObjectCommand) {
        throw Object.assign(new Error("conflict"), {
          name: "ConditionalRequestConflict",
          $metadata: { httpStatusCode: 409 },
        });
      }
      if (command instanceof HeadObjectCommand) {
        if (existsResult) { return {}; }
        throw Object.assign(new Error("NotFound"), { name: "NotFound", $metadata: { httpStatusCode: 404 } });
      }
      return {};
    });

    const adapter = createAdapter(baseConfig);
    await expect(adapter.writeIfNotExists("key.txt", "data")).resolves.toBe(false);

    existsResult = false;
    await expect(adapter.writeIfNotExists("key.txt", "data")).rejects.toThrow("conflict");
  });
});
