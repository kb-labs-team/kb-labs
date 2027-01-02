/**
 * @vitest-environment jsdom
 */

import * as React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { AuthContext } from '../../../auth/guards.js';
import type { AuthState } from '../../../auth/auth-provider.js';
import { EmailCollisionBanner } from '../email-collision-banner.js';

function makeCollisionAuth(): AuthState {
  return {
    status: 'authenticated',
    permissions: new Set(),
    login: vi.fn().mockResolvedValue(undefined),
    logout: vi.fn().mockResolvedValue(undefined),
    user: {
      userId: 'u-1',
      email: 'user@acme.test',
      tenantId: 'acme',
      accessMode: 'secured',
      accountWarnings: [{ code: 'email_collision', message: 'Collision detected' }],
    },
  };
}

describe('EmailCollisionBanner', () => {
  it('renders warning outside /account/identities and hides when dismissed or on /account/identities', () => {
    const auth = makeCollisionAuth();
    const { unmount } = render(
      <MemoryRouter initialEntries={['/']}>
        <AuthContext.Provider value={auth}>
          <EmailCollisionBanner />
        </AuthContext.Provider>
      </MemoryRouter>,
    );

    expect(screen.getByTestId('email-collision-banner')).toBeTruthy();
    fireEvent.click(screen.getByRole('button'));
    expect(screen.queryByTestId('email-collision-banner')).toBeNull();
    unmount();

    render(
      <MemoryRouter initialEntries={['/account/identities']}>
        <AuthContext.Provider value={auth}>
          <EmailCollisionBanner />
        </AuthContext.Provider>
      </MemoryRouter>,
    );
    expect(screen.queryByTestId('email-collision-banner')).toBeNull();
  });
});
