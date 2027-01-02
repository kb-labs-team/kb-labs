/**
 * @vitest-environment jsdom
 */

import * as React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { authClient } from '../../../auth/shared-client.js';
import { ProvisioningTab } from '../provisioning-tab.js';

describe('ProvisioningTab', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('hydrates tenant provisioning policy and disables save actions when read-only', async () => {
    vi.spyOn(authClient, 'fetch').mockImplementation((async (path: string) => {
      if (path.includes('/provisioning')) {
        return {
          configRevision: 3,
          settings: {
            tenantId: 'acme',
            provisioning: {
              mode: 'jit',
              allowedDomains: ['acme.com'],
              requiredGroups: ['eng'],
              defaultOrgRoleId: 'org-member',
            },
            autoRedirectSso: false,
            updatedBy: 'u-owner',
            recordedUpdatedAt: 1_700_000_000_000,
          },
        };
      }
      return { roles: [{ roleId: 'org-member', title: 'Organization Member', scope: 'organization' }] };
    }) as typeof authClient.fetch);

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <ProvisioningTab
          providers={[]}
          canManage={false}
          onStepUpRequired={vi.fn()}
        />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByDisplayValue('acme.com')).toBeTruthy();
    });
    expect(screen.queryByRole('button', { name: /save/i })).toBeNull();
  });
});
