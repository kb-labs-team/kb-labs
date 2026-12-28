/**
 * @module @kb-labs/marketplace-core/strategies/adapter-strategy
 * Strategy for adapters — detects AdapterManifest statically without executing package code.
 */

import type { EntityKind } from '@kb-labs/plugin-contracts';
import { adapterManifestProvidesSlot, type AdapterManifest } from '@kb-labs/core-platform';
import { createErrorEnvelope, ErrorEnvelopeError } from '@kb-labs/core-platform/error-envelope';
import type { DetailsFor, ILogger } from '@kb-labs/core-platform';
import type {
  EntityKindStrategy,
  MarketplaceServiceAPI,
  ScopeContext,
} from '@kb-labs/marketplace-contracts';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { collectAdapterLookupIds, loadAdapterManifestStatic } from '../marketplace-service.js';

async function declaresAdapterManifestField(packageRoot: string): Promise<boolean> {
  try {
    const raw = await fs.readFile(path.join(packageRoot, 'package.json'), 'utf-8');
    const pkg = JSON.parse(raw) as { kb?: { adapter?: { manifest?: unknown } } };
    return typeof pkg?.kb?.adapter?.manifest === 'string' && pkg.kb.adapter.manifest.length > 0;
  } catch {
    return false;
  }
}

export class AdapterManifestLoadError extends Error {
  readonly code = 'KB_ADAPTER_MANIFEST_LOAD' as const;
  readonly hint = 'Correct the adapter manifest, rebuild the adapter package, then run `kb marketplace doctor --scope platform` to verify it.';
  readonly details: DetailsFor<'KB_ADAPTER_MANIFEST_LOAD'> = {};
  readonly metadata: { packageRoot: string; reason: string };

  constructor(packageRoot: string, reason: string) {
    super('The adapter manifest could not be loaded.');
    this.name = 'AdapterManifestLoadError';
    this.metadata = { packageRoot, reason };
  }
}

export class AdapterStrategy implements EntityKindStrategy {
  kind: EntityKind = 'adapter';

  constructor(
    private readonly logger: ILogger,
    private readonly platformRoot: string,
    private readonly resolveSelectedAdapterSlot: (packageId: string) => Promise<string | null>,
  ) {}

  async detectKind(packageRoot: string): Promise<EntityKind | null> {
    const manifest = await loadAdapterManifestStatic(packageRoot);
    if (manifest) {
      return 'adapter';
    }
    if (await declaresAdapterManifestField(packageRoot)) {
      throw new AdapterManifestLoadError(
        packageRoot,
        'Declared kb.adapter.manifest could not be statically parsed or is missing a valid id.',
      );
    }
    return null;
  }

  async resolveId(packageRoot: string): Promise<string | null> {
    const manifest = await loadAdapterManifestStatic(packageRoot);
    if (!manifest) {
      if (await declaresAdapterManifestField(packageRoot)) {
        throw new AdapterManifestLoadError(
          packageRoot,
          'Declared kb.adapter.manifest could not be statically parsed or is missing a valid id.',
        );
      }
      return null;
    }
    return typeof manifest.id === 'string' && manifest.id.length > 0 ? manifest.id : null;
  }

  async extractProvides(_packageRoot: string): Promise<EntityKind[]> {
    return ['adapter'];
  }

  async afterInstall(
    packageId: string,
    packageRoot: string,
    service: MarketplaceServiceAPI,
    ctx: ScopeContext,
  ): Promise<void> {
    const manifest = await loadAdapterManifestStatic(packageRoot, packageId);
    const requires = manifest?.requires as { adapters?: Array<string | { id: string }> } | undefined;
    if (!manifest || !requires?.adapters?.length) { return; }

    // Adapters only live in platform scope (guarded in MarketplaceService),
    // so we query the same scope we were invoked with.
    const installed = await service.list(ctx, { kind: 'adapter' });
    const installedManifests = await Promise.all(installed.map(async (entry) => {
      const packagePath = entry.source === 'local' ? entry.link : entry.resolvedPath;
      if (!packagePath) { return null; }
      return loadAdapterManifestStatic(path.resolve(this.platformRoot, packagePath), entry.id).catch(() => null);
    }));

    for (const dep of requires.adapters) {
      const depId = typeof dep === 'string' ? dep : dep.id;
      const found = installedManifests.some((candidate) =>
        candidate !== null && adapterManifestProvidesSlot(candidate as unknown as AdapterManifest, depId));

      if (!found) {
        this.logger.warn(
          `Adapter "${packageId}" requires platform slot "${depId}" but no installed adapter manifest provides it.`,
          { packageId, requiredSlot: depId, nextCommand: `kb marketplace link <adapter-package-that-provides-${depId}>` },
        );
      }
    }
  }

  async beforeUninstall(
    packageId: string,
    service: MarketplaceServiceAPI,
    ctx: ScopeContext,
  ): Promise<void> {
    const entry = await service.getEntry(ctx, packageId);
    let rawPath: string | undefined = entry
      ? (entry.source === 'local'
        ? ('link' in entry && typeof entry.link === 'string' ? entry.link : undefined)
        : ('resolvedPath' in entry && typeof entry.resolvedPath === 'string' ? entry.resolvedPath : undefined))
      : undefined;
    if (!rawPath && entry) {
      const resolver = (service as {
        resolveEntryPath?: (scopeRoot: string, id: string, entry: unknown) => Promise<string | undefined>;
      }).resolveEntryPath;
      if (typeof resolver === 'function') {
        try {
          rawPath = await resolver.call(service, this.platformRoot, packageId, entry);
        } catch {
          // Leave rawPath undefined so unresolved entries without persisted package fail closed below.
        }
      }
    }
    const packageRoot = rawPath ? path.resolve(this.platformRoot, rawPath) : undefined;
    const { ids: lookupIds, packageIdentityResolved } = await collectAdapterLookupIds(packageId, entry, packageRoot);
    for (const candidateId of lookupIds) {
      const selectedSlot = await this.resolveSelectedAdapterSlot(candidateId);
      if (selectedSlot) {
        throw new ErrorEnvelopeError(createErrorEnvelope('KB_MARKETPLACE_ADAPTER_SELECTED', {
          details: { package: packageId, slot: selectedSlot },
        }));
      }
    }
    if (!packageIdentityResolved) {
      throw new AdapterManifestLoadError(
        packageRoot ?? this.platformRoot,
        'Cannot verify adapter package identity for slot protection while package metadata is unresolved.',
      );
    }
    const installed = await service.list(ctx, { kind: 'adapter' });
    if (installed.length > 1) {
      this.logger.warn(`Removing adapter "${packageId}" — verify no other adapters depend on it`, { packageId });
    }
  }
}
