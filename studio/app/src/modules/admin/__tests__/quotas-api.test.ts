import { afterEach, describe, expect, it, vi } from 'vitest';
import { _setAuthClientForTesting } from '../../../auth/shared-client.js';
import type { AuthHttpClient } from '../../../auth/http-client.js';
import {
  applyQuotaPreset,
  approveProjectBoostRequest,
  boostAdminQuotaPolicy,
  bytesToEditable,
  computeBarSegments,
  computeBoostPlus25Canonical,
  createAdminQuotaPolicy,
  createProjectQuotaPolicy,
  declineProjectBoostRequest,
  deleteAdminQuotaPolicy,
  deleteProjectQuotaPolicy,
  deleteProjectStoragePrefixes,
  extractQuotaErrorMessage,
  fetchAccountQuotas,
  fetchAdminQuotas,
  fetchProjectQuotas,
  fetchProjectStorageBreakdown,
  fetchQuotaBacktest,
  formatBytesHuman,
  formatCanonicalValue,
  formatNanoUsd,
  formatUtcResetShort,
  getAllowedWindowsForMetric,
  getDefaultMetricForResource,
  getQuotaMetricMeta,
  nanoUsdToEditableString,
  parseBytesToCanonical,
  parseDecimalUsdToNano,
  previewQuotaPreset,
  reconcileAdminQuotas,
  reconcileProjectQuotas,
  resetAdminQuotaWindow,
  resetProjectQuotaWindow,
  safeBigInt,
  undoQuotaPolicyRevision,
  updateAdminQuotaPolicy,
  updateProjectQuotaPolicy,
  type QuotaMetric,
  type QuotaPolicyMutationPayload,
} from '../quotas-api.js';

describe('quotas-api metadata and unit helpers', () => {
  it('resolves metric metadata, allowed windows, and default resource metrics', () => {
    expect(getQuotaMetricMeta('ai.cost_nano_usd')).toMatchObject({
      resource: 'llm',
      category: 'ai',
      unitKind: 'usd',
      defaultWindow: 'calendar_month',
    });
    expect(getQuotaMetricMeta('unknown.metric' as QuotaMetric)).toMatchObject({
      fallbackLabel: 'Resource Limit',
      unitKind: 'count',
    });

    expect(getAllowedWindowsForMetric('storage.stored_bytes')).toEqual(['gauge']);
    expect(getAllowedWindowsForMetric('storage.max_object_bytes')).toEqual(['per_call']);
    expect(getAllowedWindowsForMetric('llm.rpm')).toEqual(['minute']);
    expect(getAllowedWindowsForMetric('ai.cost_nano_usd')).toEqual([
      'minute',
      'hour',
      'day',
      'calendar_month',
      'per_execution',
    ]);

    expect(getDefaultMetricForResource('storage')).toBe('storage.stored_bytes');
    expect(getDefaultMetricForResource('nonexistent')).toBeNull();
  });

  it('handles BigInt-safe USD, byte, and canonical conversions', () => {
    expect(safeBigInt('123')).toBe(123n);
    expect(safeBigInt(' -42 ')).toBe(-42n);
    expect(safeBigInt('12.5')).toBe(0n);
    expect(safeBigInt(null)).toBe(0n);

    expect(formatNanoUsd('0')).toBe('$0');
    expect(formatNanoUsd('25000000000')).toBe('$25');
    expect(formatNanoUsd('1500000000')).toBe('$1.50');
    expect(formatNanoUsd('500000')).toBe('$0.0005');
    expect(formatNanoUsd('-1000000000')).toBe('-$1');

    expect(nanoUsdToEditableString('25500000000')).toBe('25.5');
    expect(nanoUsdToEditableString('25000000000')).toBe('25');

    expect(parseDecimalUsdToNano('$1,234.56')).toBe('1234560000000');
    expect(parseDecimalUsdToNano('0.000000001')).toBe('1');
    expect(parseDecimalUsdToNano('1.1234567890')).toBeNull();
    expect(parseDecimalUsdToNano('abc')).toBeNull();

    expect(formatBytesHuman('512')).toBe('512 B');
    expect(formatBytesHuman('2048')).toBe('2 KiB');
    expect(formatBytesHuman(String(5 * 1024 * 1024))).toBe('5 MiB');
    expect(formatBytesHuman(String(3n * 1024n * 1024n * 1024n))).toBe('3 GiB');
    expect(formatBytesHuman(String(1536n * 1024n * 1024n))).toBe('1.5 GiB');

    expect(bytesToEditable(String(4n * 1024n ** 3n))).toEqual({ value: '4', unit: 'GiB' });
    expect(bytesToEditable(String(512n * 1024n ** 2n))).toEqual({ value: '512', unit: 'MiB' });
    expect(bytesToEditable('500')).toEqual({ value: '500', unit: 'B' });

    expect(parseBytesToCanonical('1.5', 'GiB')).toBe('1610612736');
    expect(parseBytesToCanonical('10', 'MiB')).toBe('10485760');
    expect(parseBytesToCanonical('512', 'B')).toBe('512');
    expect(parseBytesToCanonical('5.5', 'B')).toBeNull();
    expect(parseBytesToCanonical('-1', 'GiB')).toBeNull();

    expect(formatCanonicalValue('ai.cost_nano_usd', '10000000000')).toBe('$10');
    expect(formatCanonicalValue('storage.stored_bytes', '1073741824')).toBe('1 GiB');
    expect(formatCanonicalValue('vectorStore.stored_vectors', '250000')).toBe('250k');
    expect(formatCanonicalValue('vectorStore.stored_vectors', '1234')).toBe('1,234');
    expect(formatCanonicalValue('llm.rpm', '120')).toBe('120 rpm');
    expect(formatCanonicalValue('llm.tokens', '5000')).toBe('5,000');
  });

  it('computes boost deltas, bar segments, error messages, and UTC reset timestamps', () => {
    expect(computeBoostPlus25Canonical('0')).toBe('0');
    expect(computeBoostPlus25Canonical('1')).toBe('1');
    expect(computeBoostPlus25Canonical('100')).toBe('25');
    expect(computeBoostPlus25Canonical('101')).toBe('26');

    expect(computeBarSegments({ effectiveLimit: '0', settled: '0', held: '0' })).toEqual({
      settledPct: 100,
      heldPct: 0,
      availablePct: 0,
    });
    expect(computeBarSegments({ effectiveLimitNano: '1000', settledNano: '500', heldNano: '250' })).toEqual({
      settledPct: 50,
      heldPct: 25,
      availablePct: 25,
    });

    expect(extractQuotaErrorMessage({ body: { error: { message: 'Quota hit' } } }, 'fallback')).toBe('Quota hit');
    expect(extractQuotaErrorMessage({ body: { error: 'String err' } }, 'fallback')).toBe('String err');
    expect(extractQuotaErrorMessage({ body: { message: 'Body msg' } }, 'fallback')).toBe('Body msg');
    expect(extractQuotaErrorMessage(new Error('Network down'), 'fallback')).toBe('Network down');
    expect(extractQuotaErrorMessage(null, 'fallback')).toBe('fallback');

    expect(formatUtcResetShort('never')).toBe('no reset');
    expect(formatUtcResetShort('')).toBe('no reset');
    expect(formatUtcResetShort('invalid-date')).toBe('invalid-date');
    expect(formatUtcResetShort('2027-02-01T00:00:00.000Z')).toBe('2027-02-01 00:00 UTC');
  });
});

describe('quotas-api HTTP endpoints', () => {
  afterEach(() => {
    _setAuthClientForTesting(null);
  });

  it('calls admin quota endpoints with encoded paths, methods, and payloads', async () => {
    const fetch = vi.fn().mockResolvedValue({ ok: true });
    _setAuthClientForTesting({ fetch } as unknown as AuthHttpClient);

    const payload: QuotaPolicyMutationPayload = {
      scopeType: 'tenant',
      scopeId: 'ten-1',
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      window: 'day',
      mode: 'hard',
      limitUsd: '25',
    };

    await fetchAdminQuotas();
    expect(fetch).toHaveBeenLastCalledWith('/v1/admin/quotas', undefined);

    await createAdminQuotaPolicy(payload);
    expect(fetch).toHaveBeenLastCalledWith('/v1/admin/quotas', {
      method: 'POST',
      body: JSON.stringify(payload),
    });

    await updateAdminQuotaPolicy('pol/1', { mode: 'warn' });
    expect(fetch).toHaveBeenLastCalledWith('/v1/admin/quotas/pol%2F1', {
      method: 'PUT',
      body: JSON.stringify({ mode: 'warn' }),
    });

    await deleteAdminQuotaPolicy('pol/1');
    expect(fetch).toHaveBeenLastCalledWith('/v1/admin/quotas/pol%2F1', { method: 'DELETE' });

    await resetAdminQuotaWindow('pol/1', 'incident');
    expect(fetch).toHaveBeenLastCalledWith('/v1/admin/quotas/pol%2F1/reset-window', {
      method: 'POST',
      body: JSON.stringify({ reason: 'incident' }),
    });

    await resetAdminQuotaWindow('pol/1');
    expect(fetch).toHaveBeenLastCalledWith('/v1/admin/quotas/pol%2F1/reset-window', {
      method: 'POST',
      body: JSON.stringify({}),
    });

    await boostAdminQuotaPolicy('pol/1', { deltaCanonical: '500', reason: 'burst' });
    expect(fetch).toHaveBeenLastCalledWith('/v1/admin/quotas/pol%2F1/boost', {
      method: 'POST',
      body: JSON.stringify({ deltaCanonical: '500', reason: 'burst' }),
    });

    await previewQuotaPreset('balanced-team');
    expect(fetch).toHaveBeenLastCalledWith('/v1/admin/quotas/presets/balanced-team/preview', {
      method: 'POST',
      body: JSON.stringify({}),
    });

    await applyQuotaPreset('strict-sandbox');
    expect(fetch).toHaveBeenLastCalledWith('/v1/admin/quotas/presets/strict-sandbox', {
      method: 'POST',
      body: JSON.stringify({}),
    });

    await undoQuotaPolicyRevision({ targetRevision: 4 });
    expect(fetch).toHaveBeenLastCalledWith('/v1/admin/quotas/undo', {
      method: 'POST',
      body: JSON.stringify({ targetRevision: 4 }),
    });

    await reconcileAdminQuotas();
    expect(fetch).toHaveBeenLastCalledWith('/v1/admin/quotas/reconcile', {
      method: 'POST',
      body: JSON.stringify({}),
    });

    await fetchQuotaBacktest({ metric: 'ai.cost_nano_usd', limit: '25000000000', window: 'day' });
    expect(fetch).toHaveBeenLastCalledWith(
      '/v1/admin/quotas/backtest?metric=ai.cost_nano_usd&limit=25000000000&window=day',
      undefined,
    );
  });

  it('calls project, boost, storage, and account endpoints and propagates errors', async () => {
    const fetch = vi.fn().mockResolvedValue({ ok: true });
    _setAuthClientForTesting({ fetch } as unknown as AuthHttpClient);

    const payload: QuotaPolicyMutationPayload = {
      scopeType: 'user',
      scopeId: 'usr-1',
      projectId: 'prj/a',
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      window: 'day',
      mode: 'hard',
      limitUsd: '10',
    };

    await fetchProjectQuotas('prj/a');
    expect(fetch).toHaveBeenLastCalledWith('/v1/projects/prj%2Fa/quotas', undefined);

    await createProjectQuotaPolicy('prj/a', payload);
    expect(fetch).toHaveBeenLastCalledWith('/v1/projects/prj%2Fa/quotas', {
      method: 'POST',
      body: JSON.stringify(payload),
    });

    await updateProjectQuotaPolicy('prj/a', 'pol/2', { mode: 'warn' });
    expect(fetch).toHaveBeenLastCalledWith('/v1/projects/prj%2Fa/quotas/pol%2F2', {
      method: 'PUT',
      body: JSON.stringify({ mode: 'warn' }),
    });

    await deleteProjectQuotaPolicy('prj/a', 'pol/2');
    expect(fetch).toHaveBeenLastCalledWith('/v1/projects/prj%2Fa/quotas/pol%2F2', { method: 'DELETE' });

    await resetProjectQuotaWindow('prj/a', 'pol/2', 'manual');
    expect(fetch).toHaveBeenLastCalledWith('/v1/projects/prj%2Fa/quotas/pol%2F2/reset-window', {
      method: 'POST',
      body: JSON.stringify({ reason: 'manual' }),
    });

    await reconcileProjectQuotas('prj/a');
    expect(fetch).toHaveBeenLastCalledWith('/v1/projects/prj%2Fa/quotas/reconcile', {
      method: 'POST',
      body: JSON.stringify({}),
    });

    await approveProjectBoostRequest('prj/a', 'req/1', 'ok');
    expect(fetch).toHaveBeenLastCalledWith('/v1/projects/prj%2Fa/quotas/boost-requests/req%2F1/approve', {
      method: 'POST',
      body: JSON.stringify({ note: 'ok' }),
    });

    await declineProjectBoostRequest('prj/a', 'req/1');
    expect(fetch).toHaveBeenLastCalledWith('/v1/projects/prj%2Fa/quotas/boost-requests/req%2F1/decline', {
      method: 'POST',
      body: JSON.stringify({}),
    });

    await fetchProjectStorageBreakdown('prj/a', 'runs/2027');
    expect(fetch).toHaveBeenLastCalledWith('/v1/projects/prj%2Fa/quotas/storage-breakdown?prefix=runs%2F2027', undefined);

    await fetchProjectStorageBreakdown('prj/a');
    expect(fetch).toHaveBeenLastCalledWith('/v1/projects/prj%2Fa/quotas/storage-breakdown', undefined);

    await deleteProjectStoragePrefixes('prj/a', ['runs/', 'tmp/']);
    expect(fetch).toHaveBeenLastCalledWith('/v1/projects/prj%2Fa/quotas/storage-prefixes', {
      method: 'DELETE',
      body: JSON.stringify({ prefixes: ['runs/', 'tmp/'] }),
    });

    await fetchAccountQuotas('prj/a');
    expect(fetch).toHaveBeenLastCalledWith('/v1/account/quotas?projectId=prj%2Fa', undefined);

    await fetchAccountQuotas();
    expect(fetch).toHaveBeenLastCalledWith('/v1/account/quotas', undefined);

    fetch.mockRejectedValueOnce(new Error('HTTP 500'));
    await expect(fetchAccountQuotas()).rejects.toThrow('HTTP 500');
  });
});
