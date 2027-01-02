import { describe, expect, it } from "vitest";
import {
  buildRunnerLeaseRevokeBody,
  formatSafeBrokerError,
  parseRunnerLeaseReceipt,
  parseRunnerLeaseRevokeResponse,
} from "../runtime.js";

describe("project-runtime runner lease helpers (S-508.6)", () => {
  it("formats bounded sanitized broker errors allowing only KB_* codes without leaking secrets", () => {
    const secret = ["kbl", "pat", "supersecretleak123456"].join("_");
    const msg = formatSafeBrokerError("acquisition", 502, {
      error: { code: "KB_AUTH_FORBIDDEN" },
    });
    expect(msg).toBe("Runner lease acquisition failed (HTTP 502, KB_AUTH_FORBIDDEN).");

    const nonKbCode = formatSafeBrokerError("acquisition", 502, {
      error: { code: "INTERNAL_ERROR" },
    });
    expect(nonKbCode).toBe("Runner lease acquisition failed (HTTP 502).");

    const unsafeCodeMsg = formatSafeBrokerError("revocation", 500, {
      error: { code: `bad ${secret}` },
    });
    expect(unsafeCodeMsg).toBe("Runner lease revocation failed (HTTP 500).");
    expect(unsafeCodeMsg).not.toContain(secret);

    expect(formatSafeBrokerError("acquisition", 403, null)).toBe(
      "Runner lease acquisition failed (HTTP 403).",
    );
  });

  it("strictly validates runner lease receipts and rejects bare prefixes, malformed, or expired payloads", () => {
    const now = 1_700_000_000_000;
    const validToken = ["kbl", "pat", "validtokenvalue123"].join("_");
    const valid = parseRunnerLeaseReceipt(
      {
        leaseId: "lease-1",
        token: validToken,
        expiresAt: now + 60_000,
        envVarName: "KB_MCP_TOKEN",
        isolatedEnvVarName: "KB_MCP_TOKEN_ABCDEF12",
      },
      now,
    );
    expect(valid).toEqual({
      leaseId: "lease-1",
      token: validToken,
      expiresAt: now + 60_000,
      envVarName: "KB_MCP_TOKEN",
      isolatedEnvVarName: "KB_MCP_TOKEN_ABCDEF12",
    });

    const invalidCases: unknown[] = [
      null,
      {},
      { leaseId: "", token: validToken, expiresAt: now + 60_000, envVarName: "KB_MCP_TOKEN" },
      { leaseId: 123, token: validToken, expiresAt: now + 60_000, envVarName: "KB_MCP_TOKEN" },
      { leaseId: "lease-1", token: "not-a-pat", expiresAt: now + 60_000, envVarName: "KB_MCP_TOKEN" },
      { leaseId: "lease-1", token: "kbl_pat_", expiresAt: now + 60_000, envVarName: "KB_MCP_TOKEN" },
      { leaseId: "lease-1", token: "kbl_pat_123", expiresAt: now + 60_000, envVarName: "KB_MCP_TOKEN" },
      { leaseId: "lease-1", token: validToken, expiresAt: Number.NaN, envVarName: "KB_MCP_TOKEN" },
      { leaseId: "lease-1", token: validToken, expiresAt: now - 1, envVarName: "KB_MCP_TOKEN" },
      { leaseId: "lease-1", token: validToken, expiresAt: now + 60_000, envVarName: "NODE_OPTIONS" },
      {
        leaseId: "lease-1",
        token: validToken,
        expiresAt: now + 60_000,
        envVarName: "KB_MCP_TOKEN",
        isolatedEnvVarName: "LD_PRELOAD",
      },
      {
        leaseId: "lease-1",
        token: validToken,
        expiresAt: now + 60_000,
        envVarName: "KB_MCP_TOKEN",
        isolatedEnvVarName: 42,
      },
    ];
    for (const payload of invalidCases) {
      expect(() => parseRunnerLeaseReceipt(payload, now)).toThrow(
        "Runner lease broker returned a malformed receipt.",
      );
    }
  });

  it("validates revocation confirmation payload before resolving cleanup", () => {
    expect(() => parseRunnerLeaseRevokeResponse({ revoked: true, status: "revoked" })).not.toThrow();
    expect(() =>
      parseRunnerLeaseRevokeResponse({ ok: true, data: { revoked: true, status: "already_revoked" } }),
    ).not.toThrow();
    for (const bad of [null, {}, { ok: true }, { revoked: false }, { data: { revoked: false } }, "ok"]) {
      expect(() => parseRunnerLeaseRevokeResponse(bad)).toThrow(
        "Runner lease broker returned a malformed revocation confirmation.",
      );
    }
  });

  it("preserves explicit empty runId in revoke body instead of silently omitting it", () => {
    expect(buildRunnerLeaseRevokeBody("prj_1")).toEqual({ projectId: "prj_1" });
    expect(buildRunnerLeaseRevokeBody("prj_1", { runId: undefined })).toEqual({ projectId: "prj_1" });
    expect(buildRunnerLeaseRevokeBody("prj_1", { runId: "" })).toEqual({ projectId: "prj_1", runId: "" });
    expect(buildRunnerLeaseRevokeBody("prj_1", { runId: "run-9" })).toEqual({ projectId: "prj_1", runId: "run-9" });
  });
});
