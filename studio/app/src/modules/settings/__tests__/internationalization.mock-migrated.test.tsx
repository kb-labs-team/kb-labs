/** @vitest-environment jsdom */
/**
 * Migrated from e2e/studio/fixture-cases/internationalization.spec.ts.
 * Covers @S-397.1, @S-397.2, @S-397.3, and @S-397.4 against real Studio
 * components/providers without browser route mocking.
 * Note: Mobile/tablet CSS horizontal overflow (@S-397.7) and live plugin
 * remote JS bundle loading (@S-397.5, @S-397.6) require a real browser/host
 * and live in responsive-i18n-and-plugins.journey.yaml.
 */
import * as React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { useLocale } from '@kb-labs/studio-hooks';
import { AuthContext, type AuthState } from '@/auth/auth-provider';
import { KBConfigProvider } from '@/components/ui/kb-config-provider';
import { presentError } from '@/i18n/present-error';
import { AppearanceSettings } from '@/modules/settings/components/appearance-settings';
import { LoginPage } from '@/pages/login-page';
import { StudioAppLocaleProvider } from '@/providers/locale-provider';
import { SettingsProvider } from '@/providers/settings-provider';

function makeAnonymousAuth(): AuthState {
  return {
    status: 'anonymous',
    permissions: new Set(),
    login: vi.fn<AuthState['login']>().mockResolvedValue(undefined),
    logout: vi.fn<AuthState['logout']>().mockResolvedValue(undefined),
  };
}

function renderAppearance() {
  return render(
    <SettingsProvider>
      <StudioAppLocaleProvider>
        <KBConfigProvider>
          <AppearanceSettings />
        </KBConfigProvider>
      </StudioAppLocaleProvider>
    </SettingsProvider>,
  );
}

beforeEach(() => {
  window.localStorage.clear();
  document.documentElement.lang = 'en';
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

describe('internationalization (migrated from fixture-cases/internationalization.spec.ts)', () => {
  // case: S-397.1
  it('renders Language endonyms below Theme, switches to Russian, persists across remount, and resets to system', () => {
    const view = renderAppearance();

    const themeGroup = screen.getByRole('radiogroup', { name: 'Theme' });
    const langGroup = screen.getByRole('radiogroup', { name: 'Language' });
    expect(Boolean(themeGroup.compareDocumentPosition(langGroup) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    expect(within(langGroup).getByRole('radio', { name: 'English' })).toBeTruthy();
    expect(within(langGroup).getByRole('radio', { name: 'Русский' })).toBeTruthy();

    fireEvent.click(within(langGroup).getByRole('radio', { name: 'Русский' }));
    expect(document.documentElement.lang).toBe('ru');

    const stored = JSON.parse(window.localStorage.getItem('kb-studio-settings') ?? '{}') as {
      appearance?: { locale?: string };
    };
    expect(stored.appearance?.locale).toBe('ru');

    // Simulate reload
    view.unmount();
    const reloaded = renderAppearance();
    expect(document.documentElement.lang).toBe('ru');
    const ruLangGroup = screen.getByRole('radiogroup', { name: 'Язык' });
    expect((within(ruLangGroup).getByRole('radio', { name: 'Русский' }) as HTMLInputElement).checked).toBe(true);

    // Reset preference back to system and verify reload
    window.localStorage.setItem(
      'kb-studio-settings',
      JSON.stringify({ appearance: { theme: 'auto', locale: 'system' } }),
    );
    reloaded.unmount();
    renderAppearance();
    const resetStored = JSON.parse(window.localStorage.getItem('kb-studio-settings') ?? '{}') as {
      appearance?: { locale?: string };
    };
    expect(resetStored.appearance?.locale).toBe('system');
  });

  // case: S-397.2
  it('switches language live without losing unsaved input state', () => {
    function DraftHarness() {
      const { t } = useLocale();
      const [draft, setDraft] = React.useState('');
      return (
        <div>
          <span data-testid="settings-heading">{t('nav.settings')}</span>
          <input
            aria-label="Draft"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
          />
          <AppearanceSettings />
        </div>
      );
    }

    render(
      <SettingsProvider>
        <StudioAppLocaleProvider>
          <KBConfigProvider>
            <DraftHarness />
          </KBConfigProvider>
        </StudioAppLocaleProvider>
      </SettingsProvider>,
    );

    const draftInput = screen.getByRole('textbox', { name: 'Draft' }) as HTMLInputElement;
    fireEvent.change(draftInput, { target: { value: 'unsaved draft' } });

    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Language' })).getByRole('radio', { name: 'Русский' }));
    expect(document.documentElement.lang).toBe('ru');
    expect(screen.getByTestId('settings-heading').textContent).toBe('Настройки');
    expect(draftInput.value).toBe('unsaved draft');

    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Язык' })).getByRole('radio', { name: 'English' }));
    expect(document.documentElement.lang).toBe('en');
    expect(screen.getByTestId('settings-heading').textContent).toBe('Settings');
    expect(draftInput.value).toBe('unsaved draft');
  });

  // case: S-397.3
  it('renders pre-auth LoginPage in Russian when saved locale is ru', async () => {
    window.localStorage.setItem(
      'kb-studio-settings',
      JSON.stringify({ appearance: { theme: 'auto', locale: 'ru' } }),
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ ok: true, data: { providers: [] } }),
        }),
      ),
    );

    render(
      <MemoryRouter initialEntries={['/login']}>
        <SettingsProvider>
          <StudioAppLocaleProvider>
            <AuthContext.Provider value={makeAnonymousAuth()}>
              <Routes>
                <Route path="/login" element={<LoginPage />} />
              </Routes>
            </AuthContext.Provider>
          </StudioAppLocaleProvider>
        </SettingsProvider>
      </MemoryRouter>,
    );

    expect(document.documentElement.lang).toBe('ru');
    expect(await screen.findByRole('heading', { name: 'Вход в KB Labs Studio' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Войти' })).toBeTruthy();
  });

  // case: S-397.4
  it('formats catalog errors in Russian without leaking raw placeholder tokens', () => {
    const result = presentError(
      {
        code: 'KB_HOST_UNREACHABLE',
        message: 'Host unreachable',
        hint: 'Run kb-create start',
        correlationId: 'corr-e2e-1',
        details: { address: 'http://localhost:4040' },
      },
      { locale: 'ru' },
    );

    expect(result.localized).toBe(true);
    expect(result.message).toContain('http://localhost:4040');
    expect(result.message).not.toContain('{address}');
    expect(result.message).not.toContain('{gatewayUrl}');
    expect(result.message).not.toContain('{correlationId}');
  });
});
