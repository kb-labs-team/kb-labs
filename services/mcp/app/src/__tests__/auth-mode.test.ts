import { describe, expect, it } from "vitest";
import { isMcpCorsPreflight, isMcpSecuredTopology, mcpCorsPreflightResponse, mcpUnauthenticatedResponse, rejectsUnauthenticatedRequest, resolveEffectiveMcpAuthMode } from "../mcp/auth-mode.js";

describe("MCP access mode", () => {
  it("allows tokenless requests in local mode", () => {
    expect(rejectsUnauthenticatedRequest("local", false)).toBe(false);
  });

  it("requires a verified gateway token in secured mode", () => {
    expect(rejectsUnauthenticatedRequest("secured", false)).toBe(true);
    expect(rejectsUnauthenticatedRequest("secured", true)).toBe(false);
  });

  it("forces secured mode when KB_TOPOLOGY=secured or KB_SECURED_MODE=true even if configured local", () => {
    expect(isMcpSecuredTopology({ KB_TOPOLOGY: "secured" })).toBe(true);
    expect(isMcpSecuredTopology({ KB_SECURED_MODE: "true" })).toBe(true);
    expect(isMcpSecuredTopology({ KB_TOPOLOGY: "local" })).toBe(false);
    expect(resolveEffectiveMcpAuthMode("local", { KB_TOPOLOGY: "secured" })).toBe("secured");
    expect(resolveEffectiveMcpAuthMode("local", { KB_SECURED_MODE: "true" })).toBe("secured");
    expect(resolveEffectiveMcpAuthMode("local", { KB_TOPOLOGY: "local" })).toBe("local");
    expect(resolveEffectiveMcpAuthMode(undefined, {})).toBe("secured");
  });

  it('returns HTTP 401 with the catalog envelope before MCP protocol handling', () => {
    expect(mcpUnauthenticatedResponse('https://gateway.example.test')).toMatchObject({
      statusCode: 401,
      body: {
        ok: false,
        error: {
          code: 'KB_AUTH_REQUIRED',
          message: 'Authentication is required.',
          hint: 'Run "kb auth login --gateway-url https://gateway.example.test --email <email>" and enter your password at the prompt, or provide it with --password-stdin.',
          correlationId: expect.any(String),
        },
      },
    });
  });

  it('recognizes CORS preflight without treating ordinary OPTIONS as preflight', () => {
    expect(isMcpCorsPreflight('OPTIONS', {
      origin: 'https://studio.example.test',
      'access-control-request-method': 'POST',
    })).toBe(true);
    expect(isMcpCorsPreflight('OPTIONS', {})).toBe(false);
    expect(isMcpCorsPreflight('GET', {
      origin: 'https://studio.example.test',
      'access-control-request-method': 'POST',
    })).toBe(false);
    expect(mcpCorsPreflightResponse()).toEqual({
      statusCode: 204,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type, Mcp-Session-Id',
      },
    });
  });
});
