import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestContext } from '@kb-labs/sdk';
import { createErrorEnvelope, ErrorEnvelopeError } from '@kb-labs/core-platform';

const mockRecoverOwnerSession = vi.fn();
const mockReadPasswordFromStdin = vi.fn();

vi.mock('@kb-labs/sdk/gateway', () => ({
  AuthSessionOwner: class {
    recoverOwnerSession = mockRecoverOwnerSession;
  },
}));

vi.mock('../commands/system/auth/password-input.js', () => ({
  readPasswordFromStdin: (...args: unknown[]) => mockReadPasswordFromStdin(...args),
}));

import { authRecover } from '../commands/system/auth/auth-recover.js';
import { authGroup } from '../commands/system/groups.js';

describe('kb auth recover', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRecoverOwnerSession.mockResolvedValue({
      credential: {
        gatewayUrl: 'https://gateway.example.test',
        accessToken: 'owner-repair-jwt',
        refreshToken: 'owner-repair-refresh',
        expiresAt: Date.now() + 900_000,
        userId: 'usr_owner_root',
        tenantId: 'default',
      },
      expiresIn: 900,
    });
  });

  // case: S-400.15, S-400.17
  it('is registered as a public auth system command and exchanges --code-stdin with zero secret leakage', async () => {
    expect(authRecover.authProtection).toBe('public');
    expect(authGroup.commands.some((cmd) => cmd.name === 'recover')).toBe(true);

    const secretCode = '256bit_break_glass_secret_code_do_not_print_xyz';
    mockReadPasswordFromStdin.mockResolvedValueOnce(`  ${secretCode}\n`);

    const output: string[] = [];
    const errors: string[] = [];
    const jsonPayloads: unknown[] = [];
    const base = createTestContext({ pluginId: '@kb-labs/system', host: 'cli' });
    const ctx = {
      ...base,
      ui: {
        ...base.ui,
        write: (msg: string) => { output.push(msg); },
        error: (msg: string) => { errors.push(msg); },
        json: (val: unknown) => { jsonPayloads.push(val); },
      },
    };

    const exitCode = await authRecover.run(ctx, [], {
      'gateway-url': 'https://gateway.example.test',
      'code-stdin': true,
      json: true,
    });

    expect(exitCode).toBe(0);
    expect(mockRecoverOwnerSession).toHaveBeenCalledWith('https://gateway.example.test', secretCode);

    const combined = JSON.stringify({ output, errors, jsonPayloads });
    expect(combined).not.toContain(secretCode);
    expect(combined).not.toContain('owner-repair-jwt');
    expect(jsonPayloads[0]).toMatchObject({
      ok: true,
      data: {
        gatewayUrl: 'https://gateway.example.test',
        recovered: true,
        expiresIn: 900,
        userId: 'usr_owner_root',
        tenantId: 'default',
      },
    });
  });

  // case: S-400.15
  it('refuses positional arguments without echoing secret argv and refuses missing --code-stdin', async () => {
    const accidentalSecretArg = 'accidental_cli_arg_recovery_secret_777';
    const errors: string[] = [];
    const output: string[] = [];
    const jsonPayloads: unknown[] = [];
    const base = createTestContext({ pluginId: '@kb-labs/system', host: 'cli' });
    const ctx = {
      ...base,
      ui: {
        ...base.ui,
        write: (msg: string) => { output.push(msg); },
        error: (msg: string) => { errors.push(msg); },
        json: (val: unknown) => { jsonPayloads.push(val); },
      },
    };

    const positionalExit = await authRecover.run(ctx, [accidentalSecretArg], {
      'gateway-url': 'https://gateway.example.test',
      'code-stdin': true,
    });
    expect(positionalExit).toBe(1);
    expect(mockRecoverOwnerSession).not.toHaveBeenCalled();
    expect(JSON.stringify({ errors, output, jsonPayloads })).not.toContain(accidentalSecretArg);

    const missingFlagExit = await authRecover.run(ctx, [], {
      'gateway-url': 'https://gateway.example.test',
    });
    expect(missingFlagExit).toBe(1);
    expect(mockRecoverOwnerSession).not.toHaveBeenCalled();

    mockRecoverOwnerSession.mockRejectedValueOnce(
      new ErrorEnvelopeError(createErrorEnvelope('KB_AUTH_RECOVERY_INVALID')),
    );
    mockReadPasswordFromStdin.mockResolvedValueOnce(accidentalSecretArg);
    const invalidCodeExit = await authRecover.run(ctx, [], {
      'gateway-url': 'https://gateway.example.test',
      'code-stdin': true,
      json: true,
    });
    expect(invalidCodeExit).not.toBe(0);
    expect(JSON.stringify({ errors, output, jsonPayloads })).not.toContain(accidentalSecretArg);
  });
});
