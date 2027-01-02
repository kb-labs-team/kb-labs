import { describe, expect, it } from 'vitest';
import { createInMemoryDocumentDatabase } from '@kb-labs/core-platform/inmemory';
import {
  AuthSettingsStore,
  createDefaultAuthTenantSettings,
} from '../auth-settings-store.js';
import { BUILTIN_ROLE_IDS } from '../roles-store.js';

describe('AuthSettingsStore', () => {
  it('returns invite-only defaults when unconfigured and normalizes domains, groups, and privilege guard', async () => {
    const ts = 1_700_000_100_000;
    const store = new AuthSettingsStore(createInMemoryDocumentDatabase(), () => ts);

    const defaults = await store.getEffective('acme');
    expect(defaults).toEqual(createDefaultAuthTenantSettings('acme'));
    expect(defaults.provisioning.mode).toBe('invite-only');

    const saved = await store.upsert({
      tenantId: 'acme',
      provisioning: {
        mode: 'jit',
        allowedDomains: [' @ACME.com ', 'acme.com', 'sub.acme.org'],
        requiredGroups: [' eng ', 'eng', 'platform'],
      },
      autoRedirectSso: true,
      updatedBy: 'u-owner',
    });
    expect(saved.provisioning.allowedDomains).toEqual(['acme.com', 'sub.acme.org']);
    expect(saved.provisioning.requiredGroups).toEqual(['eng', 'platform']);
    expect(saved.provisioning.defaultOrgRoleId).toBe(BUILTIN_ROLE_IDS.ORG_MEMBER);
    expect(saved.autoRedirectSso).toBe(true);

    await expect(
      store.upsert({
        tenantId: 'acme',
        provisioning: { mode: 'jit', allowedDomains: ['not a domain'] },
        updatedBy: 'u-owner',
      }),
    ).rejects.toMatchObject({ code: 'KB_RUNTIME_INPUT_INVALID' });

    await expect(
      store.upsert({
        tenantId: 'acme',
        provisioning: { mode: 'jit', defaultOrgRoleId: BUILTIN_ROLE_IDS.ORG_ADMIN },
        updatedBy: 'u-owner',
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_PRIVILEGE_ESCALATION' });
  });
});
