/**
 * @vitest-environment jsdom
 */

import * as React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { OidcProviderDrawer } from '../oidc-provider-drawer.js';

describe('OidcProviderDrawer', () => {
  it('renders custom adapter inspector read-only view with namespace and package metadata', () => {
    render(
      <OidcProviderDrawer
        open
        provider={{
          id: 'corp-ldap',
          type: 'custom-adapter',
          kind: 'credentials',
          adapterPackageId: '@acme/corp-ldap-auth',
          issuerOrDirectoryId: 'ldaps://ldap.acme.internal',
          displayName: 'Acme LDAP',
          source: 'config',
          enabled: true,
          providerNamespaceId: 'ns-ldap-1',
          secretConfigured: false,
          config: { requireOtp: true },
          operationalState: 'operational',
        }}
        configRevision={4}
        canManage
        onClose={vi.fn()}
        onSaved={vi.fn().mockResolvedValue(undefined)}
        onDeleted={vi.fn().mockResolvedValue(undefined)}
        onStepUpRequired={vi.fn()}
        onConflict={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    expect(screen.getByText('Acme LDAP')).toBeTruthy();
    expect(screen.getByText('@acme/corp-ldap-auth')).toBeTruthy();
    expect(screen.getByText('ns-ldap-1')).toBeTruthy();
  });
});
