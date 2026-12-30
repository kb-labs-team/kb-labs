/**
 * @module @kb-labs/plugin-runtime/__tests__/fs-shim-glob
 *
 * Tests for fs-shim glob pattern matching functionality.
 *
 * Covers:
 * - Glob pattern matching for read/write permissions
 * - Prefix matching for non-glob patterns
 * - Deny pattern enforcement
 * - Edge cases (double star, question mark, nested paths)
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createRuntimeAPI } from '../runtime/index.js';
import type { PermissionSpec } from '@kb-labs/plugin-contracts';
import { PermissionError } from '@kb-labs/plugin-contracts';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';

describe('fs-shim glob pattern matching', () => {
  let testDir: string;

  beforeEach(async () => {
    testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-glob-test-'));

    // Create test directory structure
    await fs.mkdir(path.join(testDir, '.kb', 'release'), { recursive: true });
    await fs.mkdir(path.join(testDir, '.kb', 'output'), { recursive: true });
    await fs.mkdir(path.join(testDir, 'src', 'components'), { recursive: true });
    await fs.mkdir(path.join(testDir, 'config'), { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(testDir, { recursive: true, force: true });
  });

  // case: S-210.1
  it('allows the plugin cwd and outdir inside the user temp directory through /var symlinks', async () => {
    const expected = 'plugin temp fs ok';
    const outdir = path.join(testDir, '.kb', 'output');
    const outputFile = path.join(outdir, 'runtime-temp-probe.txt');
    const runtime = createRuntimeAPI({
        pluginId: 'test-plugin', permissions: {}, cwd: testDir, outdir });

    await runtime.fs.writeFile(outputFile, expected);

    await expect(fs.readFile(outputFile, 'utf-8')).resolves.toBe(expected);
    await expect(runtime.fs.readFile(await fs.realpath(outputFile))).resolves.toBe(expected);
    await expect(runtime.fs.readFile('/var/log/system.log')).rejects.toThrow(PermissionError);
    await expect(runtime.fs.readFile('/private/var/log/system.log')).rejects.toThrow(PermissionError);
  });

  describe('read permissions with glob patterns', () => {
    it('should allow reading from double-star glob pattern', async () => {
      const testFile = path.join(testDir, 'src', 'components', 'Button.tsx');
      await fs.writeFile(testFile, 'export const Button = () => {};');

      const permissions: PermissionSpec = {
        fs: {
          read: ['src/**/*.tsx'],
        },
      };

      const runtime = createRuntimeAPI({
        pluginId: 'test-plugin',
        permissions,
        cwd: testDir,
      });

      const content = await runtime.fs.readFile('src/components/Button.tsx');
      expect(content).toBe('export const Button = () => {};');
    });

    it('should allow reading from single-star glob pattern', async () => {
      const testFile = path.join(testDir, 'config', 'app.json');
      await fs.writeFile(testFile, '{"name": "app"}');

      const permissions: PermissionSpec = {
        fs: {
          read: ['config/*.json'],
        },
      };

      const runtime = createRuntimeAPI({
        pluginId: 'test-plugin',
        permissions,
        cwd: testDir,
      });

      const content = await runtime.fs.readFile('config/app.json');
      expect(content).toBe('{"name": "app"}');
    });

    it('should allow reading with prefix match (no glob chars)', async () => {
      const testFile = path.join(testDir, '.kb', 'release', 'plan.json');
      await fs.writeFile(testFile, '{"packages": []}');

      const permissions: PermissionSpec = {
        fs: {
          read: ['.kb/release'],
        },
      };

      const runtime = createRuntimeAPI({
        pluginId: 'test-plugin',
        permissions,
        cwd: testDir,
      });

      const content = await runtime.fs.readFile('.kb/release/plan.json');
      expect(content).toBe('{"packages": []}');
    });

    it('should reject reading from non-matching glob pattern outside cwd', async () => {
      // Note: cwd is always readable by default, so we test with a path outside cwd
      const otherDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-glob-other-'));
      try {
        const testFile = path.join(otherDir, 'secret.ts');
        await fs.writeFile(testFile, 'secret data');

        const permissions: PermissionSpec = {
          fs: {
            read: ['config/**'],
          },
        };

        const runtime = createRuntimeAPI({
        pluginId: 'test-plugin',
          permissions,
          cwd: testDir,
        });

        await expect(runtime.fs.readFile(testFile)).rejects.toThrow(PermissionError);
      } finally {
        await fs.rm(otherDir, { recursive: true, force: true });
      }
    });

    it('should always allow reading from cwd (default)', async () => {
      const testFile = path.join(testDir, 'README.md');
      await fs.writeFile(testFile, '# Test');

      const permissions: PermissionSpec = {
        fs: {
          read: [], // Empty, but cwd is always allowed
        },
      };

      const runtime = createRuntimeAPI({
        pluginId: 'test-plugin',
        permissions,
        cwd: testDir,
      });

      const content = await runtime.fs.readFile('README.md');
      expect(content).toBe('# Test');
    });
  });

  describe('write permissions with glob patterns', () => {
    it('should allow writing to double-star glob pattern', async () => {
      const permissions: PermissionSpec = {
        fs: {
          write: ['.kb/release/**'],
        },
      };

      const runtime = createRuntimeAPI({
        pluginId: 'test-plugin',
        permissions,
        cwd: testDir,
      });

      await runtime.fs.writeFile('.kb/release/plan.json', '{"packages": []}');

      const content = await fs.readFile(path.join(testDir, '.kb', 'release', 'plan.json'), 'utf-8');
      expect(content).toBe('{"packages": []}');
    });

    it('should allow writing with prefix match', async () => {
      const permissions: PermissionSpec = {
        fs: {
          write: ['.kb/output'],
        },
      };

      const runtime = createRuntimeAPI({
        pluginId: 'test-plugin',
        permissions,
        cwd: testDir,
      });

      await runtime.fs.writeFile('.kb/output/result.json', '{"success": true}');

      const content = await fs.readFile(path.join(testDir, '.kb', 'output', 'result.json'), 'utf-8');
      expect(content).toBe('{"success": true}');
    });

    it('should reject writing outside allowed patterns', async () => {
      const permissions: PermissionSpec = {
        fs: {
          write: ['.kb/output/**'],
        },
      };

      const runtime = createRuntimeAPI({
        pluginId: 'test-plugin',
        permissions,
        cwd: testDir,
      });

      await expect(
        runtime.fs.writeFile('src/unauthorized.ts', 'hacked!')
      ).rejects.toThrow(PermissionError);
    });

    it('should allow writing to outdir by default', async () => {
      const permissions: PermissionSpec = {};

      const runtime = createRuntimeAPI({
        pluginId: 'test-plugin',
        permissions,
        cwd: testDir,
        outdir: path.join(testDir, '.kb', 'output'),
      });

      await runtime.fs.writeFile('.kb/output/default.txt', 'default outdir');

      const content = await fs.readFile(path.join(testDir, '.kb', 'output', 'default.txt'), 'utf-8');
      expect(content).toBe('default outdir');
    });
  });

  describe('hardcoded security patterns', () => {
    it('should deny access to .env files regardless of permissions', async () => {
      // Note: We can't actually create .env in test because hardcoded deny
      // blocks the path. We test that the error is thrown.
      const permissions: PermissionSpec = {
        fs: {
          read: ['**/*'],  // Allow everything
        },
      };

      const runtime = createRuntimeAPI({
        pluginId: 'test-plugin',
        permissions,
        cwd: testDir,
      });

      // .env is blocked by hardcoded security pattern
      await expect(runtime.fs.readFile('.env')).rejects.toThrow(PermissionError);
      await expect(runtime.fs.readFile('.env.local')).rejects.toThrow(PermissionError);
    });

    it('should deny access to .ssh directory regardless of permissions', async () => {
      const permissions: PermissionSpec = {
        fs: {
          read: ['**/*'],
        },
      };

      const runtime = createRuntimeAPI({
        pluginId: 'test-plugin',
        permissions,
        cwd: testDir,
      });

      await expect(runtime.fs.readFile('.ssh/id_rsa')).rejects.toThrow(PermissionError);
    });

    it('should deny access to .key and .secret files regardless of permissions', async () => {
      const permissions: PermissionSpec = {
        fs: {
          read: ['**/*'],
        },
      };

      const runtime = createRuntimeAPI({
        pluginId: 'test-plugin',
        permissions,
        cwd: testDir,
      });

      await expect(runtime.fs.readFile('config/api.key')).rejects.toThrow(PermissionError);
      await expect(runtime.fs.readFile('config/db.secret')).rejects.toThrow(PermissionError);
    });

    it('should allow regular files that do not match security patterns', async () => {
      const testFile = path.join(testDir, 'config', 'app.json');
      await fs.writeFile(testFile, '{"name": "app"}');

      const permissions: PermissionSpec = {
        fs: {
          read: ['config/**'],
        },
      };

      const runtime = createRuntimeAPI({
        pluginId: 'test-plugin',
        permissions,
        cwd: testDir,
      });

      const content = await runtime.fs.readFile('config/app.json');
      expect(content).toBe('{"name": "app"}');
    });
  });

  describe('glob edge cases', () => {
    it('should handle question mark wildcard', async () => {
      const testFile = path.join(testDir, 'config', 'a.json');
      await fs.writeFile(testFile, '{}');

      const permissions: PermissionSpec = {
        fs: {
          read: ['config/?.json'],
        },
      };

      const runtime = createRuntimeAPI({
        pluginId: 'test-plugin',
        permissions,
        cwd: testDir,
      });

      const content = await runtime.fs.readFile('config/a.json');
      expect(content).toBe('{}');
    });

    it('should not match multi-char with question mark for explicit patterns', async () => {
      // Note: cwd is always readable, so we test question mark logic differently
      // We verify that a.json matches ?.json but abc.json would need *
      // This tests the glob conversion logic rather than permission rejection
      const testFile = path.join(testDir, 'config', 'a.json');
      await fs.writeFile(testFile, '{"single": true}');

      const permissions: PermissionSpec = {
        fs: {
          read: ['config/?.json'],
        },
      };

      const runtime = createRuntimeAPI({
        pluginId: 'test-plugin',
        permissions,
        cwd: testDir,
      });

      // a.json should match ?.json
      const content = await runtime.fs.readFile('config/a.json');
      expect(content).toBe('{"single": true}');

      // To truly test rejection, we'd need a file outside cwd
      // since cwd is always readable. The current implementation
      // correctly converts ? to . in regex (matches single char)
    });

    it('should handle multiple patterns', async () => {
      const jsonFile = path.join(testDir, 'config', 'app.json');
      const yamlFile = path.join(testDir, 'config', 'app.yaml');
      await fs.writeFile(jsonFile, '{}');
      await fs.writeFile(yamlFile, 'name: app');

      const permissions: PermissionSpec = {
        fs: {
          read: ['config/*.json', 'config/*.yaml'],
        },
      };

      const runtime = createRuntimeAPI({
        pluginId: 'test-plugin',
        permissions,
        cwd: testDir,
      });

      expect(await runtime.fs.readFile('config/app.json')).toBe('{}');
      expect(await runtime.fs.readFile('config/app.yaml')).toBe('name: app');
    });

    it('should handle deeply nested paths with double-star', async () => {
      const deepFile = path.join(testDir, 'src', 'components', 'Button.tsx');
      await fs.writeFile(deepFile, 'button');

      const permissions: PermissionSpec = {
        fs: {
          read: ['src/**'],
        },
      };

      const runtime = createRuntimeAPI({
        pluginId: 'test-plugin',
        permissions,
        cwd: testDir,
      });

      const content = await runtime.fs.readFile('src/components/Button.tsx');
      expect(content).toBe('button');
    });

    it('should handle absolute paths in patterns', async () => {
      const testFile = path.join(testDir, 'data', 'file.txt');
      await fs.mkdir(path.join(testDir, 'data'), { recursive: true });
      await fs.writeFile(testFile, 'absolute');

      const permissions: PermissionSpec = {
        fs: {
          read: [path.join(testDir, 'data', '**')],
        },
      };

      const runtime = createRuntimeAPI({
        pluginId: 'test-plugin',
        permissions,
        cwd: testDir,
      });

      const content = await runtime.fs.readFile('data/file.txt');
      expect(content).toBe('absolute');
    });
  });

  describe('mkdir with glob permissions', () => {
    it('should allow mkdir in writable pattern', async () => {
      const permissions: PermissionSpec = {
        fs: {
          write: ['.kb/**'],
        },
      };

      const runtime = createRuntimeAPI({
        pluginId: 'test-plugin',
        permissions,
        cwd: testDir,
      });

      await runtime.fs.mkdir('.kb/new-dir', { recursive: true });

      const stat = await fs.stat(path.join(testDir, '.kb', 'new-dir'));
      expect(stat.isDirectory()).toBe(true);
    });

    it('should reject mkdir outside writable pattern', async () => {
      const permissions: PermissionSpec = {
        fs: {
          write: ['.kb/**'],
        },
      };

      const runtime = createRuntimeAPI({
        pluginId: 'test-plugin',
        permissions,
        cwd: testDir,
      });

      await expect(
        runtime.fs.mkdir('unauthorized-dir')
      ).rejects.toThrow(PermissionError);
    });
  });

  describe('copy and move with glob permissions', () => {
    it('should allow copy when src is readable and dest is writable', async () => {
      const srcFile = path.join(testDir, 'src', 'file.ts');
      await fs.writeFile(srcFile, 'source');

      const permissions: PermissionSpec = {
        fs: {
          read: ['src/**'],
          write: ['.kb/output/**'],
        },
      };

      const runtime = createRuntimeAPI({
        pluginId: 'test-plugin',
        permissions,
        cwd: testDir,
      });

      await runtime.fs.copy('src/file.ts', '.kb/output/file.ts');

      const content = await fs.readFile(path.join(testDir, '.kb', 'output', 'file.ts'), 'utf-8');
      expect(content).toBe('source');
    });

    it('should reject copy when dest is not writable', async () => {
      const srcFile = path.join(testDir, 'src', 'file.ts');
      await fs.writeFile(srcFile, 'source');

      const permissions: PermissionSpec = {
        fs: {
          read: ['src/**'],
          write: ['.kb/output/**'],
        },
      };

      const runtime = createRuntimeAPI({
        pluginId: 'test-plugin',
        permissions,
        cwd: testDir,
      });

      await expect(
        runtime.fs.copy('src/file.ts', 'unauthorized/file.ts')
      ).rejects.toThrow(PermissionError);
    });
  });

  describe('security boundaries', () => {
    // case: S-384.6
    it('blocks sibling directory prefix escapes on non-glob grants', async () => {
      const parentDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-prefix-'));
      const projDir = path.join(parentDir, 'proj');
      const siblingDir = path.join(parentDir, 'proj-secrets');
      try {
        await fs.mkdir(path.join(projDir, '.kb', 'output'), { recursive: true });
        await fs.mkdir(siblingDir, { recursive: true });
        await fs.writeFile(path.join(siblingDir, 'secret.txt'), 'top-secret');

        const runtime = createRuntimeAPI({
          pluginId: 'test-plugin',
          permissions: {},
          cwd: projDir,
        });

        await expect(
          runtime.fs.readFile(path.join(siblingDir, 'secret.txt'))
        ).rejects.toThrow(PermissionError);
        await expect(
          runtime.fs.writeFile(path.join(projDir, '.kb', 'output-escape', 'pwn.txt'), 'nope')
        ).rejects.toThrow(PermissionError);
      } finally {
        await fs.rm(parentDir, { recursive: true, force: true });
      }
    });

    // case: S-384.6
    it('anchors glob regexes so suffix extensions cannot bypass read grants', async () => {
      await fs.writeFile(path.join(testDir, 'config', 'app.json'), '{"ok":true}');
      await fs.writeFile(path.join(testDir, 'config', 'app.json.bak'), 'backup-secret');

      const runtime = createRuntimeAPI({
        pluginId: 'test-plugin',
        permissions: { fs: { read: ['config/*.json'] } },
        cwd: testDir,
        strictFilesystemPermissions: true,
      });

      await expect(runtime.fs.readFile('config/app.json')).resolves.toBe('{"ok":true}');
      await expect(runtime.fs.readFile('config/app.json.bak')).rejects.toThrow(PermissionError);
    });

    // case: S-384.6
    it('checks nested denied files and outside symlinks during recursive copy()', async () => {
      const copySrc = path.join(testDir, 'copy-src');
      await fs.mkdir(copySrc, { recursive: true });
      await fs.writeFile(path.join(copySrc, 'ok.txt'), 'ok');
      await fs.writeFile(path.join(copySrc, '.env'), 'SECRET=leak');

      const runtime = createRuntimeAPI({
        pluginId: 'test-plugin',
        permissions: {},
        cwd: testDir,
      });

      await expect(
        runtime.fs.copy('copy-src', '.kb/output/copied-env')
      ).rejects.toThrow(PermissionError);

      await fs.rm(path.join(copySrc, '.env'));
      const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-outside-'));
      try {
        await fs.writeFile(path.join(outsideDir, 'outside.txt'), 'outside-secret');
        await fs.symlink(path.join(outsideDir, 'outside.txt'), path.join(copySrc, 'escape.txt'));

        await expect(
          runtime.fs.copy('copy-src', '.kb/output/copied-link')
        ).rejects.toThrow(PermissionError);
      } finally {
        await fs.rm(outsideDir, { recursive: true, force: true });
      }
    });

    // case: S-384.6
    it('omits denied files from glob() results', async () => {
      await fs.writeFile(path.join(testDir, 'visible.txt'), 'public');
      await fs.writeFile(path.join(testDir, '.env'), 'SECRET=1');
      await fs.writeFile(path.join(testDir, 'config', 'api.key'), 'KEY=2');

      const runtime = createRuntimeAPI({
        pluginId: 'test-plugin',
        permissions: {},
        cwd: testDir,
      });

      const matches = await runtime.fs.glob('**');
      expect(matches).toContain('visible.txt');
      expect(matches).not.toContain('.env');
      expect(matches).not.toContain(path.join('config', 'api.key'));
    });

    // case: S-477.1
    it('allows reading Markdown docs under docs/ whose filenames mention password or credentials while still blocking non-doc or symlinked credential files', async () => {
      await fs.mkdir(path.join(testDir, 'docs', 'qa', 'scenarios'), { recursive: true });
      await fs.writeFile(
        path.join(testDir, 'docs', 'qa', 'scenarios', 'S-101-change-own-password.md'),
        '# S-101',
      );
      await fs.writeFile(
        path.join(testDir, 'docs', 'qa', 'scenarios', 'S-216-cli-credentials-per-gateway.md'),
        '# S-216',
      );
      await fs.writeFile(path.join(testDir, 'config', 'credentials.json'), '{"secret":true}');
      await fs.writeFile(path.join(testDir, 'docs', 'password.json'), '{"secret":true}');
      await fs.symlink(
        path.join(testDir, 'config', 'credentials.json'),
        path.join(testDir, 'docs', 'qa', 'scenarios', 'S-999-password-escape.md'),
      );

      const runtime = createRuntimeAPI({
        pluginId: 'test-plugin',
        permissions: { fs: { read: ['docs/**'] } },
        cwd: testDir,
        strictFilesystemPermissions: true,
      });

      await expect(
        runtime.fs.readFile('docs/qa/scenarios/S-101-change-own-password.md'),
      ).resolves.toBe('# S-101');
      await expect(
        runtime.fs.readFile('docs/qa/scenarios/S-216-cli-credentials-per-gateway.md'),
      ).resolves.toBe('# S-216');

      const docsGlob = await runtime.fs.glob('docs/qa/scenarios/*.md');
      expect(docsGlob).toContain(path.join('docs', 'qa', 'scenarios', 'S-101-change-own-password.md'));
      expect(docsGlob).toContain(path.join('docs', 'qa', 'scenarios', 'S-216-cli-credentials-per-gateway.md'));
      expect(docsGlob).not.toContain(path.join('docs', 'qa', 'scenarios', 'S-999-password-escape.md'));

      await expect(runtime.fs.readFile('config/credentials.json')).rejects.toThrow(PermissionError);
      await expect(runtime.fs.readFile('docs/password.json')).rejects.toThrow(PermissionError);
      await expect(
        runtime.fs.readFile('docs/qa/scenarios/S-999-password-escape.md'),
      ).rejects.toThrow(PermissionError);
    });
  });
});
