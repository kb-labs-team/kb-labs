/**
 * POST /run handler
 *
 * Starts a new agent run via Orchestrator
 */

import { getAgentWorkspace, materializeAgentWorkspace, rememberAgentWorkspace } from '../../workspace/agent-workspace.js';
import { DEFAULT_RUN_SETTINGS, openRunTools, type RunTools } from '../../run-tools.js';
import { PluginError, defineHandler, isQuotaExceededError, rethrowForRest, toErrorEnvelope, useActivity, useAnalytics, useConfig, useLLM, type ErrorEnvelope, type RestInput, type PluginContextV3 } from '@kb-labs/sdk';
import { bootstrapAgentSDK, createProjectSessionManager } from '../../core/index.js';
import { assessToolRisk, createToolConfirmation } from '../../core/tools/tool-policy-runtime.js';
import { ContextHistory } from '../../core/planning/context-history.js';
import { skillPromptSections } from '../../core/prompt/skill-prompt.js';
import { effectiveInstructions } from '../../workspace/project-settings.js';
import { ThreadAccessProfileStore, intersectAccessProfiles, isThreadAccessProfileId, resolveEffectiveThreadProfile, wouldWidenAccessProfile, type ThreadAccessProfileId } from '../../core/tools/access-profile.js';
import { createCliBackendRunner, assertCliBackendPermitted, getBackendCapabilities, getCliBackendEntry, isAgentBackendId, resolveRunnerAccess, type AgentBackendId, type VendorSessionBinding } from '../../backends/index.js';
import { resolveBackendModelContextWindow } from '../../backends/registry.js';
import { assertAgentCapability, isDelegatedPrincipal, isSecuredMode, resolveCallerUserId } from './operator-gate.js';
import { IncrementalTraceWriter, resolveTraceDir } from '../../tracing/index.js';

// Register SDKAgentRunner as the RunnerFactory (idempotent — runs once per process)
bootstrapAgentSDK();
import { validatePath } from '../../tools/index.js';
import type { RunRequest, RunResponse, AgentsPluginConfig } from '../../contracts/index.js';
import path from 'node:path';
import fs from 'node:fs';
import {
  AGENTS_WS_BASE_PATH,
  AGENTS_WS_CHANNELS,
  AGENT_ANALYTICS_EVENTS,
} from '../../contracts/index.js';
import { RunManager } from '../run-manager.js';
import { SessionControls } from '../session-controls.js';
import {
  bindAttachmentsToSession,
  resolveAttachmentCallerScope,
  validateAttachmentsForCaller,
} from '../attachment-store.js';
import { resolveContextRefsForRun } from './workspace-mentions-handler.js';
import { settleRunTerminal } from '../settle-run.js';
import { resolveModelSettings, selectInitialTier } from '../../model-routing.js';
import type { TurnModelInfo } from '../../contracts/index.js';
import { validateEffort } from '../model-capabilities.js';
import { agentSessionNotFound } from './session-errors.js';
import { createProjectThreadService, type ThreadDelivery } from '../../tools/tools/threads/thread-service.js';
import { createAgentActivityPublisher } from '../../activity/agent-activity.js';
import { publishSession, sessionScope, sessionTransport } from '../session-transport.js';
import { SessionEventPublisher } from '../session-event-publisher.js';

// Internal metadata never comes from the REST body.
const THREAD_DELIVERY = Symbol.for('kb.agents.thread-delivery');
const SESSION_ALREADY_RESERVED = Symbol.for('kb.agents.session-already-reserved');
type ThreadDeliveryContext = {
  senderId: string;
  lineage: string[];
  policy: 'ask' | 'auto' | 'full';
  senderProfileId?: ThreadAccessProfileId;
};
type InternalRunInput = RestInput<RunRequest> & {
  [THREAD_DELIVERY]?: ThreadDeliveryContext;
  [SESSION_ALREADY_RESERVED]?: string;
};

function withThreadDelivery(input: RestInput<RunRequest>, delivery: ThreadDeliveryContext): InternalRunInput {
  return Object.assign(input, { [THREAD_DELIVERY]: delivery });
}

export function withPreReservedSession(input: RestInput<RunRequest>, sessionId: string): InternalRunInput {
  return Object.assign(input, { [SESSION_ALREADY_RESERVED]: sessionId });
}

const runHandler = defineHandler({
  async execute(
    ctx: PluginContextV3,
    input: RestInput<RunRequest>
  ): Promise<RunResponse> {
    let reservedSession: string | undefined = (input as InternalRunInput)[SESSION_ALREADY_RESERVED];
    let handedOff = false;
    let runTools: RunTools | undefined;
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
    assertAgentCapability(ctx, 'run');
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

    // Preflight attachments and contextRefs BEFORE creating worktrees, sessions, or turns (`S-509.1`, `S-509.2`).
    const preflightContextRefs = body.contextRefs;
    if (preflightContextRefs !== undefined && !Array.isArray(preflightContextRefs)) {
      throw new PluginError('contextRefs must be an array.', 'KB_RUNTIME_INPUT_INVALID', { field: 'contextRefs' });
    }
    const preflightAttachmentIds = body.attachmentIds;
    if (preflightAttachmentIds !== undefined && !Array.isArray(preflightAttachmentIds)) {
      throw new PluginError('attachmentIds must be an array.', 'KB_RUNTIME_INPUT_INVALID', { field: 'attachmentIds' });
    }
    if (preflightAttachmentIds && preflightAttachmentIds.length > 0) {
      await validateAttachmentsForCaller(
        ctx.cwd,
        preflightAttachmentIds,
        body.sessionId,
        resolveAttachmentCallerScope(ctx),
      );
    }
    if (preflightContextRefs && preflightContextRefs.length > 0 && !body.sessionId) {
      let preflightDir = ctx.cwd;
      if (body.workingDir) {
        const wdPreflight = validatePath(ctx.cwd, body.workingDir);
        if (!wdPreflight.valid) {
          throw new Error(wdPreflight.error ?? 'Invalid working directory: outside project root.');
        }
        preflightDir = wdPreflight.resolved;
      }
      await resolveContextRefsForRun(preflightDir, preflightContextRefs);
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
      const authSource = (ctx.hostContext as { authContext?: { source?: string } } | undefined)?.authContext?.source;
      const isThreadDelivery = Boolean((input as InternalRunInput)[THREAD_DELIVERY]);
      const originKind = isThreadDelivery
        ? 'subagent'
        : authSource === 'api-token'
          ? 'cli'
          : authSource === 'host-runner'
            ? 'workflow'
            : 'studio';
      await SessionControls.saveProvenance(ctx.cwd, sessionId, {
        ownerUserId: resolveCallerUserId(ctx),
        origin: { kind: originKind },
      });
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

      // Keep session history in its original project even when execution uses a worktree.
      ctx.platform.logger.info(`[run-handler] Continuing session ${sessionId} (workingDir=${workingDir})`);
      const existingControls = await SessionControls.read(ctx.cwd, sessionId);
      const existingOrigin = existingControls.origin?.kind;
      const isThreadDelivery = Boolean((input as InternalRunInput)[THREAD_DELIVERY]);
      const authSource = (ctx.hostContext as { authContext?: { source?: string } } | undefined)?.authContext?.source;
      if ((existingOrigin === 'workflow' || existingOrigin === 'trigger') && !isThreadDelivery && authSource !== 'host-runner') {
        throw new PluginError(
          'Automation sessions are read-only audit history. Use Continue in chat to start a linked interactive session.',
          'KB_AUTH_FORBIDDEN',
          { permission: 'session:handoff' },
          'Call POST /sessions/:sessionId/handoff to create a human-owned follow-up chat.',
        );
      }
    }

    const preReservedSessionId = (input as InternalRunInput)[SESSION_ALREADY_RESERVED];
    if (preReservedSessionId === sessionId) {
      reservedSession = sessionId;
    } else {
      if (reservedSession && reservedSession !== sessionId) {
        RunManager.releaseSession(ctx.cwd, reservedSession);
        reservedSession = undefined;
      }
      if (!RunManager.reserveSession(ctx.cwd, sessionId)) {
        throw new Error('This session already has a running task. Queue the message or stop the current run.');
      }
      reservedSession = sessionId;
    }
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
    const requestedModel = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : undefined;
    if (requestedModel !== undefined && !/^[a-zA-Z0-9._:/-]{1,120}$/.test(requestedModel)) {
      throw new PluginError('Invalid model identifier.', 'KB_RUNTIME_INPUT_INVALID', { field: 'model' });
    }
    const requestedBackendEffort = typeof body.backendEffort === 'string' && body.backendEffort.trim()
      ? body.backendEffort.trim()
      : undefined;
    if (requestedBackendEffort !== undefined && !/^[a-zA-Z0-9_-]{1,40}$/.test(requestedBackendEffort)) {
      throw new PluginError('Invalid reasoning effort identifier.', 'KB_RUNTIME_INPUT_INVALID', { field: 'backendEffort' });
    }
    let effectivePolicyRevision = 1;
    if (effectiveBackendId !== 'native') {
      const access = resolveRunnerAccess({
        backendId: effectiveBackendId,
        operation: 'execute',
        securedMode,
        config: agentsConfig?.backends,
      });
      if (!access.allowed) {
        throw new PluginError(
          access.reason ?? `CLI backend "${effectiveBackendId}" is disabled.`,
          access.code === 'KB_BACKEND_UNAVAILABLE' ? 'KB_RUNTIME_INPUT_INVALID' : 'KB_AUTH_FORBIDDEN',
          { permission: `backend:${effectiveBackendId}:execute` },
          'Select the native KB Labs runner or enable this backend in project policy.',
        );
      }
      effectivePolicyRevision = access.policyRevision;
      assertCliBackendPermitted(getBackendCapabilities(effectiveBackendId), {
        securedMode,
        mode: body.mode ?? 'execute',
        toolPolicyMode: policyMode,
        accessProfileId: effectiveAccessProfile,
      });
      await SessionControls.saveBackendSettings(ctx.cwd, sessionId, {
        backendId: effectiveBackendId,
        model: requestedModel ?? savedControls.backendModel,
        effort: requestedBackendEffort ?? savedControls.backendEffort,
      });
    } else if (isNewSession && requestedBackend === 'native') {
      await SessionControls.saveBackendId(ctx.cwd, sessionId, 'native');
    }

    const settings = resolveModelSettings({
      tier: body.tier ?? savedSettings?.tier,
      effort: body.effort ?? savedSettings?.effort,
    });
    const initial = effectiveBackendId === 'native'
      ? selectInitialTier(settings.tier, body.maxTier)
      : { tier: settings.tier === 'auto' ? 'medium' as const : settings.tier, reason: `backend:${effectiveBackendId}` };
    if (effectiveBackendId === 'native') {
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
    // Bind out-of-band attachments & resolve `@`-mention context references (`S-509.1`, `S-509.2`).
    let boundAttachmentRefs: import('../../contracts/index.js').TurnAttachmentRef[] = [];
    if (preflightAttachmentIds && preflightAttachmentIds.length > 0) {
      const bound = await bindAttachmentsToSession(
        ctx.cwd,
        preflightAttachmentIds,
        sessionId,
        resolveAttachmentCallerScope(ctx),
      );
      boundAttachmentRefs = bound.refs;
      if (bound.promptBlock) {
        taskWithAttachments += `\n\n${bound.promptBlock}`;
      }
    }

    let resolvedContextRefs: import('../../contracts/index.js').AgentContextRef[] = [];
    if (preflightContextRefs && preflightContextRefs.length > 0) {
      const resolvedCtx = await resolveContextRefsForRun(workingDir, preflightContextRefs);
      resolvedContextRefs = resolvedCtx.refs;
      if (resolvedCtx.promptBlock) {
        taskWithAttachments += `\n\n${resolvedCtx.promptBlock}`;
      }
    }

    const userTurn = await sessionManager.createUserTurn(
      sessionId,
      body.task,
      runId,
      body.clientId,
      threadDelivery?.senderId,
      (boundAttachmentRefs.length > 0 || resolvedContextRefs.length > 0)
        ? {
            ...(boundAttachmentRefs.length > 0 ? { attachments: boundAttachmentRefs } : {}),
            ...(resolvedContextRefs.length > 0 ? { contextRefs: resolvedContextRefs } : {}),
          }
        : undefined,
    );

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
    const projectRoot = await fs.promises.realpath(ctx.cwd);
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
    runTools = await openRunTools(ctx, {
      workingDir, sessionStorageDir, sessionId, task: body.task, runId, threads, verbose: body.verbose, accessProfile: effectiveAccessProfile,
    });

    const finalSessionId = sessionId; // Capture for closure
    const eventPublisher = new SessionEventPublisher(async event => {
      traceWriter.record(event);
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

    const nonHumanPrincipal = isDelegatedPrincipal(ctx);
    const expectedActorId = resolveCallerUserId(ctx);
    const approvals = runTools.approvals;
    const sessionApprovals = runTools.sessionApprovals;
    const confirm = createToolConfirmation(activity, () => activityPublisher.getRootId(), {
      projectId: ctx.projectId ?? ctx.cwd,
      runId,
      securedMode,
      expectedActorId,
      approvals,
      sessionApprovals,
      projectRoot,
    }, (interaction, pending) => eventPublisher.publish({
      type: 'tool:confirmation', runId, sessionId: finalSessionId,
      timestamp: new Date().toISOString(), data: { interaction, pending },
    }));
    let agent: import('../../sdk/index.js').IAgentRunner;

    if (effectiveBackendId !== 'native') {
      const entryCfg = getCliBackendEntry(agentsConfig?.backends, effectiveBackendId);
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
      const interactive = (policyMode === 'ask' || policyMode === 'auto')
        && effectiveAccessProfile !== 'read-only'
        && body.mode !== 'plan'
        && confirm;
      let hasNativeSmallClassifier = false;
      try { hasNativeSmallClassifier = Boolean(useLLM({ tier: 'small' })?.chatWithTools); } catch { /* Unconfigured Native LLM. */ }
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
        policyRevision: effectivePolicyRevision,
        systemInstructions,
        ...(interactive ? {
          interactive: {
            packs: runTools.toolPacks(),
            nonHumanPrincipal,
            isApproved: approvals.allows,
            isSessionCommandApproved: sessionApprovals.allowsCommand,
            isDevCommandApproved: sessionApprovals.allowsDevCommands,
            isEditApproved: sessionApprovals.allowsWorkspaceEdits,
            onManifestTouched: () => sessionApprovals.markManifestTouched(),
            ...(hasNativeSmallClassifier ? {
              classify: async req => {
                const assessment = await assessToolRisk(req, { runId, sessionId: finalSessionId });
                if (assessment) {
                  try {
                    await ContextHistory.recordUsage(sessionStorageDir ?? workingDir, finalSessionId, {
                      category: 'safety',
                      runId,
                      inputTokens: assessment.inputTokens ?? null,
                      outputTokens: assessment.outputTokens ?? null,
                      cachedTokens: assessment.cachedTokens ?? null,
                      costUsd: assessment.costUsd ?? null,
                    });
                  } catch { /* Usage recording cannot grant authority. */ }
                }
                return assessment;
              },
            } : {}),
            confirm,
            history: isNewSession ? undefined : (await sessionManager.getProjection(finalSessionId)).turns
              .filter(turn => turn.id !== userTurn.id && turn.status === 'completed')
              .slice(-8).flatMap(turn => turn.steps.flatMap(step => step.type === 'text'
                ? [step.role + ': ' + step.content] : [])).join('\n').slice(-12000),
          },
        } : {}),
        model: requestedModel ?? savedControls.backendModel ?? entryCfg?.model,
        effort: requestedBackendEffort ?? savedControls.backendEffort,
        contextWindow: resolveBackendModelContextWindow(
          effectiveBackendId,
          requestedModel ?? savedControls.backendModel ?? entryCfg?.model,
          agentsConfig?.backends,
        ),
        sessionStorageDir,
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

      agent = runTools.createRunner({
        sessionId: finalSessionId,
        runId,
        workingDir,
        tenantId: ctx.tenantId,
        projectId: ctx.projectId,
        documentDatabase: ctx.platform?.documentDatabase,
        sessionStorageDir,
        maxIterations: DEFAULT_RUN_SETTINGS.maxIterations,
        temperature: DEFAULT_RUN_SETTINGS.temperature,
        tier: initial.tier,
        maxTier: body.maxTier,
        enableEscalation: body.enableEscalation,
        responseMode: body.responseMode,
        reasoningEffort: settings.effort === 'default' ? undefined : settings.effort,
        mode: body.mode === 'plan' ? { mode: 'plan', context: { mode: 'plan', task: body.task } } : undefined,
        tokenBudget: agentsConfig?.tokenBudget,
        ...(securedMode && ctx.caller?.authenticated ? { rbac: { permissions: ctx.caller.permissions } } : {}),
        toolPolicy: { ...runTools.policy(policy, activity, () => activityPublisher.getRootId(), (interaction, pending) => eventPublisher.publish({
          type: 'tool:confirmation', runId, sessionId: finalSessionId,
          timestamp: new Date().toISOString(), data: { interaction, pending },
        })), accessProfile: effectiveAccessProfile },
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
            toolPolicy: body.toolPolicy ?? { mode: policy },
            tier: settings.tier,
            effort: settings.effort,
          };
          await fs.promises.writeFile(planPath, JSON.stringify(saved, null, 2), 'utf8');
        }
        const stopReasonCode = result.stopReasonCode
          ?? (typeof result.metrics?.['stopReasonCode'] === 'string'
            ? String(result.metrics['stopReasonCode'])
            : undefined);
        const errorEnvelope: ErrorEnvelope | undefined = result.errorEnvelope;
        const resumable = result.resumable ?? (stopReasonCode === 'quota_exceeded' ? true : undefined);
        const durationMs = Date.now() - startTime;
        const detailedTrace = traceWriter.getEntries() as unknown as Array<Record<string, unknown>>;
        const projectRootChanges = Boolean(
          result.success && run.status !== 'stopping' && !isolatedWorkspace && path.resolve(workingDir) === path.resolve(ctx.cwd),
        );
        const stopped = run.status === 'stopping';

        // The terminal WS signal fires from here — the run's own completion
        // handler, which has definitive success/summary/duration — rather
        // than being derived reactively from an agent:end event on the WS
        // side. Carries the final assistant turn (if this run produced one)
        // so the client has a guaranteed-fresh terminal state without
        // depending on delta message ordering.
        await settleRunTerminal({
          runId,
          sessionId: finalSessionId,
          cwd: ctx.cwd,
          success: result.success,
          stopped,
          summary: result.summary,
          error: result.error,
          durationMs,
          detailedTrace,
          fileChanges: result.fileChanges,
          projectRootChanges,
          stopReasonCode,
          errorEnvelope,
          resumable,
          includeTurn: true,
          traceWriter,
          sessionManager,
          activityPublisher,
          runManager: RunManager,
          sessionControls: SessionControls,
          publishCompleted: (payload) => publishSession(ctx, finalSessionId, payload),
          getTurns: () => sessionManager.getTurns(finalSessionId),
          getCurrentSessionSeq: () => sessionManager.getCurrentSessionSeq(finalSessionId),
          logger: ctx.platform.logger,
        });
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
        const quotaError = isQuotaExceededError(error);
        const errorEnvelope = quotaError ? toErrorEnvelope(error) : undefined;
        const stopReasonCode = quotaError ? 'quota_exceeded' : undefined;
        const resumable = quotaError ? true : undefined;
        const errorMsg = errorEnvelope?.message ?? (error instanceof Error ? error.message : String(error));
        const durationMs = Date.now() - startTime;
        const detailedTrace = traceWriter.getEntries() as unknown as Array<Record<string, unknown>>;
        const stopped = run.status === 'stopping';

        await settleRunTerminal({
          runId,
          sessionId: finalSessionId,
          cwd: ctx.cwd,
          success: false,
          stopped,
          summary: errorMsg,
          error: errorMsg,
          durationMs,
          detailedTrace,
          stopReasonCode,
          errorEnvelope,
          resumable,
          traceWriter,
          sessionManager,
          activityPublisher,
          runManager: RunManager,
          sessionControls: SessionControls,
          publishCompleted: (payload) => publishSession(ctx, finalSessionId, payload),
          getCurrentSessionSeq: () => sessionManager.getCurrentSessionSeq(finalSessionId),
          logger: ctx.platform.logger,
        });

        // Track failure
        await track(AGENT_ANALYTICS_EVENTS.RUN_FAILED, {
          runId,
          durationMs,
          error: errorMsg.slice(0, 200),
        });

        ctx.platform.logger.error(`[run-handler] Run ${runId} failed: ${errorMsg}`);
      } finally {
        untrack();
        await runTools?.dispose();
        release();
      }
    })();
    if (ctx.waitUntil) {
      ctx.waitUntil(completion);
    } else {
      ctx.api?.lifecycle?.waitUntil?.(completion);
    }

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
      if (!handedOff) { await runTools?.dispose(); }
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
        body: {
          ...previous,
          workspace: undefined,
          attachments: undefined,
          attachmentIds: undefined,
          contextRefs: undefined,
          sessionId,
          task: message.text,
          clientId: message.id,
        },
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
