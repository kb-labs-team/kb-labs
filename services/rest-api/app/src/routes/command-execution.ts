import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { realpath, stat } from 'node:fs/promises';
import { resolveProjectRoot } from '@kb-labs/core-workspace';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import {
  permissionSetAllows,
  pluginAccessPermissionId,
  resolvePluginPermissionId,
} from '@kb-labs/core-contracts';
import type { IEntityRegistry, ManifestV3, PluginContextDescriptor } from '@kb-labs/plugin-contracts';
import {
  getHandlerPermissions,
  getSurfaceRequiredPermissions,
  restrictActivityPermissions,
  restrictAnalyticsReadPermissions,
} from '@kb-labs/plugin-contracts';
import {
  hasForwardedIdentityHeaders,
  resolveRestPluginCallerFromPlatform,
} from './activity-identity.js';
import { createErrorEnvelope, withProcessSensitiveValues } from '@kb-labs/core-platform';
import { matchesProjectCommandExecutionProof, PROJECT_COMMAND_EXECUTION_PROOF_HEADER, PROJECT_RUNTIME_TOKEN_ENV } from '@kb-labs/shared-daemon';
import type { ExecutionRequest } from '@kb-labs/plugin-execution-factory';
import { platform } from '@kb-labs/core-runtime';
import { executionBillingRegistry } from './execution-workers.js';

const MAX_ARGUMENTS = 128;
const MAX_ARGUMENT_LENGTH = 8 * 1024;
const MAX_FLAGS = 64;
const MAX_FLAG_VALUE_LENGTH = 8 * 1024;
const MAX_TIMEOUT_MS = 5 * 60_000;
const GLOBAL_FLAGS = new Set([
  'json', 'quiet', 'debug', 'no-color', 'noColor', 'verbose', 'logLevel', 'profile',
  'profilesDir', 'help', 'version', 'dry-run', 'dryRun', 'saveSnapshot', 'mock', 'recordMocks',
]);

interface ProjectCommandRequest {
  requestId: string;
  pluginId: string;
  commandPath: string;
  input: { argv: string[]; flags: Record<string, unknown> };
  timeoutMs?: number;
  cwd?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function camelCaseFlagName(name: string): string {
  return name.replace(/-([a-z])/g, (_match, letter: string) => letter.toUpperCase());
}

function validateRequest(value: unknown): ProjectCommandRequest | undefined {
  if (!isRecord(value) || Object.keys(value).some((key) => !['requestId', 'pluginId', 'commandPath', 'input', 'timeoutMs', 'cwd'].includes(key))) {
    return undefined;
  }
  if (value.cwd !== undefined && (typeof value.cwd !== 'string' || value.cwd.length > 4096 || !path.isAbsolute(value.cwd))) { return undefined; }
  if (typeof value.requestId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value.requestId)) { return undefined; }
  if (typeof value.pluginId !== 'string' || !/^@?[a-z0-9][a-z0-9._/-]{0,127}$/i.test(value.pluginId)) { return undefined; }
  if (typeof value.commandPath !== 'string' || value.commandPath.length > 256 || value.commandPath.trim() !== value.commandPath || !value.commandPath) { return undefined; }
  if (!isRecord(value.input) || Object.keys(value.input).some((key) => !['argv', 'flags'].includes(key))) { return undefined; }
  if (!Array.isArray(value.input.argv) || value.input.argv.length > MAX_ARGUMENTS || value.input.argv.some((arg) => typeof arg !== 'string' || arg.length > MAX_ARGUMENT_LENGTH)) { return undefined; }
  if (!isRecord(value.input.flags) || Object.keys(value.input.flags).length > MAX_FLAGS) { return undefined; }
  if (value.timeoutMs !== undefined && (typeof value.timeoutMs !== 'number' || !Number.isInteger(value.timeoutMs) || value.timeoutMs < 1 || value.timeoutMs > MAX_TIMEOUT_MS)) { return undefined; }
  for (const item of Object.values(value.input.flags)) {
    if (typeof item === 'string' && item.length > MAX_FLAG_VALUE_LENGTH) { return undefined; }
    if (typeof item === 'number' && !Number.isFinite(item)) { return undefined; }
    if (!['string', 'number', 'boolean'].includes(typeof item) && !(Array.isArray(item) && item.length <= MAX_ARGUMENTS && item.every((entry) => typeof entry === 'string' && entry.length <= MAX_ARGUMENT_LENGTH))) { return undefined; }
  }
  return value as unknown as ProjectCommandRequest;
}

function containedPath(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

const execGit = promisify(execFile);

/** A .git file can point at an arbitrary repository. Verify the checkout is
 * actually registered by Git in the selected project's repository. */
async function isRegisteredWorktree(cwd: string, projectRoot: string): Promise<boolean> {
  const [top, list] = await Promise.all([
    execGit('git', ['rev-parse', '--show-toplevel'], { cwd, timeout: 5000 }),
    execGit('git', ['worktree', 'list', '--porcelain', '-z'], { cwd: projectRoot, timeout: 5000 }),
  ]);
  const checkout = await realpath(top.stdout.trimEnd());
  const paths = list.stdout.split('\0').filter((field) => field.startsWith('worktree '))
    .map((field) => field.slice('worktree '.length));
  const canonicalPaths = await Promise.all(paths.map((entry) => realpath(entry).catch(() => undefined)));
  return canonicalPaths.includes(checkout);
}

function writeEvent(reply: import('fastify').FastifyReply, event: unknown): void {
  if (!reply.raw.writableEnded && !reply.raw.destroyed) {
    reply.raw.write(`${JSON.stringify(event)}\n`);
  }
}

function redactSecrets<T>(value: T, secrets: readonly string[]): T {
  const redactText = (text: string) => [...secrets].sort((a, b) => b.length - a.length)
    .reduce((result, secret) => secret ? result.split(secret).join('[REDACTED]') : result, text);
  const visit = (item: unknown): unknown => {
    if (typeof item === 'string') { return redactText(item); }
    if (item instanceof Error) {
      return { name: item.name, message: redactText(item.message), ...(item.stack ? { stack: redactText(item.stack) } : {}), ...(item.cause !== undefined ? { cause: visit(item.cause) } : {}) };
    }
    if (Array.isArray(item)) { return item.map(visit); }
    if (isRecord(item)) { return Object.fromEntries(Object.entries(item).map(([key, nested]) => [redactText(key), visit(nested)])); }
    return item;
  };
  return visit(value) as T;
}

/** Project-runtime-only CLI execution endpoint. Catalog and process authority stay in this runtime. */
export async function registerProjectCommandExecutionRoute(
  app: FastifyInstance,
  options: { registry: IEntityRegistry; projectId?: string; projectRoot: string; platformRoot: string; runtimeToken?: string },
): Promise<void> {
  app.post('/api/v1/commands/execute', { config: { ux: 'raw' }, bodyLimit: 64 * 1024, schema: { hide: true } }, async (request, reply) => {
    if (!options.projectId || !options.runtimeToken || request.headers['x-kb-project-id'] !== options.projectId || !matchesProjectCommandExecutionProof(options.runtimeToken, request.headers[PROJECT_COMMAND_EXECUTION_PROOF_HEADER], { projectId: options.projectId, method: request.method, path: request.url })) {
      return reply.code(403).send({ ok: false, error: createErrorEnvelope('KB_AUTH_FORBIDDEN', { details: { permission: 'project.runtime.execute' } }) });
    }
    const body = validateRequest(request.body);
    if (!body) {
      return reply.code(400).send({ ok: false, error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', { details: { field: 'body' } }) });
    }

    let executionCwd = options.projectRoot;
    if (body.cwd !== undefined) {
      try {
        executionCwd = await realpath(body.cwd);
        if (!(await stat(executionCwd)).isDirectory()) { throw new Error('Not a directory'); }
        const owner = await resolveProjectRoot({ cwd: executionCwd });
        if (owner.projectId !== options.projectId || await realpath(owner.rootDir) !== await realpath(options.projectRoot)
          || (owner.source === 'worktree' && !await isRegisteredWorktree(executionCwd, options.projectRoot))) {
          return reply.code(403).send({ ok: false, error: createErrorEnvelope('KB_AUTH_FORBIDDEN', { details: { permission: 'project.runtime.execute' } }) });
        }
      } catch {
        return reply.code(403).send({ ok: false, error: createErrorEnvelope('KB_AUTH_FORBIDDEN', { details: { permission: 'project.runtime.execute' } }) });
      }
    }

    const snapshot = options.registry.snapshot();
    const entry = snapshot.manifests.find((candidate) => candidate.pluginId === body.pluginId);
    const declared = entry?.manifest.cli?.commands?.find((candidate) => candidate.path === body.commandPath);
    if (!entry || !declared || !entry.pluginRoot || snapshot.partial || snapshot.stale) {
      return reply.code(404).send({ ok: false, error: createErrorEnvelope('KB_RUNTIME_UNKNOWN_COMMAND', { templateValues: { binary: 'kb' }, details: { command: body.commandPath } }) });
    }

    const declaredFlags = declared.flags ?? [];
    const allowedFlags = new Set([...GLOBAL_FLAGS, ...declaredFlags.flatMap((flag) => [flag.name, camelCaseFlagName(flag.name)])]);
    if (Object.keys(body.input.flags).some((key) => !allowedFlags.has(key))) {
      return reply.code(400).send({ ok: false, error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', { details: { field: 'flags' } }) });
    }
    const duplicatesSecretAlias = declaredFlags.some((flag) => {
      const camel = camelCaseFlagName(flag.name);
      return flag.secret && camel !== flag.name
        && Object.hasOwn(body.input.flags, flag.name)
        && Object.hasOwn(body.input.flags, camel);
    });
    if (duplicatesSecretAlias) {
      return reply.code(400).send({ ok: false, error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', { details: { field: 'flags' } }) });
    }
    const commandFlags = { ...body.input.flags };
    for (const flag of declaredFlags) {
      const camel = camelCaseFlagName(flag.name);
      const present = Object.hasOwn(commandFlags, flag.name) ? flag.name : camel;
      const supplied = commandFlags[present];
      if (supplied === undefined) { continue; }
      if (flag.type === 'boolean' && typeof supplied !== 'boolean') { return reply.code(400).send({ ok: false, error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', { details: { field: `flags.${flag.name}` } }) }); }
      if (flag.type === 'string' && typeof supplied !== 'string') { return reply.code(400).send({ ok: false, error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', { details: { field: `flags.${flag.name}` } }) }); }
      if (flag.type === 'number') {
        const parsed = typeof supplied === 'number' ? supplied : typeof supplied === 'string' && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(supplied.trim()) ? Number(supplied) : Number.NaN;
        if (!Number.isFinite(parsed)) { return reply.code(400).send({ ok: false, error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', { details: { field: `flags.${flag.name}` } }) }); }
        commandFlags[present] = parsed;
      }
      if (flag.type === 'array' && (!Array.isArray(supplied) || supplied.some((part) => typeof part !== 'string'))) { return reply.code(400).send({ ok: false, error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', { details: { field: `flags.${flag.name}` } }) }); }
      if (flag.type === 'string' && flag.choices && typeof supplied === 'string' && !flag.choices.includes(supplied)) { return reply.code(400).send({ ok: false, error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', { details: { field: `flags.${flag.name}` } }) }); }
    }

    const requestId = body.requestId;
    const { callerIdentity, localMode, isExplicitSecured, simulatedPermissions } =
      await resolveRestPluginCallerFromPlatform(platform, request.headers, options.projectId, {
        treatForwardedHeadersAsSecured: true,
      });

    if (isExplicitSecured && !callerIdentity) {
      return reply.code(401).send({
        ok: false,
        error: createErrorEnvelope('KB_AUTH_REQUIRED', {
          correlationId: requestId,
          details: {
            gatewayUrl: process.env.GATEWAY_PUBLIC_URL ?? process.env.KB_GATEWAY_URL ?? '<url>',
          },
        }),
      });
    }

    if (isExplicitSecured || simulatedPermissions !== undefined) {
      const effectiveCallerPerms = callerIdentity?.permissions ?? [];
      const accessPermission = pluginAccessPermissionId(body.pluginId);
      if (!permissionSetAllows(effectiveCallerPerms, accessPermission)) {
        return reply.code(403).send({
          ok: false,
          error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
            correlationId: requestId,
            details: { permission: accessPermission },
          }),
        });
      }
      for (const rawRequired of getSurfaceRequiredPermissions(declared)) {
        let canonicalRequired: string;
        try {
          canonicalRequired = resolvePluginPermissionId(body.pluginId, rawRequired);
        } catch (err) {
          return reply.code(400).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
              message: err instanceof Error ? err.message : 'Invalid command permission requirement.',
              correlationId: requestId,
            }),
          });
        }
        if (!permissionSetAllows(effectiveCallerPerms, canonicalRequired)) {
          return reply.code(403).send({
            ok: false,
            error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
              correlationId: requestId,
              details: { permission: canonicalRequired },
            }),
          });
        }
      }
    }

    const executionId = `project-${randomUUID()}`;
    const startedAt = Date.now();
    const controller = new AbortController();
    const onResponseClose = () => {
      if (!reply.raw.writableFinished) { controller.abort(new Error('Client disconnected')); }
    };
    reply.raw.once('close', onResponseClose);
    const root = await realpath(entry.pluginRoot);
    const handlerParts = declared.handler.split('#');
    const declaredHandler = handlerParts[0] ?? '';
    if (!declaredHandler || path.isAbsolute(declaredHandler)) {
      reply.raw.off('close', onResponseClose);
      return reply.code(400).send({ ok: false, error: createErrorEnvelope('KB_PLUGIN_CONTRACT_VIOLATION', { details: { command: body.commandPath, plugin: body.pluginId } }) });
    }
    const candidateHandler = declaredHandler.startsWith('dist/')
      ? path.resolve(root, declaredHandler)
      : path.resolve(root, 'dist', declaredHandler.replace(/^\.\//, ''));
    let handlerPath: string;
    try { handlerPath = await realpath(candidateHandler); }
    catch {
      reply.raw.off('close', onResponseClose);
      return reply.code(404).send({ ok: false, error: createErrorEnvelope('KB_PLUGIN_CONTRACT_VIOLATION', { details: { command: body.commandPath, plugin: body.pluginId } }) });
    }
    if (!containedPath(root, handlerPath)) {
      reply.raw.off('close', onResponseClose);
      return reply.code(400).send({ ok: false, error: createErrorEnvelope('KB_PLUGIN_CONTRACT_VIOLATION', { details: { command: body.commandPath, plugin: body.pluginId } }) });
    }

    const declaredPermissions = getHandlerPermissions(entry.manifest as ManifestV3, 'cli', body.commandPath);
    const tenantId = callerIdentity?.tenantId;
    const governanceGrants =
      isExplicitSecured || simulatedPermissions !== undefined || hasForwardedIdentityHeaders(request.headers)
        ? callerIdentity?.permissions
        : localMode
          ? callerIdentity?.permissions
          : undefined;
    const permissions = restrictAnalyticsReadPermissions(
      restrictActivityPermissions(declaredPermissions, governanceGrants),
      governanceGrants,
    );
    const permissionTimeouts = [entry.manifest.permissions?.quotas?.timeoutMs, permissions.quotas?.timeoutMs]
      .filter((value): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0);
    const permissionTimeoutMs = Math.min(...permissionTimeouts, MAX_TIMEOUT_MS);
    const descriptor: PluginContextDescriptor = {
      hostType: 'cli',
      pluginId: body.pluginId,
      projectId: options.projectId,
      ...(tenantId ? { tenantId } : {}),
      ...(callerIdentity?.userId ? { userId: callerIdentity.userId } : {}),
      ...(callerIdentity?.caller ? { caller: callerIdentity.caller } : {}),
      mode: callerIdentity?.mode ?? (isExplicitSecured ? 'secured' : 'local'),
      pluginVersion: entry.manifest.version,
      configSection: entry.manifest.configSection,
      permissions,
      requestId,
      executionId,
      hostContext: { host: 'cli', binaryName: 'kb', argv: body.input.argv, flags: commandFlags },
    };
    const secrets = (declaredFlags.flatMap((flag) => {
      if (!flag.secret) { return []; }
      const camel = camelCaseFlagName(flag.name);
      const value = commandFlags[flag.name] ?? commandFlags[camel];
      return typeof value === 'string' ? [value] : Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
    })).filter(Boolean);
    const pluginEnvironment = { ...process.env };
    delete pluginEnvironment[PROJECT_RUNTIME_TOKEN_ENV];
    const executionRequest: ExecutionRequest = {
      executionId,
      descriptor,
      pluginRoot: root,
      handlerRef: path.relative(root, handlerPath),
      exportName: handlerParts[1] || 'default',
      input: { argv: body.input.argv, flags: commandFlags },
      env: pluginEnvironment,
      platformRoot: options.platformRoot,
      timeoutMs: Math.min(body.timeoutMs ?? permissionTimeoutMs, permissionTimeoutMs),
      workspace: { cwd: executionCwd },
      context: { commandPath: body.commandPath, sensitiveValues: secrets },
    };

    if (controller.signal.aborted || reply.raw.destroyed) { return reply; }
    reply.hijack();
    reply.raw.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Transfer-Encoding': 'chunked', 'Cache-Control': 'no-cache', 'X-Execution-Id': executionId });
    reply.raw.flushHeaders();
    writeEvent(reply, { type: 'execution:output', requestId, executionId, stream: 'stderr', data: `Executing ${body.pluginId} ${body.commandPath} in project runtime\n`, timestamp: Date.now() });

    const billingProjectId =
      options.projectId === '_platform' || options.projectId === '_org'
        ? '_org'
        : options.projectId;
    executionBillingRegistry.register(executionId, {
      installationId: process.env.KB_INSTALLATION_ID ?? 'default',
      mode: descriptor.mode ?? (isExplicitSecured ? 'secured' : 'local'),
      tenantId: tenantId ?? 'local',
      projectId: billingProjectId,
      subjectKind: callerIdentity?.caller?.principalType === 'platform-app'
        ? 'app'
        : callerIdentity?.caller?.principalType === 'automation'
          ? 'automation'
          : callerIdentity?.userId
            ? 'user'
            : 'service',
      subjectId: callerIdentity?.userId ?? body.pluginId,
      credentialKind: callerIdentity?.caller?.principalType === 'platform-app'
        ? 'app'
        : callerIdentity?.caller?.principalType === 'automation'
          ? 'automation'
          : callerIdentity?.caller?.principalType === 'pat'
            ? 'pat'
            : callerIdentity?.userId
              ? 'user'
              : 'local',
      credentialId: callerIdentity?.userId ?? body.pluginId,
      executingPluginId: body.pluginId,
      executionId,
      operationId: requestId,
      fundingClass: 'caller',
      settlementOwner: true,
    });

    try {
      const result = await withProcessSensitiveValues(secrets, () => platform.executionBackend.execute(executionRequest, {
        signal: controller.signal,
        uiPromptHint: 'This command needs interactive input. Run it in a supported local interactive context.',
        onLog: (entry) => {
          const data = entry.message.includes('\r') || entry.message.endsWith('\n') ? entry.message : `${entry.message}\n`;
          writeEvent(reply, { type: 'execution:output', requestId, executionId, stream: entry.stream, data: redactSecrets(data, secrets), timestamp: Date.now() });
        },
      }));
      if (controller.signal.aborted) {
        platform.logger.info('plugin.command.executed', {
          origin: 'platform',
          event: 'plugin.command.executed',
          outcome: 'cancelled',
          actorId: callerIdentity?.userId ?? 'local-admin',
          actorType: callerIdentity?.userId ? 'user' : 'local',
          executorType: 'plugin',
          executorId: body.pluginId,
          tenantId,
          projectId: options.projectId,
          pluginId: body.pluginId,
          targetType: 'plugin-command',
          targetId: body.commandPath,
          requestId,
          executionId,
          durationMs: Date.now() - startedAt,
        });
        writeEvent(reply, { type: 'execution:cancelled', requestId, executionId, reason: 'user', durationMs: Date.now() - startedAt });
        writeEvent(reply, { type: 'execution:done', requestId, executionId, exitCode: 130, durationMs: Date.now() - startedAt });
      } else if (result.ok) {
        platform.logger.info('plugin.command.executed', {
          origin: 'platform',
          event: 'plugin.command.executed',
          outcome: 'success',
          actorId: callerIdentity?.userId ?? 'local-admin',
          actorType: callerIdentity?.userId ? 'user' : 'local',
          executorType: 'plugin',
          executorId: body.pluginId,
          tenantId,
          projectId: options.projectId,
          pluginId: body.pluginId,
          targetType: 'plugin-command',
          targetId: body.commandPath,
          requestId,
          executionId,
          durationMs: Date.now() - startedAt,
        });
        writeEvent(reply, { type: 'execution:done', requestId, executionId, exitCode: 0, durationMs: Date.now() - startedAt, metadata: { result: redactSecrets(result.data ?? null, secrets), executionOwner: 'project-runtime', projectId: options.projectId, executionMode: platform.executionBackend.executionMode } });
      } else {
        platform.logger.warn('plugin.command.executed', {
          origin: 'platform',
          event: 'plugin.command.executed',
          outcome: 'failure',
          actorId: callerIdentity?.userId ?? 'local-admin',
          actorType: callerIdentity?.userId ? 'user' : 'local',
          executorType: 'plugin',
          executorId: body.pluginId,
          tenantId,
          projectId: options.projectId,
          pluginId: body.pluginId,
          targetType: 'plugin-command',
          targetId: body.commandPath,
          errorCode: result.error.envelope.code,
          requestId,
          executionId,
          durationMs: Date.now() - startedAt,
        });
        writeEvent(reply, { type: 'execution:error', requestId, executionId, error: redactSecrets(result.error.envelope, secrets) });
        writeEvent(reply, { type: 'execution:done', requestId, executionId, exitCode: 1, durationMs: Date.now() - startedAt });
      }
    } catch (error) {
      if (controller.signal.aborted) {
        writeEvent(reply, { type: 'execution:cancelled', requestId, executionId, reason: 'user', durationMs: Date.now() - startedAt });
        writeEvent(reply, { type: 'execution:done', requestId, executionId, exitCode: 130, durationMs: Date.now() - startedAt });
      } else {
        writeEvent(reply, { type: 'execution:error', requestId, executionId, error: createErrorEnvelope('KB_RUNTIME_UNEXPECTED', { correlationId: requestId }) });
        writeEvent(reply, { type: 'execution:done', requestId, executionId, exitCode: 1, durationMs: Date.now() - startedAt });
      }
    } finally {
      executionBillingRegistry.delete(executionId);
      reply.raw.off('close', onResponseClose);
      if (!reply.raw.writableEnded) { reply.raw.end(); }
    }
  });
}
