import { useCallback, useEffect, useRef, useState } from 'react';
import { useData, useMutateData } from '@kb-labs/sdk/studio';
import type { AgentLimitsResponse, LimitScope, UsageLimitSnapshot } from '../../backends/limits.js';

export type { AgentLimitsResponse, LimitScope, UsageLimitSnapshot };

export function formatResetRelative(iso: string | undefined, locale = 'en'): string | null {
  if (!iso) { return null; }
  const targetMs = Date.parse(iso);
  if (!Number.isFinite(targetMs)) { return null; }
  const diffMs = targetMs - Date.now();
  if (diffMs <= 0) { return null; }
  const mins = Math.round(diffMs / 60_000);
  if (mins < 60) {
    return locale.startsWith('ru') ? `${Math.max(1, mins)}м` : `${Math.max(1, mins)}m`;
  }
  const hours = Math.floor(mins / 60);
  if (hours < 24) {
    return locale.startsWith('ru') ? `${hours}ч` : `${hours}h`;
  }
  try {
    return new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }).format(new Date(targetMs));
  } catch {
    return new Date(targetMs).toISOString().slice(5, 10);
  }
}

export function getTightestRemainingPercent(limits: AgentLimitsResponse | null | undefined): number | null {
  const bottlenecks = limits?.effective.bottlenecks ?? [];
  const nums = bottlenecks
    .map((b) => b.remainingPercent)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  if (nums.length === 0) { return null; }
  return Math.min(...nums);
}

/**
 * Determine whether a passive `GET /limits` response warrants a silent
 * background refresh via the policy-gated `POST /backends/:id/limits/refresh`.
 */
export function needsBackgroundLimitsRefresh(data: AgentLimitsResponse | null | undefined): boolean {
  if (!data || data.snapshots.length === 0) { return false; }
  if (data.snapshots.every((s) => s.status === 'unsupported')) { return false; }
  return data.snapshots.some((s) => s.code === 'limits_not_checked' || s.stale === true);
}

/**
 * Filter runner-scoped limit snapshots & bottlenecks so an in-flight or stale
 * response for one runner (e.g. AGY) can NEVER leak into another runner's UI
 * (e.g. Codex or Native). Non-runner scopes (`tenant`, `project`, `user`) stay.
 */
export function scopeLimitsResponse(
  data: AgentLimitsResponse | null | undefined,
  backendId: string | undefined,
): AgentLimitsResponse | null {
  if (!data) { return null; }
  if (!backendId) { return data; }
  const filteredSnapshots = data.snapshots.filter(
    (snap) => snap.scope !== 'runner' || !snap.backendId || snap.backendId === backendId,
  );
  if (filteredSnapshots.length === data.snapshots.length) {
    return data;
  }
  const filteredBottlenecks = data.effective.bottlenecks.filter(
    (b) => b.scope !== 'runner' || b.source === backendId,
  );
  if (filteredSnapshots.length === 0 || (filteredBottlenecks.length === 0 && data.effective.state !== 'unknown')) {
    return {
      schemaVersion: 1,
      snapshots: filteredSnapshots,
      effective: { state: 'unknown', bottlenecks: [] },
    };
  }
  return {
    schemaVersion: 1,
    snapshots: filteredSnapshots,
    effective: {
      ...data.effective,
      bottlenecks: filteredBottlenecks,
    },
  };
}

/**
 * Passive read of cached limits (`GET /limits` spawns ZERO subprocesses) plus
 * explicit user-triggered (or opt-in cache-miss/stale background) refresh
 * (`POST /backends/:id/limits/refresh`).
 */
export function useAgentLimits(options: {
  backendId?: string;
  modelId?: string;
  enabled?: boolean;
  autoRefresh?: boolean;
}) {
  const { backendId, modelId, enabled = true, autoRefresh = false } = options;
  const params = new URLSearchParams();
  if (backendId) { params.set('backendId', backendId); }
  if (modelId) { params.set('modelId', modelId); }
  const qs = params.toString();
  const url = qs ? `/v1/plugins/agents/limits?${qs}` : '/v1/plugins/agents/limits';

  const query = useData<AgentLimitsResponse>(url, {
    enabled,
    staleTime: 60_000,
    retry: 0,
  });

  const refreshMutation = useMutateData<{ backendId: string; modelId?: string }, AgentLimitsResponse>(
    (input) => `/v1/plugins/agents/backends/${encodeURIComponent(input.backendId)}/limits/refresh`,
    {
      method: 'POST',
      mapBody: (input) => (input.modelId ? { modelId: input.modelId } : {}),
    },
  );

  const [refreshed, setRefreshed] = useState<{ backendId: string; data: AgentLimitsResponse } | null>(null);
  const [refreshError, setRefreshError] = useState<{ backendId: string; message: string } | null>(null);
  const [refreshingBackendId, setRefreshingBackendId] = useState<string | null>(null);
  const autoTriggeredRef = useRef<string | null>(null);
  const activeBackendRef = useRef<string | undefined>(backendId);
  const refreshSeqRef = useRef(0);
  activeBackendRef.current = backendId;

  useEffect(() => {
    refreshSeqRef.current += 1;
    setRefreshed((prev) => (prev && prev.backendId === backendId ? prev : null));
    setRefreshError((prev) => (prev && prev.backendId === backendId ? prev : null));
    setRefreshingBackendId((prev) => (prev && prev === backendId ? prev : null));
  }, [backendId, modelId]);

  const isRefreshing = Boolean(backendId && refreshingBackendId === backendId);

  const refresh = useCallback(async (targetBackendId?: string, targetModelId?: string) => {
    const id = targetBackendId ?? backendId;
    if (!id) { return null; }
    const seq = ++refreshSeqRef.current;
    setRefreshingBackendId(id);
    setRefreshError((prev) => (prev && prev.backendId === id ? null : prev));
    try {
      const result = await refreshMutation.mutateAsync({
        backendId: id,
        modelId: targetModelId ?? modelId,
      });
      if (activeBackendRef.current === id && refreshSeqRef.current === seq) {
        setRefreshed({ backendId: id, data: result });
        void query.refetch?.();
      }
      return result;
    } catch (error) {
      if (activeBackendRef.current === id && refreshSeqRef.current === seq) {
        setRefreshError({
          backendId: id,
          message: error instanceof Error ? error.message : 'Request failed',
        });
      }
      return null;
    } finally {
      setRefreshingBackendId((prev) => (prev === id && refreshSeqRef.current === seq ? null : prev));
    }
  }, [backendId, modelId, refreshMutation, query.refetch]);

  useEffect(() => {
    if (!enabled || !autoRefresh) {
      autoTriggeredRef.current = null;
      return;
    }
    if (!backendId || query.isLoading || isRefreshing) { return; }
    const scopedQueryData = scopeLimitsResponse(query.data ?? null, backendId);
    if (!needsBackgroundLimitsRefresh(scopedQueryData)) { return; }
    const key = `${backendId}::${modelId ?? ''}`;
    if (autoTriggeredRef.current === key) { return; }
    autoTriggeredRef.current = key;
    void refresh(backendId, modelId);
  }, [enabled, autoRefresh, backendId, modelId, query.isLoading, query.data, isRefreshing, refresh]);

  const matchedRefreshed = refreshed && refreshed.backendId === backendId ? refreshed.data : null;
  const data = scopeLimitsResponse(matchedRefreshed ?? query.data ?? null, backendId);
  const scopedRefreshError = refreshError && refreshError.backendId === backendId ? refreshError.message : null;

  return {
    data,
    isLoading: query.isLoading,
    isRefreshing,
    refreshError: scopedRefreshError,
    refresh,
    refetch: query.refetch,
  };
}
