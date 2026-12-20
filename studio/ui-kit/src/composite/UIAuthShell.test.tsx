/** @vitest-environment jsdom */
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { UIAuthShell } from './UIAuthShell';

describe('UIAuthShell', () => {
  it('renders brand, title, description, content, and footer', () => {
    render(
      <UIAuthShell
        title="Welcome back"
        description="Sign in to continue."
        footer={<span>Need access?</span>}
        testId="auth-shell"
      >
        <button type="button">Sign in</button>
      </UIAuthShell>,
    );
    expect(screen.getByTestId('auth-shell')).toBeTruthy();
    expect(screen.getByText('KB Labs Studio')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Welcome back' })).toBeTruthy();
    expect(screen.getByText('Sign in to continue.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeTruthy();
    expect(screen.getByText('Need access?')).toBeTruthy();
  });

  it('can hide brand for standalone status pages', () => {
    render(
      <UIAuthShell showBrand={false} title="Not found">
        <p>Missing route</p>
      </UIAuthShell>,
    );
    expect(screen.queryByText('KB Labs Studio')).toBeNull();
    expect(screen.getByRole('heading', { name: 'Not found' })).toBeTruthy();
  });
});
