import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  S3Client,
  CopyObjectCommand,
  DeleteObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
} from "@aws-sdk/client-s3";
import {
  createAdapter,
  isImmutableVersionId,
  type S3MoveIncident,
  type S3MoveIntent,
} from "./index.js";

const baseConfig = {
  bucket: "test-bucket",
  accessKeyId: ["fixture", "key"].join("-"),
  secretAccessKey: ["fixture", "val"].join("-"),
};

function notFoundError() {
  return Object.assign(new Error("Not Found"), {
    name: "NotFound",
    $metadata: { httpStatusCode: 404 },
  });
}

describe("S3StorageAdapter ADR-0076 quota move & versioned recovery", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("isImmutableVersionId rejects absent, empty, and literal 'null'", () => {
    expect(isImmutableVersionId(undefined)).toBe(false);
    expect(isImmutableVersionId(null)).toBe(false);
    expect(isImmutableVersionId("")).toBe(false);
    expect(isImmutableVersionId("null")).toBe(false);
    expect(isImmutableVersionId("v1-abc")).toBe(true);
  });

  it("headWithVersion captures ContentLength, ETag, and VersionId", async () => {
    vi.spyOn(S3Client.prototype, "send").mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof HeadBucketCommand) { return {}; }
      if (cmd instanceof HeadObjectCommand) {
        return { ContentLength: 42, ETag: '"etag-1"', VersionId: "ver-1" };
      }
      throw new Error("unexpected command");
    });

    const adapter = createAdapter(baseConfig);
    expect(await adapter.headWithVersion("a/b.txt")).toEqual({
      size: 42,
      etag: '"etag-1"',
      versionId: "ver-1",
    });

    vi.spyOn(S3Client.prototype, "send").mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof HeadBucketCommand) { return {}; }
      throw notFoundError();
    });
    expect(await adapter.headWithVersion("missing.txt")).toBeNull();
  });

  it("deleteVersion sends VersionId and refuses non-immutable versionIds", async () => {
    const deleteCommands: DeleteObjectCommand[] = [];
    vi.spyOn(S3Client.prototype, "send").mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof HeadBucketCommand) { return {}; }
      if (cmd instanceof DeleteObjectCommand) {
        deleteCommands.push(cmd);
        return {};
      }
      return {};
    });

    const adapter = createAdapter(baseConfig);
    await expect(adapter.deleteVersion("k", "")).rejects.toThrow(/Refusing versioned delete/);
    await expect(adapter.deleteVersion("k", "null")).rejects.toThrow(/Refusing versioned delete/);
    expect(deleteCommands).toHaveLength(0);

    await adapter.deleteVersion("docs/file.txt", "ver-1");
    expect(deleteCommands).toHaveLength(1);
    expect(deleteCommands[0]?.input).toEqual({
      Bucket: "test-bucket",
      Key: "docs/file.txt",
      VersionId: "ver-1",
    });
  });

  it("copyObject encodes CopySource segments and returns HEAD metadata", async () => {
    let copyCmd: CopyObjectCommand | undefined;
    vi.spyOn(S3Client.prototype, "send").mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof HeadBucketCommand) { return {}; }
      if (cmd instanceof CopyObjectCommand) {
        copyCmd = cmd;
        return { CopyObjectResult: { ETag: '"copy-etag"' }, VersionId: "dst-v1" };
      }
      if (cmd instanceof HeadObjectCommand) {
        return { ContentLength: 128, ETag: '"copy-etag"', VersionId: "dst-v1" };
      }
      return {};
    });

    const adapter = createAdapter(baseConfig);
    const result = await adapter.copyObject("dir/my file.txt", "archive/file.txt");
    expect(copyCmd?.input).toEqual({
      Bucket: "test-bucket",
      Key: "archive/file.txt",
      CopySource: "test-bucket/dir/my%20file.txt",
    });
    expect(result).toEqual({
      size: 128,
      etag: '"copy-etag"',
      versionId: "dst-v1",
    });
  });

  it("copyObject pins immutable srcVersionId in CopySource and omits absent or literal 'null'", async () => {
    const copySources: string[] = [];
    vi.spyOn(S3Client.prototype, "send").mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof HeadBucketCommand) { return {}; }
      if (cmd instanceof CopyObjectCommand) {
        copySources.push(String(cmd.input.CopySource));
        return { CopyObjectResult: { ETag: '"copy-etag"' } };
      }
      if (cmd instanceof HeadObjectCommand) {
        return { ContentLength: 10, ETag: '"copy-etag"' };
      }
      return {};
    });

    const adapter = createAdapter(baseConfig);
    await adapter.copyObject("dir/a b.txt", "dst1.txt", "v1/abc+def");
    await adapter.copyObject("dir/a b.txt", "dst2.txt", "null");
    await adapter.copyObject("dir/a b.txt", "dst3.txt");

    expect(copySources).toEqual([
      "test-bucket/dir/a%20b.txt?versionId=v1%2Fabc%2Bdef",
      "test-bucket/dir/a%20b.txt",
      "test-bucket/dir/a%20b.txt",
    ]);
  });

  it("moveWithIntent locks sorted keys, transitions phases, and credits gauge delta on success", async () => {
    const phases: string[] = [];
    const deltas: Array<{ delta: bigint; reason: string }> = [];
    let lockedKeys: string[] = [];
    let released = false;

    vi.spyOn(S3Client.prototype, "send").mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof HeadBucketCommand) { return {}; }
      if (cmd instanceof HeadObjectCommand) {
        if (cmd.input.Key === "z/src.bin") {
          return { ContentLength: 100, ETag: '"e-src"', VersionId: "v1" };
        }
        if (cmd.input.Key === "a/dst.bin") {
          // Existing dst is 30 bytes before copy, 100 bytes after copy.
          return phases.includes("copying_dst")
            ? { ContentLength: 100, ETag: '"e-dst-new"', VersionId: "v2" }
            : { ContentLength: 30, ETag: '"e-dst-old"', VersionId: "v0" };
        }
      }
      if (cmd instanceof CopyObjectCommand) {
        expect(cmd.input.CopySource).toBe("test-bucket/z/src.bin?versionId=v1");
        return { CopyObjectResult: { ETag: '"e-dst-new"' }, VersionId: "v2" };
      }
      if (cmd instanceof DeleteObjectCommand) {
        expect(cmd.input.VersionId).toBe("v1");
        return {};
      }
      return {};
    });

    const adapter = createAdapter(baseConfig);
    const res = await adapter.moveWithIntent("z/src.bin", "a/dst.bin", {
      onIntentChange: (intent) => { phases.push(intent.phase); },
      onGaugeDelta: (delta, reason) => { deltas.push({ delta, reason }); },
      acquireLocks: async (keys) => {
        lockedKeys = keys;
        return async () => { released = true; };
      },
    });

    expect(lockedKeys).toEqual(["a/dst.bin", "z/src.bin"]);
    expect(released).toBe(true);
    expect(phases).toEqual(["copying_dst", "dst_committed_deleting_src", "completed"]);
    expect(deltas).toEqual([
      { delta: 70n, reason: "dst_committed" },
      { delta: -100n, reason: "src_deleted" },
    ]);
    expect(res.status).toBe("completed");
    expect(res.gaugeDeltaBytes).toBe(-30n);
  });

  it("moveWithIntent fails closed to superseded_manual_review + incident for unversioned or literal 'null' srcVersionId", async () => {
    for (const badVersionId of [undefined, "null"]) {
      vi.restoreAllMocks();
      const deleteAttempts: DeleteObjectCommand[] = [];
      const incidents: S3MoveIncident[] = [];
      const phases: string[] = [];

      vi.spyOn(S3Client.prototype, "send").mockImplementation(async (cmd: unknown) => {
        if (cmd instanceof HeadBucketCommand) { return {}; }
        if (cmd instanceof HeadObjectCommand) {
          if (cmd.input.Key === "src.bin") {
            return {
              ContentLength: 50,
              ETag: '"etag"',
              ...(badVersionId !== undefined ? { VersionId: badVersionId } : {}),
            };
          }
          if (cmd.input.Key === "dst.bin") {
            return phases.includes("copying_dst")
              ? { ContentLength: 50, ETag: '"etag"' }
              : Promise.reject(notFoundError());
          }
        }
        if (cmd instanceof CopyObjectCommand) {
          return { CopyObjectResult: { ETag: '"etag"' } };
        }
        if (cmd instanceof DeleteObjectCommand) {
          deleteAttempts.push(cmd);
          throw new Error("network timeout on delete");
        }
        return {};
      });

      const adapter = createAdapter(baseConfig);
      const res = await adapter.moveWithIntent("src.bin", "dst.bin", {
        onIntentChange: (intent) => { phases.push(intent.phase); },
        onIncident: (inc) => { incidents.push(inc); },
      });

      // Only the initial delete attempt — NO automatic background delete retry.
      expect(deleteAttempts).toHaveLength(1);
      expect(phases).toEqual([
        "copying_dst",
        "dst_committed_deleting_src",
        "superseded_manual_review",
      ]);
      expect(res.status).toBe("superseded_manual_review");
      expect(incidents).toHaveLength(1);
      expect(incidents[0]?.kind).toBe("partial_storage_recovery");
    }
  });

  it("versioned recovery deletes ONLY srcVersionId v1: 404 -> -srcSize & completed", async () => {
    const deletes: DeleteObjectCommand[] = [];
    const deltas: Array<{ delta: bigint; reason: string }> = [];
    let currentPhase: S3MoveIntent["phase"] = "dst_committed_deleting_src";

    vi.spyOn(S3Client.prototype, "send").mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof HeadBucketCommand) { return {}; }
      if (cmd instanceof DeleteObjectCommand) {
        deletes.push(cmd);
        return {};
      }
      if (cmd instanceof HeadObjectCommand) {
        throw notFoundError();
      }
      return {};
    });

    const adapter = createAdapter(baseConfig);
    const res = await adapter.recoverMoveIntent(
      {
        intentId: "int-1",
        srcPhysical: "src.bin",
        dstPhysical: "dst.bin",
        srcETag: '"e1"',
        srcVersionId: "v1",
        srcSize: "200",
        phase: "dst_committed_deleting_src",
      },
      {
        getIntentPhase: () => Promise.resolve(currentPhase),
        onIntentChange: (i) => { currentPhase = i.phase; },
        onGaugeDelta: (delta, reason) => { deltas.push({ delta, reason }); },
      },
    );

    expect(deletes).toHaveLength(1);
    expect(deletes[0]?.input.VersionId).toBe("v1");
    expect(res.status).toBe("completed");
    expect(res.gaugeDeltaBytes).toBe(-200n);
    expect(deltas).toEqual([{ delta: -200n, reason: "src_deleted" }]);
  });

  it("versioned recovery deletes ONLY v1: 200 live v2 -> liveSize - srcSize & superseded_manual_review + incident", async () => {
    const deletes: DeleteObjectCommand[] = [];
    const deltas: Array<{ delta: bigint; reason: string }> = [];
    const incidents: S3MoveIncident[] = [];
    let currentPhase: S3MoveIntent["phase"] = "dst_committed_deleting_src";

    vi.spyOn(S3Client.prototype, "send").mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof HeadBucketCommand) { return {}; }
      if (cmd instanceof DeleteObjectCommand) {
        deletes.push(cmd);
        return {};
      }
      if (cmd instanceof HeadObjectCommand) {
        return { ContentLength: 350, ETag: '"e2"', VersionId: "v2" };
      }
      return {};
    });

    const adapter = createAdapter(baseConfig);
    const res = await adapter.recoverMoveIntent(
      {
        intentId: "int-2",
        srcPhysical: "src.bin",
        dstPhysical: "dst.bin",
        srcETag: '"e1"',
        srcVersionId: "v1",
        srcSize: "200",
        phase: "dst_committed_deleting_src",
      },
      {
        getIntentPhase: () => Promise.resolve(currentPhase),
        onIntentChange: (i) => { currentPhase = i.phase; },
        onGaugeDelta: (delta, reason) => { deltas.push({ delta, reason }); },
        onIncident: (inc) => { incidents.push(inc); },
      },
    );

    expect(deletes[0]?.input.VersionId).toBe("v1");
    expect(res.status).toBe("superseded_manual_review");
    expect(res.gaugeDeltaBytes).toBe(150n); // 350 - 200
    expect(deltas).toEqual([{ delta: 150n, reason: "src_reconciled_live" }]);
    expect(incidents).toHaveLength(1);
    expect(incidents[0]).toMatchObject({
      kind: "partial_storage_recovery",
      srcSize: "200",
      liveSize: "350",
    });
  });

  it("recoverMoveIntent credits 0 bytes when intervening governed mutation already superseded intent", async () => {
    const sendSpy = vi.spyOn(S3Client.prototype, "send");
    const deltas: bigint[] = [];

    const adapter = createAdapter(baseConfig);
    const res = await adapter.recoverMoveIntent(
      {
        intentId: "int-3",
        srcPhysical: "src.bin",
        dstPhysical: "dst.bin",
        srcETag: '"e1"',
        srcVersionId: "v1",
        srcSize: "200",
        phase: "dst_committed_deleting_src",
      },
      {
        getIntentPhase: () => Promise.resolve("superseded_by_governed_mutation"),
        onIntentChange: () => undefined,
        onGaugeDelta: (delta) => { deltas.push(delta); },
      },
    );

    expect(sendSpy).not.toHaveBeenCalled();
    expect(res.status).toBe("superseded_by_governed_mutation");
    expect(res.gaugeDeltaBytes).toBe(0n);
    expect(deltas).toHaveLength(0);
  });
});
