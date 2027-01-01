import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import type { PluginContextV3 } from '@kb-labs/sdk';
type IEventBus = PluginContextV3['platform']['eventBus'];
import { AGENTS_WS_CHANNELS, type ServerMessage } from '../contracts/index.js';
import { RunManager, type SessionBroadcastPayload } from './run-manager.js';

type LiveRun = { runId: string; status: 'running' | 'stopping' };

function scope(root: string, sessionId: string): string {
  return createHash('sha256').update(JSON.stringify([root, sessionId])).digest('hex');
}

/** Bridges session updates through the platform bus shared by the host's workers. */
export class SessionTransport {
  private readonly subscriptions = new Set<() => void>();
  private readonly publications = new Map<string, Promise<void>>();

  constructor(private readonly bus: IEventBus) {}

  private topic(root: string, sessionId: string): string {
    return 'transient.agents.session.' + scope(root, sessionId);
  }

  private retain(unsubscribe: () => void): () => void {
    const release = () => {
      if (!this.subscriptions.delete(release)) { return; }
      unsubscribe();
    };
    this.subscriptions.add(release);
    return release;
  }

  subscribe(root: string, sessionId: string, connectionId: string, receive: (payload: SessionBroadcastPayload) => void): () => void {
    const topic = this.topic(root, sessionId);
    const stopData = this.retain(this.bus.subscribe<SessionBroadcastPayload>(topic, async payload => { receive(payload); }));
    let stopClose = () => {};
    const release = () => { stopData(); stopClose(); };
    stopClose = this.retain(this.bus.subscribe(topic + '.close.' + connectionId, async () => { release(); }));
    return release;
  }

  publish(root: string, sessionId: string, payload: SessionBroadcastPayload, relay?: PluginContextV3['publishWebSocketFrames']): Promise<void> {
    const topic = this.topic(root, sessionId);
    const previous = this.publications.get(topic) ?? Promise.resolve();
    const operation = previous.catch(() => undefined).then(() => {
      const detachedPayload = JSON.parse(JSON.stringify(payload)) as SessionBroadcastPayload;
      return relay
        ? relay(AGENTS_WS_CHANNELS.SESSION_STREAM, sessionId, sessionFrames(sessionId, detachedPayload))
        : this.bus.publish(topic, detachedPayload);
    });
    this.publications.set(topic, operation);
    void operation.finally(() => {
      if (this.publications.get(topic) === operation) { this.publications.delete(topic); }
    }).catch(() => undefined);
    return operation;
  }

  disconnect(root: string, sessionId: string, connectionId: string): Promise<void> {
    return this.bus.publish(this.topic(root, sessionId) + '.close.' + connectionId, {});
  }

  track(root: string, sessionId: string, run: LiveRun | (() => LiveRun | undefined)): () => void {
    const topic = this.topic(root, sessionId);
    return this.retain(this.bus.subscribe<string>(topic + '.query', async requestId => {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(requestId)) { return; }
      const current = typeof run === 'function' ? run() : run;
      if (current) { void this.bus.publish(topic + '.reply.' + requestId, current).catch(() => undefined); }
    }));
  }

  async active(root: string, sessionId: string): Promise<LiveRun | undefined> {
    const requestId = randomUUID();
    const reply = this.topic(root, sessionId) + '.reply.' + requestId;
    let settle!: (value: LiveRun | undefined) => void;
    const response = new Promise<LiveRun | undefined>(resolve => { settle = resolve; });
    const stop = this.retain(this.bus.subscribe<LiveRun>(reply, async value => { settle(value); }));
    const timer = setTimeout(() => settle(undefined), 250);
    try {
      void this.bus.publish(this.topic(root, sessionId) + '.query', requestId).catch(() => settle(undefined));
      return await response;
    } finally { clearTimeout(timer); stop(); }
  }

  close(): void {
    for (const stop of [...this.subscriptions]) { stop(); }
  }
}

const transports = new WeakMap<IEventBus, SessionTransport>();
export function sessionTransport(bus: IEventBus): SessionTransport {
  let transport = transports.get(bus);
  if (!transport) { transport = new SessionTransport(bus); transports.set(bus, transport); }
  return transport;
}

export function sessionScope(ctx: PluginContextV3): string {
  const host = ctx.hostContext as { tenantId?: string; projectId?: string } | undefined;
  const rawProjectId = ctx.projectId ?? host?.projectId ?? ctx.caller?.projectId;
  const projectKey = rawProjectId && rawProjectId !== '_platform'
    ? `project:${rawProjectId}`
    : `cwd:${resolve(ctx.cwd)}`;
  return JSON.stringify([ctx.tenantId ?? host?.tenantId ?? null, projectKey]);
}

/** Format in the publishing worker. The host can forward ready frames without
 * retaining an idle WS worker or its execution-scoped IPC credentials. */
export function sessionFrames(sessionId: string, update: SessionBroadcastPayload): ServerMessage[] {
  const timestamp = Date.now();
  switch (update.kind) {
    case 'started':
      return [{ type: 'session:run', payload: { sessionId, runId: update.runId, runStatus: 'running', userTurn: update.userTurn }, timestamp }];
    case 'queue':
      return [{ type: 'session:queue', payload: { sessionId, pendingMessages: update.pendingMessages, queueRevision: update.queueRevision }, timestamp }];
    case 'correction': {
      const { correctionId, runId, routedTo, applied, reason } = update;
      return [{ type: 'correction:ack', payload: { correctionId, runId, sessionId, routedTo, applied, reason }, timestamp }];
    }
    case 'deltas':
      return update.deltas.map(delta => ({ type: 'turn:delta', payload: { sessionId, delta }, timestamp }));
    case 'run:completed': {
      const { runId, success, summary, durationMs, stopped, seq, turn, stopReasonCode, errorEnvelope, resumable, tracePersisted } = update;
      return [{
        type: 'run:completed',
        payload: {
          runId,
          success,
          summary,
          durationMs,
          stopped,
          seq,
          turn,
          ...(stopReasonCode !== undefined ? { stopReasonCode } : {}),
          ...(errorEnvelope !== undefined ? { errorEnvelope } : {}),
          ...(resumable !== undefined ? { resumable } : {}),
          ...(tracePersisted !== undefined ? { tracePersisted } : {}),
        },
        timestamp,
      }];
    }
  }
}

export function publishSession(ctx: PluginContextV3, sessionId: string, payload: SessionBroadcastPayload): Promise<void> {
  if (payload.kind === 'deltas' && !payload.deltas.length) { return Promise.resolve(); }
  return sessionTransport(ctx.platform.eventBus).publish(sessionScope(ctx), sessionId, { ...payload, projectRoot: ctx.cwd }, ctx.publishWebSocketFrames)
    .catch(error => { ctx.platform.logger.error('[agents-session] Failed to publish update: ' + String(error)); });
}

export async function resolveLiveSessionRun(
  ctx: PluginContextV3, sessionId: string, marker?: string,
): Promise<LiveRun | undefined> {
  if (ctx.platform.eventBus) {
    if (!marker) { return undefined; }
    // A co-located owner is authoritative even when the bus cannot echo a query.
    const scopeKey = sessionScope(ctx);
    const local = RunManager.get(marker);
    if (local?.sessionScope === scopeKey && local.sessionId === sessionId &&
        local.agent && (local.status === 'running' || local.status === 'stopping')) {
      return { runId: marker, status: local.status };
    }
    const remote = await sessionTransport(ctx.platform.eventBus).active(scopeKey, sessionId);
    return remote?.runId === marker ? remote : undefined;
  }
  const runId = RunManager.getActiveRunId(sessionId, ctx.cwd);
  const status = runId ? RunManager.get(runId)?.status : undefined;
  return runId && (status === 'running' || status === 'stopping') ? { runId, status } : undefined;
}
