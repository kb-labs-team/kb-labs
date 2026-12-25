import { describe, it, expect } from 'vitest';
import { authTokens } from '../../commands/system/auth/auth-tokens';

describe('S-103.9 kb auth tokens flag validation', () => {
  function makeCtx() {
    const jsonCalls: unknown[] = [];
    const ctx = {
      cwd: process.cwd(),
      requestId: 'req-test',
      hostContext: { host: 'cli', binaryName: 'kb' },
      ui: { write: () => {}, error: () => {}, json: (value: unknown) => { jsonCalls.push(value); } },
    } as unknown as Parameters<typeof authTokens.run>[0];
    return { ctx, jsonCalls };
  }

  // case: S-103.9
  it('rejects conflicting --profile and --permissions flags', async () => {
    const { ctx, jsonCalls } = makeCtx();
    await authTokens.run(ctx, [], {
      'gateway-url': 'https://hub.example.com',
      name: 'conflict-token',
      role: 'viewer',
      permissions: 'projects:read',
      json: true,
    });
    expect(JSON.stringify(jsonCalls)).toMatch(/either --role\/--profile or --permissions/i);
  });

  // case: S-103.9
  it('rejects invalid --purpose values', async () => {
    const { ctx, jsonCalls } = makeCtx();
    await authTokens.run(ctx, [], {
      'gateway-url': 'https://hub.example.com',
      name: 'bad-purpose',
      purpose: 'admin-root',
      json: true,
    });
    expect(JSON.stringify(jsonCalls)).toMatch(/purpose must be one of/i);
  });

  // case: S-103.9
  it('rejects out-of-range --expires-in-days values', async () => {
    const { ctx, jsonCalls } = makeCtx();
    await authTokens.run(ctx, [], {
      'gateway-url': 'https://hub.example.com',
      name: 'bad-expiry',
      'expires-in-days': '400',
      json: true,
    });
    expect(JSON.stringify(jsonCalls)).toMatch(/1 to 365 days/i);
  });
});
