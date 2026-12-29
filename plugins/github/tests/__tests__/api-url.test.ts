import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestContext } from '@kb-labs/sdk/testing';
import { GITHUB_API_DEFAULT_URL, githubApiOrigin, githubApiUrl } from '../../src/lib/api-url.js';

let savedApiUrl: string | undefined;
const cleanups: Array<() => void> = [];

beforeEach(() => {
  savedApiUrl = process.env.GITHUB_API_URL;
  const { cleanup } = createTestContext();
  cleanups.push(cleanup);
});

afterEach(() => {
  if (savedApiUrl === undefined) {
    delete process.env.GITHUB_API_URL;
  } else {
    process.env.GITHUB_API_URL = savedApiUrl;
  }
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
});

describe('githubApiOrigin / githubApiUrl', () => {
  it('defaults to https://api.github.com when GITHUB_API_URL is unset or blank', () => {
    delete process.env.GITHUB_API_URL;
    expect(githubApiOrigin()).toBe(GITHUB_API_DEFAULT_URL);
    expect(githubApiUrl('/repos/kb-labs/test')).toBe('https://api.github.com/repos/kb-labs/test');
    expect(githubApiUrl('repos/kb-labs/test')).toBe('https://api.github.com/repos/kb-labs/test');

    process.env.GITHUB_API_URL = '   ';
    expect(githubApiOrigin()).toBe(GITHUB_API_DEFAULT_URL);
  });

  it('uses trimmed GITHUB_API_URL without trailing slashes', () => {
    process.env.GITHUB_API_URL = '  http://127.0.0.1:45555///  ';
    expect(githubApiOrigin()).toBe('http://127.0.0.1:45555');
    expect(githubApiUrl('/graphql')).toBe('http://127.0.0.1:45555/graphql');
    expect(githubApiUrl('repos/kb-labs/test/issues')).toBe('http://127.0.0.1:45555/repos/kb-labs/test/issues');
  });
});
