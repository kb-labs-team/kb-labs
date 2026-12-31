/**
 * @module @kb-labs/marketplace-api/server
 * Fastify server factory for marketplace service.
 */

import { type FastifyInstance } from 'fastify';
import {
  HttpObservabilityCollector,
  createDaemonServer,
  createServiceReadyResponse,
  type ObservabilityCollectorLike,
} from '@kb-labs/shared-http';
import type { IContextLogger } from '@kb-labs/core-platform';
import { createErrorEnvelope, createCatalogErrorEnvelope, getCatalogEntry, isErrorCode, toErrorEnvelope, type CatalogErrorRequest } from '@kb-labs/core-platform';
import type { ServiceHealthStatus, ObservabilityCheckStatus } from '@kb-labs/core-contracts';
import { registerRoutes } from './routes/index.js';
import { MarketplaceConflictError, MarketplaceInstallRollbackError, MarketplaceVersionError, type MarketplaceService } from '@kb-labs/marketplace-core';
import { ScopeResolutionError, AdapterScopeError, InvalidEntityError, PackageClassificationError } from '@kb-labs/marketplace-core';
import { PackageInstallError, PackageMetadataError, PlatformArtifactPinsError, projectPackageManagerDiagnostics, RegistryPackageError } from '@kb-labs/marketplace-npm';
import { ScopeRequestError } from './scope-parser.js';

export interface CreateServerOptions {
  service: MarketplaceService;
  logger: IContextLogger;
  port?: number;
  host?: string;
  resolveProjectRoot?: (projectId: string) => Promise<string | undefined>;
}

/**
 * Wraps HttpObservabilityCollector to satisfy ObservabilityCollectorLike.
 * The buildHealth() no-arg call from createDaemonServer routes uses a fixed
 * "service registered" check — the same information the original routes conveyed.
 */
function wrapObservability(collector: HttpObservabilityCollector): ObservabilityCollectorLike {
  return {
    register: (server: FastifyInstance) => collector.register(server),
    buildDescribe: () => collector.buildDescribe(),
    renderPrometheusMetrics: (status: string, extra?: string[]) => collector.renderPrometheusMetrics(status as ServiceHealthStatus, extra),
    buildHealth: (_params?: Record<string, unknown>) =>
      collector.buildHealth({
        status: 'healthy' as ServiceHealthStatus,
        checks: [{ id: 'marketplace-service', status: 'ok' as ObservabilityCheckStatus, message: 'Marketplace service registered' }],
        meta: { serviceHealthEndpoint: '/health' },
      }),
  };
}

export async function createServer(opts: CreateServerOptions): Promise<FastifyInstance> {
  const logger = opts.logger;

  const collector = new HttpObservabilityCollector({
    serviceId: 'marketplace',
    serviceType: 'http-api',
    version: '0.1.0',
    logsSource: 'marketplace',
  });
  const observability = wrapObservability(collector);

  return createDaemonServer({
    serviceId: 'marketplace',
    logger,
    observability,
    // Preserve the legacy /health contract { status:'ok', service, ts },
    // not the observability buildHealth() shape.
    healthResponse: () => ({ status: 'ok', service: 'marketplace', ts: Date.now() }),
    // /ready must return { ready, components } (createServiceReadyResponse shape),
    // not the bare buildHealth() payload. The host integration checks the ready
    // flag and body.components.marketplaceService.
    readyCheck: () =>
      createServiceReadyResponse({
        ready: true,
        components: { marketplaceService: { ready: true } },
      }),
    openapi: {
      title: 'KB Labs Marketplace',
      description: 'Unified marketplace for plugins, adapters, workflows, and more',
    },
    setErrorHandler: (app) => {
      // Keep all route failures on one catalog-backed response and logging boundary.
      app.setErrorHandler((unknownError, request, reply) => {
        const err = asError(unknownError);
        const correlationId = request.id;
        const body = request.body as { scope?: string } | undefined;
        const scope = typeof body?.scope === 'string' ? body.scope : 'platform';
        const mapped = mapMarketplaceError(err, correlationId, scope);
        const capturedPackageManagerDiagnostics = collectPackageManagerDiagnostics(err);
        const packageInstallError = findPackageInstallError(err);
        const packageManagerStage = packageInstallError ? safePackageManagerStage(packageInstallError.packageManagerStage) : undefined;
        const packageManagerErrno = packageInstallError ? safePackageManagerErrno(packageInstallError.packageManagerErrno) : undefined;
        const packageManagerSyscall = packageInstallError ? safePackageManagerSyscall(packageInstallError.packageManagerSyscall) : undefined;
        const packageManagerPathCategory = packageInstallError ? safePackageManagerPathCategory(packageInstallError.packageManagerPathCategory) : undefined;
        const installFailureCodes = packageInstallError ? {
          ...(packageInstallError.primaryFailureCode ? { primaryInstallFailureCode: packageInstallError.primaryFailureCode } : {}),
          ...(packageInstallError.recoveryFailureCode ? { packageManagerRecoveryFailureCode: packageInstallError.recoveryFailureCode } : {}),
          ...(packageManagerStage ? { packageManagerStage } : {}),
          ...(packageManagerErrno ? { packageManagerErrno } : {}),
          ...(packageManagerSyscall ? { packageManagerSyscall } : {}),
          ...(packageManagerPathCategory ? { packageManagerPathCategory } : {}),
        } : {};
        const packageManagerDiagnostics = capturedPackageManagerDiagnostics.length > 0
          ? logger.redactSensitiveValues(projectPackageManagerDiagnostics(capturedPackageManagerDiagnostics))
          : undefined;
        const logError = capturedPackageManagerDiagnostics.length > 0
          ? new Error('Marketplace package-manager operation failed.')
          : err;
        logger.forOperation('marketplace.api.request', { requestId: correlationId }).error(
          'Marketplace API request failed',
          logError,
          {
            correlationId,
            requestId: correlationId,
            errorCode: mapped.envelope.code,
            statusCode: mapped.statusCode,
            cause: mapped.envelope.cause,
            ...installFailureCodes,
            ...(packageManagerDiagnostics ? { packageManagerDiagnostics } : {}),
          },
        );
        return reply.code(mapped.statusCode).send({ ok: false, error: mapped.envelope });
      });
    },
    registerRoutes: async (app) => {
      // Decorate with service and observability instances before registering routes.
      app.decorate('marketplace', opts.service);
      app.decorate('observability', collector);
      app.decorate('resolveProjectRoot', opts.resolveProjectRoot);

      await collector.observeOperation('marketplace.bootstrap', () => registerRoutes(app));
    },
  });
}

function collectPackageManagerDiagnostics(error: unknown): PackageInstallError['packageManagerDiagnostics'][number][] {
  const diagnostics: PackageInstallError['packageManagerDiagnostics'][number][] = [];
  const visited = new Set<unknown>();
  const visit = (value: unknown): void => {
    if (!value || typeof value !== 'object' || visited.has(value)) { return; }
    visited.add(value);
    if (value instanceof PackageInstallError) { diagnostics.push(...value.packageManagerDiagnostics); }
    if (value instanceof AggregateError) {
      for (const nested of value.errors) { visit(nested); }
    }
    if ('cause' in value) { visit((value as { cause?: unknown }).cause); }
  };
  visit(error);
  return diagnostics;
}

function findPackageInstallError(error: unknown): PackageInstallError | undefined {
  const visited = new Set<unknown>();
  const visit = (value: unknown): PackageInstallError | undefined => {
    if (!value || typeof value !== 'object' || visited.has(value)) { return undefined; }
    visited.add(value);
    if (value instanceof PackageInstallError) { return value; }
    if (value instanceof AggregateError) {
      for (const nested of value.errors) {
        const found = visit(nested);
        if (found) { return found; }
      }
    }
    if ('cause' in value) { return visit((value as { cause?: unknown }).cause); }
    return undefined;
  };
  return visit(error);
}

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

type MarketplaceErrorEnvelope = ReturnType<typeof createErrorEnvelope>;

function customMarketplaceErrorEnvelope(
  base: MarketplaceErrorEnvelope,
  code: 'KB_CONFLICT' | 'VERSION_YANKED' | 'DOWNGRADE_NOT_ALLOWED',
  details: Record<string, string>,
): MarketplaceErrorEnvelope {
  return { ...base, code, details } as MarketplaceErrorEnvelope;
}

function mapMarketplaceError(err: Error, correlationId: string, scope: string): { statusCode: number; envelope: MarketplaceErrorEnvelope } {
  if (err instanceof MarketplaceConflictError) {
    const base = createErrorEnvelope('KB_UPDATE_CONFLICT', {
      correlationId,
      message: err.message,
      hint: err.hint,
    });
    return {
      statusCode: 409,
      envelope: customMarketplaceErrorEnvelope(base, 'KB_CONFLICT', err.details),
    };
  }
  if (err instanceof MarketplaceInstallRollbackError) {
    const entry = getCatalogEntry('KB_MARKETPLACE_INSTALL_FAILED');
    const packageInstallError = findPackageInstallError(err);
    const packageManagerDiagnostics = packageInstallError
      ? projectPackageManagerDiagnostics(packageInstallError.packageManagerDiagnostics)
      : [];
    const addDiagnostics = packageManagerDiagnostics.filter(item => item.operation === 'pnpm.add');
    const packageManagerDiagnostic = addDiagnostics.find(item => item.output !== 'No recognized pnpm error code')?.output
      ?? addDiagnostics[0]?.output;
    const packageManagerStage = safePackageManagerStage(packageInstallError?.packageManagerStage);
    const packageManagerErrno = safePackageManagerErrno(packageInstallError?.packageManagerErrno);
    const packageManagerSyscall = safePackageManagerSyscall(packageInstallError?.packageManagerSyscall);
    const packageManagerPathCategory = safePackageManagerPathCategory(packageInstallError?.packageManagerPathCategory);
    return {
      statusCode: entry?.httpStatus ?? 500,
      envelope: createErrorEnvelope('KB_MARKETPLACE_INSTALL_FAILED', {
        correlationId,
        message: err.message,
        hint: err.hint,
        details: {
          package: err.packageId,
          scope: err.scope,
          source: err.source,
          ...(packageManagerDiagnostic ? { packageManagerDiagnostic } : {}),
          ...(packageManagerStage ? { packageManagerStage } : {}),
          ...(packageManagerErrno ? { packageManagerErrno } : {}),
          ...(packageManagerSyscall ? { packageManagerSyscall } : {}),
          ...(packageManagerPathCategory ? { packageManagerPathCategory } : {}),
        },
        templateValues: { sourceName: err.source },
      }),
    };
  }

  type Diagnostic = CatalogErrorRequest;
  let diagnostic: Diagnostic = { code: 'KB_RUNTIME_UNEXPECTED', details: {} };
  let message: string | undefined;
  let hint: string | undefined;

  if ('validation' in err) {
    diagnostic = { code: 'KB_RUNTIME_INPUT_INVALID', details: {} };
    message = err.message;
  } else if (err instanceof ScopeRequestError || err instanceof ScopeResolutionError || err instanceof AdapterScopeError) {
    diagnostic = { code: 'KB_RUNTIME_INPUT_INVALID', details: {} };
    message = err.message;
  } else if (err instanceof InvalidEntityError || err instanceof PackageClassificationError) {
    diagnostic = { code: 'KB_MARKETPLACE_PACKAGE_INVALID', details: {} };
    message = err.message;
    hint = err instanceof PackageClassificationError ? err.hint : undefined;
  } else if (err instanceof PlatformArtifactPinsError) {
    diagnostic = { code: 'KB_MARKETPLACE_PLATFORM_ARTIFACT_PINS_MISSING', details: {} };
    message = err.message;
    hint = err.hint;
  } else if (err instanceof PackageMetadataError) {
    if (err.code === 'PACKAGE_NOT_FOUND') {
      diagnostic = { code: 'KB_PLUGIN_NOT_FOUND', details: { plugin: err.packageId } };
    } else if (err.code === 'AUTH_FAILED') {
      diagnostic = { code: 'KB_MARKETPLACE_AUTH_FAILED', details: { package: err.packageId, scope } };
    } else if (err.code === 'TRANSPORT_FAILED') {
      diagnostic = { code: 'KB_MARKETPLACE_TRANSPORT_FAILED', details: { package: err.packageId, scope } };
    } else {
      diagnostic = { code: 'KB_MARKETPLACE_RESOLUTION_FAILED', details: { package: err.packageId, scope } };
    }
  } else if (err instanceof RegistryPackageError) {
    if (err.code === 'VERSION_YANKED') {
      const base = createErrorEnvelope('KB_AUTH_FORBIDDEN', {
        correlationId,
        details: { permission: 'registry:install' },
        message: err.message,
        hint: err.hint,
      });
      return {
        statusCode: 403,
        envelope: customMarketplaceErrorEnvelope(base, 'VERSION_YANKED', { package: err.identity, scope }),
      };
    }
    if (err.code === 'SIGNATURE_INVALID') { diagnostic = { code: 'KB_MARKETPLACE_SIGNATURE_INVALID', details: { package: err.identity, scope } }; }
    else if (err.code === 'INTEGRITY_MISMATCH') { diagnostic = { code: 'KB_MARKETPLACE_INTEGRITY_MISMATCH', details: { package: err.identity, scope } }; }
    else if (err.code === 'AUTH_FAILED') { diagnostic = { code: 'KB_MARKETPLACE_AUTH_FAILED', details: { package: err.identity, scope } }; }
    else if (err.code === 'TRANSPORT_FAILED') { diagnostic = { code: 'KB_MARKETPLACE_TRANSPORT_FAILED', details: { package: err.identity, scope } }; }
    else if (err.code === 'IDENTITY_RESERVED') { diagnostic = { code: 'KB_MARKETPLACE_IDENTITY_RESERVED', details: { package: err.identity, scope } }; }
    else { diagnostic = { code: 'KB_MARKETPLACE_RESOLUTION_FAILED', details: { package: err.identity, scope } }; }
  } else if (err instanceof PackageInstallError) {
    if (err.code === 'NOT_FOUND') {
      diagnostic = { code: 'KB_PLUGIN_NOT_FOUND', details: { plugin: err.spec } };
    } else if (err.code === 'RELEASE_TOO_FRESH') {
      diagnostic = { code: 'KB_MARKETPLACE_PACKAGE_TOO_FRESH', details: { package: err.spec, scope } };
    } else if (err.code === 'INTEGRITY_MISMATCH') {
      const packageManagerStage = safePackageManagerStage(err.packageManagerStage);
      const packageManagerErrno = safePackageManagerErrno(err.packageManagerErrno);
      const packageManagerSyscall = safePackageManagerSyscall(err.packageManagerSyscall);
      const packageManagerPathCategory = safePackageManagerPathCategory(err.packageManagerPathCategory);
      diagnostic = {
        code: 'KB_MARKETPLACE_INTEGRITY_MISMATCH',
        details: {
          package: err.spec,
          scope,
          ...(packageManagerStage ? { packageManagerStage } : {}),
          ...(packageManagerErrno ? { packageManagerErrno } : {}),
          ...(packageManagerSyscall ? { packageManagerSyscall } : {}),
          ...(packageManagerPathCategory ? { packageManagerPathCategory } : {}),
        },
      };
    } else {
      const cause = err.primaryFailureCode && err.recoveryFailureCode
        ? `Marketplace install failed (${err.primaryFailureCode}); package-manager recovery failed (${err.recoveryFailureCode}).`
        : `Package manager operation failed (${err.code}).`;
      const packageManagerDiagnostics = projectPackageManagerDiagnostics(err.packageManagerDiagnostics);
      const addDiagnostics = packageManagerDiagnostics.filter(item => item.operation === 'pnpm.add');
      const packageManagerDiagnostic = addDiagnostics.find(item => item.output !== 'No recognized pnpm error code')?.output
        ?? addDiagnostics[0]?.output
        ?? packageManagerDiagnostics.find(item => item.output !== 'No recognized pnpm error code')?.output
        ?? packageManagerDiagnostics[0]?.output;
      const packageManagerStage = safePackageManagerStage(err.packageManagerStage);
      const packageManagerErrno = safePackageManagerErrno(err.packageManagerErrno);
      const packageManagerSyscall = safePackageManagerSyscall(err.packageManagerSyscall);
      const packageManagerPathCategory = safePackageManagerPathCategory(err.packageManagerPathCategory);
      diagnostic = {
        code: 'KB_MARKETPLACE_INSTALL_FAILED',
        details: {
          package: err.spec,
          scope,
          source: 'npm',
          ...(packageManagerDiagnostic ? { packageManagerDiagnostic } : {}),
          ...(packageManagerStage ? { packageManagerStage } : {}),
          ...(packageManagerErrno ? { packageManagerErrno } : {}),
          ...(packageManagerSyscall ? { packageManagerSyscall } : {}),
          ...(packageManagerPathCategory ? { packageManagerPathCategory } : {}),
        },
        cause,
        templateValues: { sourceName: 'npm' },
      };
    }
  } else if (err instanceof MarketplaceVersionError) {
    if (err.code === 'VERSION_YANKED') {
      const base = createErrorEnvelope('KB_AUTH_FORBIDDEN', {
        correlationId,
        details: { permission: 'registry:install' },
        message: err.message,
        hint: err.hint,
      });
      return {
        statusCode: 403,
        envelope: customMarketplaceErrorEnvelope(base, 'VERSION_YANKED', {
          package: err.packageId,
          ...(err.installedVersion ? { installedVersion: err.installedVersion } : {}),
          requestedVersion: err.requestedVersion,
          scope,
        }),
      };
    }
    if (err.code === 'DOWNGRADE_NOT_ALLOWED') {
      const base = createErrorEnvelope('KB_MARKETPLACE_VERSION_NOT_HIGHER', {
        correlationId,
        details: {
          package: err.packageId,
          installedVersion: err.installedVersion,
          requestedVersion: err.requestedVersion,
          scope,
        },
        message: err.message,
        hint: err.hint,
      });
      return {
        statusCode: 409,
        envelope: customMarketplaceErrorEnvelope(base, 'DOWNGRADE_NOT_ALLOWED', {
          package: err.packageId,
          installedVersion: err.installedVersion,
          requestedVersion: err.requestedVersion,
          scope,
        }),
      };
    }
    if (err.code === 'INTEGRITY_MISMATCH') {
      diagnostic = { code: 'KB_MARKETPLACE_VERSION_IMMUTABLE', details: { package: err.packageId, installedVersion: err.installedVersion, requestedVersion: err.requestedVersion, scope } };
      message = err.message;
      hint = `Do not replace ${err.packageId}@${err.installedVersion}; publish a higher version, then run "kb marketplace install ${err.packageId}@latest --scope ${scope}".`;
    } else if (err.code === 'VERSION_NOT_HIGHER') {
      diagnostic = { code: 'KB_MARKETPLACE_VERSION_NOT_HIGHER', details: { package: err.packageId, installedVersion: err.installedVersion, requestedVersion: err.requestedVersion, scope } };
      message = err.message;
      hint = `Only a version higher than ${err.installedVersion} can be installed. Publish one, then run "kb marketplace update ${err.packageId} --scope ${scope}".`;
    } else {
      diagnostic = { code: 'KB_MARKETPLACE_RESOLUTION_FAILED', details: { package: err.packageId, scope } };
      message = err.message;
      hint = `Check the registry version metadata for ${err.packageId}, then retry the Marketplace operation.`;
    }
  }

  if (diagnostic.code === 'KB_RUNTIME_UNEXPECTED') {
    const catalogued = toErrorEnvelope(err, { correlationId });
    if (catalogued.code !== 'KB_RUNTIME_UNEXPECTED' && isErrorCode(catalogued.code)) {
      const catalogEntry = getCatalogEntry(catalogued.code);
      if (catalogEntry?.httpStatus) {
        return { statusCode: catalogEntry.httpStatus, envelope: catalogued };
      }
    }
  }

  const entry = getCatalogEntry(diagnostic.code);
  const contextual = { ...diagnostic, correlationId };
  const envelope = message !== undefined && hint !== undefined
    ? createCatalogErrorEnvelope({ ...contextual, message, hint })
    : message !== undefined
      ? createCatalogErrorEnvelope({ ...contextual, message })
      : hint !== undefined
        ? createCatalogErrorEnvelope({ ...contextual, hint })
        : createCatalogErrorEnvelope(contextual);
  return { statusCode: entry.httpStatus, envelope };
}

const SAFE_PACKAGE_MANAGER_STAGES = new Set([
  'pnpm-add', 'post-add-manifest', 'post-add-lockfile', 'post-add-integrity-check', 'post-add-content-hash',
]);
const SAFE_PACKAGE_MANAGER_ERRNOS = new Set([
  'EACCES', 'EIO', 'EISDIR', 'EMFILE', 'ENFILE', 'ENOENT', 'ENOSPC', 'ENOTDIR', 'EPERM', 'EROFS',
]);
const SAFE_PACKAGE_MANAGER_SYSCALLS = new Set([
  'access', 'chmod', 'chown', 'close', 'copyfile', 'fchmod', 'fchown', 'fdatasync', 'fstat', 'fsync', 'ftruncate', 'futimes',
  'lchown', 'link', 'lstat', 'mkdir', 'mkdtemp', 'open', 'opendir', 'read', 'readdir', 'readlink', 'realpath', 'rename',
  'rmdir', 'scandir', 'spawn', 'stat', 'symlink', 'truncate', 'unlink', 'utimes', 'write',
]);
const SAFE_PACKAGE_MANAGER_PATH_CATEGORIES = new Set([
  'package-manager-executable', 'cache', 'store', 'project', 'native-addon', 'workspace', 'unknown',
]);

function safePackageManagerStage(value: unknown): string | undefined {
  return typeof value === 'string' && SAFE_PACKAGE_MANAGER_STAGES.has(value) ? value : undefined;
}

function safePackageManagerErrno(value: unknown): string | undefined {
  return typeof value === 'string' && SAFE_PACKAGE_MANAGER_ERRNOS.has(value) ? value : undefined;
}

function safePackageManagerSyscall(value: unknown): string | undefined {
  return typeof value === 'string' && SAFE_PACKAGE_MANAGER_SYSCALLS.has(value) ? value : undefined;
}

function safePackageManagerPathCategory(value: unknown): string | undefined {
  return typeof value === 'string' && SAFE_PACKAGE_MANAGER_PATH_CATEGORIES.has(value) ? value : undefined;
}
