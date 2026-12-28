/**
 * Events API implementation
 */

import type {
  EventsAPI,
  PublishDomainEventInput,
  PublishDomainEventResult,
} from '@kb-labs/plugin-contracts';
import {
  MAX_EVENT_PAYLOAD_BYTES,
  MAX_EVENT_REQUEST_KEY_LENGTH,
  ValidationError,
  validateEventType,
} from '@kb-labs/plugin-contracts';

const MAX_EVENT_PAYLOAD_DEPTH = 16;

/** Error code raised when durable domain event publishing is unavailable. */
export const EVENT_PUBLISHER_UNAVAILABLE_CODE = 'KB_EVENT_PUBLISHER_UNAVAILABLE' as const;

/**
 * Raised when a plugin calls `events.publish()` in a runtime without a wired
 * durable domain event publisher. Always fails closed instead of silently dropping.
 */
export class EventPublisherUnavailableError extends Error {
  public readonly code = EVENT_PUBLISHER_UNAVAILABLE_CODE;

  constructor(message = 'Durable domain event publisher is unavailable in this runtime context') {
    super(message);
    this.name = 'EventPublisherUnavailableError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * Legacy volatile event emitter function type.
 */
export type EventEmitterFn = (event: string, payload?: unknown) => Promise<void>;

/**
 * Durable domain event publisher function type.
 */
export type DomainEventPublisherFn = <T extends Record<string, unknown>>(
  input: PublishDomainEventInput<T>,
) => Promise<PublishDomainEventResult>;

export interface CreateEventsAPIOptions {
  pluginId: string;
  emitter: EventEmitterFn;
  domainPublisher?: DomainEventPublisherFn;
}

function utf8ByteLength(value: string): number {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(value).byteLength;
  }
  return Buffer.byteLength(value, 'utf8');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function validateJsonValue(value: unknown, depth: number, seen: WeakSet<object>, path: string): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new ValidationError(`Event payload field "${path}" must be a finite number`, {
        field: path,
      });
    }
    return;
  }
  if (typeof value === 'bigint' || typeof value === 'symbol' || typeof value === 'function') {
    throw new ValidationError(`Event payload field "${path}" is not JSON-serializable`, {
      field: path,
    });
  }
  if (typeof value === 'undefined') {
    return;
  }
  if (depth > MAX_EVENT_PAYLOAD_DEPTH) {
    throw new ValidationError(
      `Event payload exceeds maximum nesting depth of ${MAX_EVENT_PAYLOAD_DEPTH}`,
      { field: path },
    );
  }
  if (typeof value === 'object') {
    if (seen.has(value)) {
      throw new ValidationError(`Event payload field "${path}" contains a circular reference`, {
        field: path,
      });
    }
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i += 1) {
          const item = value[i];
          if (item === undefined) {
            throw new ValidationError(`Event payload array item "${path}[${i}]" must not be undefined`, {
              field: `${path}[${i}]`,
            });
          }
          validateJsonValue(item, depth + 1, seen, `${path}[${i}]`);
        }
        return;
      }
      if (!isPlainObject(value)) {
        throw new ValidationError(`Event payload field "${path}" must be a plain JSON object`, {
          field: path,
        });
      }
      for (const [key, entry] of Object.entries(value)) {
        validateJsonValue(entry, depth + 1, seen, `${path}.${key}`);
      }
    } finally {
      seen.delete(value);
    }
  }
}

function validateDomainEventInput<T extends Record<string, unknown>>(
  input: PublishDomainEventInput<T>,
): void {
  if (!input || typeof input !== 'object') {
    throw new ValidationError('Domain event input must be an object', {
      field: 'input',
    });
  }

  const typeCheck = validateEventType(input.type);
  if (!typeCheck.valid) {
    throw new ValidationError(typeCheck.reason, {
      field: 'type',
    });
  }

  if (typeof input.version !== 'number' || !Number.isInteger(input.version) || input.version < 1) {
    throw new ValidationError('Domain event version must be a positive integer', {
      field: 'version',
    });
  }

  if (typeof input.requestKey !== 'string' || input.requestKey.trim().length === 0) {
    throw new ValidationError('Domain event requestKey must be a non-empty string', {
      field: 'requestKey',
    });
  }

  if (input.requestKey.length > MAX_EVENT_REQUEST_KEY_LENGTH) {
    throw new ValidationError(
      `Domain event requestKey exceeds maximum length of ${MAX_EVENT_REQUEST_KEY_LENGTH}`,
      {
        field: 'requestKey',
      },
    );
  }

  if (!isPlainObject(input.data)) {
    throw new ValidationError('Domain event data must be a plain JSON object', {
      field: 'data',
    });
  }

  validateJsonValue(input.data, 1, new WeakSet<object>(), 'data');

  let serialized: string;
  try {
    serialized = JSON.stringify(input.data);
  } catch {
    throw new ValidationError('Domain event data is not JSON-serializable', {
      field: 'data',
    });
  }

  const bytes = utf8ByteLength(serialized);
  if (bytes > MAX_EVENT_PAYLOAD_BYTES) {
    throw new ValidationError(
      `Domain event data size (${bytes} bytes) exceeds maximum of ${MAX_EVENT_PAYLOAD_BYTES} bytes`,
      {
        field: 'data',
      },
    );
  }
}

/**
 * Create EventsAPI for publishing legacy volatile and durable domain events.
 */
export function createEventsAPI(options: CreateEventsAPIOptions): EventsAPI {
  const { pluginId, emitter, domainPublisher } = options;

  return {
    async emit(event: string, payload?: unknown): Promise<void> {
      // Prefix event with plugin ID for namespacing
      const prefixedEvent = `${pluginId}:${event}`;
      await emitter(prefixedEvent, payload);
    },

    async publish<T extends Record<string, unknown>>(
      input: PublishDomainEventInput<T>,
    ): Promise<PublishDomainEventResult> {
      if (!domainPublisher) {
        throw new EventPublisherUnavailableError();
      }
      validateDomainEventInput(input);
      return domainPublisher(input);
    },
  };
}

/**
 * Create a no-op events API (legacy `emit` is a no-op; durable `publish` fails closed).
 */
export function createNoopEventsAPI(): EventsAPI {
  return {
    async emit(): Promise<void> {
      // No-op
    },

    async publish(): Promise<PublishDomainEventResult> {
      throw new EventPublisherUnavailableError();
    },
  };
}
