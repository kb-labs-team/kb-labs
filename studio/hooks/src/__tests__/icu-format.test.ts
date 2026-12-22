import { describe, expect, it } from 'vitest';
import { formatIcuMessage } from '../icu-format.js';

describe('formatIcuMessage', () => {
  it('interpolates simple parameters and reports missing ones cleanly', () => {
    expect(formatIcuMessage('Hello, {name}!', { name: 'World' }, 'en')).toEqual({
      text: 'Hello, World!',
      ok: true,
      missingParams: [],
    });

    const missing = formatIcuMessage('Connect to {host}:{port}', { host: 'prod' }, 'en');
    expect(missing.ok).toBe(false);
    expect(missing.missingParams).toEqual(['port']);
  });

  // case: S-397.6
  it('handles Russian plural categories accurately', () => {
    const template = '{count, plural, =0 {Нет контейнеров} one {# контейнер} few {# контейнера} many {# контейнеров} other {# контейнера}}';
    expect(formatIcuMessage(template, { count: 0 }, 'ru').text).toBe('Нет контейнеров');
    expect(formatIcuMessage(template, { count: 1 }, 'ru').text).toBe('1 контейнер');
    expect(formatIcuMessage(template, { count: 2 }, 'ru').text).toBe('2 контейнера');
    expect(formatIcuMessage(template, { count: 5 }, 'ru').text).toBe('5 контейнеров');
    expect(formatIcuMessage(template, { count: 11 }, 'ru').text).toBe('11 контейнеров');
    expect(formatIcuMessage(template, { count: 21 }, 'ru').text).toBe('21 контейнер');
  });

  it('handles select blocks and rejects malformed syntax safely without throwing', () => {
    expect(formatIcuMessage('{role, select, admin {Админ} other {Участник}}', { role: 'admin' }, 'ru')).toEqual({
      text: 'Админ',
      ok: true,
      missingParams: [],
    });
    expect(formatIcuMessage('Broken {count, plural, one {unclosed', { count: 1 }, 'ru').ok).toBe(false);
  });
});
