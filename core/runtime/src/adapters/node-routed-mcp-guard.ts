/**
 * @module @kb-labs/core-runtime/adapters/node-routed-mcp-guard
 *
 * Private node-routed MCP governance guard for unattended/automated runs
 * (ADR-0071 / S-442.3).
 *
 * Security invariants enforced on EVERY `authorizeToolCall()`:
 *   1. Personal (`user`-scoped) MCP servers are hard-blocked for automation.
 *   2. Server binding must match the caller's `projectId` and `assignedNodeId`.
 *   3. Node lease must be live, active, bound to the same project, and match `leaseEpoch`.
 *   4. Server enabled flag, grant revocation, and manifest ∩ grant tool allowlists
 *      are re-checked live before every tool call (bare `*` is forbidden in grants).
 *   5. Optional `targetUrl` is validated against non-http(s) schemes, cloud metadata
 *      endpoints, link-local ranges, and configured Control-Plane hosts.
 */

import { CLOUD_METADATA_HOSTS, getBlockedMcpIpReason } from "@kb-labs/core-config";

export interface NodeLeaseState {
  readonly nodeId: string;
  readonly projectId: string;
  readonly epoch: number;
  readonly active: boolean;
}

export interface NodeLeaseVerifier {
  getCurrentLease(nodeId: string): Promise<NodeLeaseState | null>;
}

export interface NodeRoutedMcpServerBinding {
  readonly serverId: string;
  readonly projectId: string;
  readonly assignedNodeId: string;
  readonly scope: "platform" | "project" | "user";
  readonly enabled: boolean;
  readonly targetUrl?: string;
  readonly manifestAllowedTools: readonly string[];
}

export interface NodeRoutedMcpCallRequest {
  readonly server: NodeRoutedMcpServerBinding;
  readonly projectId: string;
  readonly assignedNodeId: string;
  readonly leaseEpoch: number;
  readonly grantId: string;
  readonly grantAllowedTools: readonly string[];
  readonly toolName: string;
  readonly isAutomation: boolean;
}

export type NodeRoutedMcpDenyCode =
  | "AUTOMATION_PERSONAL_MCP_FORBIDDEN"
  | "NODE_ROUTE_BINDING_MISMATCH"
  | "STALE_NODE_LEASE_EPOCH"
  | "MCP_SERVER_DISABLED"
  | "AUTOMATION_GRANT_REVOKED"
  | "MCP_TOOL_NOT_AUTHORIZED"
  | "MCP_TARGET_SSRF_BLOCKED";

export type NodeRoutedMcpDecision =
  | { allowed: true }
  | { allowed: false; code: NodeRoutedMcpDenyCode; reason: string };

export interface NodeRoutedMcpAuditEntry {
  readonly serverId: string;
  readonly toolName: string;
  readonly grantId: string;
  readonly allowed: boolean;
  readonly code?: NodeRoutedMcpDenyCode;
  readonly reason?: string;
}

export interface NodeRoutedMcpGuardOptions {
  readonly leaseVerifier: NodeLeaseVerifier;
  readonly isGrantRevoked: (grantId: string) => Promise<boolean> | boolean;
  readonly controlPlaneHosts?: readonly string[];
  readonly onAudit?: (entry: NodeRoutedMcpAuditEntry) => void;
}

const NODE_ROUTED_METADATA_HOSTS: ReadonlySet<string> = new Set([
  ...CLOUD_METADATA_HOSTS,
  "169.254.169.254",
  "169.254.170.2",
  "fd00:ec2::254",
  "metadata.google.internal",
]);

function normalizeHostname(raw: string): string {
  const unbracketed = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
  return unbracketed.toLowerCase().replace(/\.+$/, "");
}

function matchesManifestTool(
  serverId: string,
  allowedTools: readonly string[],
  toolName: string,
): boolean {
  if (!toolName) {
    return false;
  }
  const serverWildcard = `${serverId}:*`;
  return allowedTools.some(
    (entry) => entry === "*" || entry === serverWildcard || entry === toolName,
  );
}

function matchesGrantTool(
  serverId: string,
  allowedTools: readonly string[],
  toolName: string,
): boolean {
  if (!toolName) {
    return false;
  }
  const serverWildcard = `${serverId}:*`;
  // Bare '*' is intentionally rejected in automation grant allowlists.
  return allowedTools.some(
    (entry) => entry === serverWildcard || entry === toolName,
  );
}

function matchesControlPlaneHost(
  host: string,
  controlPlaneHosts: readonly string[],
): string | undefined {
  for (const blocked of controlPlaneHosts) {
    if (host === blocked || host.endsWith(`.${blocked}`)) {
      return blocked;
    }
  }
  return undefined;
}

function validateTargetUrl(
  rawUrl: string,
  controlPlaneHosts: readonly string[],
): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return "MCP target URL is invalid.";
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return `MCP target URL scheme "${parsed.protocol}" is not allowed.`;
  }

  const host = normalizeHostname(parsed.hostname);
  if (!host) {
    return "MCP target URL is missing a hostname.";
  }

  if (NODE_ROUTED_METADATA_HOSTS.has(host)) {
    return `Cloud metadata endpoint "${host}" is blocked for node-routed MCP targets.`;
  }

  // Reuses shared IPv4 link-local (169.254.0.0/16), IPv4-mapped, NAT64, and IPv6 link-local checks.
  const blockedIpReason = getBlockedMcpIpReason(host, false);
  if (blockedIpReason) {
    return blockedIpReason;
  }

  const matchedCp = matchesControlPlaneHost(host, controlPlaneHosts);
  if (matchedCp) {
    return `Control-Plane host "${matchedCp}" is blocked for node-routed MCP targets.`;
  }

  return undefined;
}

export class NodeRoutedMcpGuard {
  private readonly leaseVerifier: NodeLeaseVerifier;
  private readonly isGrantRevoked: (grantId: string) => Promise<boolean> | boolean;
  private readonly controlPlaneHosts: readonly string[];
  private readonly onAudit?: (entry: NodeRoutedMcpAuditEntry) => void;

  constructor(options: NodeRoutedMcpGuardOptions) {
    this.leaseVerifier = options.leaseVerifier;
    this.isGrantRevoked = options.isGrantRevoked;
    this.controlPlaneHosts = (options.controlPlaneHosts ?? [])
      .map((host) => normalizeHostname(host.trim()))
      .filter((host) => host.length > 0);
    this.onAudit = options.onAudit;
  }

  private deny(
    req: NodeRoutedMcpCallRequest,
    code: NodeRoutedMcpDenyCode,
    reason: string,
  ): NodeRoutedMcpDecision {
    this.onAudit?.({
      serverId: req.server.serverId,
      toolName: req.toolName,
      grantId: req.grantId,
      allowed: false,
      code,
      reason,
    });
    return { allowed: false, code, reason };
  }

  private allow(req: NodeRoutedMcpCallRequest): NodeRoutedMcpDecision {
    this.onAudit?.({
      serverId: req.server.serverId,
      toolName: req.toolName,
      grantId: req.grantId,
      allowed: true,
    });
    return { allowed: true };
  }

  async authorizeToolCall(req: NodeRoutedMcpCallRequest): Promise<NodeRoutedMcpDecision> {
    // 1. Personal server hard-block for automation runs.
    if (req.isAutomation && req.server.scope === "user") {
      return this.deny(
        req,
        "AUTOMATION_PERSONAL_MCP_FORBIDDEN",
        `Personal user-scoped MCP server "${req.server.serverId}" cannot be used by automated runs.`,
      );
    }

    // 2. Project & node binding.
    if (
      req.server.projectId !== req.projectId
      || req.server.assignedNodeId !== req.assignedNodeId
    ) {
      return this.deny(
        req,
        "NODE_ROUTE_BINDING_MISMATCH",
        `MCP server "${req.server.serverId}" is not bound to project "${req.projectId}" and node "${req.assignedNodeId}".`,
      );
    }

    // 3. Lease-epoch fencing.
    const lease = await this.leaseVerifier.getCurrentLease(req.assignedNodeId);
    if (
      !lease
      || !lease.active
      || lease.nodeId !== req.assignedNodeId
      || lease.projectId !== req.projectId
      || lease.epoch !== req.leaseEpoch
    ) {
      return this.deny(
        req,
        "STALE_NODE_LEASE_EPOCH",
        `Node "${req.assignedNodeId}" lease is missing, inactive, bound to another project, or has a stale epoch.`,
      );
    }

    // 4. Per-call live revocation & tool intersection.
    if (!req.server.enabled) {
      return this.deny(
        req,
        "MCP_SERVER_DISABLED",
        `MCP server "${req.server.serverId}" is disabled.`,
      );
    }

    if (await this.isGrantRevoked(req.grantId)) {
      return this.deny(
        req,
        "AUTOMATION_GRANT_REVOKED",
        `Automation grant "${req.grantId}" has been revoked.`,
      );
    }

    const inManifest = matchesManifestTool(
      req.server.serverId,
      req.server.manifestAllowedTools,
      req.toolName,
    );
    const inGrant = matchesGrantTool(
      req.server.serverId,
      req.grantAllowedTools,
      req.toolName,
    );
    if (!inManifest || !inGrant) {
      return this.deny(
        req,
        "MCP_TOOL_NOT_AUTHORIZED",
        `Tool "${req.toolName}" on server "${req.server.serverId}" is not authorized by both manifest and grant allowlists.`,
      );
    }

    // 5. SSRF & Control-Plane protection.
    if (req.server.targetUrl !== undefined) {
      const blockedReason = validateTargetUrl(req.server.targetUrl, this.controlPlaneHosts);
      if (blockedReason) {
        return this.deny(req, "MCP_TARGET_SSRF_BLOCKED", blockedReason);
      }
    }

    return this.allow(req);
  }
}
