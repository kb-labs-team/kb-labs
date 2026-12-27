import { describe, it, expect } from 'vitest';
import {
  isHardBlockedWritePath,
  isSensitiveWritePath,
  normalizeOffsetLimit,
  sanitizeToolEnv,
  validatePath,
} from '../../src/tools/utils.js';

const CONFIG = { defaultLimit: 100, maxLimit: 200 };

describe('normalizeOffsetLimit', () => {
  it('returns defaults when no input provided', () => {
    expect(normalizeOffsetLimit({}, CONFIG)).toEqual({ offset: 0, limit: 100 });
  });

  it('parses valid offset and limit', () => {
    expect(normalizeOffsetLimit({ offset: 5, limit: 50 }, CONFIG)).toEqual({ offset: 5, limit: 50 });
  });

  it('floors non-integer values', () => {
    expect(normalizeOffsetLimit({ offset: 2.9, limit: 50.7 }, CONFIG)).toEqual({ offset: 2, limit: 50 });
  });

  it('clamps limit to maxLimit', () => {
    expect(normalizeOffsetLimit({ offset: 0, limit: 999 }, CONFIG)).toEqual({ offset: 0, limit: 200 });
  });

  it('treats negative offset as 0', () => {
    expect(normalizeOffsetLimit({ offset: -5, limit: 10 }, CONFIG)).toEqual({ offset: 0, limit: 10 });
  });

  it('treats zero limit as default', () => {
    expect(normalizeOffsetLimit({ offset: 0, limit: 0 }, CONFIG)).toEqual({ offset: 0, limit: 100 });
  });

  it('treats negative limit as default', () => {
    expect(normalizeOffsetLimit({ offset: 0, limit: -1 }, CONFIG)).toEqual({ offset: 0, limit: 100 });
  });

  it('treats NaN offset as 0', () => {
    expect(normalizeOffsetLimit({ offset: 'abc', limit: 10 }, CONFIG)).toEqual({ offset: 0, limit: 10 });
  });

  it('treats NaN limit as default', () => {
    expect(normalizeOffsetLimit({ offset: 0, limit: 'bad' }, CONFIG)).toEqual({ offset: 0, limit: 100 });
  });

  it('treats undefined fields as defaults', () => {
    expect(normalizeOffsetLimit({ offset: undefined, limit: undefined }, CONFIG)).toEqual({ offset: 0, limit: 100 });
  });

  it('uses caller-provided defaultLimit and maxLimit', () => {
    const custom = { defaultLimit: 25, maxLimit: 50 };
    expect(normalizeOffsetLimit({ limit: 999 }, custom)).toEqual({ offset: 0, limit: 50 });
    expect(normalizeOffsetLimit({}, custom)).toEqual({ offset: 0, limit: 25 });
  });
});

describe('sanitizeToolEnv and validatePath hardening', () => {
  it('strips MCP secrets, SOPS age keys, auth/runtime tokens, and git/shell injection vars', () => {
    const env = sanitizeToolEnv({
      PATH: '/usr/bin',
      KB_MCP_GITHUB_TOKEN: 'secret-1',
      SOPS_AGE_KEY: 'AGE-SECRET-KEY-1',
      SOPS_AGE_KEY_FILE: '/root/.age',
      KB_AUTH_SECRET: 's1',
      KB_PROJECT_RUNTIME_TOKEN: 's2',
      KB_RUNTIME_TOKEN: 's3',
      KB_PLATFORM_SOCKET_PATH: '/tmp/sock',
      GIT_SSH_COMMAND: 'evil',
      GIT_ASKPASS: '/evil',
      GIT_EXEC_PATH: '/evil',
      SHELLOPTS: 'xtrace',
      BASHOPTS: 'extdebug',
      IFS: ':',
    });
    expect(env).toEqual({ PATH: '/usr/bin' });
  });

  it('blocks .kb/agents, .kb/kb.config.json, and .git/** (including .git/config) case-insensitively when blockInternalKbState is enabled', () => {
    const cwd = process.cwd();
    for (const target of [
      '.kb/agents/sessions/s1/session.json',
      '.KB/Agents/state.json',
      '.kb/kb.config.json',
      '.KB/KB.CONFIG.JSON',
      '.git/config',
      '.GIT/CONFIG',
      '.git/hooks/pre-commit',
      '.GIT/HOOKS/post-checkout',
      'sub/.git/config',
    ]) {
      expect(validatePath(cwd, target, { blockInternalKbState: true }).valid, target).toBe(false);
      expect(isHardBlockedWritePath(target), target).toBe(true);
    }
    expect(validatePath(cwd, 'src/index.ts', { blockInternalKbState: true }).valid).toBe(true);
    expect(isHardBlockedWritePath('src/index.ts')).toBe(false);
  });

  it('classifies sensitive write paths (.git/**, .kb/**, .github/workflows/**, .env*) while allowing normal edits and .env templates', () => {
    for (const sensitive of [
      '.git/config',
      '.GIT/hooks/pre-commit',
      '.kb/kb.config.json',
      '.kb/custom-state.json',
      '.github/workflows/ci.yml',
      '.GITHUB/WORKFLOWS/deploy.yml',
      '.env',
      '.env.local',
      '.env.example.local',
      'apps/api/.env.production',
      '.env*',
      '../outside.ts',
      '/etc/passwd',
    ]) {
      expect(isSensitiveWritePath(sensitive), sensitive).toBe(true);
    }
    for (const allowed of [
      'src/index.ts',
      'packages/app/README.md',
      '.env.example',
      '.env.sample',
      'apps/web/.env.example',
      '.github/PULL_REQUEST_TEMPLATE.md',
      '.gitignore',
      '.gitattributes',
      'src/dotenv.ts',
    ]) {
      expect(isSensitiveWritePath(allowed), allowed).toBe(false);
    }
  });
});
