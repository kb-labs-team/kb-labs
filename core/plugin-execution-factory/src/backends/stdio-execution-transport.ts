import { resolve } from 'node:path';
import type { Writable } from 'node:stream';
import type { ExecutionTransportOptions, IExecutionTransport, IPlatformAdapters, TransportExecutionResult } from '@kb-labs/core-platform';
import {
  createBoundedRedactingLineCapture,
  getRequestSensitiveValues,
  sanitizeUntrustedLogMeta,
  SerializedErrorEnvelopeError,
} from '@kb-labs/core-platform';
import { AbortError } from '@kb-labs/plugin-contracts';
import type { ErrorEnvelope, SerializedError } from '@kb-labs/core-platform';
import { createStdioChannel, StdioPlatformServer } from '@kb-labs/core-ipc';
import type { ExecutionRequest } from '@kb-labs/core-platform';
import type { EnvironmentExecutionStream } from '@kb-labs/core-platform/adapters';
import type { PluginContextDescriptor } from '@kb-labs/plugin-contracts';
import { createHostGovernedIpcPlatform } from '@kb-labs/plugin-runtime';

/** Emit a child log frame using a closed severity switch and isolated `pluginMeta`. */
function emitFramedLog(
  logger: IPlatformAdapters['logger'],
  level: string,
  stream: string,
  rawMessage: string,
  rawMeta: unknown,
  secrets: readonly string[],
): void {
  const capture = createBoundedRedactingLineCapture(
    (sanitizedMessage) => {
      const pluginMeta = sanitizeUntrustedLogMeta(rawMeta, { secrets });
      const meta: Record<string, unknown> = {
        stream: stream === 'stderr' ? 'stderr' : 'stdout',
        ...(pluginMeta ? { pluginMeta } : {}),
      };
      switch (level) {
        case 'trace':
          logger.trace(sanitizedMessage, meta);
          break;
        case 'debug':
          logger.debug(sanitizedMessage, meta);
          break;
        case 'warn':
          logger.warn(sanitizedMessage, meta);
          break;
        case 'error':
          logger.error(sanitizedMessage, undefined, meta);
          break;
        case 'fatal':
          logger.fatal(sanitizedMessage, undefined, meta);
          break;
        case 'info':
        default:
          logger.info(sanitizedMessage, meta);
          break;
      }
    },
    { getSecrets: () => secrets },
  );
  capture.write(rawMessage);
  capture.flush();
}

/** Drives a runtime process using the shared stdio protocol and host-side platform RPC. */
export class StdioExecutionTransport implements IExecutionTransport {
  private readonly channel;
  private readonly rawPlatform: IPlatformAdapters;
  private platformServer: StdioPlatformServer | null = null;
  private readonly writable: Writable;

  constructor(
    stream: EnvironmentExecutionStream,
    platform: IPlatformAdapters,
    options?: { getSensitiveValues?: () => readonly string[] },
  ) {
    this.writable = stream.writable;
    this.rawPlatform = platform;
    this.channel = createStdioChannel(stream.readable, stream.writable);
    const getSecrets = (): readonly string[] => {
      const extra = options?.getSensitiveValues?.() ?? [];
      const requestValues = getRequestSensitiveValues();
      return extra.length > 0 ? [...extra, ...requestValues] : requestValues;
    };
    this.channel.on('log', (frame) => {
      emitFramedLog(platform.logger, frame.level, frame.stream, frame.message, frame.meta, getSecrets());
    });
    const diagnosticCapture = createBoundedRedactingLineCapture(
      (line) => {
        platform.logger.error(line, undefined, { stream: 'stderr', source: 'container' });
      },
      { getSecrets },
    );
    stream.diagnostics.on('data', (chunk: Buffer) => {
      diagnosticCapture.write(chunk);
    });
    stream.diagnostics.on('end', () => {
      diagnosticCapture.flush();
    });
  }

  execute(request: ExecutionRequest, options?: ExecutionTransportOptions): Promise<TransportExecutionResult> {
    const requestId = request.executionId;
    return new Promise((resolveResult, reject) => {
      let settled = false;
      let finishPromise: Promise<void> | undefined;
      const unsubscribers: Array<() => void> = [];
      const abortHandler = () => {
        if (settled) { return; }
        void this.channel.send({ type: 'execution:cancel', requestId }).catch(() => {});
        fail(new AbortError());
      };
      const finish = () => {
        if (finishPromise) { return finishPromise; }
        settled = true;
        for (const unsubscribe of unsubscribers) { unsubscribe(); }
        options?.signal?.removeEventListener('abort', abortHandler);
        const server = this.platformServer;
        this.platformServer = null;
        finishPromise = (server ? server.close().catch(() => {}) : Promise.resolve())
          .then(() => this.channel.close());
        return finishPromise;
      };
      const fail = (error: Error) => {
        if (settled) { return; }
        void finish().then(() => {
          if (error instanceof AbortError) { this.writable.end(); }
          reject(error);
        });
      };
      unsubscribers.push(this.channel.on('execution:result', (frame) => {
        if (frame.requestId !== requestId) { fail(new Error('Execution result request id does not match')); return; }
        const data = frame.payloadUndefined ? undefined : frame.payload;
        void finish().then(() => resolveResult({ data }));
      }));
      unsubscribers.push(this.channel.on('execution:error', (frame) => {
        if (frame.requestId !== requestId) { fail(new Error('Execution error request id does not match')); return; }
        if (!isExecutionErrorPayload(frame.payload)) { fail(new Error('Execution error frame has an invalid payload')); return; }
        const errorPayload = frame.payload;
        void finish().then(() => reject(new SerializedErrorEnvelopeError(errorPayload.envelope, errorPayload.serializedError)));
      }));
      unsubscribers.push(this.channel.onError(fail));
      unsubscribers.push(this.channel.onClose(() => fail(new Error('Child control stream closed before execution completed'))));
      options?.signal?.addEventListener('abort', abortHandler, { once: true });
      if (options?.signal?.aborted) { abortHandler(); return; }
      const descriptor = request.descriptor as PluginContextDescriptor;
      let server: StdioPlatformServer;
      try {
        const { governed, allowedAdapters } = createHostGovernedIpcPlatform(this.rawPlatform, descriptor);
        server = new StdioPlatformServer(this.channel, governed, { allowedAdapters });
        this.platformServer = server;
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      const [rawRef = request.handlerRef, exportName] = request.handlerRef.split('#', 2);
      const resolvedModulePath = rawRef.startsWith('/') ? rawRef : resolve(request.pluginRoot, rawRef);
      const handlerPath = exportName ? `${resolvedModulePath}#${exportName}` : resolvedModulePath;
      const payload = {
        requestId,
        descriptor,
        handlerPath,
        input: request.input,
        cwd: request.workspace?.cwd ?? '/workspace',
        strictFilesystemPermissions: true,
        outdir: request.artifacts?.outdir,
        alreadyGoverned: true,
        ...(request.platformRoot ? { platformRoot: request.platformRoot } : {}),
      };
      void this.channel.send({ type: 'execution:start', requestId, payload }).catch((error: unknown) => {
        fail(error instanceof Error ? error : new Error(String(error)));
      });
    });
  }
}

interface ExecutionErrorPayload {
  envelope: ErrorEnvelope;
  serializedError: SerializedError;
}

function isExecutionErrorPayload(value: unknown): value is ExecutionErrorPayload {
  if (typeof value !== 'object' || value === null) { return false; }
  const payload = value as Partial<ExecutionErrorPayload>;
  return typeof payload.envelope === 'object' && payload.envelope !== null
    && typeof payload.serializedError === 'object' && payload.serializedError !== null
    && typeof payload.serializedError.name === 'string'
    && typeof payload.serializedError.message === 'string';
}
