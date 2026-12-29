import { describe, expect, it } from 'vitest';
import {
  isLiveContractMode,
  isLiveContractRequired,
  resolveLiveContractTarget,
} from './live-contract.js';

describe('live-contract helpers', () => {
  it('defaults to double mode when KB_LIVE_CONTRACT is unset or false', () => {
    expect(isLiveContractMode({})).toBe(false);
    expect(isLiveContractMode({ KB_LIVE_CONTRACT: '0' })).toBe(false);
    expect(resolveLiveContractTarget('openai', ['KB_LIVE_OPENAI_API_KEY'], {})).toEqual({
      mode: 'double',
    });
  });

  it('recognizes 1 and true (case-insensitive) for mode and required flags', () => {
    expect(isLiveContractMode({ KB_LIVE_CONTRACT: '1' })).toBe(true);
    expect(isLiveContractMode({ KB_LIVE_CONTRACT: 'TRUE' })).toBe(true);
    expect(isLiveContractRequired({ KB_LIVE_CONTRACT_REQUIRED: '1' })).toBe(true);
    expect(isLiveContractRequired({ KB_LIVE_CONTRACT_REQUIRED: ' true ' })).toBe(true);
    expect(isLiveContractRequired({ KB_LIVE_CONTRACT_REQUIRED: 'false' })).toBe(false);
  });

  it('returns live mode with trimmed values when all required keys are present', () => {
    const target = resolveLiveContractTarget(
      'github',
      ['KB_LIVE_GITHUB_TOKEN', 'KB_LIVE_GITHUB_OWNER', 'KB_LIVE_GITHUB_REPO'] as const,
      {
        KB_LIVE_CONTRACT: '1',
        KB_LIVE_GITHUB_TOKEN: '  ghp_example  ',
        KB_LIVE_GITHUB_OWNER: 'kb-labs',
        KB_LIVE_GITHUB_REPO: ' sandbox ',
      },
    );
    expect(target).toEqual({
      mode: 'live',
      env: {
        KB_LIVE_GITHUB_TOKEN: 'ghp_example',
        KB_LIVE_GITHUB_OWNER: 'kb-labs',
        KB_LIVE_GITHUB_REPO: 'sandbox',
      },
    });
  });

  it('returns skip with missing keys when optional live credentials are absent', () => {
    const target = resolveLiveContractTarget(
      's3',
      ['KB_LIVE_S3_BUCKET', 'KB_LIVE_S3_ACCESS_KEY_ID', 'KB_LIVE_S3_SECRET_ACCESS_KEY'] as const,
      {
        KB_LIVE_CONTRACT: '1',
        KB_LIVE_S3_BUCKET: 'my-bucket',
        KB_LIVE_S3_ACCESS_KEY_ID: '   ',
      },
    );
    expect(target).toEqual({
      mode: 'skip',
      missing: ['KB_LIVE_S3_ACCESS_KEY_ID', 'KB_LIVE_S3_SECRET_ACCESS_KEY'],
    });
  });

  it('throws fail-closed with provider and missing env names when required is set', () => {
    expect(() =>
      resolveLiveContractTarget(
        'openai',
        ['KB_LIVE_OPENAI_API_KEY'] as const,
        {
          KB_LIVE_CONTRACT: '1',
          KB_LIVE_CONTRACT_REQUIRED: '1',
        },
      ),
    ).toThrow(/openai.*KB_LIVE_OPENAI_API_KEY/);
  });
});
