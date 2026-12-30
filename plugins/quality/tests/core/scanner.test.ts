import { afterEach, describe, expect, it } from 'vitest';
import { CACHE_KEYS, DEFAULT_QUALITY_POLICY } from '../../src/contracts/index.js';
import { createExecutionEnv } from '../../src/core/runtime-io.js';
import {
  classifyFileRole,
  detectLanguage,
  isHardSkippedPath,
  scanWorkspaceFiles,
} from '../../src/core/scanner.js';
import {
  createTempQualityWorkspace,
  type TempQualityWorkspace,
} from '../helpers/real-git-env.js';

describe('core/scanner — hard-skipped paths, language/role classification, stat-cache reuse, and protected skips', () => {
  const workspaces: TempQualityWorkspace[] = [];

  afterEach(async () => {
    while (workspaces.length > 0) {
      await workspaces.pop()!.cleanup();
    }
  });

  // case: S-475.2
  it('enforces hard-skipped directories/secret patterns and classifies polyglot languages and roles', () => {
    expect(isHardSkippedPath('')).toBe(true);
    expect(isHardSkippedPath('node_modules/pkg/index.js')).toBe(true);
    expect(isHardSkippedPath('.worktrees/quality/src/a.ts')).toBe(true);
    expect(isHardSkippedPath('apps/web/.claude/worktrees/agent-1/a.ts')).toBe(true);
    expect(isHardSkippedPath('config/.env.production')).toBe(true);
    expect(isHardSkippedPath('certs/server.pem')).toBe(true);
    expect(isHardSkippedPath('src/engine.ts')).toBe(false);

    expect(detectLanguage('Dockerfile.prod')).toBe('Shell');
    expect(detectLanguage('packages/core/index.ts')).toBe('TypeScript');
    expect(detectLanguage('cmd/server/main.go')).toBe('Go');
    expect(detectLanguage('app/worker.py')).toBe('Python');
    expect(detectLanguage('crates/cli/src/lib.rs')).toBe('Rust');
    expect(detectLanguage('docs/ADR-001.md')).toBe('Markdown');

    const cls = DEFAULT_QUALITY_POLICY.classification;
    expect(classifyFileRole('src/engine.ts', 'TypeScript', cls)).toBe('prod');
    expect(classifyFileRole('src/engine.test.ts', 'TypeScript', cls)).toBe('test');
    expect(classifyFileRole('cmd/main_test.go', 'Go', cls)).toBe('test');
    expect(classifyFileRole('README.md', 'Markdown', cls)).toBe('docs');
    expect(classifyFileRole('vitest.config.ts', 'TypeScript', cls)).toBe('config');
    expect(classifyFileRole('src/types.d.ts', 'TypeScript', cls)).toBe('ignored');
  });

  // case: S-475.2
  it('discovers polyglot packages, reuses stat-cache without re-reading unchanged buffers, and counts protected skips', async () => {
    const ws = await createTempQualityWorkspace({
      initGit: false,
      unreadableRelPaths: ['packages/ts-pkg/src/locked.ts'],
    });
    workspaces.push(ws);

    await ws.writeRawFile('packages/ts-pkg/package.json', JSON.stringify({ name: '@acme/ts-pkg' }));
    await ws.writeRawFile('packages/ts-pkg/src/index.ts', 'export const x = 1;\nexport const y = 2;\n');
    await ws.writeRawFile('packages/ts-pkg/src/locked.ts', 'export const hidden = true;\n');
    await ws.writeRawFile('packages/ts-pkg/src/db-password.ts', 'export const secret = "no";\n');
    await ws.writeRawFile('services/go-svc/go.mod', 'module github.com/acme/go-svc\n\ngo 1.23\n');
    await ws.writeRawFile('services/go-svc/main.go', 'package main\nfunc main() {}\n');
    await ws.writeRawFile('crates/core/Cargo.toml', '[package]\nname = "acme-core"\nversion = "0.1.0"\n');
    await ws.writeRawFile('crates/core/src/lib.rs', 'pub fn ok() -> bool { true }\n');

    const env = await createExecutionEnv(ws.ctx);
    let bufferReads = 0;
    const origReadFileBuffer = env.fs.readFileBuffer.bind(env.fs);
    env.fs.readFileBuffer = async (filePath: string) => {
      bufferReads += 1;
      return origReadFileBuffer(filePath);
    };

    const firstScan = await scanWorkspaceFiles(env, DEFAULT_QUALITY_POLICY);
    expect(firstScan.isGitRepo).toBe(false);
    expect(firstScan.skippedProtectedFiles).toBe(2);
    expect(firstScan.packages.map((p) => p.name)).toEqual(
      expect.arrayContaining(['@acme/ts-pkg', 'github.com/acme/go-svc', 'acme-core']),
    );
    const tsFile = firstScan.files.find((f) => f.path === 'packages/ts-pkg/src/index.ts')!;
    expect(tsFile).toMatchObject({ packageName: '@acme/ts-pkg', codeLines: 2, role: 'prod' });
    expect(bufferReads).toBeGreaterThanOrEqual(3);
    expect(await ws.cache.get(CACHE_KEYS.FILE_INDEX)).toBeTruthy();

    // Second scan hits (mtime, size) stat-cache -> 0 buffer reads!
    bufferReads = 0;
    const cachedScan = await scanWorkspaceFiles(env, DEFAULT_QUALITY_POLICY);
    expect(bufferReads).toBe(0);
    expect(cachedScan.files.find((f) => f.path === 'packages/ts-pkg/src/index.ts')?.codeLines).toBe(2);

    // Mutating file size invalidates its stat-cache entry and re-reads only the changed file
    await ws.writeRawFile('packages/ts-pkg/src/index.ts', 'export const x = 1;\nexport const y = 2;\nexport const z = 3;\n');
    const updatedScan = await scanWorkspaceFiles(env, DEFAULT_QUALITY_POLICY);
    expect(bufferReads).toBe(1);
    expect(updatedScan.files.find((f) => f.path === 'packages/ts-pkg/src/index.ts')?.codeLines).toBe(3);
  });
});
