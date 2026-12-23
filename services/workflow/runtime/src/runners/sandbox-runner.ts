/**
 * @module @kb-labs/workflow-runtime/runners/sandbox-runner
 *
 * V3 SandboxRunner - executes plugin handlers using platform ExecutionBackend.
 *
 * This runner is for steps that specify `uses: "plugin:..."` or `uses: "command:..."`.
 * It delegates execution to the platform's unified ExecutionBackend instead of
 * implementing custom plugin execution logic.
 *
 * ## Integration Pattern (REST API-style)
 *
 * Instead of resolving plugins inline inside the runner, we:
 * 1. Accept ExecutionBackend from platform (via options)
 * 2. Build ExecutionRequest with PluginContextDescriptor
 * 3. Call backend.execute() - platform handles the rest
 *
 * This matches the REST API pattern where execution is delegated to the platform layer.
 *
 * @example
 * ```typescript
 * const runner = new SandboxRunner({
 *   backend: platform.executionBackend,
 *   cliApi, // For plugin resolution
 * });
 *
 * const result = await runner.execute({
 *   spec: { uses: 'plugin:release-manager/create-release', with: { version: '1.0.0' } },
 *   context: stepContext,
 * });
 * ```
 */

import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import type { StepSpec } from '@kb-labs/workflow-contracts'
import { summarizeWorkflowInput } from '../input-log'
import type {
  ExecutionBackend,
  ExecutionRequest,
  PluginContextDescriptor,
  HostContext,
} from '@kb-labs/plugin-execution'
import type { PermissionSpec } from '@kb-labs/plugin-contracts'
import { getHandlerPermissions, getSurfaceRequiredPermissions } from '@kb-labs/plugin-contracts'
import { resolvePluginPermissionId } from '@kb-labs/core-contracts'
import type { IEntityRegistry } from '@kb-labs/plugin-contracts'
import type {
  Runner,
  StepExecutionRequest,
  StepExecutionResult,
} from '../types'
import { toWorkflowOutputs } from './output-normalizer.js'
import { redactSensitiveText, type IAnalytics, type ILogger } from '@kb-labs/core-platform'
import { classifyFailure } from '@kb-labs/core-retry'

function getCapturedCommandOutputs(data: unknown, secrets: Record<string, string>): Record<string, unknown> | undefined {
  if (!data || typeof data !== 'object') { return undefined }

  const { stdout, stderr, exitCode } = data as Record<string, unknown>
  const sensitiveValues = Object.values(secrets)
  const outputs: Record<string, unknown> = {}
  if (typeof stdout === 'string') { outputs.stdout = redactSensitiveText(stdout, sensitiveValues) }
  if (typeof stderr === 'string') { outputs.stderr = redactSensitiveText(stderr, sensitiveValues) }
  if (typeof exitCode === 'number') { outputs.exitCode = exitCode }
  return Object.keys(outputs).length ? outputs : undefined
}

export interface SandboxRunnerOptions {
  /**
   * Platform ExecutionBackend (REQUIRED).
   * Obtained from platform.executionBackend.
   */
  backend: ExecutionBackend

  /**
   * CLI API for plugin resolution (REQUIRED).
   * Needed to resolve plugin IDs to plugin roots and handler paths.
   */
  cliApi: IEntityRegistry

  /**
   * Workspace root directory.
   * Default: process.cwd()
   */
  workspaceRoot?: string

  /** Installed KB Labs platform root, separate from the project workspace. */
  platformRoot?: string

  /**
   * Default timeout for plugin execution (ms).
   * Default: 120000 (2 minutes)
   */
  defaultTimeout?: number

  /**
   * Platform analytics adapter (OPTIONAL)
   */
  analytics?: IAnalytics
}

export type StepRbacTarget =
  | { readonly kind: 'plugin'; readonly pluginId: string; readonly requiredPermissions: readonly string[] }
  | { readonly kind: 'builtin'; readonly builtinId: string }
  | { readonly kind: 'unresolved' }

interface PluginCommandResolution {
  pluginId: string
  pluginVersion: string
  pluginRoot: string
  handler: string
  input: unknown
  permissions: PermissionSpec
  configSection?: string
  workspace?: string
}

/**
 * SandboxRunner - V3 implementation using platform ExecutionBackend.
 *
 * Executes plugin handlers through the unified execution layer.
 * Supports both `uses: "plugin:id/handler"` and `uses: "command:name"` syntax.
 */
export class SandboxRunner implements Runner {
  private readonly backend: ExecutionBackend
  private readonly cliApi: IEntityRegistry
  private readonly workspaceRoot: string
  private readonly platformRoot?: string
  private readonly defaultTimeout: number
  private readonly analytics?: IAnalytics
  private readonly logger?: ILogger

  constructor(options: SandboxRunnerOptions) {
    this.backend = options.backend
    this.cliApi = options.cliApi
    this.workspaceRoot = options.workspaceRoot ?? process.cwd()
    this.platformRoot = options.platformRoot ?? process.env.KB_PLATFORM_ROOT
    this.defaultTimeout = options.defaultTimeout ?? 120000 // 2 minutes
    this.analytics = options.analytics
  }

  async execute(request: StepExecutionRequest): Promise<StepExecutionResult> {
    const { spec, context, signal } = request
    const startTime = Date.now()

    // Early validation
    if (signal?.aborted) {
      return buildCancelledResult(signal)
    }

    if (!spec.uses) {
      return this.buildValidationError(context, 'Sandbox runner requires "uses" field to specify plugin handler')
    }

    // Resolve plugin handler
    const resolution = await this.tryResolveCommand(spec, request, context)
    if (!resolution.ok) {
      return resolution.error
    }

    // Log which resolver was used — useful for debugging "why did this run as CLI adapter?"
    const resolverType = spec.uses!.startsWith('plugin:') ? 'plugin' : spec.uses!.startsWith('command:') ? 'command' : 'builtin'
    context.logger.debug('[runner] Resolved handler', {
      stepId: context.stepId,
      resolverType,
      uses: spec.uses,
      pluginId: resolution.value.pluginId,
      handler: resolution.value.handler,
    })

    // Execute plugin via backend
    const executionRequest = this.buildExecutionRequest(resolution.value, request, context)

    context.logger.info('Executing plugin handler', {
      stepId: context.stepId,
      pluginId: resolution.value.pluginId,
      handler: resolution.value.handler,
      executionId: executionRequest.executionId,
      // Keep environment keys and secret markers, but omit all environment values.
      handlerInput: summarizeWorkflowInput(
        resolution.value.input as Record<string, unknown>,
        Object.keys(context.secrets),
      ),
    })

    // Track plugin execution started
    this.analytics?.track('workflow.sandbox.execution.started', {
      stepId: context.stepId,
      pluginId: resolution.value.pluginId,
      handler: resolution.value.handler,
      uses: spec.uses,
    }).catch(() => {})

    const result = await this.backend.execute(executionRequest, {
      signal,
      onLog: context.onLog,
      onLoggerLog: context.onLoggerLog,
      onProcessStarted: context.onProcessStarted,
    })
    const duration = Date.now() - startTime

    // Log result and track analytics
    if (result.ok) {
      context.logger.info('Plugin handler succeeded', {
        stepId: context.stepId,
        pluginId: resolution.value.pluginId,
        handler: resolution.value.handler,
        executionId: executionRequest.executionId,
        durationMs: duration,
        outputKeys: result.data && typeof result.data === 'object' ? Object.keys(result.data as object) : [],
      })
      this.analytics?.track('workflow.sandbox.execution.completed', {
        stepId: context.stepId,
        pluginId: resolution.value.pluginId,
        handler: resolution.value.handler,
        durationMs: duration,
      }).catch(() => {})
    } else {
      context.logger.error('Plugin handler failed', {
        stepId: context.stepId,
        pluginId: resolution.value.pluginId,
        handler: resolution.value.handler,
        executionId: executionRequest.executionId,
        correlationId: executionRequest.descriptor.requestId,
        durationMs: duration,
        errorCode: result.error?.code,
        errorMessage: result.error?.message,
        // Keep handler diagnostics on the same secret-free input projection.
        handlerInput: summarizeWorkflowInput(
          resolution.value.input as Record<string, unknown>,
          Object.keys(context.secrets),
        ),
      })
      this.analytics?.track('workflow.sandbox.execution.failed', {
        stepId: context.stepId,
        pluginId: resolution.value.pluginId,
        handler: resolution.value.handler,
        errorCode: result.error?.code,
        errorMessage: result.error?.message,
        durationMs: duration,
      }).catch(() => {})
    }

    // Map backend result to step result
    return this.mapExecutionResult(result, executionRequest.executionId, context, signal)
  }

  /**
   * Validate step spec and build error result if invalid
   */
  private buildValidationError(context: StepExecutionRequest['context'], message: string): StepExecutionResult {
    context.logger.error('SandboxRunner validation failed', { stepId: context.stepId, message })
    return {
      status: 'failed',
      error: { message, code: 'INVALID_STEP' },
    }
  }

  /**
   * Try to resolve command, returning result wrapper
   */
  private async tryResolveCommand(
    spec: StepSpec,
    request: StepExecutionRequest,
    context: StepExecutionRequest['context']
  ): Promise<{ ok: true; value: PluginCommandResolution } | { ok: false; error: StepExecutionResult }> {
    try {
      const resolution = await this.resolveCommand(spec, request)
      return { ok: true, value: resolution }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to resolve plugin command'
      context.logger.error('Plugin command resolution failed', {
        stepId: context.stepId,
        uses: spec.uses,
        error: message,
      })
      return {
        ok: false,
        error: {
          status: 'failed',
          error: { message, code: 'COMMAND_RESOLUTION_FAILED' },
        },
      }
    }
  }

  /**
   * Build ExecutionRequest from resolved command
   */
  private buildExecutionRequest(
    resolution: PluginCommandResolution,
    request: StepExecutionRequest,
    context: StepExecutionRequest['context']
  ): ExecutionRequest {
    const requestId = context.trace?.traceId ?? randomUUID()
    const traceId = context.trace?.traceId ?? requestId
    const executionId = `exec_${context.stepId}_${Date.now()}_${randomUUID().slice(0, 8)}`
    const spanId = executionId
    const invocationId = executionId
    const hostContext: HostContext = {
      host: 'workflow',
      ...(context.activityId ? { activityId: context.activityId } : {}),
      workflowId: context.runId,
      runId: context.runId,
      jobId: context.jobId,
      stepId: context.stepId,
      attempt: context.attempt,
      input: resolution.input,
    }

    const descriptor: PluginContextDescriptor = {
      hostType: 'workflow',
      ...(context.projectId ? { projectId: context.projectId } : {}),
      ...(context.tenantId ? { tenantId: context.tenantId } : {}),
      ...(context.mode ? { mode: context.mode } : {}),
      ...(context.caller ? { caller: context.caller } : {}),
      ...(context.caller?.userId ? { userId: context.caller.userId } : {}),
      pluginId: resolution.pluginId,
      pluginVersion: resolution.pluginVersion,
      requestId,
      permissions: resolution.permissions,
      hostContext,
      configSection: resolution.configSection, // For useConfig() auto-detection
    }
    Object.assign(descriptor as unknown as Record<string, unknown>, {
      traceId,
      spanId,
      invocationId,
      executionId,
    })

    const executionWorkspace = request.spec.uses?.startsWith('command:')
      ? context.env['KB_WORKSPACE_ROOT'] ?? request.workspace
      : resolution.workspace ?? request.workspace;

    return {
      executionId,
      descriptor,
      pluginRoot: resolution.pluginRoot,
      handlerRef: resolution.handler,
      input: resolution.input,
      workspace: executionWorkspace
        ? {
            type: 'local',
            cwd: executionWorkspace,
          }
        : undefined,
      timeoutMs: request.spec.timeoutMs ?? this.defaultTimeout,
      target: request.target,
      // Pass loggerOverride so InProcessBackend can use it as ctx.logger base.
      // Allows hosts (e.g. workflow daemon stepLogger) to write to SQLite with workflow context.
      // See: services/workflow/docs/adr/0019-log-stream-separation.md
      context: context.loggerOverride
        ? { loggerOverride: context.loggerOverride }
        : undefined,
    }
  }

  /**
   * Map ExecutionResult to StepExecutionResult
   */
  // eslint-disable-next-line sonarjs/cognitive-complexity -- Result mapping logic: handles success/failure/cancelled states, conditional stdout/stderr logging, debug metadata extraction, and error code translation
  private mapExecutionResult(
    result: Awaited<ReturnType<ExecutionBackend['execute']>>,
    executionId: string,
    context: StepExecutionRequest['context'],
    signal?: AbortSignal
  ): StepExecutionResult {
    if (result.ok) {
      // Include stdout/stderr in completion log if present
      const data = result.data as Record<string, unknown> | null | undefined;

      // DEBUG: Log what we received
      context.logger.debug('mapExecutionResult received data', {
        stepId: context.stepId,
        executionId,
        dataType: typeof data,
        dataKeys: data && typeof data === 'object' ? Object.keys(data) : [],
        hasStdout: !!(data && typeof data === 'object' && data.stdout),
        hasStderr: !!(data && typeof data === 'object' && data.stderr),
      });

      const logMeta: Record<string, unknown> = {
        stepId: context.stepId,
        executionId,
        executionTimeMs: result.executionTimeMs,
      };

      // Add stdout/stderr to log metadata if available
      if (data && typeof data === 'object') {
        if (data.stdout) {logMeta.stdout = data.stdout;}
        if (data.stderr) {logMeta.stderr = data.stderr;}
        if (data.exitCode !== undefined) {logMeta.exitCode = data.exitCode;}
      }

      context.logger.info('Plugin handler completed', logMeta);

      // If handler returned ok: false in its output data, treat as step failure.
      // This covers shell steps that return {ok: false, exitCode: N} without throwing.
      const commandFailed = data && typeof data === 'object' && (
        data.ok === false || (typeof data.exitCode === 'number' && data.exitCode !== 0)
      )
      if (commandFailed) {
        const returnedError = data.error && typeof data.error === 'object'
          ? data.error as Record<string, unknown>
          : undefined
        const outputs = getCapturedCommandOutputs(data, context.secrets)
        const diagnostic = [outputs?.stderr, outputs?.stdout]
          .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
          .map((value) => value.slice(-500))
          .join('\n')
        const message = typeof returnedError?.message === 'string'
          ? returnedError.message
          : `Step handler reported failure (exitCode: ${data.exitCode ?? 'unknown'})${diagnostic ? `: ${diagnostic}` : ''}`
        const failure = classifyFailure(
          data.error && typeof data.error === 'object'
            ? data.error
            : { message, kind: 'command', code: 'COMMAND_FAILED' },
          { source: 'command' },
        )
        context.logger.error('Plugin handler reported failure via ok:false', {
          stepId: context.stepId,
          exitCode: data.exitCode,
          stderr: data.stderr,
        });
        return {
          status: 'failed',
          error: {
            message,
            code: typeof returnedError?.code === 'string' ? returnedError.code : 'HANDLER_REPORTED_FAILURE',
            hint: typeof returnedError?.hint === 'string' ? returnedError.hint : undefined,
            details: returnedError?.details && typeof returnedError.details === 'object'
              ? returnedError.details as Record<string, unknown>
              : undefined,
            diagnostics: Array.isArray(returnedError?.diagnostics) ? returnedError.diagnostics : undefined,
          },
          outputs,
          failure,
        }
      }

      return {
        status: 'success',
        outputs: toWorkflowOutputs(result.data),
      }
    }

    // Check if cancelled
    if (signal?.aborted || result.error?.code === 'ABORTED') {
      return buildCancelledResult(signal, result.error)
    }

    if (result.error?.code === 'KB_RUNTIME_TIMEOUT') {
      context.logger.error('Step timed out', {
        stepId: context.stepId,
        executionId,
        timeoutMs: (signal as AbortSignal & { timeoutMs?: number } | undefined)?.timeoutMs,
        durationMs: result.executionTimeMs,
        errorCode: result.error?.code,
      })
    } else {
      context.logger.error('Plugin handler failed', {
        stepId: context.stepId,
        executionId,
        error: result.error?.message,
        code: result.error?.code,
      })
    }

    return {
      status: 'failed',
      error: {
        message: result.error?.message ?? 'Plugin execution failed',
        code: result.error?.code ?? 'UNKNOWN_ERROR',
        hint: result.error?.hint,
        details: result.error?.details,
        diagnostics: result.error?.diagnostics,
      },
      outputs: getCapturedCommandOutputs(result.data, context.secrets),
      failure: classifyFailure(result.error, {
        source: result.error?.code === 'WORKFLOW_SHELL_COMMAND_FAILED' ? 'command' : 'execution',
        phase: 'response',
      }),
    }
  }

  /**
   * Inspect a step's manifest target and required RBAC permissions BEFORE execution (`S-402.7`, `S-403.7`).
   */
  inspectStepRbacTarget(spec: StepSpec): StepRbacTarget {
    const uses = spec.uses
    if (!uses) {
      return { kind: 'unresolved' }
    }
    if (uses.startsWith('builtin:')) {
      return { kind: 'builtin', builtinId: uses }
    }

    const snapshot = this.cliApi.snapshot()
    const manifests = snapshot.manifests ?? []

    if (uses.startsWith('plugin:')) {
      const pluginRef = uses.slice('plugin:'.length)
      const parts = pluginRef.split('/')
      let pluginId: string
      let handlerParts: string[]
      if (parts[0]?.startsWith('@') && parts.length >= 3) {
        pluginId = `${parts[0]}/${parts[1]}`
        handlerParts = parts.slice(2)
      } else {
        pluginId = parts[0] ?? ''
        handlerParts = parts.slice(1)
      }
      const handlerName = handlerParts.join('/')
      const entry = manifests.find(
        (m) => m.pluginId === pluginId || m.pluginId.endsWith(`/${pluginId}`),
      )
      if (!entry) {
        return { kind: 'plugin', pluginId: pluginId || uses, requiredPermissions: [] }
      }
      const handler = (entry.manifest.workflows?.handlers ?? []).find(
        (h: { id: string }) => h.id === handlerName,
      )
      const requiredPermissions = handler
        ? getSurfaceRequiredPermissions(handler).map((p) =>
            resolvePluginPermissionId(entry.pluginId, p),
          )
        : []
      return {
        kind: 'plugin',
        pluginId: entry.pluginId,
        requiredPermissions,
      }
    }

    if (uses.startsWith('command:')) {
      const commandName = uses.slice('command:'.length)
      for (const entry of manifests) {
        const command = (entry.manifest.cli?.commands ?? []).find((c) => c.path === commandName)
        if (command) {
          const requiredPermissions = getSurfaceRequiredPermissions(command).map((p) =>
            resolvePluginPermissionId(entry.pluginId, p),
          )
          return {
            kind: 'plugin',
            pluginId: entry.pluginId,
            requiredPermissions,
          }
        }
      }
      return { kind: 'unresolved' }
    }

    const explicitJobPrefix = uses.startsWith('job:')
    if (!explicitJobPrefix && uses.startsWith('workflow:')) {
      return { kind: 'unresolved' }
    }
    const ref = explicitJobPrefix ? uses.slice('job:'.length) : uses
    const sep = ref.lastIndexOf(':')
    if (sep > 0 && sep < ref.length - 1) {
      const pluginId = ref.slice(0, sep)
      const jobId = ref.slice(sep + 1)
      const entry = manifests.find(
        (m) => m.pluginId === pluginId || m.pluginId.endsWith(`/${pluginId}`),
      )
      if (entry) {
        const handler = (entry.manifest.jobs?.handlers ?? []).find((h) => h.id === jobId)
        const cronSchedule = (entry.manifest.cron?.schedules ?? []).find(
          (s) => s.id === jobId || s.job?.type === jobId,
        )
        const rawPerms = [
          ...(handler ? getSurfaceRequiredPermissions(handler) : []),
          ...(cronSchedule ? getSurfaceRequiredPermissions(cronSchedule) : []),
        ]
        const requiredPermissions = [
          ...new Set(rawPerms.map((p) => resolvePluginPermissionId(entry.pluginId, p))),
        ]
        return {
          kind: 'plugin',
          pluginId: entry.pluginId,
          requiredPermissions,
        }
      }
    }

    return { kind: 'unresolved' }
  }

  /**
   * Resolve command reference to plugin handler.
   *
   * Supports three formats:
   * - `plugin:id/handler` - workflow handler (native)
   * - `command:name` - CLI command (via adapter)
   * - `builtin:shell` - built-in shell execution
   * - `builtin:workspace-patch` - handled by the workflow worker
   */
  private async resolveCommand(
    spec: StepSpec,
    request: StepExecutionRequest,
  ): Promise<PluginCommandResolution> {
    const uses = spec.uses!
    const input = spec.with ?? {}

    if (uses.startsWith('plugin:')) {
      return this.resolvePluginHandler(uses, input)
    }

    if (uses.startsWith('command:')) {
      return this.resolveCLICommand(uses, input, request)
    }

    if (uses === 'builtin:shell') {
      // Use worktree root from context.env (set by worker.ts), not request.workspace (platform root).
      // Scripts that cd into KB_WORKSPACE_ROOT need the worktree, not the platform directory.
      return this.resolveBuiltinShell(
        spec,
        request.context.env['KB_WORKSPACE_ROOT'] ?? request.workspace,
        request.context.env,
      )
    }

    if (uses === 'builtin:approval' || uses === 'builtin:gate' || uses === 'builtin:workspace-patch') {
      throw new Error(`${uses} is handled by the workflow worker, not the sandbox runner`)
    }

    const jobResolution = await this.resolveJobHandler(uses, input, request)
    if (jobResolution) {
      return jobResolution
    }

    throw new Error(`Unsupported uses format: ${uses}. Expected "plugin:...", "command:...", "job:...", or "builtin:shell"`)
  }

  /**
   * Resolve plugin job handler reference.
   * Supports `job:<pluginId>:<jobId>` and `<pluginId>:<jobId>` (emitted by CronDiscovery/JobBroker).
   */
  private async resolveJobHandler(
    uses: string,
    input: unknown,
    request: StepExecutionRequest,
  ): Promise<PluginCommandResolution | null> {
    const explicitJobPrefix = uses.startsWith('job:')
    if (!explicitJobPrefix && (uses.startsWith('builtin:') || uses.startsWith('workflow:'))) {
      return null
    }
    const ref = explicitJobPrefix ? uses.slice('job:'.length) : uses
    const sep = ref.lastIndexOf(':')
    if (sep <= 0 || sep >= ref.length - 1) {
      if (explicitJobPrefix) {
        throw new Error(`Invalid job reference: ${uses}. Expected "job:pluginId:jobId"`)
      }
      return null
    }

    const pluginId = ref.slice(0, sep)
    const jobId = ref.slice(sep + 1)
    const snapshot = this.cliApi.snapshot()
    const entry = snapshot.manifests?.find((m) =>
      m.pluginId === pluginId || m.pluginId.endsWith(`/${pluginId}`)
    )

    if (!entry) {
      if (explicitJobPrefix) {
        throw new Error(`Plugin not found: ${pluginId}`)
      }
      return null
    }

    const jobHandlers = entry.manifest.jobs?.handlers ?? []
    const handler = jobHandlers.find((h) => h.id === jobId)
    if (!handler) {
      throw new Error(`Job handler not found: ${jobId} in plugin ${entry.pluginId}`)
    }

    const cronSchedule = (entry.manifest.cron?.schedules ?? []).find(
      (s) => s.id === jobId || s.job?.type === jobId,
    )
    const permissions: PermissionSpec = {
      ...entry.manifest.permissions,
      ...cronSchedule?.permissions,
      ...handler.permissions,
    }
    const workspace = request.context.env['KB_WORKSPACE_ROOT'] || request.workspace

    return {
      pluginId: entry.pluginId,
      pluginVersion: entry.manifest.version,
      pluginRoot: entry.pluginRoot,
      handler: handler.handler,
      input,
      permissions,
      configSection: entry.manifest.configSection,
      workspace,
    }
  }

  /**
   * Resolve plugin handler reference.
   * Format: `plugin:id/handler` or `plugin:id/path/to/handler`
   */
  private async resolvePluginHandler(
    uses: string,
    input: unknown,
  ): Promise<PluginCommandResolution> {
    const pluginRef = uses.slice('plugin:'.length)
    const parts = pluginRef.split('/')

    // Handle scoped packages: @scope/name/handler → pluginId = "@scope/name", handler = rest
    let pluginId: string
    let handlerParts: string[]
    if (parts[0]?.startsWith('@') && parts.length >= 3) {
      pluginId = `${parts[0]}/${parts[1]}`
      handlerParts = parts.slice(2)
    } else {
      pluginId = parts[0] ?? ''
      handlerParts = parts.slice(1)
    }

    if (!pluginId || handlerParts.length === 0) {
      throw new Error(`Invalid plugin reference: ${uses}. Expected "plugin:id/handler"`)
    }

    const handlerName = handlerParts.join('/')

    // Get plugin manifest from CLI API snapshot
    const snapshot = this.cliApi.snapshot()
    // Match by exact pluginId or by short name (e.g. "quality" matches "@kb-labs/quality")
    const entry = snapshot.manifests?.find((m) =>
      m.pluginId === pluginId || m.pluginId.endsWith(`/${pluginId}`)
    )

    if (!entry) {
      throw new Error(`Plugin not found: ${pluginId}`)
    }

    // Find workflow handler by name
    const workflowHandlers = entry.manifest.workflows?.handlers ?? []
    const handler = workflowHandlers.find((h: { id: string }) => h.id === handlerName)

    if (!handler) {
      throw new Error(`Workflow handler not found: ${handlerName} in plugin ${pluginId}`)
    }

    return {
      pluginId,
      pluginVersion: entry.manifest.version,
      pluginRoot: entry.pluginRoot,
      handler: handler.handler, // File path from manifest
      input,
      permissions: getHandlerPermissions(entry.manifest, 'workflow', handlerName),
      configSection: entry.manifest.configSection,
    }
  }

  /**
   * Resolve CLI command to plugin handler (with adapter).
   *
   * Format: `command:name` (e.g., `command:mind:rag-index`)
   *
   * This uses the CLI Adapter pattern to make CLI commands work in workflow context:
   * - Searches for CLI command in plugin manifests
   * - Wraps workflow input in CLI-compatible format { argv, flags, cwd }
   * - Allows reusing existing CLI commands without writing workflow handlers
   */
  private async resolveCLICommand(
    uses: string,
    input: unknown,
    request: StepExecutionRequest,
  ): Promise<PluginCommandResolution> {
    const commandName = uses.slice('command:'.length)
    const snapshot = this.cliApi.snapshot()
    const workspace = request.context.env['KB_WORKSPACE_ROOT'] || request.workspace

    // Find CLI command in manifests
    for (const entry of snapshot.manifests ?? []) {
      const commands = entry.manifest.cli?.commands ?? []
      const command = commands.find((c) => c.path === commandName)

      if (command) {
        return {
          pluginId: entry.pluginId,
          pluginVersion: entry.manifest.version,
          pluginRoot: entry.pluginRoot,
          handler: command.handler,
          input: this.adaptToCLIFormat(input, workspace || this.workspaceRoot), // CLI Adapter
          permissions: getHandlerPermissions(entry.manifest, 'cli', commandName),
          configSection: entry.manifest.configSection, // For useConfig() auto-detection
          workspace,
        }
      }
    }

    throw new Error(`CLI command not found: ${commandName}`)
  }

  /**
   * CLI Adapter: Convert workflow input to CLI-compatible format.
   *
   * Transforms:
   *   { scope: "default", incremental: true }
   * Into:
   *   { argv: [], flags: { scope: "default", incremental: true }, cwd: "/workspace" }
   *
   * This allows CLI commands to work in workflow context without modification.
   */
  private adaptToCLIFormat(input: unknown, cwd: string): unknown {
    // Keep an explicit cwd in CLI input. The execution request owns the handler workspace.
    if (input && typeof input === 'object' && ('argv' in input || 'flags' in input)) {
      return 'cwd' in input ? input : { ...input, cwd }
    }

    // Adapt workflow input to CLI format
    return {
      argv: [],
      flags: input || {},
      cwd,
    }
  }

  /**
   * Resolve builtin:shell to built-in shell handler.
   *
   * Returns a resolution pointing to the builtin-handlers/shell.js file
   * that will be executed through ExecutionBackend.
   */
  private async resolveBuiltinShell(
    spec: StepSpec,
    workspace?: string,
    env: Record<string, string> = {},
  ): Promise<PluginCommandResolution> {
    // Use import.meta.resolve to find @kb-labs/workflow-steps package
    // This supports ES module exports properly
    // createRequire gives a CJS-style resolver that works both at runtime and in vitest tests
    // (import.meta.resolve is stubbed out in vitest's SSR transform and throws at test time).
    // Resolve via package.json subpath (always CJS-resolvable; strip to get the package root).
    const builtinsPath = createRequire(import.meta.url)
      .resolve('@kb-labs/workflow-steps/package.json')
      .replace(/\/package\.json$/, '')

    // Extract command from spec.with
    const withBlock = (spec.with ?? {}) as Record<string, unknown>
    const command = withBlock.command ?? withBlock.run ?? withBlock.script

    if (typeof command !== 'string') {
      throw new Error(
        'builtin:shell requires "with.command" (or with.run/with.script) to be a string',
      )
    }

    // Build shell handler input.
    // KB_PLATFORM_ROOT: where compiled platform binaries live (command sources).
    // KB_WORKSPACE_ROOT: the worktree/execution context path (where files are).
    // Together these give shell steps an explicit separation of concerns.
    const shellInput = {
      command,
      env: {
        ...(typeof withBlock.env === 'object' ? (withBlock.env as Record<string, string>) : {}),
        ...env,
        ...(this.platformRoot ? { KB_PLATFORM_ROOT: this.platformRoot } : {}),
        ...(workspace ? { KB_WORKSPACE_ROOT: workspace } : {}),
      },
      throwOnError: typeof withBlock.throwOnError === 'boolean' ? withBlock.throwOnError : false,
    }

    return {
      pluginId: '@kb-labs/workflow-steps',
      pluginVersion: '0.1.0',
      pluginRoot: builtinsPath,
      handler: 'dist/shell.js', // Relative path from pluginRoot
      input: shellInput,
      permissions: {
        shell: { allow: ['*'] }, // builtin:shell needs shell access by definition
      },
    }
  }
}

function buildCancelledResult(
  signal?: AbortSignal,
  error?: { message: string },
): StepExecutionResult {
  const reason = error?.message ?? signalReason(signal) ?? 'Step execution cancelled'

  return {
    status: 'cancelled',
    error: {
      message: reason,
      code: 'STEP_CANCELLED',
    },
  }
}

function signalReason(signal?: AbortSignal): string | undefined {
  if (!signal?.aborted) {
    return undefined
  }
  const reason = (signal as AbortSignal & { reason?: unknown }).reason
  if (reason instanceof Error) {
    return reason.message
  }
  if (typeof reason === 'string') {
    return reason
  }
  return undefined
}
