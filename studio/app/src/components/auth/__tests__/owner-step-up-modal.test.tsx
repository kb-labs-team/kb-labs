/**
 * @vitest-environment jsdom
 */

import * as React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { AuthContext } from '../../../auth/guards.js';
import type { AuthState } from '../../../auth/auth-provider.js';
import {
  OwnerStepUpModal,
  loadPendingAuthDraft,
} from '../owner-step-up-modal.js';

describe('OwnerStepUpModal', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
  });

  afterEach(() => {
    window.sessionStorage.clear();
  });

  it('saves non-secret draft fields and initiates SSO step-up redirect', () => {
    const onRedirect = vi.fn();
    const auth: AuthState = {
      status: 'authenticated',
      permissions: new Set(),
      login: vi.fn().mockResolvedValue(undefined),
      logout: vi.fn().mockResolvedValue(undefined),
      user: {
        userId: 'u-owner',
        email: 'owner@acme.test',
        tenantId: 'acme',
        accessMode: 'secured',
        isOwner: true,
        hasPassword: false,
      },
    };

    render(
      <AuthContext.Provider value={auth}>
        <OwnerStepUpModal
          open
          onClose={vi.fn()}
          onVerified={vi.fn()}
          passwordEnabled={false}
          ssoProviders={[{ id: 'acme-oidc', label: 'Acme Corporate SSO' }]}
          pendingDraft={{
            kind: 'oidc-create',
            draft: { displayName: 'New SSO', clientSecret: 'must-strip' },
          }}
          _onRedirect={onRedirect}
        />
      </AuthContext.Provider>,
    );

    fireEvent.click(screen.getByText(/Acme Corporate SSO/i));
    expect(onRedirect).toHaveBeenCalledWith(
      '/api/auth/oauth/acme-oidc/start?stepUp=1&returnTo=%2Fadmin%2Fauthentication',
    );
    const saved = loadPendingAuthDraft();
    expect(saved?.draft.displayName).toBe('New SSO');
    expect(saved?.draft.clientSecret).toBeUndefined();
  });
});
