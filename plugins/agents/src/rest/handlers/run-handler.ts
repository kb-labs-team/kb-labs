/**
 * POST /run handler
 *
 * Starts a new agent run via Orchestrator
 */

import { projectToolApprovals } from '../../core/tools/project-tool-approvals.js';
import {
  ThreadAccessProfileStore,
  intersectAccessProfiles,
  isThreadAccessProfileId,
  isToolPermittedByAccessProfile,
  resolveEffectiveThreadProfile,
  wouldWidenAccessProfile,
  type ThreadAccessProfileId,
} from '../../core/tools/access-profile.js';
import {
  assertCliBackendPermitted,
  createCliBackendRunner,
  getBackendCapabilities,
  isAgentBackendId,
  type AgentBackendId,
  type VendorSessionBinding,
} from '../../backends/index.js';
import { isSecuredMode } from './operator-gate.js';
import { skillPromptSections } from '../../core/prompt/skill-prompt.js';
import { effectiveInstructions } from '../../workspace/project-settings.js';
import { createToolConfirmation } from '../../core/tools/tool-policy-runtime.js';
import { getAgentWorkspace, materializeAgentWorkspace, rememberAgentWorkspace } from '../../workspace/agent-workspace.js';
import { PluginError, defineHandler, rethrowForRest, useActivity, useAnalytics, useCache, useConfig, type RestInput, type PluginContextV3 } from '@kb-labs/sdk';
import { SessionManager, createProjectSessionManager, createCoreToolPack, bootstrapAgentSDK, createSessionMemoryBridge } from '../../core/index.js';
import { createDefaultResponseRequirementsSelector } from '../../runtime/index.js';
import { IncrementalTraceWriter, resolveTraceDir } from '../../tracing/index.js';

// Register SDKAgentRunner as the RunnerFactory (idempotent — runs once per process)
bootstrapAgentSDK();
import { AgentSDK } from '../../sdk/index.js';
import { createToolRegistry, validatePath } from '../../tools/index.js';
import type { RunRequest, RunResponse, AgentsPluginConfig, KernelState } from '../../contracts/index.js';
import path from 'node:path';
import fs from 'node:fs';
import {
  AGENTS_WS_BASE_PATH,
  AGENTS_WS_CHANNELS,
  AGENT_ANALYTICS_EVENTS,
} from '../../contracts/index.js';
import { RunManager } from '../run-manager.js';
import { SessionControls } from '../session-controls.js';
import { resolveModelSettings, selectInitialTier, validateTierLimit } from '../model-routing.js';
import type { TurnModelInfo } from '../../contracts/index.js';
import { validateEffort } from '../model-capabilities.js';
import { agentSessionNotFound } from './session-errors.js';
import { createProjectThreadService, type ThreadDelivery } from '../../tools/tools/threads/thread-service.js';
import { createAgentActivityPublisher } from '../../activity/agent-activity.js';
import { ProjectMcpService } from '../../mcp/project-service.js';
import type { MCPToolPack } from '../../mcp/client/mcp-tool-pack.js';
import { publishSession, sessionScope, sessionTransport } from '../session-transport.js';
import { SessionEventPublisher } from '../session-event-publisher.js';

// Internal metadata never comes from the REST body.
const THREAD_DELIVERY = Symbol.for('kb.agents.thread-delivery');
type ThreadDeliveryContext = {
  senderId: string;
  lineage: string[];
  policy: 'ask' | 'auto' | 'full';
  senderProfileId?: ThreadAccessProfileId;
};
type InternalRunInput = RestInput<RunRequest> & { [THREAD_DELIVERY]?: ThreadDeliveryContext };

function withThreadDelivery(input: RestInput<RunRequest>, delivery: ThreadDeliveryContext): InternalRunInput {
  return Object.assign(input, { [THREAD_DELIVERY]: delivery });
}

const FOLLOW_UP_SCOPE_RE = /\b(глубже|подробнее|детал|слишком поверхност|deeper|more depth|details?)\b/i;

function isLikelyFollowUpScopeTask(task: string): boolean {
  return FOLLOW_UP_SCOPE_RE.test(task);
}

function pathExists(dir: string): boolean {
  try {
    return fs.existsSync(dir);
  } catch {
    return false;
  }
}

function scoreRepoFromToolPath(rawPath: string, scores: Map<string, number>): void {
  const p = rawPath.replace(/\\/g, '/');

  // Explicit repo prefix: kb-labs-xxx/...
  const explicit = p.match(/(^|\/)(kb-labs-[^/]+)\//);
  if (explicit?.[2]) {
    scores.set(explicit[2], (scores.get(explicit[2]) ?? 0) + 5);
  }

  // Heuristic by package naming patterns
  if (p.startsWith('packages/')) {
    if (/packages\/agent[-/]/.test(p) || /agent-core|agent-tools|agent-cli|agent-task-runner/.test(p)) {
      scores.set('kb-labs-agents', (scores.get('kb-labs-agents') ?? 0) + 4);
    }
    if (/packages\/mind[-/]/.test(p) || /mind-engine|mind-core/.test(p)) {
      scores.set('kb-labs-mind', (scores.get('kb-labs-mind') ?? 0) + 4);
    }
  }
}

async function inferFollowUpWorkingDir(
  sessionManager: SessionManager,
  sessionId: string,
  baseWorkingDir: string,
): Promise<string | null> {
  const events = await sessionManager.getSessionEvents(sessionId);
  if (!events.length) {
    return null;
  }

  // Find the latest completed run in this session
  const completedRuns = new Set<string>();
  for (const event of events) {
    if (event.type === 'agent:end' && event.runId) {
      completedRuns.add(event.runId);
    }
  }
  const lastRunId = Array.from(completedRuns).at(-1);
  if (!lastRunId) {
    return null;
  }

  const repoScores = new Map<string, number>();
  for (const event of events) {
    if (event.runId !== lastRunId) {
      continue;
    }

    if (event.type === 'tool:start') {
      const input = (event.data?.input as Record<string, unknown> | undefined) ?? {};
      const p1 = input.path;
      const p2 = input.directory;
      if (typeof p1 === 'string') {scoreRepoFromToolPath(p1, repoScores);}
      if (typeof p2 === 'string') {scoreRepoFromToolPath(p2, repoScores);}
    }

    if (event.type === 'tool:end') {
      const metadata = (event.data?.metadata as Record<string, unknown> | undefined) ?? {};
      const p = metadata.path;
      if (typeof p === 'string') {scoreRepoFromToolPath(p, repoScores);}
    }
  }

  const ranked = Array.from(repoScores.entries()).sort((a, b) => b[1] - a[1]);
  const top = ranked[0];
  if (!top || top[1] < 4) {
    return null;
  }

  const inferredDir = path.join(baseWorkingDir, top[0]);
  return pathExists(inferredDir) ? inferredDir : null;
}

const runHandler = defineHandler({
  async execute(
    ctx: PluginContextV3,
    input: RestInput<RunRequest>
  ): Promise<RunResponse> {
    let reservedSession: string | undefined;
    let handedOff = false;
    let mcpPacks: MCPToolPack[] = [];
    const release = () => {
      if (reservedSession) { RunManager.releaseSession(ctx.cwd, reservedSession); reservedSession = undefined; }
    };
    const releaseOnFailure = () => { if (!handedOff) { release(); } };
    try {
    const body = input.body as RunRequest | undefined;

    if (!body?.task) {
      throw new Error('Task is required');
    }
    if (body.mode && body.mode !== 'execute' && body.mode !== 'plan') {
      throw new Error('Unsupported run mode');
    }
    let taskWithAttachments = body.task;
    for (const attachment of body.attachments ?? []) {
      if (!['text/plain', 'text/markdown'].includes(attachment.mimeType) ||
          !attachment.dataUrl.startsWith(`data:${attachment.mimeType};base64,`) ||
          !/^data:text\/(plain|markdown);base64,[A-Za-z0-9+/]*={0,2}$/.test(attachment.dataUrl) ||
          attachment.dataUrl.length > 1_400_000 || typeof attachment.name !== 'string') {
        throw new Error('Unsupported attachment. Only text/plain files up to 1 MB are supported.');
      }
      const content = Buffer.from(attachment.dataUrl.split(',')[1] ?? '', 'base64').toString('utf8');
      taskWithAttachments += `\n\nAttachment: ${attachment.name.slice(0, 200)}\n${content}`;
    }

    const analytics = useAnalytics();
    const track = async (event: string, payload: Record<string, unknown>) => {
      try { await analytics?.track(event, payload); }
      catch (error) { ctx.platform.logger.error(`[run-handler] Analytics unavailable: ${String(error)}`); }
    };
    const runId = RunManager.generateRunId();
    const securedMode = isSecuredMode(ctx);
    const agentsConfig = await useConfig<AgentsPluginConfig>();
    const requestedProfile = body.accessProfileId;
    if (requestedProfile !== undefined && !isThreadAccessProfileId(requestedProfile)) {
      throw new PluginError('Invalid access profile.', 'KB_RUNTIME_INPUT_INVALID', { field: 'accessProfileId' }, 'Choose all, dev, or read-only.');
    }
    const requestedBackend = body.backendId;
    if (requestedBackend !== undefined && !isAgentBackendId(requestedBackend)) {
      throw new PluginError('Invalid execution backend.', 'KB_RUNTIME_INPUT_INVALID', { field: 'backendId' }, 'Choose native or an allowlisted local CLI backend.');
    }
    const policyMode = body.toolPolicy?.mode ?? 'auto';
    const tenantKey = ctx.tenantId ?? 'local';
    const projectKey = ctx.projectId ?? ctx.cwd;
    const profileStore = new ThreadAccessProfileStore(ctx.cwd, { docs: ctx.platform.documentDatabase });

    // Pre-flight CLI backend check BEFORE creating worktrees, sessions, or user turns (`S-413.4`).
    const preflightBackendId: AgentBackendId = requestedBackend ?? agentsConfig?.backends?.default ?? 'native';
    if (preflightBackendId !== 'native') {
      if (!body.sessionId) {
        assertCliBackendPermitted(getBackendCapabilities(preflightBackendId), {
          securedMode,
          mode: body.mode ?? 'execute',
          toolPolicyMode: policyMode,
          accessProfileId: requestedProfile ?? 'all',
        });
      } else if (securedMode) {
        // Early fail-closed block in secured mode before loading session or touching disk.
        assertCliBackendPermitted(getBackendCapabilities(preflightBackendId), {
          securedMode: true,
          mode: body.mode ?? 'execute',
          toolPolicyMode: policyMode,
          accessProfileId: 'all',
        });
      }
    }

    if (body.workspace && (body.workspace.mode !== 'worktree' || body.workingDir)) {
      throw new Error('Select a worktree or a working directory, and provide a supported workspace mode');
    }
    let isolatedWorkspace = !body.sessionId && body.workspace
      ? await materializeAgentWorkspace(ctx.api.workspace, ctx.cwd, runId, body.workspace.sourceRef)
      : undefined;
    const startTime = Date.now();
    const activity = useActivity();
    const activityPublisher = createAgentActivityPublisher(activity, runId);

    // Get or create session
    let sessionId = body.sessionId;
    let workingDir = ctx.cwd;
    if (body.workingDir) {
      const wdCheck = validatePath(ctx.cwd, body.workingDir);
      if (!wdCheck.valid) {
        throw new Error(wdCheck.error ?? 'Invalid working directory: outside project root.');
      }
      workingDir = wdCheck.resolved;
    }
    const sessionStorageDir = ctx.cwd;
    const sessionManager = createProjectSessionManager(ctx);
    if (!sessionId) {
      // Create new session
      const session = await sessionManager.createSession({
        mode: body.mode ?? 'execute',
        task: body.task,
        agentId: body.agentId ?? 'orchestrator',
        workspaceOwnerRunId: isolatedWorkspace?.ownerRunId,
      });
      sessionId = session.id;
      ctx.platform.logger.info(`[run-handler] Created new session ${sessionId}`);
    } else {
      const resolvedSession = await sessionManager.loadSession(sessionId);
      if (!resolvedSession) {
        throw agentSessionNotFound(sessionId);
      }

      if (resolvedSession.workspaceOwnerRunId) {
        isolatedWorkspace = await getAgentWorkspace(resolvedSession.workspaceOwnerRunId, ctx.cwd, sessionId);
        if (!isolatedWorkspace) {
          throw new Error('This chat’s isolated worktree is unavailable. Restore it or start a new chat.');
        }
        if (body.workingDir || (body.workspace && body.workspace.sourceRef !== isolatedWorkspace.baseCommit)) {
          throw new Error('This chat already has an isolated worktree. Start a new chat to choose another workspace.');
        }
      } else if (body.workspace) {
        throw new Error('Choose the workspace when starting a new chat.');
      }

      // Session workingDir is primary source of truth for follow-up runs
      workingDir = body.workingDir ? workingDir : (resolvedSession.workingDir || workingDir);

      // Smart follow-up anchoring: keep depth requests in the same repo/module as previous run
      if (!isolatedWorkspace && !body.workingDir && isLikelyFollowUpScopeTask(body.task)) {
        const inferred = await inferFollowUpWorkingDir(sessionManager, sessionId, resolvedSession.workingDir || ctx.cwd);
        if (inferred && inferred !== workingDir) {
          ctx.platform.logger.info(`[run-handler] Follow-up scope inferred: ${workingDir} -> ${inferred}`);
          workingDir = inferred;
        }
      }

      // Keep session history in its original project even when execution uses a worktree.
      ctx.platform.logger.info(`[run-handler] Continuing session ${sessionId} (workingDir=${workingDir})`);
    }

    if (!RunManager.reserveSession(ctx.cwd, sessionId)) {
      throw new Error('This session already has a running task. Queue the message or stop the current run.');
    }
    reservedSession = sessionId;
    const savedControls = await SessionControls.read(ctx.cwd, sessionId);
    const savedSettings = savedControls.modelSettings;
    const isNewSession = !body.sessionId;
    const trustedProfileRecord = isNewSession ? null : await profileStore.get(tenantKey, projectKey, sessionId);
    const currentEffectiveProfile = isNewSession
      ? (requestedProfile ?? 'all')
      : resolveEffectiveThreadProfile({
          trustedRecord: trustedProfileRecord,
          controlsProfile: savedControls.accessProfileId,
        });
    if (!isNewSession && requestedProfile && wouldWidenAccessProfile(currentEffectiveProfile, requestedProfile)) {
      throw new PluginError(
        `Cannot widen thread access profile from "${currentEffectiveProfile}" to "${requestedProfile}".`,
        'KB_AUTH_FORBIDDEN',
        { permission: 'access-profile:widen' },
        'Start a new chat to use a broader access profile.',
      );
    }
    const threadDelivery = (input as InternalRunInput)[THREAD_DELIVERY];
    let effectiveAccessProfile: ThreadAccessProfileId = isNewSession
      ? (requestedProfile ?? 'all')
      : (requestedProfile ? intersectAccessProfiles(currentEffectiveProfile, requestedProfile) : currentEffectiveProfile);
    if (threadDelivery?.senderProfileId) {
      effectiveAccessProfile = intersectAccessProfiles(effectiveAccessProfile, threadDelivery.senderProfileId);
    }
    if (isNewSession && (effectiveAccessProfile !== 'all' || requestedProfile !== undefined)) {
      await profileStore.set({
        tenantId: tenantKey,
        projectId: projectKey,
        sessionId,
        profileId: effectiveAccessProfile,
      });
      await SessionControls.saveAccessProfileDisplay(ctx.cwd, sessionId, effectiveAccessProfile);
    }

    const effectiveBackendId: AgentBackendId =
      requestedBackend ?? savedControls.backendId ?? agentsConfig?.backends?.default ?? 'native';
    if (effectiveBackendId !== 'native') {
      assertCliBackendPermitted(getBackendCapabilities(effectiveBackendId), {
        securedMode,
        mode: body.mode ?? 'execute',
        toolPolicyMode: policyMode,
        accessProfileId: effectiveAccessProfile,
      });
      await SessionControls.saveBackendId(ctx.cwd, sessionId, effectiveBackendId);
    } else if (isNewSession && requestedBackend === 'native') {
      await SessionControls.saveBackendId(ctx.cwd, sessionId, 'native');
    }

    const settings = resolveModelSettings({
      tier: body.tier ?? savedSettings?.tier,
      effort: body.effort ?? savedSettings?.effort,
    });
    const initial = effectiveBackendId === 'native'
      ? selectInitialTier(settings.tier, body.task)
      : { tier: settings.tier === 'auto' ? 'medium' as const : settings.tier, reason: `backend:${effectiveBackendId}` };
    if (effectiveBackendId === 'native') {
      validateTierLimit(initial.tier, body.maxTier);
      await validateEffort(initial.tier, settings.effort);
      if (body.tier !== undefined || body.effort !== undefined) {
        await SessionControls.saveModelSettings(ctx.cwd, sessionId, settings);
      }
    }
    let modelInfo: TurnModelInfo = { ...initial, effort: settings.effort };
    ctx.platform.logger.info(`[run-handler] Starting run ${runId} (backend=${effectiveBackendId}, profile=${effectiveAccessProfile})`);

    if (isolatedWorkspace) {
      workingDir = isolatedWorkspace.rootPath;
      await rememberAgentWorkspace(isolatedWorkspace, sessionId, runId);
    }

    // Create user turn with task/question
    const userTurn = await sessionManager.createUserTurn(sessionId, body.task, runId, body.clientId, threadDelivery?.senderId);

    // Track run started
    await track(AGENT_ANALYTICS_EVENTS.RUN_STARTED, {
      runId,
      sessionId,
      taskLength: body.task.length,
      tier: initial.tier,
      enableEscalation: body.enableEscalation ?? true,
      responseMode: body.responseMode ?? 'auto',
      verbose: body.verbose ?? false,
    });

    // Create tool registry with standard tools
    // Filesystem tools resolve target paths through symlinks. Use the same
    // canonical root for their containment checks.
    workingDir = await fs.promises.realpath(workingDir);
    const sessionMemory = createSessionMemoryBridge(sessionStorageDir, sessionId);
    const responseRequirementsSelector = createDefaultResponseRequirementsSelector();
    const projectRoot = await fs.promises.realpath(ctx.cwd);
    // Project MCP processes can act on the project checkout. Isolated runs
    // cannot grant that broader scope.
    const mcp = workingDir === projectRoot ? new ProjectMcpService(projectRoot) : undefined;
    const policy = policyMode;
    // Sending to another thread executes in its project checkout. An isolated
    // checkout or read-only profile cannot grant that broader scope to the target.
    const threads = createProjectThreadService({
      root: ctx.cwd, tenantId: ctx.tenantId, currentId: sessionId, runId, lineage: threadDelivery?.lineage,
      ...(workingDir === projectRoot && effectiveAccessProfile !== 'read-only' ? {
        dispatch: (target: string, delivery: ThreadDelivery) =>
          dispatchThreadMessage(ctx, target, delivery, policy, effectiveAccessProfile),
      } : {}),
    });
    const rawHeaders =
      ctx.hostContext &&
      typeof ctx.hostContext === 'object' &&
      'headers' in ctx.hostContext &&
      ctx.hostContext.headers &&
      typeof ctx.hostContext.headers === 'object'
        ? ctx.hostContext.headers
        : undefined;
    const forwardedAuthHeaders: Record<string, string> = {};
    if (rawHeaders) {
      for (const [key, value] of Object.entries(rawHeaders)) {
        const lower = key.toLowerCase();
        if (
          (lower === 'authorization' || lower === 'cookie' || lower === 'x-csrf-token') &&
          typeof value === 'string' &&
          value.trim()
        ) {
          forwardedAuthHeaders[lower] = value;
        }
      }
    }
    const pluginEnableEndpoint = {
      projectId: ctx.projectId,
      ...(process.env.KB_GATEWAY_URL ? { gatewayUrl: process.env.KB_GATEWAY_URL } : {}),
      ...(Object.keys(forwardedAuthHeaders).length > 0 ? { headers: forwardedAuthHeaders } : {}),
    };
    const toolRegistry = createToolRegistry({
      sessionRootDir: projectRoot,
      workingDir,
      securedMode,
      tenantId: ctx.tenantId,
      projectId: ctx.projectId,
      documentDatabase: ctx.platform?.documentDatabase,
      threads,
      mcp,
      pluginEnableEndpoint,
      currentTask: body.task,
      sessionId,
      verbose: body.verbose,
      cache: useCache(),
      sessionMemory,
      responseRequirementsResolver: async ({ task, kernel }: {
        task?: string;
        answer: string;
        kernel: KernelState | null;
      }) =>
        responseRequirementsSelector.select({
          state: kernel,
          messages: [],
          task: task ?? body.task,
        }),
    });

    const finalSessionId = sessionId; // Capture for closure
    const eventPublisher = new SessionEventPublisher(async event => {
      const deltas = await sessionManager.addEvent(finalSessionId, event);
      await publishSession(ctx, finalSessionId, { kind: 'deltas', deltas });
    }, error => ctx.platform.logger.error('[run-handler] Failed to persist session event: ' + String(error)));
    const traceDir = resolveTraceDir(workingDir);
    const traceWriter = new IncrementalTraceWriter(runId, {}, traceDir);

    const publishAgentEvent = (event: import('../../contracts/index.js').AgentEvent) => {
      if (!event.parentAgentId && event.metadata?.modelRouting) {
        modelInfo = event.metadata.modelRouting as TurnModelInfo;
      }
      const enriched = {
        ...event,
        metadata: {
          ...event.metadata,
          modelRouting: event.parentAgentId ? event.metadata?.modelRouting : modelInfo,
        },
      };
      if (enriched.type !== 'llm:stream') { activityPublisher.event(enriched); }
      eventPublisher.publish({
        ...enriched,
        sessionId: finalSessionId,
        runId,
        metadata: {
          ...enriched.metadata,
          sessionId: finalSessionId,
          runId,
          workingDir,
        },
      });
    };

    const approvals = projectToolApprovals(ctx);
    const confirm = createToolConfirmation(activity, () => activityPublisher.getRootId(), {
      projectId: ctx.projectId ?? ctx.cwd, runId, approvals, projectRoot,
    }, (interaction, pending) => eventPublisher.publish({
      type: 'tool:confirmation', runId, sessionId: finalSessionId,
      timestamp: new Date().toISOString(), data: { interaction, pending },
    }));
    let agent: import('../../sdk/index.js').IAgentRunner;

    if (effectiveBackendId !== 'native') {
      const backendCfg = agentsConfig?.backends?.[effectiveBackendId];
      const entryCfg = typeof backendCfg === 'object' ? backendCfg : undefined;
      let systemInstructions: string | undefined;
      try {
        const relDir = path.relative(projectRoot, workingDir);
        const eff = effectiveInstructions(projectRoot, relDir && !relDir.startsWith('..') ? relDir : '');
        if (eff.content.trim()) {
          systemInstructions = eff.content;
        }
      } catch {
        // Missing or unreadable instructions must not block execution.
      }
      const interactive = policyMode === 'ask' && effectiveAccessProfile !== 'read-only' && body.mode !== 'plan' && confirm;
      const skills = skillPromptSections(workingDir, body.task, projectRoot, Boolean(interactive));
      systemInstructions = [systemInstructions, ...skills.map(section => section.text)].filter(Boolean).join('\n\n') || undefined;
      agent = createCliBackendRunner(effectiveBackendId, {
        sessionId: finalSessionId,
        runId,
        tenantId: tenantKey,
        projectId: projectKey,
        userId: (ctx as unknown as { caller?: { userId?: string } }).caller?.userId ?? 'local-operator',
        workspaceId: isolatedWorkspace?.ownerRunId ?? 'checkout',
        workingDir,
        securedMode,
        mode: body.mode ?? 'execute',
        toolPolicyMode: policyMode,
        accessProfileId: effectiveAccessProfile,
        policyRevision: 1,
        systemInstructions,
        ...(interactive ? {
          interactive: {
            tools: createCoreToolPack(toolRegistry).tools,
            isApproved: approvals.allows,
            confirm,
            history: isNewSession ? undefined : (await sessionManager.getProjection(finalSessionId)).turns
              .filter(turn => turn.id !== userTurn.id && turn.status === 'completed')
              .slice(-8).flatMap(turn => turn.steps.flatMap(step => step.type === 'text'
                ? [step.role + ': ' + step.content] : [])).join('\n').slice(-12000),
          },
        } : {}),
        model: entryCfg?.model,
        binaryPath: entryCfg?.binaryPath,
        timeoutMs: entryCfg?.timeoutMs,
        existingBinding: savedControls.vendorSessionBinding,
        onEvent: publishAgentEvent,
        onBinding: (binding: VendorSessionBinding) => {
          void SessionControls.saveVendorSessionBinding(ctx.cwd, finalSessionId, binding);
        },
      });
    } else {
      // Create agent with event broadcasting and session persistence
      const sdk = new AgentSDK().register(createCoreToolPack(toolRegistry));
      mcpPacks = mcp ? await mcp.activePacks({
        securedMode,
        allowedToolFilter: (_serverId, toolName) =>
          isToolPermittedByAccessProfile(effectiveAccessProfile, {
            name: toolName,
            readOnly: false,
            capability: 'mcp',
            isMcp: true,
          }).allowed,
      }) : [];
      for (const pack of mcpPacks) {
        // The request owns these connections across tier attempts. The runner
        // disposes its own packs at the end of each attempt.
        sdk.register({
          id: pack.id, namespace: pack.namespace, version: pack.version,
          priority: pack.priority, conflictPolicy: pack.conflictPolicy,
          source: pack.source, mcpServerId: pack.mcpServerId, permissions: pack.permissions,
          capabilities: pack.capabilities, tools: pack.tools,
        });
      }
      agent = sdk.createRunner({
        sessionId: finalSessionId,
        runId,
        workingDir,
        tenantId: ctx.tenantId,
        projectId: ctx.projectId,
        documentDatabase: ctx.platform?.documentDatabase,
        sessionStorageDir,
        maxIterations: 50,
        temperature: 0.1,
        tier: initial.tier,
        maxTier: body.maxTier,
        enableEscalation: body.enableEscalation,
        responseMode: body.responseMode,
        reasoningEffort: settings.effort === 'default' ? undefined : settings.effort,
        mode: body.mode === 'plan' ? { mode: 'plan', context: { mode: 'plan', task: body.task } } : undefined,
        tokenBudget: agentsConfig?.tokenBudget,
        ...(securedMode && ctx.caller?.authenticated
          ? { rbac: { permissions: ctx.caller.permissions } }
          : {}),
        toolPolicy: {
          mode: policyMode,
          accessProfile: effectiveAccessProfile,
          isApproved: approvals.allows,
          confirm,
        },
        onEvent: publishAgentEvent,
      });
    }

    // Register run (session-level WS listeners are registered separately via addSessionListener)
    const run = await RunManager.register(runId, body.task, agent, sessionManager, finalSessionId, ctx.cwd);
    run.sessionScope = sessionScope(ctx);
    await SessionControls.startRun(ctx.cwd, finalSessionId, runId);
    await RunManager.updateStatus(runId, 'running');
    const untrack = sessionTransport(ctx.platform.eventBus).track(run.sessionScope, finalSessionId, () =>
      run.status === 'running' || run.status === 'stopping' ? { runId, status: run.status } : undefined);
    await publishSession(ctx, finalSessionId, { kind: 'started', runId, userTurn });

    // Start execution in background (don't await)
    handedOff = true;
    const completion = (async () => {
      try {
        await activityPublisher.start(finalSessionId);
        const result = await agent.execute(taskWithAttachments);
        await eventPublisher.drain();
        if (body.mode === 'plan' && result.success && result.plan) {
          const planPath = sessionManager.getSessionPlanPath(finalSessionId);
          const saved = JSON.parse(await fs.promises.readFile(planPath, 'utf8')) as typeof result.plan;
          saved.executionOptions = {
            workspace: isolatedWorkspace ? { mode: 'worktree', sourceRef: isolatedWorkspace.baseCommit } : undefined,
            workingDir: isolatedWorkspace ? undefined : body.workingDir,
            toolPolicy: body.toolPolicy ?? { mode: 'auto' },
            tier: settings.tier,
            effort: settings.effort,
          };
          await fs.promises.writeFile(planPath, JSON.stringify(saved, null, 2), 'utf8');
        }
        await activityPublisher.finish(result.success);
        const durationMs = Date.now() - startTime;
        const detailedTrace = traceWriter.getEntries() as unknown as Array<Record<string, unknown>>;
        await traceWriter.finalize?.();

        if (detailedTrace.length > 0) {
          await sessionManager.storeTraceArtifacts(finalSessionId, runId, detailedTrace);
        }

        // Attach file change summaries to the turn so the UI can show rollback/approve panel
        // Populated by ChangeTrackingMiddleware via run.meta → TaskResult.fileChanges
        if (result.fileChanges && result.fileChanges.length > 0) {
          await sessionManager.attachFileChangesToTurn(finalSessionId, runId, result.fileChanges,
            result.success && run.status !== 'stopping' && !isolatedWorkspace && path.resolve(workingDir) === path.resolve(ctx.cwd));
        }

        const stopped = run.status === 'stopping';
        await RunManager.updateStatus(runId, stopped ? 'stopped' : result.success ? 'completed' : 'failed', {
          completedAt: new Date().toISOString(),
          durationMs,
          summary: result.summary,
          error: result.error,
        });

        // The terminal WS signal fires from here — the run's own completion
        // handler, which has definitive success/summary/duration — rather
        // than being derived reactively from an agent:end event on the WS
        // side. Carries the final assistant turn (if this run produced one)
        // so the client has a guaranteed-fresh terminal state without
        // depending on delta message ordering.
        const finalTurns = await sessionManager.getTurns(finalSessionId);
        const finalTurn = finalTurns.find((t) => t.type === 'assistant' && t.metadata.runId === runId);
        const seq = await sessionManager.getCurrentSessionSeq(finalSessionId);
        await publishSession(ctx, finalSessionId, {
          kind: 'run:completed',
          runId,
          success: result.success,
          stopped,
          summary: result.summary,
          durationMs,
          seq,
          turn: finalTurn,
          projectRoot: ctx.cwd,
        });
        try { await SessionControls.finishRun(ctx.cwd, finalSessionId, runId, stopped ? 'stopped' : result.success ? 'completed' : 'failed'); }
        catch (error) { ctx.platform.logger.error(`[run-handler] Could not settle run marker: ${String(error)}`); }
        release();
        if (!stopped && result.success) {
          try {
            await dispatchNext(ctx, finalSessionId, {
              ...body,
              accessProfileId: effectiveAccessProfile,
              backendId: effectiveBackendId,
            });
          } catch (error) {
            ctx.platform.logger.error(`[run-handler] Could not dispatch queue: ${String(error)}`);
          }
        }

        // Track completion
        await track(
          result.success ? AGENT_ANALYTICS_EVENTS.RUN_COMPLETED : AGENT_ANALYTICS_EVENTS.RUN_FAILED,
          {
            runId,
            durationMs,
            success: result.success,
            summary: result.summary?.slice(0, 200),
          }
        );

        ctx.platform.logger.info(`[run-handler] Run ${runId} completed: ${result.success}`);
      } catch (error) {
        await eventPublisher.drain();
        await activityPublisher.finish(false);
        const errorMsg = error instanceof Error ? error.message : String(error);
        const durationMs = Date.now() - startTime;
        const detailedTrace = traceWriter.getEntries() as unknown as Array<Record<string, unknown>>;
        await traceWriter.finalize?.();
        if (detailedTrace.length > 0) {
          await sessionManager.storeTraceArtifacts(finalSessionId, runId, detailedTrace);
        }

        const stopped = run.status === 'stopping';
        await RunManager.updateStatus(runId, stopped ? 'stopped' : 'failed', {
          completedAt: new Date().toISOString(),
          durationMs,
          error: errorMsg,
        });

        const seq = await sessionManager.getCurrentSessionSeq(finalSessionId);
        await publishSession(ctx, finalSessionId, {
          kind: 'run:completed',
          runId,
          success: false,
          stopped,
          summary: errorMsg,
          durationMs,
          seq,
          projectRoot: ctx.cwd,
        });
        await SessionControls.finishRun(ctx.cwd, finalSessionId, runId, stopped ? 'stopped' : 'failed');

        // Track failure
        await track(AGENT_ANALYTICS_EVENTS.RUN_FAILED, {
          runId,
          durationMs,
          error: errorMsg.slice(0, 200),
        });

        ctx.platform.logger.error(`[run-handler] Run ${runId} failed: ${errorMsg}`);
      } finally {
        untrack();
        await Promise.allSettled(mcpPacks.map(pack => pack.dispose()));
        release();
      }
    })();

    ctx.waitUntil?.(completion);

    // Return relative WS path — clients construct the full URL from their own base URL.
    const wsPath = AGENTS_WS_CHANNELS.SESSION_STREAM.replace(':sessionId', finalSessionId);
    const eventsPath = `${AGENTS_WS_BASE_PATH}${wsPath}`;

    return {
      runId,
      sessionId: finalSessionId,
      eventsPath,
      status: 'started',
      startedAt: run.startedAt,
      userTurn,
    };
    } catch (err) {
      if (!handedOff) { await Promise.allSettled(mcpPacks.map(pack => pack.dispose())); }
      releaseOnFailure();
      rethrowForRest(err);
    }
  },
});

async function dispatchThreadMessage(
  ctx: PluginContextV3,
  target: string,
  delivery: ThreadDelivery,
  policy: ThreadDeliveryContext['policy'],
  senderProfileId: ThreadAccessProfileId,
): Promise<{ status: 'started' | 'queued'; runId?: string }> {
  const threadDelivery: ThreadDeliveryContext = {
    senderId: delivery.senderId,
    lineage: delivery.lineage,
    policy,
    senderProfileId,
  };
  for (let attempt = 0; attempt < 3; attempt++) {
    const active = RunManager.getActiveRunId(target, ctx.cwd);
    if (active) {
      if (RunManager.get(active)?.status !== 'running') { throw new Error('Target is stopping'); }
      const result = await SessionControls.enqueue(ctx.cwd, target, {
        id: delivery.id, text: delivery.message, threadDelivery,
      }, active);
      if (result.outcome === 'queued') {
        await publishSession(ctx, target, { kind: 'queue', pendingMessages: result.pendingMessages, queueRevision: result.queueRevision });
        return { status: 'queued' };
      }
      continue;
    }
    const input = withThreadDelivery({
      params: {}, body: {
        sessionId: target, task: delivery.message, clientId: delivery.id,
        toolPolicy: { mode: policy },
      },
    } as RestInput<RunRequest>, threadDelivery);
    try {
      const result = await runHandler.execute(ctx, input);
      return { status: 'started', runId: result.runId };
    } catch (error) {
      if (error instanceof Error && error.message.includes('already has a running task')) { continue; }
      throw error;
    }
  }
  throw new Error('Target is changing state; inspect it before retrying');
}

async function dispatchNext(ctx: PluginContextV3, sessionId: string, previous: RunRequest): Promise<void> {
  const message = await SessionControls.claim(ctx.cwd, sessionId);
  if (!message) { return; }
  const state = await SessionControls.read(ctx.cwd, sessionId);
  await publishSession(ctx, sessionId, { kind: 'queue', pendingMessages: state.pendingMessages, queueRevision: state.queueRevision });
  try {
    if (message.threadDelivery) {
      const rank = { ask: 0, auto: 1, full: 2 };
      const previousMode = previous.toolPolicy?.mode ?? 'auto';
      const policy = rank[previousMode] < rank[message.threadDelivery.policy] ? previousMode : message.threadDelivery.policy;
      const senderProfileId = message.threadDelivery.senderProfileId ?? 'all';
      const effectiveProfile = previous.accessProfileId
        ? intersectAccessProfiles(previous.accessProfileId, senderProfileId)
        : senderProfileId;
      await runHandler.execute(ctx, withThreadDelivery({
        params: {}, body: { sessionId, task: message.text, clientId: message.id,
          toolPolicy: { mode: policy },
          accessProfileId: effectiveProfile },
      } as RestInput<RunRequest>, { ...message.threadDelivery, policy, senderProfileId: effectiveProfile }));
    } else {
      await runHandler.execute(ctx, {
        params: {},
        body: { ...previous, workspace: undefined, attachments: undefined, sessionId, task: message.text, clientId: message.id },
      } as RestInput<RunRequest>);
    }
    await SessionControls.finishClaim(ctx.cwd, sessionId, message.id);
    const updated = await SessionControls.read(ctx.cwd, sessionId);
    await publishSession(ctx, sessionId, { kind: 'queue', pendingMessages: updated.pendingMessages, queueRevision: updated.queueRevision });
  } catch (error) {
    // The durable claim remains visible and cannot be dispatched again automatically.
    ctx.platform.logger.error(`[run-handler] Queued message dispatch failed: ${String(error)}`);
  }
}

export default runHandler;
