/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ModelPricingPanel } from './model-pricing-panel.js';
import { _setAuthClientForTesting } from '../../auth/shared-client.js';
import type { AuthHttpClient } from '../../auth/http-client.js';
import type { AdminPricingCatalogResponseDto } from './quotas-api.js';

const BASE_PRICING: AdminPricingCatalogResponseDto = {
  catalogRevision: '12',
  builtinCatalogVersion: '2027.01.1',
  canWritePricing: true,
  entries: [
    {
      resource: 'llm',
      providerKey: 'vibeproxy',
      modelPattern: 'gpt-6-luna',
      isPattern: false,
      source: 'override',
      isFree: false,
      hasOverride: true,
      hasConfigSeed: false,
      hasBuiltin: true,
      hasTombstone: false,
      ratesPer1MUsd: { input: '3.00', output: '12.00' },
      sampleCostUsd: '$0.054',
    },
    {
      resource: 'embeddings',
      providerKey: 'openai',
      modelPattern: 'custom-embed-prod',
      isPattern: false,
      source: 'override',
      isFree: false,
      hasOverride: true,
      hasConfigSeed: false,
      hasBuiltin: false,
      hasTombstone: false,
      ratesPer1MUsd: { input: '0.05' },
      sampleCostUsd: '$0.0005',
    },
  ],
  detectedUnpriced: [
    {
      observationId: 'obs-1',
      resource: 'llm',
      providerKey: 'custom',
      model: 'probe-unpriced-model',
      outcome: 'denied_unpriced',
      count: 2,
      firstSeenAtMs: 1_798_800_000_000,
      lastSeenAtMs: 1_798_800_005_000,
    },
  ],
};

describe('ModelPricingPanel', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn().mockImplementation((q: string) => ({
        matches: false,
        media: q,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    );
  });

  afterEach(() => {
    _setAuthClientForTesting(null);
    vi.unstubAllGlobals();
  });

  it('renders custom overrides, unpriced observations, and opens edit drawer with live preview and Save/Cancel controls', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.startsWith('/v1/admin/quotas/pricing/preview')) {
        return {
          data: {
            catalogRevision: '12',
            affectedModels: [],
            affectedCount: 1,
            becomesUnpricedCount: 0,
            becomesFreeCount: 0,
            becomesPaidCount: 0,
          },
        };
      }
      if (url.startsWith('/v1/admin/quotas/pricing')) {
        return { data: BASE_PRICING };
      }
      return {};
    });
    _setAuthClientForTesting({ fetch: fetchMock } as unknown as AuthHttpClient);

    const onCatalogMetaChange = vi.fn();
    render(<ModelPricingPanel onCatalogMetaChange={onCatalogMetaChange} />);

    await waitFor(() => {
      expect(screen.getByText('gpt-6-luna')).toBeTruthy();
      expect(screen.getByText('custom-embed-prod')).toBeTruthy();
      expect(screen.getByText('probe-unpriced-model')).toBeTruthy();
    });
    expect(onCatalogMetaChange).toHaveBeenCalledWith({
      catalogRevision: '12',
      canWritePricing: true,
      hasOverrides: true,
    });

    fireEvent.click(screen.getByText('gpt-6-luna'));
    await waitFor(() => {
      expect(screen.getByTestId('pricing-sample-preview').textContent).toContain('$0.054');
      expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Save' })).toBeTruthy();
    });
  });

  it('hides write controls in read-only mode when canWritePricing is false', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.startsWith('/v1/admin/quotas/pricing')) {
        return { data: { ...BASE_PRICING, canWritePricing: false } };
      }
      return {};
    });
    _setAuthClientForTesting({ fetch: fetchMock } as unknown as AuthHttpClient);

    render(<ModelPricingPanel />);

    await waitFor(() => {
      expect(screen.getByText('gpt-6-luna')).toBeTruthy();
    });

    fireEvent.click(screen.getByText('gpt-6-luna'));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy();
    });
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Restore built-in tariff|Delete tariff/i })).toBeNull();
  });
});
