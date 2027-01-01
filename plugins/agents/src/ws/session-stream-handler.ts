/**
 * WebSocket handler for session-level event streaming
 *
 * Path: /session/:sessionId
 * Single persistent connection per session — streams turn deltas for ALL runs in the session.
 * Unlike /events/:runId which closes when a run ends, this stays open for the entire session.
 *
 * Delta-based, not read-derived: the session listener registered here receives
 * the exact TurnDelta[] that SessionManager.processEventAndUpdateTurn computed
 * at persist time (via RunManager.broadcastSessionDeltas), not re-derived by
 * re-reading turns.json off disk on every event. That re-read (the previous
 * resolveTurnForEvent) was the actual root cause of the WS stream lagging one
 * event behind persisted state — see run-handler.ts's onEvent for the other
 * half of that fix (persist now happens before broadcast, not after).
 */

import {
  defineWebSocket,
  type PluginContextV3,
  type TypedSender,
} from '@kb-labs/sdk';
import type {
  ServerMessage,
  ClientMessage,
  ConnectionReadyMessage,
  ErrorMessage,
  ConversationSnapshotMessage,
} from '../contracts/index.js';
import { RunManager, type SessionBroadcastPayload } from '../rest/run-manager.js';
import { createProjectSessionManager } from '../core/index.js';
import { SessionControls } from '../rest/session-controls.js';
import { resolve } from 'node:path';
import { resolveLiveSessionRun, sessionFrames, sessionScope, sessionTransport } from '../rest/session-transport.js';

interface SessionConnectionState {
  sessionId: string;
  callback: (payload: SessionBroadcastPayload) => void;
  release?: () => void;
  connectionId?: string;
}

/** Per-connection state keyed by the opaque ctx object — avoids mutating ctx */
const connectionState = new WeakMap<object, SessionConnectionState>();

export default defineWebSocket<unknown, ClientMessage, ServerMessage>({
  path: '/session/:sessionId',
  description: 'Persistent session event stream (all runs)',

  handler: {
    async onConnect(ctx: PluginContextV3, sender: TypedSender<ServerMessage>) {
      const hostContext = ctx.hostContext as { params?: { sessionId?: string }; query?: Record<string, string>; connectionId?: string; frameRelay?: boolean };
      const sessionId = hostContext.params?.sessionId;
      // Present on resume/gap-recovery reconnects (see AgentsPage.tsx's turn-reducer
      // 'gap' handling). Not used to filter the response — see getProjection's doc
      // comment for why resume always re-sends the full projection rather than a
      // replayed delta range — but accepted and logged so a resume is distinguishable
      // from a cold connect in server logs.
      const afterSeq = hostContext.query?.afterSeq ? Number(hostContext.query.afterSeq) : undefined;

      if (!sessionId) {
        await sender.send({
          type: 'error',
          payload: { code: 'MISSING_SESSION_ID', message: 'Session ID is required' },
          timestamp: Date.now(),
        } satisfies ErrorMessage);
        sender.close(4000, 'Missing session ID');
        return;
      }

      ctx.platform.logger.info(
        afterSeq != null
          ? `[session-ws] Client connected to session ${sessionId} (resume after seq ${afterSeq})`
          : `[session-ws] Client connected to session ${sessionId}`
      );

      const sessionManager = createProjectSessionManager(ctx);

      // Send connection:ready immediately
      try {
        await sender.send({
          type: 'connection:ready',
          payload: { runId: sessionId, connectedAt: new Date().toISOString() },
          timestamp: Date.now(),
        } satisfies ConnectionReadyMessage);
      } catch (err) {
        ctx.platform.logger.error(`[session-ws] Failed to send connection:ready: ${String(err)}`);
        throw err;
      }

      // Session-level listener — receives turn deltas and run:completed
      // notifications from ALL runs in this session, already computed at
      // persist time (see module doc comment above).
      let snapshotPending = true;
      const buffered: SessionBroadcastPayload[] = [];
      const deliver = (payload: SessionBroadcastPayload) => {
        for (const frame of sessionFrames(sessionId, payload)) {
          void sender.send(frame).catch(err => {
            release?.();
            ctx.platform.logger.error(`[session-ws] Failed to send ${frame.type}: ${err}`);
          });
        }
      };

      const callback = (payload: SessionBroadcastPayload) => {
        if (payload.projectRoot && resolve(payload.projectRoot) !== resolve(ctx.cwd)) { return; }
        if (snapshotPending) {
          buffered.push(payload);
        } else {
          deliver(payload);
        }
      };

      // Store callback for cleanup in a WeakMap keyed by ctx — no ctx mutation
      const relayed = hostContext.frameRelay && ctx.publishWebSocketFrames;
      const transport = !relayed && ctx.platform.eventBus ? sessionTransport(ctx.platform.eventBus) : undefined;
      const connectionId = hostContext.connectionId;
      const release = transport && connectionId ? transport.subscribe(sessionScope(ctx), sessionId, connectionId, callback) : undefined;
      if (!relayed) { connectionState.set(ctx as object, { sessionId, callback, release, connectionId }); }

      try {
        if (!relayed && !release) { RunManager.addSessionListener(sessionId, callback); }
      } catch (err) {
        ctx.platform.logger.error(`[session-ws] Failed to register session listener: ${String(err)}`);
        throw err;
      }
      ctx.platform.logger.info(`[session-ws] Session listener registered for session ${sessionId}`);

      // Send conversation:snapshot (full current projection) as the baseline —
      // both for a cold connect AND a resume/gap-recovery reconnect alike.
      let snapshotSeq = -1;
      try {
        const [{ turns, seq }, controls] = await Promise.all([
          sessionManager.getProjection(sessionId), SessionControls.read(ctx.cwd, sessionId),
        ]);
        const liveRun = await resolveLiveSessionRun(ctx, sessionId, controls.activeRunId);
        const activeRunId = liveRun?.runId;
        snapshotSeq = seq;
        const completedTurns = turns.filter((t) => t.status !== 'streaming');
        const activeTurns = turns.filter((t) => t.status === 'streaming');
        await sender.send({
          type: 'conversation:snapshot',
          payload: {
            sessionId,
            completedTurns,
            activeTurns,
            activeRunId,
            runStatus: activeRunId ? liveRun?.status : undefined,
            interruptedRunId: activeRunId ? undefined : controls.activeRunId,
            recoveryStatus: controls.activeRunId && !activeRunId ? 'interrupted' : undefined,
            pendingMessages: controls.pendingMessages,
            queueRevision: controls.queueRevision,
            totalTurns: turns.length,
            seq,
            timestamp: new Date().toISOString(),
          },
          timestamp: Date.now(),
        } satisfies ConversationSnapshotMessage);
        ctx.platform.logger.info(
          `[session-ws] Sent snapshot: ${completedTurns.length} completed + ${activeTurns.length} active turns at seq ${seq}`
        );
      } catch (err) {
        ctx.platform.logger.error(`[session-ws] Failed to send snapshot: ${err}`);
        release?.();
        RunManager.removeSessionListener(sessionId, callback);
        connectionState.delete(ctx as object);
        buffered.length = 0;
        sender.close(1011, 'Snapshot unavailable');
        return;
      }

      snapshotPending = false;
      for (const payload of buffered) {
        if (payload.kind === 'deltas') {
          const deltas = payload.deltas.filter((delta) => delta.seq > snapshotSeq);
          if (deltas.length) { deliver({ kind: 'deltas', deltas }); }
        } else if (payload.kind === 'queue') {
          deliver(payload);
        } else {
          deliver(payload);
        }
      }

    },

    async onMessage(ctx: PluginContextV3, message: ClientMessage, sender: TypedSender<ServerMessage>) {
      // Handle ping or corrections here if needed
      if (message.type === 'ping') {
        const sessionId = connectionState.get(ctx as object)?.sessionId ?? '';
        await sender.send({
          type: 'connection:ready',
          payload: { runId: sessionId ?? '', connectedAt: new Date().toISOString() },
          timestamp: Date.now(),
        });
      }
    },

    async onDisconnect(ctx: PluginContextV3) {
      const state = connectionState.get(ctx as object);
      if (state) {
        state.release?.();
        RunManager.removeSessionListener(state.sessionId, state.callback);
        connectionState.delete(ctx as object);
      }
      const host = ctx.hostContext as { params?: { sessionId?: string }; connectionId?: string };
      if (ctx.platform.eventBus && host.params?.sessionId && host.connectionId) {
        await sessionTransport(ctx.platform.eventBus).disconnect(sessionScope(ctx), host.params.sessionId, host.connectionId);
      }

      ctx.platform.logger.info(`[session-ws] Client disconnected from session ${state?.sessionId}`);
    },

    async onError(ctx: PluginContextV3, error: Error, sender: TypedSender<ServerMessage>) {
      ctx.platform.logger.error(`[session-ws] WebSocket error: ${error.message}`);
      await sender.send({
        type: 'error',
        payload: { code: 'INTERNAL_ERROR', message: error.message },
        timestamp: Date.now(),
      } satisfies ErrorMessage);
    },
  },
});
