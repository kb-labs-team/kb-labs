import type {
  ILogger,
  LogActorType,
  LogExecutorType,
  LogLevel,
  LogOrigin,
} from "../adapters/logger.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { setErrorPreviewRedactor } from "../error-envelope/sensitive-redaction.js";
import { redactSecretsOneWay } from "../wrappers/pii-detector.js";

/** Stable identity attached to every platform-owned log record. */
export interface PlatformLogContext {
  applicationId: string;
  serviceId: string;
  instanceId: string;
  layer: string;
}

/** Correlation supplied by the active operation, such as an HTTP request. */
export interface LogCorrelationContext {
  correlationId?: string;
  requestId?: string;
  traceId?: string;
  spanId?: string;
  tenantId?: string;
  projectId?: string;
  nodeId?: string;
  actorId?: string;
  actorType?: LogActorType;
  actorLabel?: string;
  origin?: LogOrigin;
  executorType?: LogExecutorType;
  executorId?: string;
  runId?: string;
  executionId?: string;
}

/** Identity inherited by code executed on behalf of a plugin. */
export interface PluginLogContext {
  pluginId: string;
  pluginVersion?: string;
  pluginKind?: string;
}

export interface LogDiagnostic {
  summary: string;
  causes?: Array<{ kind: string; evidence?: Record<string, unknown> }>;
  state?: { expected?: string; observed?: string };
  remediation?: Array<{
    action: string;
    target?: string;
    command?: string;
    verification?: string;
  }>;
  confidence: "high" | "medium" | "low";
}

export interface LogEvent {
  event: `${string}.${string}`;
  message?: string;
  fields?: Record<string, unknown>;
  error?: Error;
  diagnostic?: LogDiagnostic;
}

export type LogContext = PlatformLogContext &
  Partial<LogCorrelationContext & PluginLogContext> & {
    component?: string;
    operation?: string;
  };

/**
 * Context-aware logger for platform code.
 *
 * Identity and correlation fields are inherited parent-first: a child can add
 * context, but cannot replace a value already established by its parent.
 * Dynamic scopes (component and operation) are emitted as record metadata so
 * Pino never receives duplicate child bindings.
 */
export interface IContextLogger extends ILogger {
  readonly context: Readonly<LogContext>;
  with(context: Partial<LogContext> & Record<string, unknown>): IContextLogger;
  forComponent(component: string): IContextLogger;
  forOperation(
    operation: string,
    correlation?: LogCorrelationContext,
  ): IContextLogger;
  forPlugin(context: PluginLogContext): IContextLogger;
  /** Register process-sensitive values for redaction in this logger tree. */
  registerSensitiveValues(values: readonly string[]): void;
  /** Replace values in a named bounded slot (e.g. rotating token pair) without unbounded growth. */
  setSensitiveSlot?(slotKey: string, values: readonly string[]): void;
  /** Redact values owned by the process before values leave the logging boundary. */
  redactSensitiveValues<T>(value: T): T;
  event(level: LogLevel, event: LogEvent): void;
}

const INHERITED_FIELDS = new Set<keyof LogContext>([
  "applicationId",
  "serviceId",
  "instanceId",
  "layer",
  "correlationId",
  "requestId",
  "traceId",
  "spanId",
  "tenantId",
  "projectId",
  "nodeId",
  "actorId",
  "actorType",
  "actorLabel",
  "origin",
  "executorType",
  "executorId",
  "runId",
  "executionId",
  "pluginId",
  "pluginVersion",
  "pluginKind",
]);

/** Per-event fields that must never be stored on logger context or inherited by children. */
const EVENT_SCOPED_FIELDS = new Set<string>([
  "event",
  "outcome",
  "targetType",
  "targetId",
  "targetLabel",
  "errorCode",
  "details",
  "credentialId",
]);

const CONTEXT_FIELDS = new Set<string>([
  ...INHERITED_FIELDS,
  "component",
  "operation",
]);

/** All keys reserved by the platform log contract. */
export const PLATFORM_LOG_FIELDS = new Set<string>(CONTEXT_FIELDS);

/** Agent diagnostics are intentionally opt-in because they are richer than human logs. */
export function isAgentDiagnosticsEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env.KB_DIAGNOSTICS === "agent";
}

function mergeContext(
  parent: LogContext,
  additions: Partial<LogContext> & Record<string, unknown>,
): LogContext {
  const next: Record<string, unknown> = { ...parent };

  for (const [key, value] of Object.entries(additions)) {
    if (value === undefined) {
      continue;
    }
    if (EVENT_SCOPED_FIELDS.has(key)) {
      continue;
    }
    if (
      INHERITED_FIELDS.has(key as keyof LogContext) &&
      next[key] !== undefined
    ) {
      continue;
    }
    next[key] = value;
  }

  return next as unknown as LogContext;
}

function mergeRecord(
  context: LogContext,
  fields?: Record<string, unknown>,
): Record<string, unknown> {
  const record: Record<string, unknown> = { ...context };
  for (const [key, value] of Object.entries(fields ?? {})) {
    if (
      INHERITED_FIELDS.has(key as keyof LogContext) &&
      record[key] !== undefined
    ) {
      continue;
    }
    record[key] = value;
  }
  if (context.origin === "plugin") {
    record.origin = "plugin";
  }
  return record;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

class SensitiveValueRegistry {
  private current: readonly string[] = Object.freeze([]);
  private readonly slots = new Map<string, readonly string[]>();

  public get values(): readonly string[] {
    const out = new Set<string>(this.current);
    for (const slotValues of this.slots.values()) {
      for (const value of slotValues) {
        if (value) {
          out.add(value);
        }
      }
    }
    return Object.freeze([...out]);
  }

  public register(values: readonly string[]): void {
    this.current = Object.freeze([...new Set([...this.current, ...values.filter(Boolean)])]);
  }

  public setSlot(slotKey: string, values: readonly string[]): void {
    const filtered = values.filter(Boolean);
    if (filtered.length === 0) {
      this.slots.delete(slotKey);
    } else {
      this.slots.set(slotKey, Object.freeze([...new Set(filtered)]));
    }
  }

  public redactString(value: string): string {
    return redactSecretsOneWay(this.redactWithValues(value, this.activeValues()));
  }

  public activeValues(): readonly string[] {
    const out = new Set<string>(this.current);
    for (const slotValues of this.slots.values()) {
      for (const value of slotValues) {
        if (value) {
          out.add(value);
        }
      }
    }
    for (const value of requestSensitiveValues.getStore() ?? []) {
      if (value) {
        out.add(value);
      }
    }
    return [...out];
  }

  public redactWithValues(value: string, values: readonly string[]): string {
    return [...values].sort((left, right) => right.length - left.length)
      .reduce((redacted, sensitive) => redacted.split(sensitive).join('[REDACTED]'), value);
  }
}

const requestSensitiveValues = new AsyncLocalStorage<readonly string[]>();
let processSensitiveValues: SensitiveValueRegistry | undefined;
let processRootContext: PlatformLogContext | undefined;
const loggerRegistries = new WeakMap<object, SensitiveValueRegistry>();
const contextRegistries = new WeakMap<object, SensitiveValueRegistry>();

function getProcessSensitiveValues(): SensitiveValueRegistry {
  processSensitiveValues ??= new SensitiveValueRegistry();
  return processSensitiveValues;
}

setErrorPreviewRedactor((value) => getProcessSensitiveValues().redactString(value));

class ContextLogger implements IContextLogger {
  public readonly context: Readonly<LogContext>;

  public constructor(
    private readonly base: ILogger,
    context: LogContext,
    private readonly sensitiveValues: SensitiveValueRegistry = getProcessSensitiveValues(),
  ) {
    this.context = Object.freeze({ ...context });
    loggerRegistries.set(this, sensitiveValues);
  }

  public with(
    context: Partial<LogContext> & Record<string, unknown>,
  ): IContextLogger {
    return new ContextLogger(
      this.base,
      mergeContext(this.context, context),
      this.sensitiveValues,
    );
  }

  public forComponent(component: string): IContextLogger {
    return this.with({ component });
  }

  public forOperation(
    operation: string,
    correlation: LogCorrelationContext = {},
  ): IContextLogger {
    return this.with({ operation, ...correlation });
  }

  public forPlugin(context: PluginLogContext): IContextLogger {
    const merged = mergeContext(this.context, { ...context });
    return new ContextLogger(
      this.base,
      { ...merged, origin: "plugin" },
      this.sensitiveValues,
    );
  }

  public registerSensitiveValues(values: readonly string[]): void {
    this.sensitiveValues.register(values);
  }

  public setSensitiveSlot(slotKey: string, values: readonly string[]): void {
    this.sensitiveValues.setSlot(slotKey, values);
  }

  public redactSensitiveValues<T>(value: T): T {
    return this.redactValue(value) as T;
  }

  public event(level: LogLevel, event: LogEvent): void {
    const fields = {
      event: event.event,
      ...(event.fields ?? {}),
      ...(event.diagnostic && isAgentDiagnosticsEnabled()
        ? { diagnostic: event.diagnostic }
        : {}),
    };
    const message = event.message ?? event.event;
    this.write(level, message, fields, event.error);
  }

  public trace(message: string, meta?: Record<string, unknown>): void {
    const normalized = this.normalizeMessage(message, meta);
    this.base.trace(
      this.redactString(normalized.message),
      this.redactRecord(mergeRecord(this.context, normalized.meta)),
    );
  }
  public debug(message: string, meta?: Record<string, unknown>): void {
    const normalized = this.normalizeMessage(message, meta);
    this.base.debug(
      this.redactString(normalized.message),
      this.redactRecord(mergeRecord(this.context, normalized.meta)),
    );
  }
  public info(message: string, meta?: Record<string, unknown>): void {
    const normalized = this.normalizeMessage(message, meta);
    this.base.info(
      this.redactString(normalized.message),
      this.redactRecord(mergeRecord(this.context, normalized.meta)),
    );
  }
  public warn(message: string, meta?: Record<string, unknown>): void {
    const normalized = this.normalizeMessage(message, meta);
    this.base.warn(
      this.redactString(normalized.message),
      this.redactRecord(mergeRecord(this.context, normalized.meta)),
    );
  }
  public error(
    message: string,
    error?: Error,
    meta?: Record<string, unknown>,
  ): void {
    const normalized = this.normalizeError(message, error, meta);
    this.base.error(
      this.redactString(normalized.message),
      this.redactError(normalized.error),
      this.redactRecord(mergeRecord(this.context, normalized.meta)),
    );
  }
  public fatal(
    message: string,
    error?: Error,
    meta?: Record<string, unknown>,
  ): void {
    const normalized = this.normalizeError(message, error, meta);
    this.base.fatal(
      this.redactString(normalized.message),
      this.redactError(normalized.error),
      this.redactRecord(mergeRecord(this.context, normalized.meta)),
    );
  }

  public child(bindings: Record<string, unknown>): IContextLogger {
    return this.with(bindings);
  }

  public getLogBuffer() {
    return this.base.getLogBuffer?.();
  }

  public onLog(callback: Parameters<NonNullable<ILogger["onLog"]>>[0]) {
    return this.base.onLog?.(callback) ?? (() => {});
  }

  public flush(): Promise<void> {
    return this.base.flush();
  }

  /**
   * Preserve Pino's `(fields, message)` convention at the adapter boundary.
   * ILogger's public contract remains `(message, fields)`, but Fastify and
   * third-party plugins may invoke the logger with Pino's runtime convention.
   */
  private normalizeMessage(
    message: unknown,
    meta: unknown,
  ): { message: string; meta?: Record<string, unknown> } {
    if (typeof message === "string") {
      return { message, meta: isRecord(meta) ? meta : undefined };
    }
    return {
      message: typeof meta === "string" ? meta : "Log event",
      meta: isRecord(message) ? message : undefined,
    };
  }

  private normalizeError(
    message: unknown,
    error: unknown,
    meta: unknown,
  ): { message: string; error?: Error; meta?: Record<string, unknown> } {
    if (typeof message === "string") {
      return {
        message,
        error: error instanceof Error ? error : undefined,
        meta: isRecord(meta) ? meta : undefined,
      };
    }
    const errorValue =
      message instanceof Error
        ? message
        : error instanceof Error
          ? error
          : undefined;
    return {
      message:
        typeof error === "string"
          ? error
          : (errorValue?.message ?? "Log event"),
      error: errorValue,
      meta: isRecord(message) ? message : isRecord(meta) ? meta : undefined,
    };
  }

  private write(
    level: LogLevel,
    message: string,
    fields: Record<string, unknown>,
    error?: Error,
  ): void {
    switch (level) {
      case "trace":
        return this.trace(message, fields);
      case "debug":
        return this.debug(message, fields);
      case "info":
        return this.info(message, fields);
      case "warn":
        return this.warn(message, fields);
      case "error":
        return this.error(message, error, fields);
      case "fatal":
        return this.fatal(message, error, fields);
    }
  }

  private redactString(value: string): string {
    return this.sensitiveValues.redactString(value);
  }

  private redactError(error?: Error, seen = new WeakSet<object>()): Error | undefined {
    if (!error || seen.has(error)) {return error;}
    seen.add(error);
    try {
      const message = this.redactString(error.message);
      const name = this.redactString(error.name);
      const stack = error.stack !== undefined ? this.redactString(error.stack) : undefined;
      const cause = this.redactValue(error.cause, seen);
      if (
        message === error.message &&
        name === error.name &&
        stack === error.stack &&
        cause === error.cause
      ) {
        return error;
      }
      const redacted = new Error(message, { cause });
      redacted.name = name;
      if (stack !== undefined) {redacted.stack = stack;}
      return redacted;
    } finally {
      seen.delete(error);
    }
  }

  private redactRecord(record: Record<string, unknown>): Record<string, unknown> {
    return this.redactValue(record) as Record<string, unknown>;
  }

  private redactValue(value: unknown, seen = new WeakSet<object>()): unknown {
    if (typeof value === 'string') {return this.redactString(value);}
    if (Array.isArray(value)) {
      if (seen.has(value)) {return '[Circular]';}
      seen.add(value);
      try {
        return value.map((nested) => this.redactValue(nested, seen));
      } finally {
        seen.delete(value);
      }
    }
    if (value instanceof Error) {return this.redactError(value, seen);}
    if (isPlainRecord(value)) {
      if (seen.has(value)) {return '[Circular]';}
      seen.add(value);
      try {
        return Object.fromEntries(
          Object.entries(value).map(([key, nested]) => [
            this.redactString(key),
            this.redactValue(nested, seen),
          ]),
        );
      } finally {
        seen.delete(value);
      }
    }
    return value;
  }
}

/** Create the root logger for one platform application. */
export function createContextLogger(
  base: ILogger,
  context: PlatformLogContext,
): IContextLogger {
  const registry = loggerRegistries.get(base) ?? contextRegistries.get(context) ?? getProcessSensitiveValues();
  return new ContextLogger(base, context, registry);
}

/** Create the process root log context before resolving runtime configuration. */
export function createProcessRootLogContext(context: PlatformLogContext): PlatformLogContext {
  if (processRootContext) {return processRootContext;}
  processRootContext = Object.freeze({ ...context });
  const registry = getProcessSensitiveValues();
  contextRegistries.set(processRootContext, registry);
  return processRootContext;
}

/** Register resolved values in the launcher-owned process root registry. */
export function registerProcessSensitiveValues(values: readonly string[]): void {
  getProcessSensitiveValues().register(values);
}

/** Apply secret values to logging in one async execution without retaining them process-wide. */
export function withProcessSensitiveValues<T>(values: readonly string[], run: () => T): T {
  return requestSensitiveValues.run(values.filter(Boolean), run);
}

/** Return the request-scoped secrets for boundaries that must redact raw streams. */
export function getRequestSensitiveValues(): readonly string[] {
  return requestSensitiveValues.getStore() ?? [];
}

/** Redact a rendered diagnostic string through the process-owned secret registry. */
export function redactProcessSensitiveString(value: string): string {
  return getProcessSensitiveValues().redactString(value);
}
