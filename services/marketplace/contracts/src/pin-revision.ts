/**
 * @module @kb-labs/marketplace-contracts/pin-revision
 * Deterministic optimistic-concurrency fingerprint for marketplace lock entries (P0.7).
 */

import { createHash } from 'node:crypto';

/** Sentinel revision representing an absent lock entry (package not installed). */
export const ABSENT_PIN_REVISION = 'absent' as const;

export interface MarketplacePinRevisionInput {
  source: string;
  id: string;
  version: string;
  integrity?: string;
  link?: string;
  marketplaceSource?: string;
  marketplaceSourceUrl?: string;
  marketplaceSourceKeyFingerprint?: string;
}

/**
 * Compute an immutable SHA-256 hex digest identifying the current installed pin state.
 * Prevents TOCTOU races where a package swaps source, provenance, link, or integrity at the same version.
 */
export function computeMarketplacePinRevision(entry: MarketplacePinRevisionInput): string {
  const canonical = JSON.stringify([
    entry.source,
    entry.id,
    entry.version,
    entry.integrity ?? '',
    entry.link ?? '',
    entry.marketplaceSource ?? '',
    entry.marketplaceSourceUrl ?? '',
    entry.marketplaceSourceKeyFingerprint ?? '',
  ]);
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}
