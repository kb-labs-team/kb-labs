import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { delimiter, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

export interface FixtureTarballOptions {
  name: string;
  version: string;
  main?: string;
  files?: Record<string, string>;
  extraPackageJson?: Record<string, unknown>;
}

/**
 * Create a real POSIX `.tgz` tarball with `package/package.json` and
 * `package/dist/index.js` so `verifyPackageTarball`, `verifyExtractedTarball`,
 * and `verifyCleanInstall` exercise real extraction and validation.
 */
export function createFixtureTarball(outPath: string, options: FixtureTarballOptions): void {
  const staging = mkdtempSync(join(tmpdir(), 'kb-release-tar-'));
  try {
    const pkgDir = join(staging, 'package');
    const distDir = join(pkgDir, 'dist');
    mkdirSync(distDir, { recursive: true });
    mkdirSync(dirname(outPath), { recursive: true });

    const manifest = {
      name: options.name,
      version: options.version,
      type: 'module',
      ...(options.main === undefined ? { main: 'dist/index.js' } : options.main ? { main: options.main } : {}),
      ...options.extraPackageJson,
    };
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');

    if (options.files) {
      for (const [relPath, content] of Object.entries(options.files)) {
        const absPath = join(pkgDir, relPath);
        mkdirSync(dirname(absPath), { recursive: true });
        writeFileSync(absPath, content);
      }
    } else {
      writeFileSync(join(distDir, 'index.js'), 'export const fixture = true;\n');
    }

    execFileSync('tar', ['-czf', outPath, '-C', staging, 'package'], {
      env: { ...process.env, COPYFILE_DISABLE: '1' },
      stdio: 'pipe',
    });
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

export interface LoopbackServer {
  url: string;
  origin: string;
  close: () => Promise<void>;
}

export async function createLoopbackRegistry(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<LoopbackServer> {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('Failed to bind loopback registry server');
  }
  const url = `http://127.0.0.1:${address.port}`;
  return {
    url,
    origin: url,
    close: () => new Promise<void>((resolve, reject) => {
      server.closeAllConnections?.();
      server.close(err => (err ? reject(err) : resolve()));
    }),
  };
}

export interface TempPackageSpec {
  dir: string;
  name: string;
  version: string;
  scripts?: Record<string, string>;
  files?: Record<string, string>;
  extraPackageJson?: Record<string, unknown>;
}

export interface TempGitRepoOptions {
  packages?: TempPackageSpec[];
  workspaceGlobs?: string[];
  withRemote?: boolean;
  commitMessage?: string;
  tags?: string[];
}

export interface TempGitRepo {
  root: string;
  remote?: string;
  packagePaths: Record<string, string>;
  cleanup: () => void;
}

export function initTempGitRepo(prefix: string, options: TempGitRepoOptions = {}): TempGitRepo {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const remote = options.withRemote ? mkdtempSync(join(tmpdir(), `${prefix}-remote-`)) : undefined;
  const packagePaths: Record<string, string> = {};

  const git = (args: string[], cwd = root) =>
    execFileSync('git', args, { cwd, stdio: 'pipe' });

  if (remote) {
    git(['init', '-q', '--bare'], remote);
  }

  git(['init', '-q']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Release Test']);
  if (remote) {
    git(['remote', 'add', 'origin', remote]);
  }

  writeFileSync(join(root, 'package.json'), JSON.stringify({ private: true }, null, 2) + '\n');
  const globs = options.workspaceGlobs ?? ['packages/*'];
  writeFileSync(
    join(root, 'pnpm-workspace.yaml'),
    `packages:\n${globs.map(g => `  - "${g}"`).join('\n')}\n`,
  );

  for (const pkg of options.packages ?? []) {
    const pkgDir = join(root, pkg.dir);
    mkdirSync(pkgDir, { recursive: true });
    packagePaths[pkg.name] = pkgDir;
    const manifest = {
      name: pkg.name,
      version: pkg.version,
      ...(pkg.scripts ? { scripts: pkg.scripts } : {}),
      ...pkg.extraPackageJson,
    };
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
    for (const [relPath, content] of Object.entries(pkg.files ?? {})) {
      const absPath = join(pkgDir, relPath);
      mkdirSync(dirname(absPath), { recursive: true });
      writeFileSync(absPath, content);
    }
  }

  git(['add', '-A']);
  git(['commit', '-q', '-m', options.commitMessage ?? 'feat: initial fixture']);
  for (const tag of options.tags ?? []) {
    git(['tag', tag]);
  }
  if (remote) {
    git(['push', '-q', '-u', 'origin', 'HEAD']);
  }

  return {
    root,
    remote,
    packagePaths,
    cleanup: () => {
      rmSync(root, { recursive: true, force: true });
      if (remote) {
        rmSync(remote, { recursive: true, force: true });
      }
    },
  };
}

/**
 * Install an executable Node shim on `PATH` for external CLI binaries (such as
 * `gh`, `npm`, or `pnpm`) without mocking `node:child_process`.
 */
export function installPathShim(binDir: string, name: string, scriptBody: string): () => void {
  mkdirSync(binDir, { recursive: true });
  const shimPath = join(binDir, name);
  const content = scriptBody.startsWith('#!') ? scriptBody : `#!/usr/bin/env node\n${scriptBody}`;
  writeFileSync(shimPath, content, 'utf-8');
  if (process.platform === 'win32') {
    const cmdPath = join(binDir, `${name}.cmd`);
    writeFileSync(cmdPath, `@echo off\r\nnode "${shimPath}" %*\r\n`, 'utf-8');
  } else {
    chmodSync(shimPath, 0o755);
  }

  const hadPath = Object.hasOwn(process.env, 'PATH');
  const previousPath = process.env.PATH;
  process.env.PATH = previousPath ? `${binDir}${delimiter}${previousPath}` : binDir;
  return () => {
    if (hadPath) {
      process.env.PATH = previousPath;
    } else {
      delete process.env.PATH;
    }
  };
}
