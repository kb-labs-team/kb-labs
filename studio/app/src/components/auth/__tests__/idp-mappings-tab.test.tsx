/**
 * @vitest-environment jsdom
 */

import * as React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { authClient } from '../../../auth/shared-client.js';
import { IdpMappingsTab } from '../idp-mappings-tab.js';

describe('IdpMappingsTab', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('transitions cleanly from loading state to populated mappings resolving human role titles', async () => {
    vi.spyOn(authClient, 'fetch').mockImplementation((async (path: string) => {
      if (path.includes('/idp-mappings')) {
        return {
          mappings: [
            {
              mappingId: 'm-1',
              tenantId: 'acme',
              providerNamespaceId: 'ns-acme',
              externalGroupId: 'kb-engineers',
              scopeType: 'organization',
              projectId: '',
              roleId: 'org-member',
              requireFreshClaims: true,
              maxGroupClaimAgeMs: 900_000,
              enabled: true,
              revision: 1,
              updatedBy: 'u-owner',
              updatedAt: 1_700_000_000_000,
            },
          ],
        };
      }
      return { roles: [{ roleId: 'org-member', title: 'Organization Member', scope: 'organization' }] };
    }) as typeof authClient.fetch);

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <IdpMappingsTab
          providers={[
            {
              id: 'acme-oidc',
              type: 'oidc',
              displayName: 'Acme SSO',
              source: 'ui',
              enabled: true,
              providerNamespaceId: 'ns-acme',
              secretConfigured: true,
              config: {},
              operationalState: 'operational',
            },
          ]}
          canManage
        />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText('kb-engineers')).toBeTruthy();
      expect(screen.getByText('Organization Member')).toBeTruthy();
    });
  });
});
