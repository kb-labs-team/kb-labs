import { afterEach, describe, expect, it } from 'vitest';
import type { PluginContextV3 } from '@kb-labs/sdk';
import { assertSafeMcpTarget, assertSafeMcpTargetResolved, requireHumanOperator } from '../rest/handlers/operator-gate.js';
import {
  approveMcpProposalHandler,
  declineMcpProposalHandler,
  removeMcpServerHandler,
  saveInstructionHandler,
  saveMcpServerHandler,
  setSkillHandler,
  testMcpServerHandler,
} from '../rest/handlers/project-settings-handler.js';
import approveSessionPlanHandler from '../rest/handlers/approve-session-plan-handler.js';
import declineSessionPlanHandler from '../rest/handlers/decline-session-plan-handler.js';
import executeSessionPlanHandler from '../rest/handlers/execute-session-plan-handler.js';
import approveHandler from '../rest/handlers/approve-handler.js';
import rollbackHandler from '../rest/handlers/rollback-handler.js';
import { addToolApproval, removeToolApproval } from '../rest/handlers/tool-approvals-handler.js';
import { saveSettingsHandler } from '../rest/handlers/model-settings-handler.js';

const originalSecret = process.env.GATEWAY_INTERNAL_SECRET;
const originalAllowStdio = process.env.KB_AGENTS_ALLOW_STDIO_MCP;

afterEach(() => {
  if (originalSecret === undefined) { delete process.env.GATEWAY_INTERNAL_SECRET; }
  else { process.env.GATEWAY_INTERNAL_SECRET = originalSecret; }
  if (originalAllowStdio === undefined) { delete process.env.KB_AGENTS_ALLOW_STDIO_MCP; }
  else { process.env.KB_AGENTS_ALLOW_STDIO_MCP = originalAllowStdio; }
});

function makeCtx(hostContext?: Record<string, unknown>): PluginContextV3 {
  return {
    cwd: process.cwd(),
    ...(hostContext ? { hostContext } : {}),
  } as unknown as PluginContextV3;
}

describe('S-384.1 operator gates and MCP SSRF guard', () => {
  describe('requireHumanOperator', () => {
    it.each(['api-token', 'platform-app', 'host-runner'])('blocks delegated authContext source "%s"', (source) => {
      const ctx = makeCtx({ host: 'rest', authContext: { source } });
      const denial = requireHumanOperator(ctx);
      expect(denial).toBeDefined();
      expect(denial?.ok).toBe(false);
      expect(denial?.error.code).toBe('KB_AUTH_FORBIDDEN');
    });

    it.each(['api-token', 'platform-app', 'host-runner'])('blocks delegated x-kb-auth-source header "%s"', (source) => {
      process.env.GATEWAY_INTERNAL_SECRET = 'test-internal-secret';
      const ctx = makeCtx({
        host: 'rest',
        headers: {
          'x-internal-secret': 'test-internal-secret',
          'x-kb-auth-source': source,
        },
      });
      const denial = requireHumanOperator(ctx);
      expect(denial).toBeDefined();
      expect(denial?.ok).toBe(false);
      expect(denial?.error.code).toBe('KB_AUTH_FORBIDDEN');
    });

    it('blocks delegated forwardedIdentity source', () => {
      const ctx = makeCtx({ host: 'rest', forwardedIdentity: { auth: { source: 'platform-app' } } });
      const denial = requireHumanOperator(ctx);
      expect(denial?.ok).toBe(false);
      expect(denial?.error.code).toBe('KB_AUTH_FORBIDDEN');
    });

    it('rejects mismatched x-internal-secret in secured mode', () => {
      process.env.GATEWAY_INTERNAL_SECRET = 'expected-secret';
      const ctx = makeCtx({
        host: 'rest',
        headers: {
          'x-internal-secret': 'wrong-secret',
          'x-kb-auth-source': 'browser-session',
        },
      });
      const denial = requireHumanOperator(ctx);
      expect(denial?.ok).toBe(false);
      expect(denial?.error.code).toBe('KB_AUTH_FORBIDDEN');
    });

    it('allows browser-session with user auth type in secured mode', () => {
      process.env.GATEWAY_INTERNAL_SECRET = 'test-internal-secret';
      const ctx = makeCtx({
        host: 'rest',
        headers: {
          'x-internal-secret': 'test-internal-secret',
          'x-kb-auth-source': 'browser-session',
          'x-kb-auth-type': 'user',
        },
      });
      expect(requireHumanOperator(ctx)).toBeUndefined();
    });

    it('fails closed in secured mode without canApprove or valid browser-session user headers', () => {
      process.env.GATEWAY_INTERNAL_SECRET = 'test-internal-secret';
      expect(requireHumanOperator(makeCtx({ host: 'rest' }))?.ok).toBe(false);
      expect(requireHumanOperator(makeCtx({
        host: 'rest',
        headers: { 'x-internal-secret': 'test-internal-secret', 'x-kb-auth-source': 'browser-session' },
      }))?.ok).toBe(false);
      expect(requireHumanOperator(makeCtx({
        host: 'rest',
        headers: { 'x-internal-secret': 'test-internal-secret', 'x-kb-auth-source': 'browser-session', 'x-kb-auth-type': 'machine' },
      }))?.ok).toBe(false);
      expect(requireHumanOperator(makeCtx({ host: 'rest', canApprove: true }))).toBeUndefined();
    });

    it('allows local mode without GATEWAY_INTERNAL_SECRET or delegated source', () => {
      delete process.env.GATEWAY_INTERNAL_SECRET;
      expect(requireHumanOperator(makeCtx())).toBeUndefined();
      expect(requireHumanOperator(makeCtx({ host: 'rest' }))).toBeUndefined();
    });

    it('fails closed on array-valued or duplicate security headers in local and secured modes', () => {
      delete process.env.GATEWAY_INTERNAL_SECRET;
      expect(requireHumanOperator(makeCtx({
        host: 'rest',
        headers: { 'x-kb-auth-source': ['api-token', 'browser-session'] },
      }))?.ok).toBe(false);
      expect(requireHumanOperator(makeCtx({
        host: 'rest',
        headers: { 'x-kb-auth-type': ['machine', 'user'] },
      }))?.ok).toBe(false);
      process.env.GATEWAY_INTERNAL_SECRET = 'test-internal-secret';
      expect(requireHumanOperator(makeCtx({
        host: 'rest',
        headers: {
          'x-internal-secret': ['test-internal-secret', 'other'],
          'x-kb-auth-source': 'browser-session',
          'x-kb-auth-type': 'user',
        },
      }))?.ok).toBe(false);
    });
  });

  describe('handler enforcement for delegated tokens', () => {
    const delegatedCtx = () => makeCtx({ host: 'rest', authContext: { source: 'api-token' } });

    it('blocks delegated tokens across MCP settings and approval handlers', async () => {
      await expect(saveMcpServerHandler.execute(delegatedCtx(), { body: { config: { id: 'x', url: 'https://mcp.example.com/sse' } } }))
        .rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN', statusCode: 403 });
      await expect(removeMcpServerHandler.execute(delegatedCtx(), { params: { id: 'x' } }))
        .rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN', statusCode: 403 });
      await expect(testMcpServerHandler.execute(delegatedCtx(), { body: { config: { url: 'https://mcp.example.com/sse' } } }))
        .rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN', statusCode: 403 });
      await expect(approveMcpProposalHandler.execute(delegatedCtx(), { params: { id: 'prop-1' } }))
        .rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN', statusCode: 403 });
      await expect(declineMcpProposalHandler.execute(delegatedCtx(), { params: { id: 'prop-1' } }))
        .rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN', statusCode: 403 });
      await expect(approveSessionPlanHandler.execute(delegatedCtx(), { params: { sessionId: 's-1' }, body: { revision: 'r1' } }))
        .rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN', statusCode: 403 });
      await expect(executeSessionPlanHandler.execute(delegatedCtx(), { params: { sessionId: 's-1' }, body: { revision: 'r1' } }))
        .rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN', statusCode: 403 });
      await expect(approveHandler.execute(delegatedCtx(), { params: { sessionId: 's-1' }, body: {} }))
        .rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN', statusCode: 403 });
      await expect(declineSessionPlanHandler.execute(delegatedCtx(), { params: { sessionId: 's-1' }, body: { revision: 'r1' } }))
        .rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN', statusCode: 403 });
      await expect(rollbackHandler.execute(delegatedCtx(), { params: { sessionId: 's-1' }, body: {} }))
        .rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN', statusCode: 403 });
      await expect(saveInstructionHandler.execute(delegatedCtx(), { body: { path: 'AGENTS.md', content: 'x' } }))
        .rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN', statusCode: 403 });
      await expect(setSkillHandler.execute(delegatedCtx(), { params: { name: 'x' }, body: { enabled: false } }))
        .rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN', statusCode: 403 });
      await expect(addToolApproval.execute(delegatedCtx(), { body: { command: 'echo hi' } }))
        .rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN', statusCode: 403 });
      await expect(removeToolApproval.execute(delegatedCtx(), { params: { id: 'a-1' } }))
        .rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN', statusCode: 403 });
      await expect(saveSettingsHandler.execute(delegatedCtx(), { params: { sessionId: 's-1' }, body: { tier: 'medium' } }))
        .rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN', statusCode: 403 });
    });
  });

  describe('assertSafeMcpTarget', () => {
    it.each([
      'http://169.254.169.254/latest/meta-data/',
      'http://100.100.100.200/latest/meta-data/',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://metadata.internal/',
      'http://169.254.170.2/v2/credentials',
      'http://[::ffff:169.254.169.254]/latest/meta-data/',
      'http://[fd00:ec2::254]/latest/meta-data/',
    ])('always blocks cloud metadata target %s even in local mode', (url) => {
      delete process.env.GATEWAY_INTERNAL_SECRET;
      expect(() => assertSafeMcpTarget({ transport: 'http', url }, { securedMode: false }))
        .toThrow(expect.objectContaining({ code: 'KB_AUTH_FORBIDDEN', statusCode: 403 }));
    });

    it.each([
      'http://localhost:3000/mcp',
      'http://sub.localhost/mcp',
      'http://127.0.0.1:4025/mcp',
      'http://0.0.0.0:8080/mcp',
      'http://0.1.2.3:8080/mcp',
      'http://100.64.0.1/mcp',
      'http://10.0.0.1/mcp',
      'http://172.16.5.4/mcp',
      'http://192.168.1.10/mcp',
      'http://169.254.10.10/mcp',
      'http://[::1]:8080/mcp',
      'http://[::]/mcp',
      'http://[::ffff:127.0.0.1]/mcp',
      'http://[::127.0.0.1]/mcp',
      'http://[64:ff9b::169.254.169.254]/mcp',
      'http://[64:ff9b::8.8.8.8]/mcp',
      'http://[fc00::1]/mcp',
      'http://[fe80::1]/mcp',
    ])('blocks SSRF target %s in secured mode', (url) => {
      expect(() => assertSafeMcpTarget({ transport: 'http', url }, { securedMode: true }))
        .toThrow(expect.objectContaining({ code: 'KB_AUTH_FORBIDDEN', statusCode: 403 }));
    });

    it('blocks non-http(s) URL schemes', () => {
      expect(() => assertSafeMcpTarget({ transport: 'http', url: 'file:///etc/passwd' }))
        .toThrow(expect.objectContaining({ code: 'KB_AUTH_FORBIDDEN', statusCode: 403 }));
      expect(() => assertSafeMcpTarget({ transport: 'http', url: 'ftp://mcp.example.com/file' }))
        .toThrow(expect.objectContaining({ code: 'KB_AUTH_FORBIDDEN', statusCode: 403 }));
    });

    it('blocks stdio MCP execution in secured mode unless explicitly allowed', () => {
      delete process.env.KB_AGENTS_ALLOW_STDIO_MCP;
      expect(() => assertSafeMcpTarget({ transport: 'stdio', command: 'npx' }, { securedMode: true }))
        .toThrow(expect.objectContaining({ code: 'KB_AUTH_FORBIDDEN', statusCode: 403 }));
      expect(() => assertSafeMcpTarget({ command: 'node' }, { securedMode: true }))
        .toThrow(expect.objectContaining({ code: 'KB_AUTH_FORBIDDEN', statusCode: 403 }));
      expect(() => assertSafeMcpTarget({ transport: 'stdio', command: 'npx' }, { securedMode: true, allowStdio: true }))
        .not.toThrow();
    });

    it('allows stdio in local mode and public https MCP endpoint in secured mode', () => {
      delete process.env.GATEWAY_INTERNAL_SECRET;
      expect(() => assertSafeMcpTarget({ transport: 'stdio', command: 'npx' }, { securedMode: false })).not.toThrow();
      expect(() => assertSafeMcpTarget({ transport: 'sse', url: 'https://mcp.example.com/sse' }, { securedMode: true })).not.toThrow();
    });

    it('assertSafeMcpTargetResolved fails closed on unresolvable hostnames', async () => {
      await expect(assertSafeMcpTargetResolved(
        { transport: 'http', url: 'https://nonexistent.invalid.localtest/mcp' },
        { securedMode: true },
      )).rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN', statusCode: 403 });
    });
  });
});
