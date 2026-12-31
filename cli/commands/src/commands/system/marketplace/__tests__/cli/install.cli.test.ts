import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockCLIInput, createCapturedUI, createMockContext } from '@kb-labs/shared-testing-e2e/cli';

// Mock HTTP client before importing the command
vi.mock('../../http.js', () => ({
  post: vi.fn(),
}));

// Mock scope resolution to avoid filesystem walks
vi.mock('../../scope.js', () => ({
  resolveCliScope: vi.fn(),
  scopeBody: vi.fn(),
  CliScopeError: class CliScopeError extends Error {
    readonly code: string;
    constructor(code: string, message: string) {
      super(message);
      this.code = code;
      this.name = 'CliScopeError';
    }
  },
}));

import { post } from '../../http.js';
import { resolveCliScope, scopeBody } from '../../scope.js';
import installCommand from '../../commands/install.js';

const mockedPost = vi.mocked(post);
const mockedResolveCliScope = vi.mocked(resolveCliScope);
const mockedScopeBody = vi.mocked(scopeBody);

const DEFAULT_SCOPE_CTX = { scope: 'project' as const, projectRoot: '/workspace', reason: 'auto-detect' as const };
const DEFAULT_SCOPE_BODY = { scope: 'project' as const, projectRoot: '/workspace' };

beforeEach(() => {
  vi.resetAllMocks();
  mockedResolveCliScope.mockResolvedValue(DEFAULT_SCOPE_CTX);
  mockedScopeBody.mockReturnValue(DEFAULT_SCOPE_BODY);
});

describe('marketplace:install', () => {
  it('CI-01: installs package successfully, prints success message', async () => {
    mockedPost.mockResolvedValue({
      installed: [{ id: 'my-plugin', version: '1.0.0', primaryKind: 'plugin' }],
      warnings: [],
      scope: 'project',
    });

    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await installCommand.execute(ctx, mockCLIInput({ argv: ['my-plugin'], flags: {} }));

    expect(result).not.toHaveProperty('ok');
    expect(captured.success.length).toBeGreaterThan(0);
    expect(captured.success[0]?.message).toContain('install');
  });

  it('CI-02: --json flag outputs JSON result', async () => {
    const installResult = {
      installed: [{ id: 'my-plugin', version: '1.0.0', primaryKind: 'plugin' }],
      warnings: [],
      scope: 'project',
    };
    mockedPost.mockResolvedValue(installResult);

    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await installCommand.execute(ctx, mockCLIInput({ argv: ['my-plugin'], flags: { json: true } }));

    expect(result).not.toHaveProperty('ok');
    expect(result).toBeDefined();
    expect(result).toMatchObject({ installed: expect.any(Array) });
  });

  it('CI-03: HTTP error — returns exitCode 1 with error captured', async () => {
    mockedPost.mockRejectedValue(new Error('Marketplace /packages/install failed (500): Internal error'));

    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await installCommand.execute(ctx, mockCLIInput({ argv: ['bad-pkg'], flags: {} }));

    expect(result).toHaveProperty('ok', false);
    expect(result).toMatchObject({ ok: false, error: { code: expect.stringMatching(/^KB_/), message: expect.any(String), hint: expect.any(String) } });
  });

  it.each([false, true])('renders KB_PLUGIN_NOT_FOUND through the shared presenter (json=%s)', async (json) => {
    const envelope = {
      code: 'KB_PLUGIN_NOT_FOUND',
      message: 'Plugin @kb-labs/not-published was not found in the registry.',
      hint: 'kb marketplace search',
    };
    mockedPost.mockRejectedValue(Object.assign(new Error(envelope.message), { envelope }));

    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await installCommand.execute(ctx, mockCLIInput({
      argv: ['@kb-labs/not-published'],
      flags: { json },
    }));

    expect(result).toHaveProperty('ok', false);
    if (json) {
      expect(result).toMatchObject({ ok: false, error: envelope });
    } else {
      expect(result).toMatchObject({ ok: false, error: envelope });
      expect(captured.errors).toHaveLength(0);
      expect(captured.json).toHaveLength(0);
    }
  });

  it('CI-04: missing argv — returns exitCode 1, validation error shown', async () => {
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await installCommand.execute(ctx, mockCLIInput({ argv: [], flags: {} }));

    expect(result).toHaveProperty('ok', false);
    expect(mockedPost).not.toHaveBeenCalled();
  });

  it('CI-05: scope resolution failure — returns exitCode 1', async () => {
    const { CliScopeError } = await import('../../scope.js');
    mockedResolveCliScope.mockRejectedValue(
      new CliScopeError('SCOPE_PROJECT_ROOT_NOT_FOUND', 'No .kb/kb.config.json found'),
    );

    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await installCommand.execute(ctx, mockCLIInput({ argv: ['pkg'], flags: {} }));

    expect(result).toHaveProperty('ok', false);
    expect(mockedPost).not.toHaveBeenCalled();
  });

  it('CI-06: installs with --dev flag — passes dev:true to HTTP', async () => {
    mockedPost.mockResolvedValue({
      installed: [{ id: 'dev-plugin', version: '0.1.0', primaryKind: 'plugin' }],
      warnings: [],
      scope: 'project',
    });

    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await installCommand.execute(ctx, mockCLIInput({ argv: ['dev-plugin'], flags: { dev: true } }));

    expect(result).not.toHaveProperty('ok');
    expect(mockedPost).toHaveBeenCalledWith(
      '/packages/install',
      expect.objectContaining({ dev: true, specs: ['dev-plugin'] }),
    );
  });

  it('CI-07: warnings present — success still returned, result includes warnings', async () => {
    mockedPost.mockResolvedValue({
      installed: [{ id: 'pkg', version: '1.0.0', primaryKind: 'plugin' }],
      warnings: ['Peer dependency mismatch'],
      scope: 'project',
    });

    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await installCommand.execute(ctx, mockCLIInput({ argv: ['pkg'], flags: {} }));

    expect(result).not.toHaveProperty('ok');
    expect((result as { warnings: string[] }).warnings).toContain('Peer dependency mismatch');
  });

  it('CI-08: --dry-run shows intent, HTTP post is NOT called', async () => {
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await installCommand.execute(ctx, mockCLIInput({ argv: ['my-plugin'], flags: { 'dry-run': true } }));

    expect(result).not.toHaveProperty('ok');
    expect(mockedPost).not.toHaveBeenCalled();
    expect(captured.infos[0]?.message).toContain('Dry-run');
    expect(captured.infos[0]?.message).toContain('my-plugin');
  });

  // case: S-433.6
  it('CI-09: --approve-permissions calls /packages/plan and forwards fingerprint and digest', async () => {
    mockedPost
      .mockResolvedValueOnce({
        ok: true,
        data: { permissionsFingerprint: 'fp-abc123', targetDigest: 'sha512-xyz' },
      })
      .mockResolvedValueOnce({
        installed: [{ id: '@acme/demo', version: '1.2.3', primaryKind: 'plugin', source: 'registry', signatureStatus: 'verified' }],
        warnings: [],
        scope: 'project',
      });

    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await installCommand.execute(
      ctx,
      mockCLIInput({ argv: ['@acme/demo@1.2.3'], flags: { 'approve-permissions': true } }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(mockedPost).toHaveBeenNthCalledWith(1, '/packages/plan', {
      canonicalId: '@acme/demo',
      scope: 'project',
      projectRoot: '/workspace',
      targetVersion: '1.2.3',
      source: 'registry',
    });
    expect(mockedPost).toHaveBeenNthCalledWith(
      2,
      '/packages/install',
      expect.objectContaining({
        specs: ['@acme/demo@1.2.3'],
        permissionApproval: {
          approved: true,
          canonicalId: '@acme/demo',
          scope: 'project',
          permissionsFingerprint: 'fp-abc123',
          targetDigest: 'sha512-xyz',
        },
      }),
    );
  });

  // case: S-433.6
  it('CI-10: --approve-permissions rejects multiple packages', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await installCommand.execute(
      ctx,
      mockCLIInput({ argv: ['@acme/a', '@acme/b'], flags: { 'approve-permissions': true } }),
    );

    expect(result).toHaveProperty('ok', false);
    expect(mockedPost).not.toHaveBeenCalled();
  });

  // case: S-478.4
  it('CI-11: routes --replace-link, --allow-downgrade, and --expected-pin-revision to /packages/registry/install', async () => {
    mockedPost.mockResolvedValue({
      installed: [{
        id: '@alice/demo',
        version: '1.1.0',
        primaryKind: 'plugin',
        source: 'registry',
        signatureStatus: 'unsigned',
      }],
      warnings: [],
      scope: 'project',
    });

    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const result = await installCommand.execute(
      ctx,
      mockCLIInput({
        argv: ['@alice/demo@1.1.0'],
        flags: {
          'replace-link': true,
          'allow-downgrade': true,
          'expected-pin-revision': 'abc123pin',
        },
      }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(mockedPost).toHaveBeenCalledWith('/packages/registry/install', {
      spec: '@alice/demo@1.1.0',
      replaceLink: true,
      allowDowngrade: true,
      expectedPinRevision: 'abc123pin',
      scope: 'project',
      projectRoot: '/workspace',
    });
  });

  // case: S-478.4
  it('CI-12: rejects invalid flag combinations for registry cutover flags without calling HTTP', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });

    const nonExact = await installCommand.execute(
      ctx,
      mockCLIInput({ argv: ['@alice/demo'], flags: { 'replace-link': true } }),
    );
    expect(nonExact).toHaveProperty('ok', false);

    const multi = await installCommand.execute(
      ctx,
      mockCLIInput({ argv: ['@alice/a@1.0.0', '@alice/b@1.0.0'], flags: { 'allow-downgrade': true } }),
    );
    expect(multi).toHaveProperty('ok', false);

    const withReplace = await installCommand.execute(
      ctx,
      mockCLIInput({ argv: ['@alice/demo@1.0.0'], flags: { 'replace-link': true, replace: true } }),
    );
    expect(withReplace).toHaveProperty('ok', false);

    const withToken = await installCommand.execute(
      ctx,
      mockCLIInput({ argv: ['@alice/demo@1.0.0'], flags: { 'replace-link': true, token: 'kbrt_sample_value' } }),
    );
    expect(withToken).toHaveProperty('ok', false);

    expect(mockedPost).not.toHaveBeenCalled();
  });

  // case: S-478.4
  it('CI-13: renders ADR-0049 diagnostics for KB_CONFLICT and redacts tokens in json and human modes', async () => {
    const rawToken = ['kbl', 'pat', 'samplevalue12345'].join('_');
    const envelope = {
      code: 'KB_CONFLICT',
      message: `Package changed while using token ${rawToken}.`,
      hint: 'Re-read pinRevision and retry with --replace-link.',
    };
    mockedPost.mockRejectedValue(Object.assign(new Error(envelope.message), { envelope }));

    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui });
    const jsonResult = await installCommand.execute(
      ctx,
      mockCLIInput({
        argv: ['@alice/demo@1.1.0'],
        flags: { 'replace-link': true, json: true },
      }),
    );

    expect(jsonResult).toMatchObject({
      ok: false,
      error: {
        code: 'KB_CONFLICT',
        hint: 'Re-read pinRevision and retry with --replace-link.',
      },
    });
    expect(JSON.stringify(jsonResult)).not.toContain(rawToken);
    expect(JSON.stringify(jsonResult)).toContain('[redacted-token]');

    const humanResult = await installCommand.execute(
      ctx,
      mockCLIInput({
        argv: ['@alice/demo@1.1.0'],
        flags: { 'replace-link': true, json: false },
      }),
    );
    expect(humanResult).toMatchObject({
      ok: false,
      error: {
        code: 'KB_CONFLICT',
        hint: 'Re-read pinRevision and retry with --replace-link.',
      },
    });
    expect(JSON.stringify(humanResult)).not.toContain(rawToken);
    expect(JSON.stringify(humanResult)).toContain('[redacted-token]');
  });

  // case: S-478.5
  it('CI-14: validates cutover flags before /packages/plan and shows trust guidance for unsigned registry installs', async () => {
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });

    const invalidBeforePlan = await installCommand.execute(
      ctx,
      mockCLIInput({
        argv: ['@alice/demo'],
        flags: { 'replace-link': true, 'approve-permissions': true },
      }),
    );
    expect(invalidBeforePlan).toHaveProperty('ok', false);
    expect(mockedPost).not.toHaveBeenCalled();

    mockedPost.mockResolvedValue({
      installed: [{
        id: '@alice/demo',
        version: '1.1.0',
        primaryKind: 'plugin',
        source: 'registry',
        signatureStatus: 'unsigned',
      }],
      warnings: [],
      scope: 'project',
    });
    const okResult = await installCommand.execute(
      ctx,
      mockCLIInput({ argv: ['@alice/demo@1.1.0'], flags: { 'replace-link': true } }),
    );
    expect(okResult).not.toHaveProperty('ok');
    expect(JSON.stringify(captured.success)).toContain('Trust required');
  });
});
