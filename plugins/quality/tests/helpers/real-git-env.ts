import { execFile, execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import globbyPkg from 'globby';

const runGlobby: (
  patterns: string | readonly string[],
  options?: Record<string, unknown>,
) => Promise<string[]> =
  typeof globbyPkg === 'function'
    ? (globbyPkg as unknown as (patterns: string | readonly string[], options?: Record<string, unknown>) => Promise<string[]>)
    : (globbyPkg as { globby: (patterns: string | readonly string[], options?: Record<string, unknown>) => Promise<string[]> }).globby;
import type {
  ExecOptions,
  ExecResult,
  ICache,
  IDocumentDatabase,
  PluginCommandContextV3,
  PluginContextV3,
  RuntimeAPI,
} from '@kb-labs/sdk';
import {
  ActivityHost,
  ActivityService,
  bindPluginActivity,
  createInMemoryDocumentDatabase,
  createTestContext,
  issueActivityScope,
  mockCache,
  type ActivityContext,
  type ActivityEvent,
  type ActivityInteraction,
  type ActivityRecord,
} from '@kb-labs/sdk/testing';

const execFileAsync = promisify(execFile);

const SIMULATED_SECURITY_DENIED_PATTERNS = [
  /credentials/i,
  /password/i,
  /\.env$/,
  /\.env\./,
  /\.pem$/,
  /\.key$/,
  /\.secret$/,
];

export type SimulatedCallerRole = 'viewer' | 'developer' | 'project-admin' | 'local';

export type ShellInterceptor = (
  command: string,
  args: string[],
) => ExecResult | null | undefined | Promise<ExecResult | null | undefined>;

export interface CreateTempWorkspaceOptions {
  existingDir?: string;
  initGit?: boolean;
  branch?: string;
  readOnlyWrites?: boolean;
  envVars?: Record<string, string>;
  unreadableRelPaths?: string[];
  shellInterceptor?: ShellInterceptor;
  cache?: ICache;
  documentDatabase?: IDocumentDatabase;
  enableActivity?: boolean;
  role?: SimulatedCallerRole;
  config?: Record<string, unknown>;
}

export interface TempQualityWorkspace {
  dir: string;
  cache: ICache;
  documentDatabase: IDocumentDatabase;
  activityDocs: IDocumentDatabase;
  activityService: ActivityService;
  ctx: PluginContextV3;
  cliCtx: PluginCommandContextV3;
  setPluginConfig(nextConfig: Record<string, unknown>): void;
  getActivitySnapshot(view: 'live' | 'inbox' | 'history'): Promise<{
    records: Array<ActivityRecord | ActivityEvent | ActivityInteraction>;
    cursor: string;
    nextPageToken?: string;
  }>;
  answerActivityAsOperator(
    interactionId: string,
    answer: unknown,
    expectedVersion?: number,
  ): Promise<unknown>;
  answerActivityAsMachine(
    interactionId: string,
    answer: unknown,
    expectedVersion?: number,
  ): Promise<unknown>;
  withRole(
    role: SimulatedCallerRole,
    opts?: { host?: 'rest' | 'cli'; readOnlyWrites?: boolean },
  ): {
    ctx: PluginContextV3;
    cliCtx: PluginCommandContextV3;
    cleanup: () => void;
  };
  markUnreadable(relPath: string): void;
  writeRawFile(relPath: string, content: string | Uint8Array): Promise<void>;
  readRawFile(relPath: string): Promise<string>;
  rawFileExists(relPath: string): Promise<boolean>;
  git(args: string[], envOverrides?: Record<string, string>): string;
  cleanup(): Promise<void>;
}

/**
 * Generates deterministic TypeScript production/test source lines (`count` non-blank code lines)
 * shared across CLI, REST, and real-binary integration suites (2-Use Extraction Rule).
 */
export function makeTsCodeLines(count: number, prefix = 'export const line_'): string {
  if (count <= 0) {
    return '';
  }
  return Array.from({ length: count }, (_, idx) => `${prefix}${idx} = ${idx};`).join('\n') + '\n';
}

function permissionsForRole(role: SimulatedCallerRole): string[] {
  switch (role) {
    case 'viewer':
      return ['plugin:@kb-labs/quality:access'];
    case 'developer':
      return [
        'plugin:@kb-labs/quality:access',
        'plugin:@kb-labs/quality:ratchet-tighten',
      ];
    case 'project-admin':
      return [
        'plugin:@kb-labs/quality:access',
        'plugin:@kb-labs/quality:ratchet-tighten',
        'plugin:@kb-labs/quality:manage',
      ];
    case 'local':
      return ['*'];
  }
}

function createPermissionError(message: string, code = 'PERMISSION_DENIED'): Error {
  const err = new Error(message);
  err.name = 'PermissionError';
  return Object.assign(err, { code });
}

function createReadonlyFsError(): Error {
  return Object.assign(new Error('EROFS: read-only file system'), { code: 'EROFS' });
}

export function createRealTestFs(
  rootDir: string,
  readOnlyWrites: boolean,
  unreadableRelSet: ReadonlySet<string> = new Set(),
): RuntimeAPI['fs'] {
  const normalizedRoot = path.resolve(rootDir);

  const resolveSafe = (relOrAbs: string): string => {
    const resolved = path.resolve(normalizedRoot, relOrAbs);
    const rel = path.relative(normalizedRoot, resolved);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw createPermissionError(`Access denied: path escapes workspace root (${relOrAbs})`);
    }
    return resolved;
  };

  const checkDenied = (targetPath: string): void => {
    const rel = path.relative(normalizedRoot, targetPath).replace(/\\/g, '/');
    if (unreadableRelSet.has(rel)) {
      throw createPermissionError(`EACCES: permission denied (${rel})`, 'EACCES');
    }
    for (const pattern of SIMULATED_SECURITY_DENIED_PATTERNS) {
      if (pattern.test(rel)) {
        throw createPermissionError(`Access denied: path matches security pattern (${rel})`);
      }
    }
  };

  return {
    async readFile(filePath: string, encoding: BufferEncoding = 'utf-8'): Promise<string> {
      const full = resolveSafe(filePath);
      checkDenied(full);
      return fs.readFile(full, encoding);
    },
    async readFileBuffer(filePath: string): Promise<Uint8Array> {
      const full = resolveSafe(filePath);
      checkDenied(full);
      const buf = await fs.readFile(full);
      return new Uint8Array(buf);
    },
    async writeFile(filePath: string, content: string | Uint8Array): Promise<void> {
      if (readOnlyWrites) {
        throw createReadonlyFsError();
      }
      const full = resolveSafe(filePath);
      checkDenied(full);
      await fs.mkdir(path.dirname(full), { recursive: true });
      await fs.writeFile(full, content);
    },
    async readdir(dirPath: string): Promise<string[]> {
      const full = resolveSafe(dirPath);
      checkDenied(full);
      return fs.readdir(full);
    },
    async readdirWithStats(dirPath: string) {
      const full = resolveSafe(dirPath);
      checkDenied(full);
      const entries = await fs.readdir(full, { withFileTypes: true });
      return entries.map((e) => ({
        name: e.name,
        isFile: e.isFile(),
        isDirectory: e.isDirectory(),
      }));
    },
    async stat(filePath: string) {
      const full = resolveSafe(filePath);
      checkDenied(full);
      const st = await fs.stat(full);
      return {
        isFile: () => st.isFile(),
        isDirectory: () => st.isDirectory(),
        size: st.size,
        mtime: st.mtimeMs,
        ctime: st.ctimeMs,
      };
    },
    async exists(filePath: string): Promise<boolean> {
      const full = resolveSafe(filePath);
      checkDenied(full);
      try {
        await fs.access(full);
        return true;
      } catch {
        return false;
      }
    },
    async mkdir(dirPath: string, opts?: { recursive?: boolean }): Promise<void> {
      if (readOnlyWrites) {
        throw createReadonlyFsError();
      }
      const full = resolveSafe(dirPath);
      checkDenied(full);
      await fs.mkdir(full, { recursive: opts?.recursive ?? true });
    },
    async rm(filePath: string, opts?: { recursive?: boolean; force?: boolean }): Promise<void> {
      if (readOnlyWrites) {
        throw createReadonlyFsError();
      }
      const full = resolveSafe(filePath);
      checkDenied(full);
      await fs.rm(full, { recursive: opts?.recursive ?? false, force: opts?.force ?? false });
    },
    async copy(src: string, dest: string): Promise<void> {
      if (readOnlyWrites) {
        throw createReadonlyFsError();
      }
      const fullSrc = resolveSafe(src);
      const fullDest = resolveSafe(dest);
      checkDenied(fullSrc);
      checkDenied(fullDest);
      await fs.cp(fullSrc, fullDest, { recursive: true });
    },
    async move(src: string, dest: string): Promise<void> {
      if (readOnlyWrites) {
        throw createReadonlyFsError();
      }
      const fullSrc = resolveSafe(src);
      const fullDest = resolveSafe(dest);
      checkDenied(fullSrc);
      checkDenied(fullDest);
      await fs.rename(fullSrc, fullDest);
    },
    async glob(
      pattern: string,
      globOpts?: { cwd?: string; ignore?: string[]; dot?: boolean },
    ): Promise<string[]> {
      const baseCwd = globOpts?.cwd ? resolveSafe(globOpts.cwd) : normalizedRoot;
      checkDenied(baseCwd);
      const matches = await runGlobby(pattern, {
        cwd: baseCwd,
        ignore: globOpts?.ignore ?? ['**/node_modules/**', '**/.git/**'],
        dot: globOpts?.dot ?? false,
        onlyFiles: true,
        followSymbolicLinks: false,
      });
      return matches
        .map((relMatch) => {
          resolveSafe(path.resolve(baseCwd, relMatch));
          return relMatch;
        })
        .sort();
    },
    resolve: (p: string) => resolveSafe(p),
    relative: ((fromOrTarget: string, maybeTo?: string) =>
      maybeTo !== undefined
        ? path.relative(resolveSafe(fromOrTarget), resolveSafe(maybeTo))
        : path.relative(normalizedRoot, resolveSafe(fromOrTarget))) as RuntimeAPI['fs']['relative'],
    join: (...segments: string[]) => path.join(...segments),
    dirname: (p: string) => path.dirname(p),
    basename: (p: string, ext?: string) => path.basename(p, ext),
    extname: (p: string) => path.extname(p),
  };
}

export async function createTempQualityWorkspace(
  options: CreateTempWorkspaceOptions = {},
): Promise<TempQualityWorkspace> {
  const ownsDir = !options.existingDir;
  const rawDir = options.existingDir ?? (await fs.mkdtemp(path.join(os.tmpdir(), 'kb-quality-v2-')));
  const dir = await fs.realpath(rawDir);
  const cache = options.cache ?? mockCache();
  const documentDatabase = options.documentDatabase ?? createInMemoryDocumentDatabase();
  const activityDocs = createInMemoryDocumentDatabase();
  const activityService = new ActivityService(activityDocs);
  const activityEnabled = options.enableActivity !== false;
  const pluginActivity = activityEnabled
    ? bindPluginActivity(
        new ActivityHost(activityDocs),
        issueActivityScope({
          tenantId: 'local',
          projectId: 'proj-quality-test',
          pluginId: '@kb-labs/quality',
          permissions: ['activity.read', 'activity.publish', 'activity.update'],
          readSources: ['@kb-labs/quality'],
        }),
      )
    : undefined;
  const operatorActivityCtx: ActivityContext = {
    tenantId: 'local',
    projectId: 'proj-quality-test',
    actorId: 'studio-operator',
    actorType: 'human',
    localOperator: true,
    permissions: [
      'activity.read',
      'activity.publish',
      'activity.update',
      'activity.control',
      'activity.answer',
      'activity.subscribe',
      'activity.admin',
    ],
  };
  const machineActivityCtx: ActivityContext = {
    tenantId: 'local',
    projectId: 'proj-quality-test',
    actorId: 'autonomous-machine-agent',
    actorType: 'machine',
    localOperator: false,
    permissions: ['activity.read', 'activity.answer'],
  };
  const envMap: Record<string, string> = { ...(options.envVars ?? {}) };
  const unreadableSet = new Set<string>(
    (options.unreadableRelPaths ?? []).map((p) => p.replace(/\\/g, '/').replace(/^\/+/, '')),
  );

  const git = (args: string[], envOverrides?: Record<string, string>): string => {
    return execFileSync('git', args, {
      cwd: dir,
      encoding: 'utf-8',
      env: {
        ...process.env,
        ...envMap,
        GIT_AUTHOR_NAME: 'Quality Tester',
        GIT_AUTHOR_EMAIL: 'tester@example.com',
        GIT_COMMITTER_NAME: 'Quality Tester',
        GIT_COMMITTER_EMAIL: 'tester@example.com',
        ...(envOverrides ?? {}),
      },
    });
  };

  if (options.initGit !== false) {
    const branch = options.branch ?? 'main';
    git(['init', '-b', branch]);
    git(['config', 'user.name', 'Quality Tester']);
    git(['config', 'user.email', 'tester@example.com']);
  }

  const execShell = async (
    command: string,
    args: string[] = [],
    execOpts?: ExecOptions,
  ): Promise<ExecResult> => {
    if (options.shellInterceptor) {
      const intercepted = await options.shellInterceptor(command, args);
      if (intercepted) {
        return intercepted;
      }
    }
    const mergedEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...envMap,
      ...(execOpts?.env ?? {}),
    };
    try {
      const { stdout, stderr } = await execFileAsync(command, args, {
        cwd: execOpts?.cwd ? path.resolve(dir, execOpts.cwd) : dir,
        env: mergedEnv,
        timeout: execOpts?.timeout ?? 15_000,
        maxBuffer: execOpts?.maxOutputBytes ?? 32 * 1024 * 1024,
        encoding: 'utf-8',
      });
      return { code: 0, stdout, stderr, ok: true };
    } catch (err) {
      const e = err as { code?: number | string; stdout?: string; stderr?: string; message?: string };
      if (e.code === 'ENOENT') {
        return {
          code: 127,
          stdout: e.stdout ?? '',
          stderr: e.stderr ?? `command not found: ${command}`,
          ok: false,
        };
      }
      const exitCode = typeof e.code === 'number' ? e.code : 1;
      return {
        code: exitCode,
        stdout: e.stdout ?? '',
        stderr: e.stderr ?? e.message ?? '',
        ok: false,
      };
    }
  };

  const cleanups: Array<() => void> = [];
  const mutableConfig: Record<string, unknown> = options.config
    ? structuredClone(options.config)
    : {};

  const createWiredContext = (host: 'rest' | 'cli', role: SimulatedCallerRole, fsImpl: RuntimeAPI['fs']) => {
    const built = createTestContext({
      pluginId: '@kb-labs/quality',
      pluginVersion: '2.0.0',
      host,
      cwd: dir,
      config: mutableConfig,
      caller: {
        authenticated: true,
        principalId: `user-${role}`,
        principalType: role === 'local' ? 'local' : 'user',
        userId: `user-${role}`,
        permissions: permissionsForRole(role),
      },
      platform: {
        cache,
        documentDatabase,
        ...(pluginActivity ? { activity: pluginActivity } : {}),
      },
    });
    Object.assign(built.ctx.runtime, {
      fs: fsImpl,
      env: (k: string) => envMap[k],
    });
    Object.assign(built.ctx.api.shell, { exec: execShell });
    return built;
  };

  const buildContexts = (
    role: SimulatedCallerRole,
    opts?: { host?: 'rest' | 'cli'; readOnlyWrites?: boolean },
  ) => {
    const readOnly = opts?.readOnlyWrites ?? Boolean(options.readOnlyWrites);
    const fsImpl = createRealTestFs(dir, readOnly, unreadableSet);
    const restBuilt = createWiredContext('rest', role, fsImpl);
    const cliBuilt = createWiredContext('cli', role, fsImpl);

    const release = () => {
      restBuilt.cleanup();
      cliBuilt.cleanup();
    };
    cleanups.push(release);

    return {
      ctx: restBuilt.ctx,
      cliCtx: cliBuilt.ctx as PluginCommandContextV3,
      cleanup: release,
    };
  };

  const initial = buildContexts(options.role ?? 'local');

  return {
    dir,
    cache,
    documentDatabase,
    activityDocs,
    activityService,
    ctx: initial.ctx,
    cliCtx: initial.cliCtx,
    setPluginConfig(nextConfig: Record<string, unknown>): void {
      for (const key of Object.keys(mutableConfig)) {
        delete mutableConfig[key];
      }
      Object.assign(mutableConfig, structuredClone(nextConfig));
    },
    async getActivitySnapshot(view: 'live' | 'inbox' | 'history') {
      return activityService.execute(operatorActivityCtx, 'activity.snapshot', { view });
    },
    async answerActivityAsOperator(
      interactionId: string,
      answer: unknown,
      expectedVersion = 1,
    ): Promise<unknown> {
      return activityService.execute(operatorActivityCtx, 'activity.interaction.answer', {
        id: interactionId,
        expectedVersion,
        answer,
        requestKey: `op-ans-${interactionId}-${Date.now()}`,
      });
    },
    async answerActivityAsMachine(
      interactionId: string,
      answer: unknown,
      expectedVersion = 1,
    ): Promise<unknown> {
      return activityService.execute(machineActivityCtx, 'activity.interaction.answer', {
        id: interactionId,
        expectedVersion,
        answer,
        requestKey: `machine-ans-${interactionId}-${Date.now()}`,
      });
    },
    withRole: buildContexts,
    markUnreadable(relPath: string): void {
      unreadableSet.add(relPath.replace(/\\/g, '/').replace(/^\/+/, ''));
    },
    async writeRawFile(relPath: string, content: string | Uint8Array): Promise<void> {
      const full = path.join(dir, relPath);
      await fs.mkdir(path.dirname(full), { recursive: true });
      await fs.writeFile(full, content);
    },
    async readRawFile(relPath: string): Promise<string> {
      return fs.readFile(path.join(dir, relPath), 'utf-8');
    },
    async rawFileExists(relPath: string): Promise<boolean> {
      try {
        await fs.access(path.join(dir, relPath));
        return true;
      } catch {
        return false;
      }
    },
    git,
    async cleanup(): Promise<void> {
      while (cleanups.length > 0) {
        cleanups.pop()?.();
      }
      if (ownsDir) {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  };
}
