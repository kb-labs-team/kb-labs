/**
 * @module @kb-labs/host-app/mcp-catalog-service
 *
 * Aggregates the descriptor-only Marketplace MCP server catalog (`CURATED_MCP_CATALOG`
 * + enabled external/official MCP Registry feeds) with SSRF validation, DNS
 * pinning, no redirects, and 5-minute caching (ADR-0069 / S-436).
 */

import http from "node:http";
import https from "node:https";
import {
  CURATED_MCP_CATALOG,
  OFFICIAL_MCP_REGISTRY_FEED_URL,
  matchesAllowedMcpDomains,
  parseExternalMcpCatalogFeed,
  resolveAndValidateMcpUrl,
  type McpCatalogEntry,
  type ResolvedMcpPolicy,
  type ValidatedMcpUrl,
} from "@kb-labs/core-config";

const FEED_CACHE_TTL_MS = 5 * 60 * 1000;
const FEED_FETCH_TIMEOUT_MS = 6_000;
const MAX_FEED_BYTES = 1_500_000;

export interface McpCatalogFeedError {
  readonly sourceId: string;
  readonly sourceLabel: string;
  readonly message: string;
}

export interface McpCatalogSnapshot {
  readonly entries: McpCatalogEntry[];
  readonly sources: Array<{ id: string; label: string; enabled: boolean; error?: string }>;
  readonly errors: McpCatalogFeedError[];
}

interface CacheEntry {
  readonly fetchedAt: number;
  readonly entries: McpCatalogEntry[];
}

function makePinnedLookup(
  pinned: ValidatedMcpUrl["pinnedAddresses"],
): http.RequestOptions["lookup"] | undefined {
  if (pinned.length === 0) {
    return undefined;
  }
  const first = pinned[0]!;
  return ((_hostname: string, options: unknown, callback: (...args: unknown[]) => void) => {
    const wantsAll =
      typeof options === "object"
      && options !== null
      && "all" in options
      && Boolean((options as { all?: boolean }).all);
    if (wantsAll) {
      callback(null, pinned.map((entry) => ({ address: entry.address, family: entry.family })));
      return;
    }
    callback(null, first.address, first.family);
  }) as unknown as http.RequestOptions["lookup"];
}

async function fetchFeedJson(
  url: string,
  securedMode: boolean,
  allowedDomains: readonly string[] | undefined,
): Promise<unknown> {
  const validated = await resolveAndValidateMcpUrl(url, {
    securedMode,
    ...(allowedDomains && allowedDomains.length > 0 ? { allowedDomains } : {}),
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("Feed request timed out.")), FEED_FETCH_TIMEOUT_MS);
  try {
    return await new Promise((resolve, reject) => {
      const isHttps = validated.url.protocol === "https:";
      const transport = isHttps ? https : http;
      const req = transport.request(
        validated.url,
        {
          method: "GET",
          headers: { Accept: "application/json" },
          lookup: makePinnedLookup(validated.pinnedAddresses),
          ...(isHttps ? { servername: validated.url.hostname } : {}),
          signal: controller.signal,
        },
        (res) => {
          const status = res.statusCode ?? 0;
          if (status >= 300 && status < 400) {
            res.destroy();
            req.destroy();
            reject(new Error(`Feed redirect (HTTP ${status}) rejected.`));
            return;
          }
          if (status < 200 || status >= 300) {
            res.destroy();
            req.destroy();
            reject(new Error(`Feed responded with HTTP ${status}.`));
            return;
          }
          const chunks: Buffer[] = [];
          let bytes = 0;
          let failed = false;
          let ended = false;
          res.on("data", (chunk: Buffer) => {
            if (failed) {
              return;
            }
            bytes += chunk.length;
            if (bytes > MAX_FEED_BYTES) {
              failed = true;
              res.destroy();
              req.destroy();
              reject(new Error("Feed response exceeded maximum allowed size."));
              return;
            }
            chunks.push(chunk);
          });
          res.once("error", (err) => {
            if (!failed) {
              failed = true;
              reject(err);
            }
          });
          res.once("close", () => {
            if (!ended && !failed) {
              failed = true;
              reject(new Error("Feed response closed prematurely."));
            }
          });
          res.once("end", () => {
            ended = true;
            if (failed) {
              return;
            }
            try {
              resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
            } catch {
              reject(new Error("Feed returned invalid JSON."));
            }
          });
        },
      );
      req.once("error", reject);
      req.end();
    });
  } finally {
    clearTimeout(timer);
  }
}

export class McpCatalogService {
  private readonly cache = new Map<string, CacheEntry>();

  constructor(private readonly opts: { readonly securedMode: boolean }) {}

  async getCatalog(policy: ResolvedMcpPolicy, query?: string): Promise<McpCatalogSnapshot> {
    const allowedSources = policy.allowedCatalogSources
      ? new Set(policy.allowedCatalogSources)
      : null;
    const allowedDomains = policy.allowedRemoteDomains.length > 0 ? policy.allowedRemoteDomains : undefined;

    const sources: McpCatalogSnapshot["sources"] = [];
    const errors: McpCatalogFeedError[] = [];
    const merged: McpCatalogEntry[] = [];
    const seenIds = new Set<string>();

    const pushEntry = (entry: McpCatalogEntry) => {
      if (seenIds.has(entry.id)) {
        return;
      }
      if (allowedDomains) {
        try {
          if (!matchesAllowedMcpDomains(new URL(entry.url).hostname, allowedDomains)) {
            return;
          }
        } catch {
          return;
        }
      }
      seenIds.add(entry.id);
      merged.push(entry);
    };

    const curatedAllowed = !allowedSources || allowedSources.has("curated");
    sources.push({ id: "curated", label: "Curated", enabled: curatedAllowed });
    if (curatedAllowed) {
      for (const entry of CURATED_MCP_CATALOG) {
        pushEntry(entry);
      }
    }

    const enabledFeeds = policy.catalogFeeds.filter((feed) => feed.enabled);
    for (const feed of enabledFeeds) {
      if (allowedSources && !allowedSources.has(feed.id)) {
        sources.push({ id: feed.id, label: feed.name, enabled: false });
        continue;
      }
      if (allowedDomains) {
        let feedAllowed = false;
        try {
          feedAllowed = matchesAllowedMcpDomains(new URL(feed.url).hostname, allowedDomains);
        } catch {
          feedAllowed = false;
        }
        if (!feedAllowed) {
          const message = "Feed origin is blocked by allowedRemoteDomains policy.";
          errors.push({ sourceId: feed.id, sourceLabel: feed.name, message });
          sources.push({ id: feed.id, label: feed.name, enabled: true, error: message });
          continue;
        }
      }
      const cacheKey = `${feed.id}:${feed.url}`;
      const cached = this.cache.get(cacheKey);
      if (cached && Date.now() - cached.fetchedAt < FEED_CACHE_TTL_MS) {
        sources.push({ id: feed.id, label: feed.name, enabled: true });
        for (const entry of cached.entries) {
          pushEntry(entry);
        }
        continue;
      }
      try {
        const rawJson = await fetchFeedJson(feed.url, this.opts.securedMode, allowedDomains);
        const parsed = parseExternalMcpCatalogFeed(rawJson, {
          sourceId: feed.id,
          sourceLabel: feed.name,
        });
        this.cache.set(cacheKey, { fetchedAt: Date.now(), entries: parsed });
        sources.push({ id: feed.id, label: feed.name, enabled: true });
        for (const entry of parsed) {
          pushEntry(entry);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : "Failed to load catalog feed.";
        errors.push({ sourceId: feed.id, sourceLabel: feed.name, message });
        sources.push({ id: feed.id, label: feed.name, enabled: true, error: message });
      }
    }

    // Expose official registry preset hint if not yet configured.
    if (!policy.catalogFeeds.some((feed) => feed.url === OFFICIAL_MCP_REGISTRY_FEED_URL)) {
      sources.push({ id: "official-registry", label: "Official MCP Registry", enabled: false });
    }

    const term = query?.trim().toLowerCase() ?? "";
    const filtered = term
      ? merged.filter((entry) =>
          [entry.id, entry.name, entry.publisher, entry.description, entry.category, ...entry.tags]
            .some((field) => field.toLowerCase().includes(term)),
        )
      : merged;

    return { entries: filtered, sources, errors };
  }
}
