import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { executeHostMcpRpc } from "../mcp-discovery-client.js";
import { McpCatalogService } from "../mcp-catalog-service.js";

describe("mcp-discovery-client & McpCatalogService hardening (ADR-0069)", () => {
  // case: S-437.4
  it("handles SSE premature close and failed POST without unhandledRejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    let mode: "premature" | "post-500" = "premature";
    let baseUrl = "";
    const server = http.createServer((req, res) => {
      const u = new URL(req.url ?? "/", baseUrl || "http://127.0.0.1");
      if (u.pathname === "/sse" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(`event: endpoint\ndata: ${baseUrl}/messages\n\n`);
        if (mode === "premature") {
          setTimeout(() => res.end(), 30);
        }
        return;
      }
      if (u.pathname === "/messages" && req.method === "POST") {
        if (mode === "post-500") {
          res.writeHead(500, { "Content-Type": "text/plain" });
          res.end("boom");
          return;
        }
        // Delay response so SSE closes while POST is in flight.
        setTimeout(() => {
          res.writeHead(202).end();
        }, 80);
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => {
      server.listen(0, "127.0.0.1", r);
    });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      const config = {
        id: "sse-test",
        name: "SSE Test",
        transport: "sse" as const,
        url: `${baseUrl}/sse`,
        enabled: true,
        allowedTools: ["ping"],
      };

      mode = "premature";
      await expect(
        executeHostMcpRpc(config, "tools/list", {}, { securedMode: false, env: {} }),
      ).rejects.toThrow();

      mode = "post-500";
      await expect(
        executeHostMcpRpc(config, "tools/list", {}, { securedMode: false, env: {} }),
      ).rejects.toThrow(/500/);

      await new Promise<void>((r) => {
        setTimeout(r, 120);
      });
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      await new Promise<void>((r) => {
        server.close(() => {
          r();
        });
      });
    }
  });

  // case: S-437.4
  it("rejects HTTP MCP responses exceeding byte limit", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("x".repeat(2 * 1024 * 1024 + 1024));
    });
    await new Promise<void>((r) => {
      server.listen(0, "127.0.0.1", r);
    });
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      await expect(
        executeHostMcpRpc(
          { id: "big", name: "Big", transport: "http", url: `${baseUrl}/mcp`, enabled: true, allowedTools: [] },
          "tools/list",
          {},
          { securedMode: false, env: {} },
        ),
      ).rejects.toThrow(/maximum allowed size/i);
    } finally {
      await new Promise<void>((r) => {
        server.close(() => {
          r();
        });
      });
    }
  });

  // case: S-436.3
  it("revalidates cached feed origin against allowedRemoteDomains policy", async () => {
    let fetches = 0;
    const server = http.createServer((_req, res) => {
      fetches += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          servers: [
            {
              id: "feed-srv",
              name: "Feed Server",
              publisher: "Test",
              description: "From feed",
              category: "dev",
              transport: "http",
              url: "https://mcp.allowed.example/mcp",
              auth: { type: "none" },
            },
          ],
        }),
      );
    });
    await new Promise<void>((r) => {
      server.listen(0, "127.0.0.1", r);
    });
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      const service = new McpCatalogService({ securedMode: false });
      const feed = { id: "local-feed", name: "Local Feed", url: `${baseUrl}/catalog.json`, enabled: true };

      const first = await service.getCatalog({
        allowUserMcpServers: true,
        allowSharedOAuthGrants: true,
        allowedRemoteDomains: [],
        catalogFeeds: [feed],
      });
      expect(fetches).toBe(1);
      expect(first.entries.some((e) => e.id === "feed-srv")).toBe(true);

      // Tighten policy to exclude 127.0.0.1: cached feed entries must NOT be served.
      const afterTighten = await service.getCatalog({
        allowUserMcpServers: true,
        allowSharedOAuthGrants: true,
        allowedRemoteDomains: ["mcp.allowed.example"],
        catalogFeeds: [feed],
      });
      expect(fetches).toBe(1);
      expect(afterTighten.entries.some((e) => e.id === "feed-srv")).toBe(false);
      expect(afterTighten.errors.some((err) => err.sourceId === "local-feed")).toBe(true);
    } finally {
      await new Promise<void>((r) => {
        server.close(() => {
          r();
        });
      });
    }
  });
});
