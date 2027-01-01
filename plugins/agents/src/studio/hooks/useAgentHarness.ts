import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useData, useMutateData } from '@kb-labs/sdk/studio';

export interface BackendModelOptionDto {
  id: string;
  label: string;
  defaultEffort?: string;
  supportedEfforts?: readonly string[];
  contextWindow?: number;
}

export interface BackendDescriptorDto {
  id: string;
  label: string;
  kind: 'native' | 'cli';
  implemented: boolean;
  localOnly: boolean;
  available: boolean;
  enabled: boolean;
  supportsInteractiveApproval?: boolean;
  supportsMidRunCorrection?: boolean;
  supportsMcpInjection?: boolean;
  supportsResume?: boolean;
  supportsTierRouting?: boolean;
  supportsAutoEscalation?: boolean;
  supportsResponseMode?: boolean;
  supportsCompaction?: boolean;
  supportsModelSelection?: boolean;
  supportsEffortSelection?: boolean;
  supportsExecuteWithPolicy?: readonly string[];
  defaultModel?: string;
  defaultEffort?: string;
  models?: readonly BackendModelOptionDto[];
  lastVerification?: BackendVerifyDto;
}

export interface BackendVerifyDto {
  backendId: string;
  status: 'ready' | 'needs_login' | 'unavailable' | 'error';
  checkedAt: string;
  version?: string;
  loginCommand?: string;
  code?: string;
  hint?: string;
  message?: string;
  models?: readonly BackendModelOptionDto[];
}

interface BackendsSettingsSlice {
  defaultBackend?: string;
  defaultModel?: string;
  defaultEffort?: string;
  onboardingDismissed?: boolean;
}

interface PluginUserSettingsDto {
  revision?: string | number;
  expectedRevision?: string;
  fileRevision?: string;
  ownLayer?: { backends?: BackendsSettingsSlice };
  effective?: { backends?: BackendsSettingsSlice };
  effectiveValues?: { backends?: BackendsSettingsSlice };
  values?: { backends?: BackendsSettingsSlice };
}

function sessionDismissKey(projectId: string | null): string {
  return `kb-agent-onboarding-later:${projectId ?? 'default'}`;
}

function readLaterFlag(projectId: string | null): boolean {
  try {
    return typeof sessionStorage !== 'undefined' && sessionStorage.getItem(sessionDismissKey(projectId)) === '1';
  } catch {
    return false;
  }
}

function writeLaterFlag(projectId: string | null, dismissed: boolean): void {
  try {
    if (typeof sessionStorage === 'undefined') { return; }
    if (dismissed) { sessionStorage.setItem(sessionDismissKey(projectId), '1'); }
    else { sessionStorage.removeItem(sessionDismissKey(projectId)); }
  } catch { /* ignore storage errors */ }
}

function unwrapSettingsPayload(raw: unknown): PluginUserSettingsDto | null {
  if (!raw || typeof raw !== 'object') { return null; }
  const obj = raw as { ok?: boolean; data?: PluginUserSettingsDto };
  if (obj.ok === true && obj.data && typeof obj.data === 'object') {
    return obj.data;
  }
  return raw as PluginUserSettingsDto;
}

/**
 * Manages passive backend discovery (`S-413.4`), explicit local-only
 * verification (`S-492.3`), double-click idempotency (`S-492.9`), and
 * revision-aware ADR-0065 user preference persistence (`S-492.2`, `S-492.10`).
 */
export function useAgentHarness(projectId: string | null) {
  const backendsQuery = useData<{
    securedMode: boolean;
    backends: BackendDescriptorDto[];
  }>('/v1/plugins/agents/backends', { staleTime: 30000, retry: 1 });

  const verifyMutation = useMutateData<{ backendId: string }, BackendVerifyDto>(
    (input) => `/v1/plugins/agents/backends/${encodeURIComponent(input.backendId)}/verify`,
    { method: 'POST', mapBody: () => ({}) },
  );

  const [settingsData, setSettingsData] = useState<PluginUserSettingsDto | null>(null);
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [laterDismissed, setLaterDismissed] = useState<boolean>(() => readLaterFlag(projectId));
  const [localDismissed, setLocalDismissed] = useState(false);
  const [localDefaultBackend, setLocalDefaultBackend] = useState<string | null>(null);
  const [localDefaultModel, setLocalDefaultModel] = useState<string | null>(null);
  const [localDefaultEffort, setLocalDefaultEffort] = useState<string | null>(null);
  const [localRevision, setLocalRevision] = useState<string | undefined>(undefined);
  const [verifyState, setVerifyState] = useState<BackendVerifyDto | null>(null);
  const [verifyByBackend, setVerifyByBackend] = useState<Record<string, BackendVerifyDto>>({});
  const [isVerifying, setIsVerifying] = useState(false);
  const [verifyingBackendId, setVerifyingBackendId] = useState<string | null>(null);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const verifyingRef = useRef(false);

  const fetchUserSettings = useCallback(async (signal?: AbortSignal) => {
    if (!projectId || typeof fetch !== 'function') {
      setSettingsData(null);
      setSettingsLoaded(true);
      return;
    }
    const url = `/api/v1/plugins/settings?pluginId=${encodeURIComponent('@kb-labs/agents')}&scope=user&projectId=${encodeURIComponent(projectId)}`;
    try {
      const response = await fetch(url, {
        method: 'GET',
        credentials: 'same-origin',
        signal,
      });
      if (!response.ok) {
        if (!signal?.aborted) { setSettingsLoaded(true); }
        return;
      }
      const parsed = unwrapSettingsPayload(await response.json());
      if (!signal?.aborted && parsed) {
        setSettingsData(parsed);
        if (typeof parsed.expectedRevision === 'string') {
          setLocalRevision(parsed.expectedRevision);
        }
        setSettingsLoaded(true);
      }
    } catch {
      if (!signal?.aborted) { setSettingsLoaded(true); }
    }
  }, [projectId]);

  useEffect(() => {
    const controller = new AbortController();
    setSettingsData(null);
    setSettingsLoaded(false);
    setLaterDismissed(readLaterFlag(projectId));
    setLocalDismissed(false);
    setLocalDefaultBackend(null);
    setLocalDefaultModel(null);
    setLocalDefaultEffort(null);
    setLocalRevision(undefined);
    setVerifyState(null);
    setVerifyByBackend({});
    setSettingsError(null);
    verifyingRef.current = false;
    setIsVerifying(false);
    setVerifyingBackendId(null);
    void fetchUserSettings(controller.signal);
    return () => controller.abort();
  }, [projectId, fetchUserSettings]);

  const securedMode = backendsQuery.data?.securedMode === true;

  const availableRunners = useMemo(
    () => (backendsQuery.data?.backends ?? []).filter((b) => b.implemented && b.available && b.enabled),
    [backendsQuery.data],
  );

  const detectedCliHarness = useMemo(() => {
    if (securedMode) { return null; }
    return availableRunners.find((b) => b.kind === 'cli' && b.id === 'codex')
      ?? availableRunners.find((b) => b.kind === 'cli')
      ?? null;
  }, [securedMode, availableRunners]);

  const ownBackends = settingsData?.ownLayer?.backends;
  const effBackends = settingsData?.effective?.backends ?? settingsData?.effectiveValues?.backends ?? settingsData?.values?.backends;
  const ownDefaultBackend = ownBackends?.defaultBackend;
  const persistedDefaultBackend = ownDefaultBackend ?? effBackends?.defaultBackend;
  const persistedDefaultModel = localDefaultModel ?? ownBackends?.defaultModel ?? effBackends?.defaultModel;
  const persistedDefaultEffort = localDefaultEffort ?? ownBackends?.defaultEffort ?? effBackends?.defaultEffort;
  const persistedDismissed = Boolean(ownBackends?.onboardingDismissed ?? effBackends?.onboardingDismissed);
  const expectedRevision = localRevision
    ?? (typeof settingsData?.expectedRevision === 'string'
      ? settingsData.expectedRevision
      : (typeof settingsData?.revision === 'string' ? settingsData.revision : undefined));

  const effectiveDefaultBackend = useMemo(() => {
    const candidate = localDefaultBackend ?? persistedDefaultBackend ?? 'native';
    if (securedMode) { return 'native'; }
    return availableRunners.some((r) => r.id === candidate) ? candidate : 'native';
  }, [localDefaultBackend, persistedDefaultBackend, securedMode, availableRunners]);

  const showOnboardingCard = Boolean(
    settingsLoaded
    && detectedCliHarness
    && !securedMode
    && !laterDismissed
    && !localDismissed
    && !persistedDismissed
    && !ownDefaultBackend
    && !localDefaultBackend,
  );

  const persistUserSetting = useCallback(async (patch: BackendsSettingsSlice) => {
    setSettingsError(null);
    if (!projectId || typeof fetch !== 'function') {
      if (patch.defaultBackend !== undefined) { setLocalDefaultBackend(patch.defaultBackend); }
      if (patch.defaultModel !== undefined) { setLocalDefaultModel(patch.defaultModel); }
      if (patch.defaultEffort !== undefined) { setLocalDefaultEffort(patch.defaultEffort); }
      if (patch.onboardingDismissed) { setLocalDismissed(true); }
      return true;
    }
    const set: Record<string, unknown> = {};
    if (patch.defaultBackend !== undefined) { set['backends.defaultBackend'] = patch.defaultBackend; }
    if (patch.defaultModel !== undefined) { set['backends.defaultModel'] = patch.defaultModel; }
    if (patch.defaultEffort !== undefined) { set['backends.defaultEffort'] = patch.defaultEffort; }
    if (patch.onboardingDismissed !== undefined) { set['backends.onboardingDismissed'] = patch.onboardingDismissed; }
    if (Object.keys(set).length === 0) { return true; }
    try {
      const response = await fetch('/api/v1/plugins/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({
          pluginId: '@kb-labs/agents',
          scope: 'user',
          projectId,
          ...(expectedRevision ? { expectedRevision } : {}),
          set,
        }),
      });
      if (response.status === 409) {
        setSettingsError('KB_CONFIG_CONFLICT');
        void fetchUserSettings();
        return false;
      }
      if (!response.ok) {
        setSettingsError(`HTTP_${response.status}`);
        return false;
      }
      const parsed = unwrapSettingsPayload(await response.json());
      if (parsed) {
        setSettingsData(parsed);
        if (typeof parsed.expectedRevision === 'string') {
          setLocalRevision(parsed.expectedRevision);
        }
      }
      if (patch.defaultBackend !== undefined) { setLocalDefaultBackend(patch.defaultBackend); }
      if (patch.defaultModel !== undefined) { setLocalDefaultModel(patch.defaultModel); }
      if (patch.defaultEffort !== undefined) { setLocalDefaultEffort(patch.defaultEffort); }
      if (patch.onboardingDismissed) { setLocalDismissed(true); }
      return true;
    } catch (error) {
      setSettingsError(error instanceof Error ? error.message : 'SETTINGS_SAVE_FAILED');
      return false;
    }
  }, [projectId, expectedRevision, fetchUserSettings]);

  const verifyBackend = useCallback(async (
    backendId: string,
    options?: { connectOnReady?: boolean },
  ): Promise<BackendVerifyDto | null> => {
    if (verifyingRef.current) { return null; }
    verifyingRef.current = true;
    setIsVerifying(true);
    setVerifyingBackendId(backendId);
    setSettingsError(null);
    try {
      const result = await verifyMutation.mutateAsync({ backendId });
      setVerifyState(result);
      setVerifyByBackend((prev) => ({ ...prev, [backendId]: result }));
      if (result.status === 'ready' && Array.isArray(result.models) && result.models.length > 0) {
        void backendsQuery.refetch?.();
      }
      if (result.status === 'ready' && options?.connectOnReady === true) {
        await persistUserSetting({ defaultBackend: backendId });
      }
      return result;
    } catch (error) {
      const fallback: BackendVerifyDto = {
        backendId,
        status: 'error',
        checkedAt: new Date().toISOString(),
        code: 'KB_BACKEND_VERIFY_FAILED',
        message: error instanceof Error ? error.message : 'Verification failed',
      };
      setVerifyState(fallback);
      setVerifyByBackend((prev) => ({ ...prev, [backendId]: fallback }));
      return fallback;
    } finally {
      verifyingRef.current = false;
      setIsVerifying(false);
      setVerifyingBackendId(null);
    }
  }, [verifyMutation, persistUserSetting]);

  const dismissLater = useCallback(() => {
    writeLaterFlag(projectId, true);
    setLaterDismissed(true);
  }, [projectId]);

  const dismissPermanently = useCallback(async () => {
    await persistUserSetting({ onboardingDismissed: true });
  }, [persistUserSetting]);

  const resetOnboarding = useCallback(async () => {
    writeLaterFlag(projectId, false);
    setLaterDismissed(false);
    setLocalDismissed(false);
    return persistUserSetting({ onboardingDismissed: false });
  }, [projectId, persistUserSetting]);

  const chooseDefaultBackend = useCallback(async (backendId: string) => {
    await persistUserSetting({ defaultBackend: backendId });
  }, [persistUserSetting]);

  const chooseBackendPreferences = useCallback(async (patch: {
    defaultBackend?: string;
    defaultModel?: string;
    defaultEffort?: string;
  }) => {
    await persistUserSetting(patch);
  }, [persistUserSetting]);

  const getRunnerCapabilities = useCallback((backendId: string): BackendDescriptorDto | undefined => {
    return availableRunners.find((r) => r.id === backendId);
  }, [availableRunners]);

  const mergedVerifyByBackend = useMemo(() => {
    const out: Record<string, BackendVerifyDto> = {};
    for (const backend of backendsQuery.data?.backends ?? []) {
      if (backend.lastVerification) {
        out[backend.id] = backend.lastVerification;
      }
    }
    for (const [id, local] of Object.entries(verifyByBackend)) {
      const existing = out[id];
      if (!existing || Date.parse(local.checkedAt) >= Date.parse(existing.checkedAt)) {
        out[id] = local;
      }
    }
    return out;
  }, [backendsQuery.data, verifyByBackend]);

  const onboardingDismissed = Boolean(localDismissed || persistedDismissed || laterDismissed);

  return {
    backendsQuery,
    securedMode,
    availableRunners,
    detectedCliHarness,
    effectiveDefaultBackend,
    persistedDefaultModel,
    persistedDefaultEffort,
    showOnboardingCard,
    onboardingDismissed,
    verifyState,
    verifyByBackend: mergedVerifyByBackend,
    isVerifying,
    verifyingBackendId,
    settingsError,
    verifyBackend,
    chooseDefaultBackend,
    chooseBackendPreferences,
    dismissLater,
    dismissPermanently,
    resetOnboarding,
    refetchSettings: () => fetchUserSettings(),
    getRunnerCapabilities,
  };
}

export type AgentHarnessState = ReturnType<typeof useAgentHarness>;
