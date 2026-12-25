import { decodeUxSuccessResult } from '@kb-labs/studio-data-client';

/** Decode the canonical Gateway success envelope (or NDJSON execution stream) used by Studio routes. */
export async function readGatewaySuccess<T>(response: Response): Promise<T> {
  const contentType = response.headers?.get?.('content-type') ?? '';
  if (contentType.toLowerCase().includes('application/x-ndjson')) {
    const raw = await response.text();
    const events: Array<Record<string, unknown>> = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        throw Object.assign(new Error('Malformed NDJSON execution stream frame.'), {
          code: 'KB_RUNTIME_GATEWAY_PROTOCOL_FAILURE',
          events,
        });
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw Object.assign(new Error('Malformed NDJSON execution stream frame.'), {
          code: 'KB_RUNTIME_GATEWAY_PROTOCOL_FAILURE',
          events,
        });
      }
      events.push(parsed as Record<string, unknown>);
    }

    const errorEvent = events.find((event) => event.type === 'execution:error');
    if (errorEvent) {
      const errorDetail =
        errorEvent.error && typeof errorEvent.error === 'object'
          ? (errorEvent.error as { code?: unknown; message?: unknown })
          : undefined;
      const message =
        typeof errorDetail?.message === 'string'
          ? errorDetail.message
          : typeof errorEvent.message === 'string'
            ? errorEvent.message
            : 'Execution failed';
      const code =
        typeof errorDetail?.code === 'string'
          ? errorDetail.code
          : typeof errorEvent.code === 'string'
            ? errorEvent.code
            : undefined;
      throw Object.assign(new Error(message), {
        ...(code !== undefined ? { code } : {}),
        error: errorEvent.error,
        events,
      });
    }

    const cancelledEvent = events.find((event) => event.type === 'execution:cancelled');
    if (cancelledEvent) {
      throw Object.assign(new Error('Execution was cancelled.'), {
        code: 'KB_RUNTIME_REQUEST_CANCELLED',
        events,
      });
    }

    const doneEvents = events.filter((event) => event.type === 'execution:done');
    const lastEvent = events[events.length - 1];
    if (
      doneEvents.length !== 1 ||
      !lastEvent ||
      lastEvent.type !== 'execution:done' ||
      typeof lastEvent.exitCode !== 'number' ||
      !Number.isFinite(lastEvent.exitCode)
    ) {
      throw Object.assign(
        new Error('Incomplete NDJSON execution stream: missing terminal execution:done event.'),
        {
          code: 'KB_RUNTIME_GATEWAY_PROTOCOL_FAILURE',
          events,
        },
      );
    }

    const doneEvent = lastEvent;
    const exitCode = doneEvent.exitCode;
    if (exitCode !== 0) {
      throw Object.assign(new Error(`Execution exited with code ${exitCode}`), {
        exitCode,
        events,
      });
    }

    const metadata =
      doneEvent?.metadata && typeof doneEvent.metadata === 'object' && !Array.isArray(doneEvent.metadata)
        ? (doneEvent.metadata as Record<string, unknown>)
        : {};

    return {
      events,
      exitCode,
      ...(metadata.executionPlane !== undefined ? { executionPlane: metadata.executionPlane } : {}),
      result: metadata.result,
    } as unknown as T;
  }

  return decodeUxSuccessResult<T>(await response.json());
}
