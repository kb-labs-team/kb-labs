import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  isBuildManifestPath,
  parseSafeDevCommand,
  parseSafeReadOnlyCommand,
  toolCallTouchesBuildManifest,
} from '../safe-commands.js';

const temps: string[] = [];
function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'safe-cmd-'));
  temps.push(dir);
  mkdirSync(join(dir, 'src'), { recursive: true });
  mkdirSync(join(dir, 'sub', 'pkg'), { recursive: true });
  mkdirSync(join(dir, '.git'), { recursive: true });
  mkdirSync(join(dir, '.kb'), { recursive: true });
  mkdirSync(join(dir, '.github', 'workflows'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), '{"name":"demo"}');
  writeFileSync(join(dir, 'src', 'index.ts'), 'export const ok = true;\n');
  writeFileSync(join(dir, '.env'), 'SECRET=1\n');
  writeFileSync(join(dir, '.env.example'), 'SECRET=\n');
  writeFileSync(join(dir, '.git', 'config'), '[core]\n');
  writeFileSync(join(dir, '.kb', 'kb.config.json'), '{}');
  writeFileSync(join(dir, '.github', 'workflows', 'ci.yml'), 'name: ci\n');
  return dir;
}

afterEach(() => {
  while (temps.length) {
    rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe('safe-commands', () => {
  // case: S-369.6, S-369.21
  it('parses bounded read-only inspection commands into direct-argv segments with git helpers disabled', () => {
    const repo = makeRepo();

    expect(parseSafeReadOnlyCommand({ command: 'pwd', workingDir: repo })).toMatchObject({
      tier: 'read_only',
      segments: [{ executable: 'pwd', args: [] }],
      canonicalCwd: expect.any(String),
    });

    expect(parseSafeReadOnlyCommand({ command: 'ls -la src', workingDir: repo })).toMatchObject({
      tier: 'read_only',
      segments: [{ executable: 'ls', args: ['-la', 'src'] }],
    });

    const gitDiff = parseSafeReadOnlyCommand({ command: 'git diff --stat -- src/index.ts', workingDir: repo });
    expect(gitDiff).not.toBeNull();
    expect(gitDiff?.segments[0]).toEqual({
      executable: 'git',
      args: [
        '--no-pager',
        '-c', 'core.fsmonitor=false',
        '-c', 'core.hooksPath=/dev/null',
        '-c', 'diff.external=',
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        '--stat',
        '--',
        'src/index.ts',
      ],
    });

    const gitStatus = parseSafeReadOnlyCommand({ command: 'git status --short && git branch --show-current', workingDir: repo });
    expect(gitStatus?.segments).toHaveLength(2);
    expect(gitStatus?.segments[0]?.args.slice(0, 8)).toEqual([
      '--no-pager', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'diff.external=', 'status', '--short',
    ].slice(0, 8));

    expect(parseSafeReadOnlyCommand({ command: 'cat package.json', workingDir: repo })?.segments[0]).toEqual({
      executable: 'cat',
      args: ['package.json'],
    });
    expect(parseSafeReadOnlyCommand({ command: 'head -n 20 src/index.ts', workingDir: repo })?.segments[0]).toEqual({
      executable: 'head',
      args: ['-n', '20', 'src/index.ts'],
    });
    expect(parseSafeReadOnlyCommand({ command: 'rg -n ok src', workingDir: repo })?.segments[0]).toEqual({
      executable: 'rg',
      args: ['-n', 'ok', 'src'],
    });
    expect(parseSafeReadOnlyCommand({ command: 'cat .env.example', workingDir: repo })?.segments[0]).toEqual({
      executable: 'cat',
      args: ['.env.example'],
    });
    expect(parseSafeReadOnlyCommand({ command: 'node --version', workingDir: repo })?.segments[0]).toEqual({
      executable: 'node',
      args: ['--version'],
    });
  });

  // case: S-369.6, S-369.21
  it('rejects shell metacharacters, symlinked ancestors, sensitive files, and dangerous flags in Tier 0', () => {
    const repo = makeRepo();
    const outside = mkdtempSync(join(tmpdir(), 'safe-cmd-out-'));
    temps.push(outside);
    writeFileSync(join(outside, 'secret.txt'), 'secret');
    mkdirSync(join(outside, 'dir'), { recursive: true });
    writeFileSync(join(outside, 'dir', 'data.txt'), 'secret');
    symlinkSync(join(outside, 'dir'), join(repo, 'linked-dir'));
    symlinkSync(join(outside, 'secret.txt'), join(repo, 'linked-file.txt'));

    const rejected = [
      'cat .env',
      'cat .git/config',
      'cat .kb/kb.config.json',
      'cat .github/workflows/ci.yml',
      'cat linked-dir/data.txt',
      'cat linked-file.txt',
      'head -n 5 .env',
      'tail -n 5 .git/config',
      'wc -l linked-dir/data.txt',
      'rg --pre sh ok src',
      'rg -z ok src',
      'rg --hidden ok .',
      'rg ok .git',
      'rg ok linked-dir',
      'git diff --output=out.patch',
      'git diff --ext-diff',
      'git diff --textconv',
      'git log --ext-diff',
      'git show HEAD:.env',
      'git status; rm -rf tmp',
      'git status | cat',
      'git status > out.txt',
      'FOO=bar git status',
      'cat $(echo package.json)',
      'cat `echo package.json`',
      'ls ..',
      'ls /etc',
      'cat src/index.ts\nrm -rf .',
    ];

    for (const command of rejected) {
      expect(parseSafeReadOnlyCommand({ command, workingDir: repo }), `expected reject: ${command}`).toBeNull();
    }
    expect(parseSafeReadOnlyCommand({ command: 'pwd', cwd: '..', workingDir: repo })).toBeNull();
    expect(parseSafeReadOnlyCommand({ command: 'pwd', cwd: 'linked-dir', workingDir: repo })).toBeNull();
  });

  // case: S-369.6, S-369.21
  it('parses strict Tier 1 dev/test/build commands into single direct-argv segments and rejects chaining or eval flags', () => {
    const repo = makeRepo();

    expect(parseSafeDevCommand({ command: 'pnpm test', workingDir: repo })?.segments).toEqual([
      { executable: 'pnpm', args: ['test'] },
    ]);
    expect(parseSafeDevCommand({ command: 'pnpm --filter @kb-labs/agents test', workingDir: repo })?.segments).toEqual([
      { executable: 'pnpm', args: ['--filter', '@kb-labs/agents', 'test'] },
    ]);
    expect(parseSafeDevCommand({ command: 'pnpm exec vitest run src/index.ts', workingDir: repo })?.segments).toEqual([
      { executable: 'pnpm', args: ['exec', 'vitest', 'run', 'src/index.ts'] },
    ]);
    expect(parseSafeDevCommand({ command: 'npm run verify', workingDir: repo })?.segments).toEqual([
      { executable: 'npm', args: ['run', 'verify'] },
    ]);
    expect(parseSafeDevCommand({ command: 'go test -race ./...', workingDir: repo })?.segments).toEqual([
      { executable: 'go', args: ['test', '-race', './...'] },
    ]);
    expect(parseSafeDevCommand({ command: 'cargo test --workspace', workingDir: repo })?.segments).toEqual([
      { executable: 'cargo', args: ['test', '--workspace'] },
    ]);
    expect(parseSafeDevCommand({ command: 'pytest -q src', workingDir: repo })?.segments).toEqual([
      { executable: 'pytest', args: ['-q', 'src'] },
    ]);
    expect(parseSafeDevCommand({ command: 'kb-devkit check --fast', workingDir: repo })?.segments).toEqual([
      { executable: 'kb-devkit', args: ['check', '--fast'] },
    ]);

    const rejected = [
      'pnpm test && rm -rf .',
      'pnpm exec node -e "process.exit(0)"',
      'npm run arbitrary',
      'go test -exec sh ./...',
      'go build -o /tmp/bin .',
      'pytest -o filterwarnings=error',
      'pytest --basetemp=/tmp/out',
      'git add src/index.ts',
      'mkdir -p dist',
      'git add .env',
      'git add .git/config',
      'git add -A',
      'rm -rf dist',
      'git push origin master',
      'curl https://example.com',
      'node -e "console.log(1)"',
      'sh -c "pnpm test"',
    ];
    for (const command of rejected) {
      expect(parseSafeDevCommand({ command, workingDir: repo }), `expected reject: ${command}`).toBeNull();
    }
  });

  // case: S-369.6, S-369.21
  it('identifies build and test manifest files for session dev-command invalidation', () => {
    expect(isBuildManifestPath('package.json')).toBe(true);
    expect(isBuildManifestPath('plugins/agents/package.json')).toBe(true);
    expect(isBuildManifestPath('pnpm-workspace.yaml')).toBe(true);
    expect(isBuildManifestPath('vitest.config.ts')).toBe(true);
    expect(isBuildManifestPath('plugins/agents/tsconfig.build.json')).toBe(true);
    expect(isBuildManifestPath('tools/kb-journey/go.mod')).toBe(true);
    expect(isBuildManifestPath('Cargo.toml')).toBe(true);
    expect(isBuildManifestPath('pyproject.toml')).toBe(true);
    expect(isBuildManifestPath('.npmrc')).toBe(true);
    expect(isBuildManifestPath('Makefile')).toBe(true);

    expect(isBuildManifestPath('src/index.ts')).toBe(false);
    expect(isBuildManifestPath('README.md')).toBe(false);
    expect(isBuildManifestPath('plugins/agents/src/studio/components/ToolApprovals.tsx')).toBe(false);
  });

  // case: S-369.6, S-369.21
  it('detects build manifest mutations across all mutating tool input shapes', () => {
    expect(toolCallTouchesBuildManifest('fs_write', { path: 'package.json' })).toBe(true);
    expect(toolCallTouchesBuildManifest('fs_patch', { filePath: 'plugins/agents/package.json' })).toBe(true);
    expect(toolCallTouchesBuildManifest('fs_delete', { targetPath: 'vitest.config.ts' })).toBe(true);
    expect(toolCallTouchesBuildManifest('fs_multi_edit', { edits: [{ path: 'src/a.ts' }, { path: 'go.mod' }] })).toBe(true);
    expect(toolCallTouchesBuildManifest('fs_write', { files: [{ path: 'Cargo.toml' }] })).toBe(true);
    expect(toolCallTouchesBuildManifest('fs_write', { path: 'src/a.ts', additionalFiles: [{ path: '.npmrc' }] })).toBe(true);
    expect(toolCallTouchesBuildManifest('fs_write', { path: 'src/index.ts' })).toBe(false);
    expect(toolCallTouchesBuildManifest('fs_read', { path: 'package.json' })).toBe(false);

    // Actual writtenPaths from bulk edits & partial failures (including globs)
    expect(toolCallTouchesBuildManifest(
      'mass_replace',
      { files: '*.json' },
      { success: true, metadata: { writtenPaths: ['package.json'] } },
    )).toBe(true);
    expect(toolCallTouchesBuildManifest(
      'mass_replace',
      { files: '*.json' },
      { success: false, metadata: { writtenPaths: ['plugins/agents/package.json'] } },
    )).toBe(true);
    expect(toolCallTouchesBuildManifest(
      'mass_replace',
      { dryRun: true, files: 'package.json' },
      { success: true, metadata: { dryRun: true, writtenPaths: [] } },
    )).toBe(false);
    expect(toolCallTouchesBuildManifest(
      'fs_write',
      { path: 'package.json' },
      { success: false, metadata: {} },
    )).toBe(false);
    expect(toolCallTouchesBuildManifest(
      'fs_write',
      { path: 'src/a.ts' },
      { success: false, metadata: { changeSnapshots: [{ filePath: 'package.json' }] } },
    )).toBe(true);
  });
});
