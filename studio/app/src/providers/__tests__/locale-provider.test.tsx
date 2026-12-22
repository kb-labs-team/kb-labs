/** @vitest-environment jsdom */
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import * as React from 'react';
import { SettingsProvider, useSettings } from '../settings-provider';
import { StudioAppLocaleProvider } from '../locale-provider';
import { useLocale } from '@kb-labs/studio-hooks';

function Harness() {
  const { locale, preference, setLocale, t } = useLocale();
  const { exportSettings, importSettings, settings } = useSettings();
  const [draft, setDraft] = React.useState('unsaved input');
  const [exported, setExported] = React.useState('');

  return (
    <div>
      <span data-testid="locale">{locale}</span>
      <span data-testid="preference">{preference}</span>
      <span data-testid="nav-label">{t('nav.settings')}</span>
      <input
        data-testid="draft"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
      />
      <button onClick={() => setLocale('ru')}>switch-ru</button>
      <button onClick={() => setLocale('en')}>switch-en</button>
      <button onClick={() => setExported(JSON.stringify(settings))}>snapshot</button>
      <button onClick={() => importSettings(exported)}>restore</button>
      <button onClick={exportSettings}>export</button>
    </div>
  );
}

describe('StudioAppLocaleProvider', () => {
  const originalHost = (window as unknown as { __KB_HOST__?: unknown }).__KB_HOST__;

  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    if (originalHost === undefined) {
      delete (window as unknown as { __KB_HOST__?: unknown }).__KB_HOST__;
    } else {
      (window as unknown as { __KB_HOST__?: unknown }).__KB_HOST__ = originalHost;
    }
  });

  // case: S-397.1
  // case: S-397.2
  it('switches language live without losing form state and preserves appearance.locale across import/reload', () => {
    const { unmount } = render(
      <SettingsProvider>
        <StudioAppLocaleProvider>
          <Harness />
        </StudioAppLocaleProvider>
      </SettingsProvider>,
    );

    const input = screen.getByTestId('draft') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'keep my work' } });
    fireEvent.click(screen.getByText('switch-ru'));

    expect(screen.getByTestId('locale').textContent).toBe('ru');
    expect(screen.getByTestId('nav-label').textContent).toBe('Настройки');
    expect(document.documentElement.lang).toBe('ru');
    expect((screen.getByTestId('draft') as HTMLInputElement).value).toBe('keep my work');

    // Export snapshot -> switch back to EN -> import snapshot -> RU restored
    fireEvent.click(screen.getByText('snapshot'));
    fireEvent.click(screen.getByText('switch-en'));
    expect(screen.getByTestId('locale').textContent).toBe('en');
    fireEvent.click(screen.getByText('restore'));
    expect(screen.getByTestId('locale').textContent).toBe('ru');

    // Simulate reload
    unmount();
    render(
      <SettingsProvider>
        <StudioAppLocaleProvider>
          <Harness />
        </StudioAppLocaleProvider>
      </SettingsProvider>,
    );
    expect(screen.getByTestId('locale').textContent).toBe('ru');
  });

  // case: S-397.3
  it('renders pre-auth login and gateway-unreachable strings in Russian before any project is selected', () => {
    localStorage.setItem('kb-studio-settings', JSON.stringify({
      appearance: { theme: 'auto', locale: 'ru' },
    }));

    function PreAuthHarness() {
      const { t } = useLocale();
      return (
        <div>
          <span data-testid="login-title">{t('auth.title')}</span>
          <span data-testid="login-submit">{t('auth.submit')}</span>
          <span data-testid="gateway-error">{t('auth.gatewayUnavailable')}</span>
          <span data-testid="loading-ws">{t('auth.loadingWorkspace')}</span>
        </div>
      );
    }

    render(
      <SettingsProvider>
        <StudioAppLocaleProvider>
          <PreAuthHarness />
        </StudioAppLocaleProvider>
      </SettingsProvider>,
    );

    expect(screen.getByTestId('login-title').textContent).toBe('Вход в KB Labs Studio');
    expect(screen.getByTestId('login-submit').textContent).toBe('Войти');
    expect(screen.getByTestId('gateway-error').textContent).toContain('хосту KB Labs');
    expect(screen.getByTestId('loading-ws').textContent).toContain('Подготовка');
    expect(document.documentElement.lang).toBe('ru');
  });

  // case: S-397.10
  it('forwards allowlisted locale changes to window.__KB_HOST__.setLocale and degrades safely without it', () => {
    const setLocaleSpy = vi.fn(() => Promise.reject(new Error('bridge error')));
    (window as unknown as { __KB_HOST__?: unknown }).__KB_HOST__ = {
      platform: 'macos',
      isNative: true,
      modKey: 'meta',
      locale: 'en-US',
      serverUrl: 'http://localhost:3040',
      openExternal: vi.fn(),
      copyText: vi.fn(),
      openServerSwitcher: vi.fn(),
      setLocale: setLocaleSpy,
    };

    const { unmount } = render(
      <SettingsProvider>
        <StudioAppLocaleProvider>
          <Harness />
        </StudioAppLocaleProvider>
      </SettingsProvider>,
    );

    expect(setLocaleSpy).toHaveBeenCalledWith('en');
    fireEvent.click(screen.getByText('switch-ru'));
    expect(setLocaleSpy).toHaveBeenCalledWith('ru');
    unmount();

    // Simulate legacy native bridge without setLocale
    (window as unknown as { __KB_HOST__?: unknown }).__KB_HOST__ = {
      platform: 'macos',
      isNative: true,
      modKey: 'meta',
      locale: 'ru-RU',
      serverUrl: 'http://localhost:3040',
      openExternal: vi.fn(),
      copyText: vi.fn(),
      openServerSwitcher: vi.fn(),
    };

    expect(() => render(
      <SettingsProvider>
        <StudioAppLocaleProvider>
          <Harness />
        </StudioAppLocaleProvider>
      </SettingsProvider>,
    )).not.toThrow();
  });
});
