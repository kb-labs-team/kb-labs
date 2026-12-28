import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { VectorFilter } from "@kb-labs/sdk/adapters";

const mockClient = vi.hoisted(() => ({
  collectionExists: vi.fn(async (_name: string) => ({ exists: false })),
  getCollections: vi.fn(async () => ({ collections: [] as Array<{ name: string }> })),
  createCollection: vi.fn(async (_name: string, _opts: unknown) => true),
  upsert: vi.fn(async (_name: string, _opts: unknown) => ({ status: "completed" })),
  search: vi.fn(async (_name: string, _opts: unknown) => [] as Array<{ id: string | number; score: number; payload?: Record<string, unknown> }>),
  delete: vi.fn(async (_name: string, _opts: unknown) => ({ status: "completed" })),
  retrieve: vi.fn(async (_name: string, _opts: unknown) => [] as Array<{ id: string | number; vector: number[]; payload?: Record<string, unknown> }>),
  scroll: vi.fn(async (_name: string, _opts: unknown) => ({
    points: [] as Array<{ id: string | number; vector: number[]; payload?: Record<string, unknown> }>,
    next_page_offset: null as string | number | null,
  })),
  getCollection: vi.fn(async (_name: string) => ({ points_count: 0 })),
}));

vi.mock("@qdrant/js-client-rest", () => ({
  QdrantClient: class {
    collectionExists = mockClient.collectionExists;
    getCollections = mockClient.getCollections;
    createCollection = mockClient.createCollection;
    upsert = mockClient.upsert;
    search = mockClient.search;
    delete = mockClient.delete;
    retrieve = mockClient.retrieve;
    scroll = mockClient.scroll;
    getCollection = mockClient.getCollection;
  },
}));

import { QdrantVectorStore, manifest, withRetry } from "./index.js";

describe("QdrantVectorStore hardening", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockClient.collectionExists.mockResolvedValue({ exists: false });
    mockClient.createCollection.mockResolvedValue(true);
    mockClient.upsert.mockResolvedValue({ status: "completed" });
    mockClient.search.mockResolvedValue([]);
    mockClient.delete.mockResolvedValue({ status: "completed" });
    mockClient.retrieve.mockResolvedValue([]);
    mockClient.scroll.mockResolvedValue({ points: [], next_page_offset: null });
    mockClient.getCollection.mockResolvedValue({ points_count: 0 });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("supports all 8 filter operators and preserves dot-notation in search()", async () => {
    mockClient.collectionExists.mockResolvedValue({ exists: true });
    const vs = new QdrantVectorStore({ url: "http://localhost:6333", dimension: 3 });

    const cases: Array<[VectorFilter, Record<string, unknown>]> = [
      [{ field: "meta.tag", operator: "eq", value: "a" }, { must: [{ key: "meta.tag", match: { value: "a" } }] }],
      [{ field: "meta.tag", operator: "ne", value: "b" }, { must_not: [{ key: "meta.tag", match: { value: "b" } }] }],
      [{ field: "meta.score", operator: "gt", value: 1 }, { must: [{ key: "meta.score", range: { gt: 1 } }] }],
      [{ field: "meta.score", operator: "gte", value: 2 }, { must: [{ key: "meta.score", range: { gte: 2 } }] }],
      [{ field: "meta.score", operator: "lt", value: 3 }, { must: [{ key: "meta.score", range: { lt: 3 } }] }],
      [{ field: "meta.score", operator: "lte", value: 4 }, { must: [{ key: "meta.score", range: { lte: 4 } }] }],
      [{ field: "meta.kind", operator: "in", value: ["x", "y"] }, { must: [{ key: "meta.kind", match: { any: ["x", "y"] } }] }],
      [{ field: "meta.kind", operator: "nin", value: ["z"] }, { must_not: [{ key: "meta.kind", match: { any: ["z"] } }] }],
    ];

    for (const [filter, expected] of cases) {
      await vs.search([0.1, 0.2, 0.3], 5, filter);
      expect(mockClient.search).toHaveBeenLastCalledWith(
        "kb-vectors",
        expect.objectContaining({ filter: expected }),
      );
    }
  });

  it("uses collectionExists with single-flight initialization and handles HTTP 409 idempotently", async () => {
    mockClient.collectionExists.mockImplementation(async () => {
      await new Promise<void>((r) => { setTimeout(r, 15); });
      return { exists: false };
    });
    mockClient.createCollection.mockRejectedValueOnce(
      Object.assign(new Error("already exists"), { status: 409 }),
    );

    const vs = new QdrantVectorStore({
      url: "http://localhost:6333",
      dimension: 3,
      retry: { maxAttempts: 1 },
    });

    await Promise.all([vs.count("tenant_a"), vs.count("tenant_a"), vs.count("tenant_a")]);

    expect(mockClient.getCollections).not.toHaveBeenCalled();
    expect(mockClient.collectionExists).toHaveBeenCalledTimes(1);
    expect(mockClient.collectionExists).toHaveBeenCalledWith("kb-vectors__tenant_a");
    expect(mockClient.createCollection).toHaveBeenCalledTimes(1);
  });

  it("rejects invalid namespaces that could collide or break collection names", async () => {
    const vs = new QdrantVectorStore({ url: "http://localhost:6333", dimension: 3 });

    await expect(vs.count("a__b")).rejects.toThrow(/Invalid Qdrant namespace/);
    await expect(vs.count("bad/ns")).rejects.toThrow(/Invalid Qdrant namespace/);
    await expect(vs.count("")).rejects.toThrow(/Invalid Qdrant namespace/);
    await expect(vs.count("a".repeat(250))).rejects.toThrow(/exceeds 255 characters/);
  });

  it("paginates query() across multiple scroll pages and strips reserved id key", async () => {
    mockClient.collectionExists.mockResolvedValue({ exists: true });
    mockClient.scroll
      .mockResolvedValueOnce({
        points: [
          { id: "u1", vector: [1, 0, 0], payload: { __kb_id: "id-1", "meta.k": "v1" } },
          { id: "u2", vector: [0, 1, 0], payload: { __kb_id: "id-2", "meta.k": "v2" } },
        ],
        next_page_offset: "cursor-2",
      })
      .mockResolvedValueOnce({
        points: [
          { id: "u3", vector: [0, 0, 1], payload: { __kb_id: "id-3", "meta.k": "v3" } },
        ],
        next_page_offset: null,
      });

    const vs = new QdrantVectorStore({
      url: "http://localhost:6333",
      dimension: 3,
      queryPageSize: 2,
      queryMaxResults: 10,
    });

    const results = await vs.query({ field: "meta.k", operator: "ne", value: "skip" });

    expect(mockClient.scroll).toHaveBeenCalledTimes(2);
    expect(mockClient.scroll).toHaveBeenNthCalledWith(
      1,
      "kb-vectors",
      expect.objectContaining({
        limit: 2,
        filter: { must_not: [{ key: "meta.k", match: { value: "skip" } }] },
      }),
    );
    expect(mockClient.scroll).toHaveBeenNthCalledWith(
      2,
      "kb-vectors",
      expect.objectContaining({ limit: 2, offset: "cursor-2" }),
    );
    expect(results.map((r) => r.id)).toEqual(["id-1", "id-2", "id-3"]);
    expect(results[0]?.metadata).toEqual({ "meta.k": "v1" });
  });

  it("defaults wait: true on upsert/delete and batches delete() and get() IDs", async () => {
    mockClient.collectionExists.mockResolvedValue({ exists: true });
    const vs = new QdrantVectorStore({ url: "http://localhost:6333", dimension: 3 });

    await vs.upsert([{ id: "id-1", vector: [0.1, 0.2, 0.3] }]);
    expect(mockClient.upsert).toHaveBeenCalledWith(
      "kb-vectors",
      expect.objectContaining({ wait: true }),
    );

    const manyIds = Array.from({ length: 1200 }, (_, i) => `id-${i}`);
    await vs.delete(manyIds);
    expect(mockClient.delete).toHaveBeenCalledTimes(3);
    expect(mockClient.delete).toHaveBeenNthCalledWith(
      1,
      "kb-vectors",
      expect.objectContaining({ wait: true, points: expect.arrayContaining([expect.any(String)]) }),
    );
    expect((mockClient.delete.mock.calls[0]?.[1] as { points: string[] }).points).toHaveLength(500);
    expect((mockClient.delete.mock.calls[2]?.[1] as { points: string[] }).points).toHaveLength(200);

    await vs.get(manyIds);
    expect(mockClient.retrieve).toHaveBeenCalledTimes(3);
    expect((mockClient.retrieve.mock.calls[0]?.[1] as { ids: string[] }).ids).toHaveLength(500);
    expect((mockClient.retrieve.mock.calls[2]?.[1] as { ids: string[] }).ids).toHaveLength(200);
  });

  it("marks apiKey as secret with QDRANT_API_KEY env and syncs manifest version", () => {
    expect(manifest.version).toBe("2.123.0");
    expect(manifest.configSchema?.apiKey).toMatchObject({
      type: "string",
      secret: true,
      env: "QDRANT_API_KEY",
    });
  });
});

describe("withRetry hardening", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("honors retryAfterMs on transient errors", async () => {
    const delays: number[] = [];
    let attempt = 0;

    const result = await withRetry(
      async () => {
        attempt++;
        if (attempt === 1) {
          throw Object.assign(new Error("rate limited"), { status: 429, retryAfterMs: 25 });
        }
        return "ok";
      },
      {
        maxAttempts: 3,
        baseDelayMs: 500,
        maxDelayMs: 1000,
        onRetry: (_err, _attempt, delayMs) => {
          delays.push(delayMs);
        },
      },
    );

    expect(result).toBe("ok");
    expect(delays).toEqual([25]);
  });

  it("enforces a non-zero jitter floor even when Math.random returns 0", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const delays: number[] = [];
    let attempt = 0;

    await withRetry(
      async () => {
        attempt++;
        if (attempt === 1) {
          throw Object.assign(new Error("unavailable"), { status: 503 });
        }
        return "ok";
      },
      {
        maxAttempts: 2,
        baseDelayMs: 100,
        maxDelayMs: 1000,
        onRetry: (_err, _attempt, delayMs) => {
          delays.push(delayMs);
        },
      },
    );

    expect(delays[0]).toBeGreaterThanOrEqual(10);
  });

  it("aborts retry sleep promptly via AbortSignal", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const err = Object.assign(new Error("unavailable"), { status: 503 });

    const promise = withRetry(async () => {
      throw err;
    }, {
      maxAttempts: 3,
      baseDelayMs: 5000,
      maxDelayMs: 5000,
      signal: controller.signal,
    });

    const rejection = expect(promise).rejects.toMatchObject({ name: "AbortError" });
    controller.abort();
    await rejection;
  });
});
