/**
 * @file index.test.ts
 * Unit tests for MongoDB adapter connection config resolution.
 *
 * Regression guard for the cloud-deploy bug where the platform passes
 * `{ url: "mongodb://host:port/db" }` but the adapter only understood
 * `{ uri, database }`. The Mongo driver then received `new MongoClient(undefined)`
 * and threw an opaque `Cannot read properties of undefined (reading 'startsWith')`,
 * crashing the whole platform lifecycle into NoOp adapters.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { MongoClient } from "mongodb";
import {
  resolveConnection,
  translateFilter,
  MongoDBAdapter,
  manifest,
} from "./index.js";

describe("resolveConnection", () => {
  it("accepts explicit uri + database", () => {
    expect(
      resolveConnection({ uri: "mongodb://127.0.0.1:27017", database: "kblabs" }),
    ).toEqual({ uri: "mongodb://127.0.0.1:27017", database: "kblabs" });
  });

  it("derives uri and database from a single url with a db path", () => {
    expect(resolveConnection({ url: "mongodb://127.0.0.1:27017/kblabs" })).toEqual({
      uri: "mongodb://127.0.0.1:27017",
      database: "kblabs",
    });
  });

  it("preserves query options when stripping the db path from url", () => {
    expect(
      resolveConnection({ url: "mongodb://127.0.0.1:27017/kblabs?retryWrites=true" }),
    ).toEqual({
      uri: "mongodb://127.0.0.1:27017?retryWrites=true",
      database: "kblabs",
    });
  });

  it("supports mongodb+srv urls", () => {
    expect(
      resolveConnection({ url: "mongodb+srv://cluster.example.com/kblabs" }),
    ).toEqual({
      uri: "mongodb+srv://cluster.example.com",
      database: "kblabs",
    });
  });

  it("lets explicit database override the url path", () => {
    expect(
      resolveConnection({ url: "mongodb://127.0.0.1:27017/ignored", database: "override" }),
    ).toEqual({
      uri: "mongodb://127.0.0.1:27017",
      database: "override",
    });
  });

  it("throws a clear error when no connection config is provided", () => {
    // Before the fix this returned `{ uri: undefined }` and crashed the Mongo
    // driver with `Cannot read properties of undefined (reading 'startsWith')`.
    expect(() => resolveConnection({})).toThrowError(/missing connection config/);
  });

  it("throws a clear error when url has no database path and none is set", () => {
    expect(() => resolveConnection({ url: "mongodb://127.0.0.1:27017" })).toThrowError(
      /has no database path/,
    );
  });

  it("redacts credentials from url error messages", () => {
    const secretUser = ["admin", "user"].join("_");
    const secretPass = ["s3cr3t", "pass"].join("-");
    const rawUrl = `mongodb://${secretUser}:${secretPass}@127.0.0.1:27017`;
    let message = "";
    try {
      resolveConnection({ url: rawUrl });
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toMatch(/has no database path/);
    expect(message).not.toContain(secretUser);
    expect(message).not.toContain(secretPass);
    expect(message).not.toContain(rawUrl);
  });
});

describe("translateFilter hardening", () => {
  it("rejects unknown top-level $ operators", () => {
    expect(() =>
      translateFilter({ $where: "this.a > 1" } as unknown as Record<string, unknown>),
    ).toThrow(/Unsupported top-level filter operator "\$where"/);

    expect(() =>
      translateFilter({ $expr: { $eq: [1, 1] } } as unknown as Record<string, unknown>),
    ).toThrow(/Unsupported top-level filter operator "\$expr"/);
  });

  it("rejects unknown field operators and non-operator keys mixed into operator objects", () => {
    expect(() =>
      translateFilter({ name: { $regex: ".*" } } as unknown as Record<string, unknown>),
    ).toThrow(/Unsupported filter operator "\$regex"/);

    expect(() =>
      translateFilter({ age: { $gt: 18, extra: 1 } } as unknown as Record<string, unknown>),
    ).toThrow(/Unsupported filter operator "extra"/);
  });

  it("combines $startsWith, $contains, and $endsWith without overwriting $regex", () => {
    const result = translateFilter<{ name: string }>({
      name: {
        $startsWith: "pre",
        $contains: "mid.val",
        $endsWith: "suf",
        $ne: "prefix",
      },
    });

    expect(result).toEqual({
      name: { $ne: "prefix" },
      $and: [
        { name: { $regex: "^pre" } },
        { name: { $regex: "mid\\.val" } },
        { name: { $regex: "suf$" } },
      ],
    });
  });

  it("keeps a single string operator inline on the field", () => {
    expect(translateFilter<{ name: string }>({ name: { $startsWith: "foo" } })).toEqual({
      name: { $regex: "^foo" },
    });
  });
});

describe("MongoDBAdapter lifecycle, TTL, poolSize, and insertMany", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("retries metaLoaded after a transient failure instead of poisoning the adapter", async () => {
    let metaCalls = 0;
    const find = vi.fn(() => {
      metaCalls++;
      return {
        toArray: async () => {
          if (metaCalls === 1) {
            throw new Error("transient meta failure");
          }
          return [{ _id: "sessions", ttlPath: "expiresAt", ttlMs: 60_000 }];
        },
      };
    });
    const fakeDb = {
      collection: vi.fn((name: string) => {
        if (name === "_kb_collections") {
          return { find };
        }
        return {
          countDocuments: vi.fn(async () => 0),
        };
      }),
    };

    vi.spyOn(MongoClient.prototype, "connect").mockResolvedValue(undefined as never);
    vi.spyOn(MongoClient.prototype, "db").mockReturnValue(fakeDb as never);

    const adapter = new MongoDBAdapter({ uri: "mongodb://127.0.0.1:27017", database: "test" });
    await expect(adapter.count("sessions", {})).rejects.toThrow("transient meta failure");
    await expect(adapter.count("sessions", {})).resolves.toBe(0);
    expect(metaCalls).toBe(2);
  });

  it("applies TTL metadata to ensureCollection, updates, find/count/findStream, and preserves TTL metadata", async () => {
    const createIndexes = vi.fn(async () => []);
    const updateOneMeta = vi.fn(async () => ({}));
    const findOneAndUpdate = vi.fn(async (_filter: unknown, _update: unknown, _opts: unknown) => null);
    const updateMany = vi.fn(async (_filter: unknown, _update: unknown) => ({ matchedCount: 1 }));
    const countDocuments = vi.fn(async () => 1);
    const cursorMock = {
      project: vi.fn().mockReturnThis(),
      sort: vi.fn().mockReturnThis(),
      skip: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      batchSize: vi.fn().mockReturnThis(),
      toArray: vi.fn(async () => []),
      close: vi.fn(async () => undefined),
      async *[Symbol.asyncIterator]() {
        yield { _id: "1", createdAt: 1, updatedAt: 1, expiresAt: new Date(Date.now() + 5000) };
      },
    };
    const findCol = vi.fn(() => cursorMock);

    const fakeDb = {
      listCollections: vi.fn(() => ({ toArray: async () => [{ name: "sessions" }] })),
      createCollection: vi.fn(async () => undefined),
      collection: vi.fn((name: string) => {
        if (name === "_kb_collections") {
          return {
            find: vi.fn(() => ({ toArray: async () => [] })),
            updateOne: updateOneMeta,
          };
        }
        return {
          createIndexes,
          find: findCol,
          countDocuments,
          findOneAndUpdate,
          updateMany,
        };
      }),
    };

    vi.spyOn(MongoClient.prototype, "connect").mockResolvedValue(undefined as never);
    vi.spyOn(MongoClient.prototype, "db").mockReturnValue(fakeDb as never);

    const adapter = new MongoDBAdapter({
      uri: "mongodb://127.0.0.1:27017",
      database: "test",
      poolSize: 25,
    });
    expect(
      (adapter as unknown as { client: MongoClient }).client.options.maxPoolSize,
    ).toBe(25);

    // Sub-second positive TTL rounds up to 1s instead of truncating to 0.
    await adapter.ensureCollection("sessions", { indexes: [{ path: "expiresAt", ttl: 500 }] });
    expect(createIndexes).toHaveBeenCalledWith([
      expect.objectContaining({ expireAfterSeconds: 1 }),
    ]);

    // ttl: 0 stays expireAfterSeconds: 0 ("expire at field Date").
    await adapter.ensureCollection("exact_ttl", { indexes: [{ path: "expiresAt", ttl: 0 }] });
    expect(createIndexes).toHaveBeenLastCalledWith([
      expect.objectContaining({ expireAfterSeconds: 0 }),
    ]);

    // Re-calling ensureCollection without TTL index preserves previous TTL metadata.
    await adapter.ensureCollection("sessions", { indexes: [{ path: "userId" }] });
    expect(updateOneMeta).toHaveBeenLastCalledWith(
      { _id: "sessions" },
      { $set: { _id: "sessions", ttlPath: "expiresAt", ttlMs: 500 } },
      { upsert: true },
    );

    // Updates convert TTL field numbers to Date.
    const expiresMs = Date.now() + 10_000;
    await adapter.updateMany("sessions", {}, { $set: { expiresAt: expiresMs } } as never);
    const updateArg = updateMany.mock.calls[0]?.[1] as { $set: Record<string, unknown> };
    expect(updateArg.$set.expiresAt).toBeInstanceOf(Date);
    expect((updateArg.$set.expiresAt as Date).getTime()).toBe(expiresMs);

    // find / count / findStream apply TTL expiry filter, and findStream respects skip/limit.
    await adapter.find("sessions", {});
    expect(findCol).toHaveBeenLastCalledWith({
      $or: [
        { expiresAt: { $exists: false } },
        { expiresAt: null },
        { expiresAt: { $gt: expect.any(Date) } },
      ],
    });

    await adapter.count("sessions", {});
    expect(countDocuments).toHaveBeenLastCalledWith({
      $or: [
        { expiresAt: { $exists: false } },
        { expiresAt: null },
        { expiresAt: { $gt: expect.any(Date) } },
      ],
    });

    const streamed: unknown[] = [];
    for await (const doc of adapter.findStream("sessions", {}, { skip: 2, limit: 5 })) {
      streamed.push(doc);
    }
    expect(streamed).toHaveLength(1);
    expect(cursorMock.skip).toHaveBeenCalledWith(2);
    expect(cursorMock.limit).toHaveBeenCalledWith(5);
  });

  it("strips internal _id from insertMany returned records", async () => {
    const fakeDb = {
      collection: vi.fn((name: string) => {
        if (name === "_kb_collections") {
          return { find: vi.fn(() => ({ toArray: async () => [] })) };
        }
        return {
          insertMany: vi.fn(async () => ({ insertedCount: 1 })),
        };
      }),
    };
    const fakeSession = {
      withTransaction: vi.fn(async (fn: () => Promise<void>) => fn()),
      endSession: vi.fn(async () => undefined),
    };

    vi.spyOn(MongoClient.prototype, "connect").mockResolvedValue(undefined as never);
    vi.spyOn(MongoClient.prototype, "db").mockReturnValue(fakeDb as never);
    vi.spyOn(MongoClient.prototype, "startSession").mockReturnValue(fakeSession as never);

    const adapter = new MongoDBAdapter({ uri: "mongodb://127.0.0.1:27017", database: "test" });
    const [inserted] = await adapter.insertMany<{ id: string; createdAt: number; updatedAt: number; name: string }>(
      "items",
      [{ name: "alpha" }],
    );

    expect(inserted?.name).toBe("alpha");
    expect(typeof inserted?.id).toBe("string");
    expect("_id" in (inserted ?? {})).toBe(false);
  });

  it("clears drain timer when close completes first, forces close on timeout, and aliases dispose", async () => {
    vi.useFakeTimers();
    const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout");
    const closeSpy = vi.spyOn(MongoClient.prototype, "close").mockResolvedValue(undefined);

    const fastAdapter = new MongoDBAdapter({ uri: "mongodb://127.0.0.1:27017", database: "test" });
    await fastAdapter.dispose();
    expect(closeSpy).toHaveBeenCalledWith(false);
    expect(clearTimeoutSpy).toHaveBeenCalled();

    closeSpy.mockImplementationOnce(() => new Promise(() => { /* intentionally never settles */ }));
    closeSpy.mockResolvedValueOnce(undefined);

    const slowAdapter = new MongoDBAdapter({ uri: "mongodb://127.0.0.1:27017", database: "test" });
    const closing = slowAdapter.close({ drainTimeoutMs: 50 });
    await vi.advanceTimersByTimeAsync(60);
    await closing;
    expect(closeSpy).toHaveBeenLastCalledWith(true);
  });

  it("marks uri/url as secrets, removes unsupported capabilities, and syncs manifest version", () => {
    expect(manifest.version).toBe("2.123.0");
    expect(manifest.configSchema?.uri).toMatchObject({ secret: true });
    expect(manifest.configSchema?.url).toMatchObject({ secret: true });
    expect(manifest.capabilities?.custom).toEqual({ indexes: true });
  });

  it("converts numeric TTL predicates recursively to Date while preserving non-TTL numbers", () => {
    const t1 = 1_700_000_000_000;
    const t2 = 1_700_000_005_000;
    const meta = { ttlPath: "expiresAt", ttlMs: 60_000 };

    const translated = translateFilter(
      {
        attempts: { $gte: 2 },
        expiresAt: { $gt: t1, $lte: t2 },
        $and: [
          { expiresAt: t1 },
          { expiresAt: { $in: [t1, t2] } },
          { $or: [{ expiresAt: { $lt: t2 } }, { expiresAt: { $ne: t1 } }] },
          { score: { $eq: 10 } },
        ],
      } as Record<string, unknown>,
      meta,
    ) as Record<string, unknown>;

    expect(translated.attempts).toEqual({ $gte: 2 });
    expect(translated.expiresAt).toEqual({ $gt: new Date(t1), $lte: new Date(t2) });
    const andClauses = translated.$and as Array<Record<string, unknown>>;
    expect(andClauses[0]).toEqual({ expiresAt: new Date(t1) });
    expect(andClauses[1]).toEqual({ expiresAt: { $in: [new Date(t1), new Date(t2)] } });
    expect(andClauses[2]).toEqual({
      $or: [{ expiresAt: { $lt: new Date(t2) } }, { expiresAt: { $ne: new Date(t1) } }],
    });
    expect(andClauses[3]).toEqual({ score: { $eq: 10 } });
  });

  // case: S-481.3
  it("prunes only exact matching ordinary obsoleteIndexes and tolerates IndexNotFound", async () => {
    const createIndexes = vi.fn(async () => []);
    const dropIndex = vi.fn(async (name: string) => {
      if (name === "idx_missing_race") {
        throw Object.assign(new Error("index not found"), { code: 27, codeName: "IndexNotFound" });
      }
    });
    const listIndexes = vi.fn(() => ({
      toArray: async () => [
        { name: "_id_", key: { _id: 1 } },
        { name: "idx_fields_logKind", key: { "fields.logKind": 1 } },
        { name: "idx_missing_race", key: { missing_race: 1 } },
        { name: "idx_fields_tenantId", key: { "fields.tenantId": 1 }, unique: true },
        { name: "idx_source", key: { source: 1 }, sparse: true },
        { name: "idx_expiresAt", key: { expiresAt: 1 }, expireAfterSeconds: 60 },
        { name: "idx_fields_partial", key: { "fields.partial": 1 }, partialFilterExpression: { level: "error" } },
        { name: "idx_fields_collation", key: { "fields.collation": 1 }, collation: { locale: "en" } },
        { name: "idx_fields_hidden", key: { "fields.hidden": 1 }, hidden: true },
        { name: "idx_fields_wildcard", key: { "fields.wildcard": 1 }, wildcardProjection: { a: 1 } },
      ],
    }));

    const fakeDb = {
      listCollections: vi.fn(() => ({ toArray: async () => [{ name: "logs" }] })),
      createCollection: vi.fn(async () => {}),
      collection: vi.fn((name: string) => {
        if (name === "_kb_collections") {
          return {
            find: vi.fn(() => ({ toArray: async () => [] })),
            updateOne: vi.fn(async () => ({})),
          };
        }
        return { createIndexes, listIndexes, dropIndex };
      }),
    };

    vi.spyOn(MongoClient.prototype, "connect").mockResolvedValue(undefined as never);
    vi.spyOn(MongoClient.prototype, "db").mockReturnValue(fakeDb as never);

    const adapter = new MongoDBAdapter({ uri: "mongodb://127.0.0.1:27017", database: "test" });

    await adapter.ensureCollection("logs", {
      indexes: [{ path: "commitSeq" }],
      obsoleteIndexes: [
        { path: "fields.logKind" },
        { path: "missing_race" },
        { path: "fields.tenantId" },
        { path: "source" },
        { path: "expiresAt" },
        { path: "fields.partial" },
        { path: "fields.collation" },
        { path: "fields.hidden" },
        { path: "fields.wildcard" },
      ],
    });

    expect(dropIndex).toHaveBeenCalledTimes(2);
    expect(dropIndex).toHaveBeenCalledWith("idx_fields_logKind");
    expect(dropIndex).toHaveBeenCalledWith("idx_missing_race");

    await expect(
      adapter.ensureCollection("logs", {
        indexes: [{ path: "commitSeq" }],
        obsoleteIndexes: [{ path: "commitSeq" }],
      }),
    ).rejects.toThrow(/both indexes and obsoleteIndexes/);
  });
});
