import { describe, expect, it } from 'vitest';
import { presentError } from '../present-error';

describe('presentError', () => {
  // case: S-396.4
  it('translates catalogued KB_* errors in Russian when required details are present', () => {
    const result = presentError(
      {
        code: 'KB_HOST_UNREACHABLE',
        message: 'The KB Labs host is not running: cannot connect to http://localhost:4000.',
        hint: 'Run "kb-create start", or "kb-create doctor" if the host should already be running.',
        correlationId: 'corr-123',
        details: { address: 'http://localhost:4000' },
      },
      { locale: 'ru' },
    );

    expect(result.localized).toBe(true);
    expect(result.code).toBe('KB_HOST_UNREACHABLE');
    expect(result.correlationId).toBe('corr-123');
    expect(result.message).toContain('http://localhost:4000');
    expect(result.message).not.toContain('{address}');
    expect(result.message).toContain('Хост KB Labs недоступен');
    expect(result.hint).toContain('kb-create start');
  });

  // case: S-396.4
  it('falls back per-field to English when a placeholder param is missing', () => {
    const result = presentError(
      {
        code: 'KB_HOST_UNREACHABLE',
        message: 'English host unreachable message.',
        hint: 'English hint.',
        details: {},
      },
      { locale: 'ru' },
    );

    // message needs {address} -> falls back to English without leaking {address}
    expect(result.message).toBe('English host unreachable message.');
    // hint has no placeholders -> stays Russian
    expect(result.hint).toContain('Запустите хост');
    expect(result.message).not.toContain('{address}');
  });

  // case: S-396.4
  it('prevents plugin dictionaries from overriding KB_* codes while allowing plugin-owned codes', () => {
    const pluginDictionary = {
      schema: 'kb.plugin-i18n/1' as const,
      locale: 'ru',
      errors: {
        KB_AUTH_REQUIRED: { message: 'Hijacked', hint: 'Hijacked' },
        OPS_SSH_UNREACHABLE: { message: 'Нет доступа к {host}', hint: 'Проверьте ключ' },
      },
    };

    const platformErr = presentError(
      { code: 'KB_AUTH_REQUIRED', message: 'Auth required', hint: 'Sign in' },
      { locale: 'ru', pluginId: '@kb-labs/ops', pluginDictionary },
    );
    expect(platformErr.message).toBe('Требуется авторизация.');

    const pluginErr = presentError(
      { code: 'OPS_SSH_UNREACHABLE', message: 'SSH failed', hint: 'Check key', details: { host: 'prod' } },
      { locale: 'ru', pluginId: '@kb-labs/ops', pluginDictionary },
    );
    expect(pluginErr.message).toBe('Нет доступа к prod');
    expect(pluginErr.hint).toBe('Проверьте ключ');
  });
});
