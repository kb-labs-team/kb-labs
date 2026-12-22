import { describe, expect, it } from 'vitest';
import {
  SUPPORTED_STUDIO_LOCALES,
  isValidBcp47LocaleTag,
  normalizeStudioLocale,
  sanitizePluginI18nDictionary,
  mergePluginI18nDictionaries,
} from '../i18n.js';

describe('plugin-contracts i18n helpers', () => {
  it('exposes en and ru as initial supported locales', () => {
    expect(SUPPORTED_STUDIO_LOCALES).toEqual(['en', 'ru']);
  });

  // case: S-397.8
  it('validates BCP 47 locale tags and rejects traversal tokens', () => {
    expect(isValidBcp47LocaleTag('en')).toBe(true);
    expect(isValidBcp47LocaleTag('ru')).toBe(true);
    expect(isValidBcp47LocaleTag('ru-RU')).toBe(true);
    expect(isValidBcp47LocaleTag('pt-BR')).toBe(true);

    expect(isValidBcp47LocaleTag('')).toBe(false);
    expect(isValidBcp47LocaleTag('../package.json')).toBe(false);
    expect(isValidBcp47LocaleTag('ru/../../etc/passwd')).toBe(false);
    expect(isValidBcp47LocaleTag('ru.json')).toBe(false);
    expect(isValidBcp47LocaleTag('123')).toBe(false);
  });

  it('normalizes browser locale hints to supported Studio locales', () => {
    expect(normalizeStudioLocale('ru')).toBe('ru');
    expect(normalizeStudioLocale('ru-RU')).toBe('ru');
    expect(normalizeStudioLocale('ru_RU')).toBe('ru');
    expect(normalizeStudioLocale('en-US')).toBe('en');
    expect(normalizeStudioLocale('de-DE')).toBe('en');
    expect(normalizeStudioLocale(undefined)).toBe('en');
    expect(normalizeStudioLocale(null)).toBe('en');
  });

  // case: S-397.4
  // case: S-397.6
  it('sanitizes kb.plugin-i18n/1 dictionaries and strips KB_* error overrides and non-allowlisted manifest fields', () => {
    const cleaned = sanitizePluginI18nDictionary({
      schema: 'kb.plugin-i18n/1',
      locale: 'ru',
      manifest: {
        display: {
          name: 'Мониторинг',
          description: 'Описание',
          homepage: 'https://evil.example',
        },
        permissions: { shell: { allow: ['*'] } },
        pages: {
          'ops.overview': { title: 'Обзор', entry: './evil.js', route: '/evil' },
        },
        menus: {
          'ops.main': { label: 'Мониторинг', shortLabel: 'Ops', badge: 'Новое', target: '/evil' },
        },
      },
      ui: {
        'status.ok': 'Работает',
        'bad.number': 123,
      },
      errors: {
        KB_AUTH_REQUIRED: { message: 'Hijacked', hint: 'Hijacked' },
        KB_RUNTIME_UNEXPECTED: { message: 'Hijacked' },
        OPS_SSH_FAILED: { message: 'Не удалось подключиться', hint: 'Проверьте ключ' },
        OPS_BAD_ENTRY: 'not-an-object',
      },
    });

    expect(cleaned).toEqual({
      schema: 'kb.plugin-i18n/1',
      locale: 'ru',
      manifest: {
        display: { name: 'Мониторинг', description: 'Описание' },
        pages: { 'ops.overview': { title: 'Обзор' } },
        menus: { 'ops.main': { label: 'Мониторинг', shortLabel: 'Ops', badge: 'Новое' } },
      },
      ui: {
        'status.ok': 'Работает',
      },
      errors: {
        OPS_SSH_FAILED: { message: 'Не удалось подключиться', hint: 'Проверьте ключ' },
      },
    });
  });

  // case: S-397.6
  it('rejects malformed or wrong-schema dictionaries', () => {
    expect(sanitizePluginI18nDictionary(null)).toBeNull();
    expect(sanitizePluginI18nDictionary({ schema: 'wrong/1', locale: 'ru' })).toBeNull();
    expect(sanitizePluginI18nDictionary({ schema: 'kb.plugin-i18n/1', locale: '../evil' })).toBeNull();
  });

  // case: S-397.13
  it('merges project overlay dictionaries over bundled dictionaries while stripping KB_* and preserving un-overridden keys', () => {
    const merged = mergePluginI18nDictionaries(
      {
        schema: 'kb.plugin-i18n/1',
        locale: 'ru',
        manifest: {
          display: { name: 'Базовое имя', description: 'Базовое описание' },
          pages: { 'p.home': { title: 'Главная' }, 'p.other': { title: 'Другая' } },
          menus: { 'm.main': { label: 'Плагин', shortLabel: 'Пл.' } },
        },
        ui: { 'a': 'база-a', 'b': 'база-b' },
        errors: { OPS_ERR: { message: 'База', hint: 'Подсказка база' } },
      },
      {
        schema: 'kb.plugin-i18n/1',
        locale: 'ru',
        manifest: {
          display: { name: 'Переопределено' },
          pages: { 'p.home': { title: 'Своя главная' } },
          menus: { 'm.main': { label: 'Мой плагин' } },
        },
        ui: { 'b': 'оверлей-b', 'c': 'оверлей-c' },
        errors: {
          KB_AUTH_REQUIRED: { message: 'Hijack' },
          OPS_ERR: { message: 'Оверлей' },
        },
      },
    );

    expect(merged).toEqual({
      schema: 'kb.plugin-i18n/1',
      locale: 'ru',
      manifest: {
        display: { name: 'Переопределено', description: 'Базовое описание' },
        pages: { 'p.home': { title: 'Своя главная' }, 'p.other': { title: 'Другая' } },
        menus: { 'm.main': { label: 'Мой плагин', shortLabel: 'Пл.' } },
      },
      ui: { 'a': 'база-a', 'b': 'оверлей-b', 'c': 'оверлей-c' },
      errors: { OPS_ERR: { message: 'Оверлей', hint: 'Подсказка база' } },
    });

    expect(mergePluginI18nDictionaries(null, {
      schema: 'kb.plugin-i18n/1',
      locale: 'ru',
      ui: { only: 'overlay' },
    })).toEqual({
      schema: 'kb.plugin-i18n/1',
      locale: 'ru',
      ui: { only: 'overlay' },
    });
    expect(mergePluginI18nDictionaries(null, null)).toBeNull();
  });
});
