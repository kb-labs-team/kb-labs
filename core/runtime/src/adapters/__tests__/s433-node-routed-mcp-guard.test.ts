import { describe, expect, it } from "vitest";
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

describe("NodeRoutedMcpGuard (ADR-0069 / S-433.3)", () => {
  // case: S-433.3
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

  // case: S-433.3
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

  // case: S-433.3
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

  // case: S-433.3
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

  // case: S-433.3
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

  // case: S-433.3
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

  // case: S-433.3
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
