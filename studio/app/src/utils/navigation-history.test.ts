import { describe, expect, it } from 'vitest';
import { readNavigationHistory, writeNavigationHistory } from './navigation-history';

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
  };
}

describe('section history', () => {
  // case: S-363.2, S-363.5
  it('persists each section per identity and project across remounts', () => {
    const storage = memoryStorage();
    writeNavigationHistory(storage, 'user-a/project-a', 'plugin-a', { key: 'second', url: '/p/a/second?tab=one' });
    expect(readNavigationHistory(storage, 'user-a/project-a', 'plugin-a')).toEqual({ key: 'second', url: '/p/a/second?tab=one' });
    expect(readNavigationHistory(storage, 'user-a/project-b', 'plugin-a')).toBeUndefined();
    expect(readNavigationHistory(storage, 'user-b/project-a', 'plugin-a')).toBeUndefined();
    expect(readNavigationHistory(storage, 'user-a/project-a', 'plugin-b')).toBeUndefined();
  });

  // case: S-363.2
  it('continues safely when browser storage is unavailable or malformed', () => {
    const storage = { getItem: () => { throw new Error('unavailable'); }, setItem: () => { throw new Error('unavailable'); } };
    expect(readNavigationHistory(storage, 'scope', 'plugin')).toBeUndefined();
    expect(() => writeNavigationHistory(storage, 'scope', 'plugin', { key: 'a', url: '/p/a' })).not.toThrow();
    expect(readNavigationHistory({ ...storage, getItem: () => '{bad' }, 'scope', 'plugin')).toBeUndefined();
  });
});
