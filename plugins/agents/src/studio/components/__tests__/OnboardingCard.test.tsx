// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BackendDescriptorDto, BackendVerifyDto } from '../../hooks/useAgentHarness.js';
import { OnboardingCard } from '../OnboardingCard.js';

const codexBackend: BackendDescriptorDto = {
  id: 'codex',
  label: 'Codex CLI',
  kind: 'cli',
  implemented: true,
  localOnly: true,
  available: true,
  enabled: true,
};

afterEach(() => {
  cleanup();
});

describe('OnboardingCard', () => {
  it('renders compact row and wires Connect, Later, and overflow actions', async () => {
    const onVerify = vi.fn();
    const onUseNative = vi.fn();
    const onLater = vi.fn();
    const onDismissPermanently = vi.fn();

    render(
      <OnboardingCard
        backend={codexBackend}
        verifyState={null}
        isVerifying={false}
        settingsError={null}
        onVerify={onVerify}
        onUseNative={onUseNative}
        onLater={onLater}
        onDismissPermanently={onDismissPermanently}
      />,
    );

    expect(screen.getByRole('region', { name: 'Codex CLI detected' })).toBeInTheDocument();
    expect(screen.getByText('Run via local CLI subscription')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    expect(onVerify).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Later' }));
    expect(onLater).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'More options' }));
    fireEvent.click(await screen.findByText('Use Native (API)'));
    expect(onUseNative).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'More options' }));
    fireEvent.click(await screen.findByText("Don't ask again"));
    expect(onDismissPermanently).toHaveBeenCalledTimes(1);
  });

  it('disables action buttons while verifying', () => {
    render(
      <OnboardingCard
        backend={codexBackend}
        verifyState={null}
        isVerifying
        settingsError={null}
        onVerify={vi.fn()}
        onUseNative={vi.fn()}
        onLater={vi.fn()}
        onDismissPermanently={vi.fn()}
      />,
    );

    expect(screen.getByRole('button', { name: /Connect/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'More options' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Later' })).toBeDisabled();
  });

  it('expands needs_login instructions and ignores verifyState from other backends', () => {
    const otherVerify: BackendVerifyDto = {
      backendId: 'other-cli',
      status: 'needs_login',
      checkedAt: '2026-01-01T00:00:00.000Z',
      loginCommand: 'other login',
    };

    const { rerender } = render(
      <OnboardingCard
        backend={codexBackend}
        verifyState={otherVerify}
        isVerifying={false}
        settingsError={null}
        onVerify={vi.fn()}
        onUseNative={vi.fn()}
        onLater={vi.fn()}
        onDismissPermanently={vi.fn()}
      />,
    );

    expect(screen.getByRole('button', { name: 'Connect' })).toBeInTheDocument();
    expect(screen.queryByText('other login')).toBeNull();

    rerender(
      <OnboardingCard
        backend={codexBackend}
        verifyState={{
          backendId: 'codex',
          status: 'needs_login',
          checkedAt: '2026-01-01T00:00:00.000Z',
          loginCommand: 'codex auth login',
        }}
        isVerifying={false}
        settingsError={null}
        onVerify={vi.fn()}
        onUseNative={vi.fn()}
        onLater={vi.fn()}
        onDismissPermanently={vi.fn()}
      />,
    );

    expect(screen.getByRole('button', { name: 'Check again' })).toBeInTheDocument();
    expect(screen.getByText('codex auth login')).toBeInTheDocument();
  });

  it('shows failure hint/message fallback and settings conflict/save alerts', () => {
    const { rerender } = render(
      <OnboardingCard
        backend={codexBackend}
        verifyState={{
          backendId: 'codex',
          status: 'error',
          checkedAt: '2026-01-01T00:00:00.000Z',
          hint: 'Install CLI v2+',
          message: 'Binary too old',
        }}
        isVerifying={false}
        settingsError="KB_CONFIG_CONFLICT"
        onVerify={vi.fn()}
        onUseNative={vi.fn()}
        onLater={vi.fn()}
        onDismissPermanently={vi.fn()}
      />,
    );

    expect(screen.getByText('Install CLI v2+')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Settings changed elsewhere');

    rerender(
      <OnboardingCard
        backend={codexBackend}
        verifyState={{
          backendId: 'codex',
          status: 'unavailable',
          checkedAt: '2026-01-01T00:00:00.000Z',
        }}
        isVerifying={false}
        settingsError="HTTP_500"
        onVerify={vi.fn()}
        onUseNative={vi.fn()}
        onLater={vi.fn()}
        onDismissPermanently={vi.fn()}
      />,
    );

    expect(screen.getByText(/Verification did not succeed/)).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Could not save runner preference.');
  });
});
