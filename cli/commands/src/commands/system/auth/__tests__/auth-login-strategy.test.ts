import { describe, expect, it } from 'vitest';
import type { ProviderPublicDescriptor } from '@kb-labs/core-contracts';
import { selectCliLoginStrategy } from '../auth-login.js';

function oidcDesc(overrides: Partial<ProviderPublicDescriptor> = {}): ProviderPublicDescriptor {
  return {
    id: 'corp-oidc',
    kind: 'redirect',
    label: 'Corporate SSO',
    flows: ['redirect'],
    supportsCliLoopback: true,
    supportsCliDevice: true,
    operationalState: 'operational',
    ...overrides,
  };
}

function passwordDesc(overrides: Partial<ProviderPublicDescriptor> = {}): ProviderPublicDescriptor {
  return {
    id: 'email-password',
    kind: 'password',
    label: 'Email & Password',
    flows: ['credentials'],
    operationalState: 'operational',
    ...overrides,
  };
}

function customCredDesc(overrides: Partial<ProviderPublicDescriptor> = {}): ProviderPublicDescriptor {
  return {
    id: 'corp-ldap',
    kind: 'credentials',
    label: 'Corporate LDAP',
    flows: ['credentials'],
    operationalState: 'operational',
    ...overrides,
  };
}

describe('selectCliLoginStrategy (Plan v7 §5.5, 9 rows)', () => {
  it('Row 1: returns non-interactive error when !isTTY', () => {
    const res = selectCliLoginStrategy([oidcDesc()], { isTTY: false, platform: 'darwin', env: {} });
    expect(res.kind).toBe('non-interactive-error');
    if (res.kind === 'non-interactive-error') {
      expect(res.message).toContain('--sso');
      expect(res.message).toContain('--token-stdin');
    }
  });

  it('Row 2: returns non-interactive error when --json is set even on TTY', () => {
    const res = selectCliLoginStrategy([passwordDesc()], {
      isTTY: true,
      json: true,
      platform: 'darwin',
      env: {},
    });
    expect(res.kind).toBe('non-interactive-error');
  });

  it('Row 3: returns unavailable with indeterminate warning when zero operational providers exist', () => {
    const res = selectCliLoginStrategy(
      [
        oidcDesc({ id: 'idp-a', label: 'IdP A', operationalState: 'indeterminate' }),
        passwordDesc({ operationalState: 'unavailable' }),
      ],
      { isTTY: true, platform: 'darwin', env: {} },
    );
    expect(res.kind).toBe('unavailable');
    if (res.kind === 'unavailable') {
      expect(res.indeterminateProviders).toEqual(['IdP A']);
      expect(res.message).toContain('IdP A');
      expect(res.message).toContain('--token-stdin');
    }
  });

  it('Row 4: excludes request-only providers and returns no-compatible-flow when none support CLI', () => {
    const res = selectCliLoginStrategy(
      [
        {
          id: 'trusted-proxy',
          kind: 'request',
          label: 'Trusted Proxy',
          flows: ['request'],
          operationalState: 'operational',
        },
      ],
      { isTTY: true, platform: 'darwin', env: {} },
    );
    expect(res.kind).toBe('no-compatible-flow');
  });

  it('Row 5: headless SSH terminal prefers device flow for single redirect provider', () => {
    const res = selectCliLoginStrategy([oidcDesc()], {
      isTTY: true,
      platform: 'darwin',
      env: { SSH_CONNECTION: '10.0.0.1 22 10.0.0.2 54321' },
    });
    expect(res.kind).toBe('execute');
    if (res.kind === 'execute') {
      expect(res.option.flow).toBe('device');
      expect(res.option.providerId).toBe('corp-oidc');
    }
  });

  it('Row 6: headless Linux without DISPLAY/WAYLAND_DISPLAY offers picker when device + password exist', () => {
    const res = selectCliLoginStrategy([passwordDesc(), oidcDesc()], {
      isTTY: true,
      platform: 'linux',
      env: {},
    });
    expect(res.kind).toBe('pick');
    if (res.kind === 'pick') {
      expect(res.options.map((o) => `${o.providerId}:${o.flow}`)).toEqual([
        'corp-oidc:device',
        'email-password:email-password',
      ]);
    }
  });

  it('Row 7: desktop TTY picks loopback SSO for redirect provider supporting loopback', () => {
    const res = selectCliLoginStrategy([oidcDesc({ supportsCliLoopback: true })], {
      isTTY: true,
      platform: 'darwin',
      env: {},
    });
    expect(res.kind).toBe('execute');
    if (res.kind === 'execute') {
      expect(res.option.flow).toBe('sso');
    }
  });

  it('Row 8: desktop TTY falls back to device flow when redirect provider disables loopback', () => {
    const res = selectCliLoginStrategy(
      [oidcDesc({ supportsCliLoopback: false, supportsCliDevice: true })],
      { isTTY: true, platform: 'darwin', env: {} },
    );
    expect(res.kind).toBe('execute');
    if (res.kind === 'execute') {
      expect(res.option.flow).toBe('device');
    }
  });

  it('Row 9: desktop TTY handles custom credentials and returns picker when multiple flows exist', () => {
    const singleCred = selectCliLoginStrategy([customCredDesc()], {
      isTTY: true,
      platform: 'darwin',
      env: {},
    });
    expect(singleCred.kind).toBe('execute');
    if (singleCred.kind === 'execute') {
      expect(singleCred.option.flow).toBe('credentials');
      expect(singleCred.option.providerId).toBe('corp-ldap');
    }

    const multi = selectCliLoginStrategy([passwordDesc(), customCredDesc(), oidcDesc()], {
      isTTY: true,
      platform: 'darwin',
      env: {},
    });
    expect(multi.kind).toBe('pick');
    if (multi.kind === 'pick') {
      expect(multi.options.map((o) => `${o.providerId}:${o.flow}`)).toEqual([
        'corp-oidc:sso',
        'email-password:email-password',
        'corp-ldap:credentials',
      ]);
    }
  });
});
