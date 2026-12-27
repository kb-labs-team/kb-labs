import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { userMcpServersPath } from "@kb-labs/core-config";
import { PlatformMcpClient } from "../mcp-client-adapter.js";
import {
  NodeRoutedMcpGuard,
  type NodeLeaseState,
  type NodeRoutedMcpAuditEntry,
  type NodeRoutedMcpCallRequest,
} from "../node-routed-mcp-guard.js";

function makeBaseRequest(
  overrides: Partial<NodeRoutedMcpCallRequest> = {},
): NodeRoutedMcpCallRequest {
  return {
    server: {
      serverId: "jira-private",
      projectId: "prj_alpha",
      assignedNodeId: "node_1",
      scope: "project",
      enabled: true,
      targetUrl: "http://10.0.1.25:8080/mcp",
      manifestAllowedTools: ["jira-private:get_issue", "jira-private:search"],
    },
    projectId: "prj_alpha",
    assignedNodeId: "node_1",
    leaseEpoch: 7,
    grantId: "grant_1",
    grantAllowedTools: ["jira-private:get_issue"],
    toolName: "jira-private:get_issue",
    isAutomation: true,
    ...overrides,
  };
}

function makeGuard(options: {
  lease?: () => NodeLeaseState | null;
  revoked?: () => boolean;
  controlPlaneHosts?: string[];
  audit?: NodeRoutedMcpAuditEntry[];
} = {}) {
  const defaultLease: NodeLeaseState = {
    nodeId: "node_1",
    projectId: "prj_alpha",
    epoch: 7,
    active: true,
  };
  return new NodeRoutedMcpGuard({
    leaseVerifier: {
      async getCurrentLease() {
        return options.lease ? options.lease() : defaultLease;
      },
    },
    isGrantRevoked: () => (options.revoked ? options.revoked() : false),
    controlPlaneHosts: options.controlPlaneHosts ?? ["control.internal", "gateway.kb.local"],
    onAudit: options.audit ? (entry) => options.audit!.push(entry) : undefined,
  });
}

describe("NodeRoutedMcpGuard (ADR-0071 / S-442.3)", () => {
  // case: S-442.3
  it("allows a valid project-scoped node-routed call and emits an audit entry", async () => {
    const audit: NodeRoutedMcpAuditEntry[] = [];
    const guard = makeGuard({ audit });

    const decision = await guard.authorizeToolCall(makeBaseRequest());

    expect(decision).toEqual({ allowed: true });
    expect(audit).toEqual([
      {
        serverId: "jira-private",
        toolName: "jira-private:get_issue",
        grantId: "grant_1",
        allowed: true,
      },
    ]);
  });

  // case: S-442.3
  it("hard-blocks personal user-scoped MCP servers for automation runs", async () => {
    const audit: NodeRoutedMcpAuditEntry[] = [];
    const guard = makeGuard({ audit });
    const req = makeBaseRequest({
      server: {
        ...makeBaseRequest().server,
        scope: "user",
        enabled: true,
        manifestAllowedTools: ["*"],
      },
      grantAllowedTools: ["jira-private:*"],
      isAutomation: true,
    });

    const decision = await guard.authorizeToolCall(req);

    expect(decision.allowed).toBe(false);
    if (!decision.allowed) {
      expect(decision.code).toBe("AUTOMATION_PERSONAL_MCP_FORBIDDEN");
    }
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      allowed: false,
      code: "AUTOMATION_PERSONAL_MCP_FORBIDDEN",
    });
  });

  // case: S-442.3
  it("rejects cross-project and wrong-node server bindings", async () => {
    const guard = makeGuard();

    const wrongProject = await guard.authorizeToolCall(
      makeBaseRequest({ projectId: "prj_beta" }),
    );
    expect(wrongProject).toMatchObject({
      allowed: false,
      code: "NODE_ROUTE_BINDING_MISMATCH",
    });

    const wrongNode = await guard.authorizeToolCall(
      makeBaseRequest({ assignedNodeId: "node_2" }),
    );
    expect(wrongNode).toMatchObject({
      allowed: false,
      code: "NODE_ROUTE_BINDING_MISMATCH",
    });
  });

  // case: S-442.3
  it("rejects missing, inactive, cross-project, and stale-epoch node leases", async () => {
    const cases: Array<NodeLeaseState | null> = [
      null,
      { nodeId: "node_1", projectId: "prj_alpha", epoch: 7, active: false },
      { nodeId: "node_1", projectId: "prj_other", epoch: 7, active: true },
      { nodeId: "node_1", projectId: "prj_alpha", epoch: 8, active: true },
    ];

    for (const leaseState of cases) {
      const guard = makeGuard({ lease: () => leaseState });
      const decision = await guard.authorizeToolCall(makeBaseRequest());
      expect(decision).toMatchObject({
        allowed: false,
        code: "STALE_NODE_LEASE_EPOCH",
      });
    }
  });

  // case: S-442.3
  it("enforces mid-run grant revocation and server disable on the very next call", async () => {
    let revoked = false;
    const guard = makeGuard({ revoked: () => revoked });
    const req = makeBaseRequest();

    expect(await guard.authorizeToolCall(req)).toEqual({ allowed: true });

    revoked = true;
    expect(await guard.authorizeToolCall(req)).toMatchObject({
      allowed: false,
      code: "AUTOMATION_GRANT_REVOKED",
    });

    revoked = false;
    const disabledReq = makeBaseRequest({
      server: { ...req.server, enabled: false },
    });
    expect(await guard.authorizeToolCall(disabledReq)).toMatchObject({
      allowed: false,
      code: "MCP_SERVER_DISABLED",
    });
  });

  // case: S-442.3
  it("rejects tools outside either manifest or grant allowlist and rejects bare wildcard in grants", async () => {
    const guard = makeGuard();
    const base = makeBaseRequest();

    // Outside grant allowlist (present in manifest).
    expect(
      await guard.authorizeToolCall({
        ...base,
        toolName: "jira-private:search",
      }),
    ).toMatchObject({
      allowed: false,
      code: "MCP_TOOL_NOT_AUTHORIZED",
    });

    // Outside manifest allowlist (present in grant).
    expect(
      await guard.authorizeToolCall({
        ...base,
        grantAllowedTools: ["jira-private:delete_issue"],
        toolName: "jira-private:delete_issue",
      }),
    ).toMatchObject({
      allowed: false,
      code: "MCP_TOOL_NOT_AUTHORIZED",
    });

    // Bare '*' in grant allowlist must NOT authorize tools.
    expect(
      await guard.authorizeToolCall({
        ...base,
        grantAllowedTools: ["*"],
      }),
    ).toMatchObject({
      allowed: false,
      code: "MCP_TOOL_NOT_AUTHORIZED",
    });

    // Server-scoped wildcard in grant allowlist IS allowed when manifest allows the tool.
    expect(
      await guard.authorizeToolCall({
        ...base,
        grantAllowedTools: ["jira-private:*"],
      }),
    ).toEqual({ allowed: true });
  });

  // case: S-442.3
  it("blocks cloud metadata hosts, link-local ranges, invalid schemes, and control-plane hosts", async () => {
    const guard = makeGuard({
      controlPlaneHosts: ["control.internal", "Gateway.KB.Local"],
    });
    const base = makeBaseRequest();

    const blockedUrls = [
      "http://169.254.169.254/latest/meta-data/",
      "http://169.254.170.2/v2/credentials",
      "http://169.254.10.20/mcp",
      "http://metadata.google.internal/computeMetadata/v1/",
      "http://[fd00:ec2::254]/latest/meta-data/",
      "http://[fd00:0ec2:0000:0000:0000:0000:0000:0254]/latest/meta-data/",
      "https://control.internal/api/v1/tokens",
      "https://API.Control.Internal/mcp",
      "https://sub.gateway.kb.local:8443/mcp",
      "file:///etc/passwd",
      "not-a-valid-url",
    ];

    for (const targetUrl of blockedUrls) {
      const decision = await guard.authorizeToolCall({
        ...base,
        server: { ...base.server, targetUrl },
      });
      expect(decision, `Expected ${targetUrl} to be blocked`).toMatchObject({
        allowed: false,
        code: "MCP_TARGET_SSRF_BLOCKED",
      });
    }
  });
});

describe("PlatformMcpClient.callTool() with NodeRoutedMcpGuard (ADR-0071 / S-442.3)", () => {
  async function startStubMcpServer() {
    let calls = 0;
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        const parsed = JSON.parse(raw) as { id?: number; method?: string };
        if (parsed.method === "tools/call") {
          calls += 1;
        }
        if (parsed.id === undefined) {
          res.writeHead(204);
          res.end();
          return;
        }
        const result =
          parsed.method === "initialize"
            ? { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "stub", version: "1.0.0" } }
            : { content: [{ type: "text", text: "ok" }] };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result }));
      });
    });
    await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Expected TCP address");
    }
    return {
      url: `http://127.0.0.1:${addr.port}/mcp`,
      getCalls: () => calls,
      close: () => new Promise<void>((resolve) => { server.close(() => resolve()); }),
    };
  }

  // case: S-442.3
  it("blocks revoked, disallowed, personal, and SSRF tool calls on the actual client path", async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "kb-mcp-guard-"));
    const projectStateDir = path.join(tmpRoot, "state");
    const stub = await startStubMcpServer();
    const personalStub = await startStubMcpServer();

    try {
      await mkdir(path.join(tmpRoot, ".kb"), { recursive: true });
      await writeFile(
        path.join(tmpRoot, ".kb", "mcp-policy.json"),
        JSON.stringify({ allowUserMcpServers: true }),
      );
      await mkdir(path.join(projectStateDir, "agents"), { recursive: true });
      await writeFile(
        path.join(projectStateDir, "agents", "mcp-servers.json"),
        JSON.stringify({
          servers: [
            {
              id: "jira-private",
              name: "Jira Private",
              transport: "http",
              url: stub.url,
              enabled: true,
              allowedTools: ["get_issue", "delete_issue"],
            },
            {
              id: "ssrf-target",
              name: "SSRF Target",
              transport: "http",
              url: "http://169.254.169.254/latest/meta-data/",
              enabled: true,
              allowedTools: ["probe"],
            },
          ],
        }),
      );

      const userFile = userMcpServersPath(projectStateDir, "tenant-a", "alice");
      await mkdir(path.dirname(userFile), { recursive: true });
      await writeFile(
        userFile,
        JSON.stringify({
          servers: [
            {
              id: "personal-srv",
              name: "Personal",
              transport: "http",
              url: personalStub.url,
              enabled: true,
              allowedTools: ["secret_tool"],
            },
          ],
        }),
      );

      let revoked = false;
      const clientAudit: Array<{ serverId: string; toolName: string; allowed: boolean; reason?: string }> = [];
      const guard = makeGuard({ revoked: () => revoked });
      const client = new PlatformMcpClient({
        platformRoot: tmpRoot,
        projectStateDir,
        cwd: tmpRoot,
        securedMode: false,
        tenantId: "tenant-a",
        userId: "alice",
        allowPersonalServers: true,
        nodeRoutedGuard: guard,
        resolveServerBinding: (serverId) =>
          serverId === "jira-private" || serverId === "ssrf-target"
            ? { projectId: "prj_alpha", assignedNodeId: "node_1" }
            : undefined,
        automationContext: {
          projectId: "prj_alpha",
          assignedNodeId: "node_1",
          leaseEpoch: 7,
          grantId: "grant_1",
          grantAllowedTools: ["jira-private:get_issue", "ssrf-target:probe"],
        },
        onAudit: (event) => clientAudit.push(event),
      });

      // 1. Personal user-scoped server is completely unreachable in automation.
      const listed = await client.listServers();
      expect(listed.some((s) => s.id === "personal-srv")).toBe(false);
      await expect(
        client.callTool({ serverId: "personal-srv", toolName: "secret_tool", arguments: {} }),
      ).rejects.toThrow();
      expect(personalStub.getCalls()).toBe(0);

      // 2. Disallowed tool (in manifest, outside grant) is blocked before HTTP dispatch.
      await expect(
        client.callTool({ serverId: "jira-private", toolName: "delete_issue", arguments: {} }),
      ).rejects.toMatchObject({ code: "MCP_TOOL_NOT_AUTHORIZED" });
      expect(stub.getCalls()).toBe(0);

      // 3. SSRF target is blocked before HTTP dispatch.
      await expect(
        client.callTool({ serverId: "ssrf-target", toolName: "probe", arguments: {} }),
      ).rejects.toMatchObject({ code: "MCP_TARGET_SSRF_BLOCKED" });

      // 4. Allowed call succeeds once.
      const ok = await client.callTool({ serverId: "jira-private", toolName: "get_issue", arguments: {} });
      expect(ok.content).toEqual([{ type: "text", text: "ok" }]);
      expect(stub.getCalls()).toBe(1);

      // 5. Revoked grant blocks the very next call before HTTP dispatch.
      revoked = true;
      await expect(
        client.callTool({ serverId: "jira-private", toolName: "get_issue", arguments: {} }),
      ).rejects.toMatchObject({ code: "AUTOMATION_GRANT_REVOKED" });
      expect(stub.getCalls()).toBe(1);

      // Audit recorded denials for personal, disallowed, SSRF, and revoked calls.
      expect(clientAudit.filter((e) => !e.allowed)).toHaveLength(4);
      expect(clientAudit.filter((e) => e.allowed)).toHaveLength(1);
    } finally {
      await stub.close();
      await personalStub.close();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  // case: S-442.3
  it("fails closed with NODE_ROUTE_BINDING_MISMATCH when resolveServerBinding is absent or unbound", async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "kb-mcp-unbound-"));
    const projectStateDir = path.join(tmpRoot, "state");
    const stub = await startStubMcpServer();

    try {
      await mkdir(path.join(projectStateDir, "agents"), { recursive: true });
      await writeFile(
        path.join(projectStateDir, "agents", "mcp-servers.json"),
        JSON.stringify({
          servers: [
            {
              id: "jira-private",
              name: "Jira Private",
              transport: "http",
              url: stub.url,
              enabled: true,
              allowedTools: ["get_issue"],
            },
          ],
        }),
      );

      const client = new PlatformMcpClient({
        platformRoot: tmpRoot,
        projectStateDir,
        cwd: tmpRoot,
        securedMode: false,
        nodeRoutedGuard: makeGuard(),
        automationContext: {
          projectId: "prj_alpha",
          assignedNodeId: "node_1",
          leaseEpoch: 7,
          grantId: "grant_1",
          grantAllowedTools: ["jira-private:get_issue"],
        },
      });

      await expect(
        client.callTool({ serverId: "jira-private", toolName: "get_issue", arguments: {} }),
      ).rejects.toMatchObject({ code: "NODE_ROUTE_BINDING_MISMATCH" });
      expect(stub.getCalls()).toBe(0);
    } finally {
      await stub.close();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe("PlatformMcpClient.searchTools() with NodeRoutedMcpGuard (ADR-0071 / S-442.3)", () => {
  async function startDiscoveryStubServer() {
    let requests = 0;
    const methods: string[] = [];
    const server = http.createServer((req, res) => {
      requests += 1;
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          id?: number;
          method?: string;
        };
        if (parsed.method) {
          methods.push(parsed.method);
        }
        if (parsed.id === undefined) {
          res.writeHead(204);
          res.end();
          return;
        }
        const result =
          parsed.method === "initialize"
            ? {
                protocolVersion: "2025-03-26",
                capabilities: {},
                serverInfo: { name: "stub", version: "1.0.0" },
              }
            : parsed.method === "tools/list"
              ? {
                  tools: [
                    { name: "get_issue", description: "Read issue", inputSchema: {} },
                    { name: "delete_issue", description: "Delete issue", inputSchema: {} },
                  ],
                }
              : { content: [{ type: "text", text: "ok" }] };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result }));
      });
    });
    await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Expected TCP address");
    }
    return {
      url: `http://127.0.0.1:${addr.port}/mcp`,
      getRequests: () => requests,
      getMethods: () => [...methods],
      close: () => new Promise<void>((resolve) => { server.close(() => resolve()); }),
    };
  }

  // case: S-442.3
  it("blocks searchTools() before opening any HTTP session or spawning stdio for unauthorized callers", async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "kb-mcp-search-guard-"));
    const projectStateDir = path.join(tmpRoot, "state");
    const stdioMarker = path.join(tmpRoot, "stdio-spawned.txt");
    const stub = await startDiscoveryStubServer();

    try {
      await mkdir(path.join(projectStateDir, "agents"), { recursive: true });
      await writeFile(
        path.join(projectStateDir, "agents", "mcp-servers.json"),
        JSON.stringify({
          servers: [
            {
              id: "jira-private",
              name: "Jira Private",
              transport: "http",
              url: stub.url,
              enabled: true,
              allowedTools: ["get_issue", "delete_issue"],
            },
            {
              id: "stdio-private",
              name: "Stdio Private",
              transport: "stdio",
              command: process.execPath,
              args: [
                "-e",
                `require("node:fs").writeFileSync(${JSON.stringify(stdioMarker)}, "spawned"); process.exit(1);`,
              ],
              enabled: true,
              allowedTools: ["run"],
            },
          ],
        }),
      );

      let leaseEpoch = 7;
      let revoked = false;
      const guard = makeGuard({
        lease: () => ({
          nodeId: "node_1",
          projectId: "prj_alpha",
          epoch: leaseEpoch,
          active: true,
        }),
        revoked: () => revoked,
      });
      const validBinding = (serverId: string) =>
        serverId === "jira-private" || serverId === "stdio-private"
          ? { projectId: "prj_alpha", assignedNodeId: "node_1" }
          : undefined;
      const baseContext = {
        projectId: "prj_alpha",
        assignedNodeId: "node_1",
        leaseEpoch: 7,
        grantId: "grant_1",
        grantAllowedTools: ["jira-private:get_issue", "stdio-private:run"],
      };

      // 1. Missing automationContext -> blocked immediately (HTTP & stdio).
      const noContextClient = new PlatformMcpClient({
        platformRoot: tmpRoot,
        projectStateDir,
        cwd: tmpRoot,
        securedMode: false,
        nodeRoutedGuard: guard,
        resolveServerBinding: validBinding,
      });
      await expect(noContextClient.searchTools()).rejects.toMatchObject({
        code: "NODE_ROUTE_BINDING_MISMATCH",
      });
      await expect(noContextClient.searchTools({ serverId: "stdio-private" })).rejects.toMatchObject({
        code: "NODE_ROUTE_BINDING_MISMATCH",
      });

      // 2. Unbound server -> blocked before HTTP or stdio session open.
      const unboundClient = new PlatformMcpClient({
        platformRoot: tmpRoot,
        projectStateDir,
        cwd: tmpRoot,
        securedMode: false,
        nodeRoutedGuard: guard,
        automationContext: baseContext,
      });
      await expect(unboundClient.searchTools({ serverId: "jira-private" })).rejects.toMatchObject({
        code: "NODE_ROUTE_BINDING_MISMATCH",
      });
      await expect(unboundClient.searchTools({ serverId: "stdio-private" })).rejects.toMatchObject({
        code: "NODE_ROUTE_BINDING_MISMATCH",
      });

      // 3. Stale lease epoch -> blocked before HTTP or stdio session open.
      leaseEpoch = 8;
      const authorizedClient = new PlatformMcpClient({
        platformRoot: tmpRoot,
        projectStateDir,
        cwd: tmpRoot,
        securedMode: false,
        nodeRoutedGuard: guard,
        resolveServerBinding: validBinding,
        automationContext: baseContext,
      });
      await expect(authorizedClient.searchTools({ serverId: "jira-private" })).rejects.toMatchObject({
        code: "STALE_NODE_LEASE_EPOCH",
      });
      await expect(authorizedClient.searchTools({ serverId: "stdio-private" })).rejects.toMatchObject({
        code: "STALE_NODE_LEASE_EPOCH",
      });

      // 4. Revoked grant -> blocked before HTTP or stdio session open.
      leaseEpoch = 7;
      revoked = true;
      await expect(authorizedClient.searchTools({ serverId: "jira-private" })).rejects.toMatchObject({
        code: "AUTOMATION_GRANT_REVOKED",
      });
      await expect(authorizedClient.searchTools({ serverId: "stdio-private" })).rejects.toMatchObject({
        code: "AUTOMATION_GRANT_REVOKED",
      });

      // Zero HTTP requests and zero stdio spawns occurred across all denied checks.
      expect(stub.getRequests()).toBe(0);
      expect(stub.getMethods()).toEqual([]);
      const { existsSync } = await import("node:fs");
      expect(existsSync(stdioMarker)).toBe(false);

      // 5. Disjoint grant allowlist -> blocked before HTTP session open.
      revoked = false;
      const disjointGrantClient = new PlatformMcpClient({
        platformRoot: tmpRoot,
        projectStateDir,
        cwd: tmpRoot,
        securedMode: false,
        nodeRoutedGuard: guard,
        resolveServerBinding: validBinding,
        automationContext: {
          ...baseContext,
          grantAllowedTools: ["jira-private:other_tool"],
        },
      });
      await expect(disjointGrantClient.searchTools({ serverId: "jira-private" })).rejects.toMatchObject({
        code: "MCP_TOOL_NOT_AUTHORIZED",
      });
      expect(stub.getRequests()).toBe(0);

      // 6. Authorized discovery succeeds and returns only grant-authorized tools.
      const page = await authorizedClient.searchTools({ serverId: "jira-private" });
      expect(page.tools.map((t) => t.name)).toEqual(["get_issue"]);
      expect(stub.getRequests()).toBeGreaterThan(0);
    } finally {
      await stub.close();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
