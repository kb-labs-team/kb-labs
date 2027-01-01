/**
 * @module @kb-labs/studio-app/modules/admin/platform-adapters-editor
 *
 * Human-first, Linear/Vercel-craft Platform Adapters editor & async host
 * restart workflow (ADR-0066 / S-183 / S-419 / S-426 / S-427):
 *   - 3 calm capability groups (AI & Models, Data & Storage, Observability & Notifications)
 *     in L1 inset hairline containers with 0 primary buttons on the list.
 *   - Clicking a capability row opens a focused `UIDrawer` inspector with humanized
 *     labels, clean secret status indicators, smart numeric steps (no `120000.0`),
 *     and collapsible Advanced JSON for nested objects (no `[object Object]`).
 *   - Restrained Pending Restart bar when staged changes await activation.
 */

import * as React from 'react';
import { Link } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import {
  UIAccordion,
  UIAlert,
  UIButton,
  UIDrawer,
  UIIcon,
  UIInput,
  UIInputNumber,
  UIInputTextArea,
  UIMessage,
  UIModal,
  UISelect,
  UISkeletonList,
  UISwitch,
  UITooltip,
} from '@kb-labs/studio-ui-kit';
import {
  KBError,
  qk,
  useDiscardStagedAdapters,
  usePatchPlatformAdapter,
  usePlatformAdaptersAdmin,
  useRestartHost,
  type PlatformAdapterFieldSchema,
  type PlatformAdapterSlotEntry,
  type PlatformRestartOperation,
} from '@kb-labs/studio-data-client';
import { useLocale } from '@kb-labs/studio-hooks';
import { useDataSources } from '@/providers/data-sources-provider';
import {
  humanizeFieldDescription,
  humanizeFieldKey,
  isPlainObject,
  smartNumberStep,
} from './humanize-config';
import {
  fetchEffectivePricing,
  formatTariffRateUsd,
  type EffectivePricingExplainResponseDto,
} from './quotas-api';
import { PLATFORM_ADMIN_PATHS } from './platform-paths';
import styles from './platform-adapters-editor.module.css';

const DISABLED_BINDING = '__disabled__';
const RESTART_POLL_INTERVAL_MS = 1_000;
const RESTART_TIMEOUT_MS = 90_000;

const CAPABILITY_GROUPS = [
  { key: 'ai', slots: ['llm', 'embeddings', 'vectorStore'] },
  { key: 'data', slots: ['storage', 'cache'] },
  { key: 'obs', slots: ['notifier', 'analytics', 'logger'] },
] as const;

const SLOT_FALLBACKS: Readonly<Record<string, { title: string; desc: string }>> = {
  llm: { title: 'Language Model', desc: 'Powers AI chat, commit generation, reviews, and agents.' },
  embeddings: { title: 'Embeddings', desc: 'Generates semantic vectors for search and code memory.' },
  vectorStore: { title: 'Vector Store', desc: 'Stores and queries semantic embeddings for retrieval.' },
  storage: { title: 'File Storage', desc: 'Persists artifacts, attachments, and platform files.' },
  cache: { title: 'Cache', desc: 'Accelerates repeated queries, sessions, and temporary state.' },
  notifier: { title: 'Notifications', desc: 'Delivers alerts and workflow updates to external channels.' },
  analytics: { title: 'Analytics', desc: 'Records usage, token consumption, and platform events.' },
  logger: { title: 'Logging', desc: 'Controls structured log output, formatting, and streaming.' },
};

const GROUP_FALLBACKS: Readonly<Record<string, string>> = {
  ai: 'AI & Models',
  data: 'Data & Storage',
  obs: 'Observability & Notifications',
  other: 'Other capabilities',
};

interface ActiveWorkItem {
  kind: string;
  id: string;
  owningService: string;
}

interface SlotDraft {
  binding: string;
  options: Record<string, unknown>;
}

function initialBindingValue(binding: string | string[] | null): string {
  if (binding === null) {
    return DISABLED_BINDING;
  }
  return Array.isArray(binding) ? (binding[0] ?? DISABLED_BINDING) : binding;
}

function makeSlotDraft(slot: PlatformAdapterSlotEntry): SlotDraft {
  return {
    binding: initialBindingValue(slot.stagedBinding),
    options: { ...slot.stagedOptions },
  };
}

function isTerminalOperation(status: string): boolean {
  return status === 'succeeded' || status === 'rolled-back' || status === 'failed';
}

function isSlotStaged(slot: PlatformAdapterSlotEntry, changedPaths: readonly string[]): boolean {
  if (JSON.stringify(slot.activeBinding) !== JSON.stringify(slot.stagedBinding)) {
    return true;
  }
  if (JSON.stringify(slot.activeOptions) !== JSON.stringify(slot.stagedOptions)) {
    return true;
  }
  return changedPaths.some(
    (p) => p === `platform.adapters.${slot.slot}` || p.startsWith(`platform.adapterOptions.${slot.slot}`),
  );
}

function providerDisplayLabel(slot: PlatformAdapterSlotEntry, binding: string | string[] | null): string | null {
  if (binding === null) {
    return null;
  }
  const target = Array.isArray(binding) ? binding[0] : binding;
  if (!target) {
    return null;
  }
  const matched = slot.installedProviders.find((p) => p.packageName === target);
  return matched?.name ?? target;
}

function draftIsDirty(slot: PlatformAdapterSlotEntry, draft: SlotDraft | undefined): boolean {
  if (!draft) {
    return false;
  }
  if (draft.binding !== initialBindingValue(slot.stagedBinding)) {
    return true;
  }
  return JSON.stringify(draft.options) !== JSON.stringify(slot.stagedOptions);
}

export function PlatformAdaptersEditor() {
  const { locale, t } = useLocale();
  const queryClient = useQueryClient();
  const { platform } = useDataSources();
  const query = usePlatformAdaptersAdmin(platform);
  const patchMutation = usePatchPlatformAdapter(platform);
  const discardMutation = useDiscardStagedAdapters(platform);
  const restartMutation = useRestartHost(platform);

  const [selectedSlotId, setSelectedSlotId] = React.useState<string | null>(null);
  const [draft, setDraft] = React.useState<SlotDraft | null>(null);
  const [jsonFieldText, setJsonFieldText] = React.useState<Record<string, string>>({});
  const [jsonFieldErrors, setJsonFieldErrors] = React.useState<Record<string, string>>({});
  const [drawerError, setDrawerError] = React.useState<{ message: string; hint?: string; code?: string } | null>(null);
  const [activeWorkModal, setActiveWorkModal] = React.useState<{ items: ActiveWorkItem[]; message: string } | null>(null);
  const [restartingState, setRestartingState] = React.useState<{
    operationId: string;
    priorBootId: string;
    phase: 'waiting-boot' | 'verifying';
  } | null>(null);
  const [latestRestartOp, setLatestRestartOp] = React.useState<PlatformRestartOperation | null>(null);
  const [effectiveTariff, setEffectiveTariff] = React.useState<EffectivePricingExplainResponseDto | null>(null);

  const snapshot = query.data;
  const activeSlotEntry =
    selectedSlotId && snapshot ? snapshot.slots.find((s) => s.slot === selectedSlotId) ?? null : null;
  const activePricingResource =
    activeSlotEntry?.slot === 'llm' || activeSlotEntry?.slot === 'embeddings' ? activeSlotEntry.slot : null;
  const activePricingModel =
    draft && typeof draft.options?.model === 'string' && draft.options.model.trim()
      ? draft.options.model.trim()
      : '';
  const activePricingProvider =
    draft?.binding && draft.binding !== DISABLED_BINDING
      ? draft.binding.toLowerCase().replace(/^@[^/]+\/adapters-/, '').replace(/^adapters-/, '')
      : '*';

  React.useEffect(() => {
    if (!activePricingResource || !activePricingModel) {
      setEffectiveTariff(null);
      return;
    }
    let cancelled = false;
    void fetchEffectivePricing({
      resource: activePricingResource,
      provider: activePricingProvider,
      model: activePricingModel,
    })
      .then((res) => {
        if (!cancelled) {
          setEffectiveTariff(res);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setEffectiveTariff(null);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [activePricingModel, activePricingProvider, activePricingResource]);

  const slotTitle = (slotId: string): string =>
    t(`admin.platform.slots.${slotId}.title`, undefined, SLOT_FALLBACKS[slotId]?.title ?? humanizeFieldKey(slotId, locale));

  const slotDescription = (slotId: string): string =>
    t(`admin.platform.slots.${slotId}.desc`, undefined, SLOT_FALLBACKS[slotId]?.desc ?? '');

  const groupTitle = (groupKey: string): string =>
    t(`admin.platform.groups.${groupKey}`, undefined, GROUP_FALLBACKS[groupKey] ?? groupKey);

  React.useEffect(() => {
    if (snapshot?.lastRestartOperation) {
      setLatestRestartOp(snapshot.lastRestartOperation);
    }
  }, [snapshot?.lastRestartOperation?.operationId, snapshot?.lastRestartOperation?.status]);

  // Poll /health?fresh=1 for bootId change and then durable operation status (S-426.2).
  React.useEffect(() => {
    if (!restartingState) {
      return;
    }
    let cancelled = false;
    const deadline = Date.now() + RESTART_TIMEOUT_MS;
    const { operationId, priorBootId } = restartingState;

    const poll = async () => {
      let seenNewBoot = false;
      while (!cancelled && Date.now() < deadline) {
        if (!seenNewBoot && platform.probeFreshHealth) {
          try {
            const health = await platform.probeFreshHealth();
            if (health.bootId && health.bootId !== priorBootId) {
              seenNewBoot = true;
              if (!cancelled) {
                setRestartingState({ operationId, priorBootId, phase: 'verifying' });
              }
            }
          } catch {
            // Host is expected to drop connections briefly during restart; keep polling calmly.
          }
        }

        if (platform.getRestartOperation && (seenNewBoot || !platform.probeFreshHealth)) {
          try {
            const op = await platform.getRestartOperation(operationId);
            if (!cancelled) {
              setLatestRestartOp(op);
            }
            if (isTerminalOperation(op.status)) {
              if (!cancelled) {
                setRestartingState(null);
                await queryClient.invalidateQueries({ queryKey: qk.platform.all });
                await queryClient.invalidateQueries({ queryKey: qk.system.all });
                if (op.status === 'succeeded') {
                  UIMessage.success(
                    t('admin.platform.restartSucceeded', undefined, 'Host restarted and new configuration is active.'),
                  );
                }
              }
              return;
            }
          } catch {
            // Operation endpoint may briefly be unreachable while Gateway finishes starting.
          }
        }

        await new Promise((resolve) => setTimeout(resolve, RESTART_POLL_INTERVAL_MS));
      }

      if (!cancelled) {
        setRestartingState(null);
        await queryClient.invalidateQueries({ queryKey: qk.platform.all });
        UIMessage.warning(
          t(
            'admin.platform.restartTimedOut',
            undefined,
            'Host restart is taking longer than expected. Reload this page to check the latest status.',
          ),
        );
      }
    };

    void poll();
    return () => {
      cancelled = true;
    };
  }, [restartingState?.operationId, restartingState?.priorBootId]);

  const openSlotDrawer = (slot: PlatformAdapterSlotEntry) => {
    const initial = makeSlotDraft(slot);
    setSelectedSlotId(slot.slot);
    setDraft(initial);
    setDrawerError(null);
    setJsonFieldErrors({});
    const initialJson: Record<string, string> = {};
    for (const [key, val] of Object.entries(initial.options)) {
      if (isPlainObject(val) || Array.isArray(val)) {
        initialJson[key] = JSON.stringify(val, null, 2);
      }
    }
    setJsonFieldText(initialJson);
  };

  const closeDrawer = () => {
    setSelectedSlotId(null);
    setDraft(null);
    setDrawerError(null);
    setJsonFieldErrors({});
    setJsonFieldText({});
  };

  if (query.isLoading) {
    return (
      <UISkeletonList
        sections={3}
        rows={3}
        avatar="square"
        trailing="meta"
        label={t('admin.platform.loading', undefined, 'Loading platform configuration…')}
      />
    );
  }

  if (query.isError) {
    return (
      <UIAlert
        variant="error"
        showIcon
        message={t('admin.platform.loadError', undefined, 'Failed to load platform configuration')}
      />
    );
  }

  if (!snapshot) {
    return null;
  }

  const writable = snapshot.capabilities.adapters.writable;
  const restartMode = snapshot.capabilities.restartMode;
  const pendingRestart = snapshot.pendingRestart;
  const displayedOp = latestRestartOp ?? snapshot.lastRestartOperation;
  const slotById = new Map(snapshot.slots.map((s) => [s.slot, s]));
  const selectedSlot = selectedSlotId ? slotById.get(selectedSlotId) ?? null : null;

  const groupedSlots: Array<{ key: string; slots: PlatformAdapterSlotEntry[] }> = CAPABILITY_GROUPS.map((group) => ({
    key: group.key,
    slots: group.slots
      .map((id) => slotById.get(id))
      .filter((entry): entry is PlatformAdapterSlotEntry => Boolean(entry)),
  })).filter((group) => group.slots.length > 0);

  const knownSlotIds = new Set<string>(CAPABILITY_GROUPS.flatMap((g) => [...g.slots]));
  const otherSlots = snapshot.slots.filter((s) => !knownSlotIds.has(s.slot));
  if (otherSlots.length > 0) {
    groupedSlots.push({ key: 'other', slots: otherSlots });
  }

  const changedSlotLabels = Array.from(
    new Set(
      pendingRestart.changedPaths
        .map((p) => p.match(/^platform\.(?:adapters|adapterOptions)\.([^.]+)/)?.[1])
        .filter((id): id is string => Boolean(id))
        .map((id) => slotTitle(id)),
    ),
  );

  const updateDraftBinding = (nextBinding: string) => {
    setDrawerError(null);
    setJsonFieldErrors({});
    setJsonFieldText({});
    setDraft((prev) => {
      if (!prev || prev.binding === nextBinding) {
        return prev;
      }
      // S-419.2: Switching providers clears options so old credentials never carry over.
      return { binding: nextBinding, options: {} };
    });
  };

  const updateDraftOption = (key: string, value: unknown) => {
    setDrawerError(null);
    setDraft((prev) => {
      if (!prev) {
        return prev;
      }
      return {
        ...prev,
        options: { ...prev.options, [key]: value },
      };
    });
  };

  const handleSaveDrawer = async () => {
    if (!selectedSlot || !draft) {
      return;
    }
    if (Object.keys(jsonFieldErrors).length > 0) {
      setDrawerError({
        message: t('admin.platform.invalidJson', undefined, 'Fix invalid JSON before saving.'),
      });
      return;
    }

    const originalBinding = initialBindingValue(selectedSlot.stagedBinding);
    const bindingChanged = draft.binding !== originalBinding;
    const bindingPayload = draft.binding === DISABLED_BINDING ? null : draft.binding;

    setDrawerError(null);
    try {
      await patchMutation.mutateAsync({
        slot: selectedSlot.slot,
        ...(bindingChanged ? { binding: bindingPayload } : {}),
        ...(bindingPayload !== null ? { options: draft.options } : {}),
        expectedRevision: snapshot.revision,
      });
      UIMessage.success(
        t(
          'admin.platform.stagedSavedToast',
          { slot: slotTitle(selectedSlot.slot) },
          'Staged changes saved for {slot}. Restart required to apply.',
        ),
      );
      closeDrawer();
    } catch (error) {
      const message = error instanceof KBError
        ? error.message
        : error instanceof Error
          ? error.message
          : t('admin.platform.saveError', undefined, 'Failed to save adapter configuration.');
      const code = error instanceof KBError ? error.code : undefined;
      const hint = error instanceof KBError ? error.hint : undefined;
      setDrawerError({ message, ...(hint ? { hint } : {}), ...(code ? { code } : {}) });
    }
  };

  const handleDiscardStaged = async () => {
    try {
      await discardMutation.mutateAsync();
      UIMessage.success(t('admin.platform.discardedToast', undefined, 'Pending staged changes discarded.'));
    } catch (error) {
      UIMessage.error(
        error instanceof Error
          ? error.message
          : t('admin.platform.discardError', undefined, 'Failed to discard staged changes.'),
      );
    }
  };

  const triggerRestart = async (interrupt: boolean) => {
    setActiveWorkModal(null);
    try {
      const result = await restartMutation.mutateAsync({ interrupt });
      setRestartingState({
        operationId: result.operationId,
        priorBootId: result.priorBootId || snapshot.bootId,
        phase: 'waiting-boot',
      });
    } catch (error) {
      if (error instanceof KBError && (error.code === 'KB_RESTART_WORK_IN_FLIGHT' || error.code === 'KB_HOST_ACTIVE_WORK')) {
        const rawItems = error.envelope?.details?.items;
        const items: ActiveWorkItem[] = Array.isArray(rawItems)
          ? rawItems.filter(
              (item): item is ActiveWorkItem =>
                item !== null
                && typeof item === 'object'
                && typeof (item as ActiveWorkItem).id === 'string'
                && typeof (item as ActiveWorkItem).kind === 'string'
                && typeof (item as ActiveWorkItem).owningService === 'string',
            )
          : [];
        setActiveWorkModal({ items, message: error.message });
        return;
      }
      UIMessage.error(
        error instanceof KBError
          ? error.message
          : t('admin.platform.restartError', undefined, 'Failed to restart host.'),
      );
    }
  };

  const drawerSchema: Record<string, PlatformAdapterFieldSchema> = (() => {
    if (!selectedSlot || !draft) {
      return {};
    }
    const matched = selectedSlot.installedProviders.find((p) => p.packageName === draft.binding);
    return matched?.configSchema ?? selectedSlot.configSchema;
  })();

  const drawerProviderOptions = selectedSlot
    ? [
        {
          label: t('admin.platform.disabled', undefined, 'Disabled'),
          value: DISABLED_BINDING,
        },
        ...selectedSlot.installedProviders.map((provider) => ({
          label: provider.name,
          value: provider.packageName,
          description: provider.packageName,
        })),
      ]
    : [];
  if (
    selectedSlot
    && draft
    && draft.binding !== DISABLED_BINDING
    && !drawerProviderOptions.some((opt) => opt.value === draft.binding)
  ) {
    drawerProviderOptions.push({ label: draft.binding, value: draft.binding, description: draft.binding });
  }

  const drawerSwitchedProvider = Boolean(
    selectedSlot && draft && draft.binding !== initialBindingValue(selectedSlot.stagedBinding),
  );
  const isDirty = selectedSlot ? draftIsDirty(selectedSlot, draft ?? undefined) : false;

  const pricingSpokeHref =
    activePricingResource && activePricingModel
      ? `${PLATFORM_ADMIN_PATHS.QUOTAS}?tab=pricing&pricingResource=${encodeURIComponent(activePricingResource)}&pricingModel=${encodeURIComponent(activePricingModel)}&pricingProvider=${encodeURIComponent(activePricingProvider)}`
      : `${PLATFORM_ADMIN_PATHS.QUOTAS}?tab=pricing`;

  return (
    <div className={styles.root}>
      {!writable && (
        <div className={styles.noticePanel}>
          <div className={styles.noticeBody}>
            <div className={styles.noticeTitleRow}>
              <span className={styles.statusDot} />
              <span>{t('admin.platform.readOnlyTitle', undefined, 'Managed externally (read-only)')}</span>
            </div>
            <p className={styles.noticeText}>
              {t(
                'admin.platform.readOnlyDescription',
                undefined,
                'Adapter configuration is managed outside Studio in this deployment. Update your external config source or GitOps pipeline to make changes.',
              )}
            </p>
          </div>
        </div>
      )}

      {displayedOp && (displayedOp.status === 'rolled-back' || displayedOp.status === 'failed') && (
        <div className={styles.noticePanel}>
          <div className={styles.noticeBody}>
            <div className={styles.noticeTitleRow}>
              <span
                className={`${styles.statusDot} ${displayedOp.status === 'rolled-back' ? styles.statusDotWarning : styles.statusDotError}`}
              />
              <span>
                {displayedOp.status === 'rolled-back'
                  ? t('admin.platform.rollbackBannerTitle', undefined, 'Previous restart rolled back to last healthy config')
                  : t('admin.platform.failedBannerTitle', undefined, 'Last host restart failed')}
              </span>
            </div>
            {displayedOp.failureReason && <p className={styles.noticeText}>{displayedOp.failureReason}</p>}
            {displayedOp.nextCommand && (
              <div><code className={styles.codeHint}>{displayedOp.nextCommand}</code></div>
            )}
          </div>
        </div>
      )}

      {pendingRestart.required && (
        <div className={styles.noticePanel}>
          <div className={styles.noticeBody}>
            <div className={styles.noticeTitleRow}>
              <span className={`${styles.statusDot} ${styles.statusDotWarning}`} />
              <span>{t('admin.platform.pendingRestartTitle', undefined, 'Pending restart')}</span>
            </div>
            <p className={styles.noticeText}>
              {changedSlotLabels.length > 0
                ? t(
                    'admin.platform.pendingRestartSummary',
                    { items: changedSlotLabels.join(', ') },
                    'Staged changes for {items}. ',
                  )
                : ''}
              {restartMode === 'launcher'
                ? t(
                    'admin.platform.pendingRestartDescLauncher',
                    undefined,
                    'Staged adapter changes are saved and isolated until you restart the host.',
                  )
                : restartMode === 'manual'
                  ? t(
                      'admin.platform.pendingRestartDescManual',
                      undefined,
                      'Automatic restart is unavailable in this environment. Restart the host manually (for example `kb-create restart`) to apply these staged changes.',
                    )
                  : t(
                      'admin.platform.pendingRestartDescExternal',
                      undefined,
                      'Configuration changes must be applied through your external deployment pipeline.',
                    )}
            </p>
          </div>
          <div className={styles.noticeActions}>
            {writable && (
              <UIButton
                variant="text"
                loading={discardMutation.isPending}
                onClick={() => void handleDiscardStaged()}
              >
                {t('admin.platform.discardShort', undefined, 'Discard')}
              </UIButton>
            )}
            {restartMode === 'launcher' && (
              <UIButton
                variant="primary"
                loading={restartMutation.isPending}
                onClick={() => void triggerRestart(false)}
              >
                {t('admin.platform.restartHost', undefined, 'Restart host')}
              </UIButton>
            )}
          </div>
        </div>
      )}

      {snapshot.slots.length === 0 ? (
        <p className={styles.noticeText}>{t('admin.platform.noBindings', undefined, 'No adapter bindings configured.')}</p>
      ) : (
        groupedSlots.map((group) => (
          <section key={group.key} className={styles.group}>
            <h2 className={styles.groupTitle}>{groupTitle(group.key)}</h2>
            <div className={styles.groupList}>
              {group.slots.map((slot) => {
                const staged = isSlotStaged(slot, pendingRestart.changedPaths);
                const label = providerDisplayLabel(slot, slot.stagedBinding);
                const secretList = Object.values(slot.secretFields);
                const hasMissingSecret = Boolean(label && secretList.some((s) => !s.isSet));
                const hasConfiguredSecret = Boolean(label && secretList.length > 0 && secretList.every((s) => s.isSet));
                const stagedTooltip =
                  restartMode === 'launcher'
                    ? t(
                        'admin.platform.statusStagedTooltipLauncher',
                        undefined,
                        'Changes are saved but not active yet. Click "Restart host" at the top of the page to apply them.',
                      )
                    : restartMode === 'manual'
                      ? t(
                          'admin.platform.statusStagedTooltipManual',
                          undefined,
                          'Changes are saved but not active yet. Restart the host manually (for example, kb-create restart) to apply them.',
                        )
                      : t(
                          'admin.platform.statusStagedTooltipExternal',
                          undefined,
                          'Changes are saved but not active yet. Apply configuration changes through your external deployment pipeline.',
                        );

                return (
                  <div
                    key={slot.slot}
                    className={styles.slotRow}
                    onClick={() => openSlotDrawer(slot)}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        openSlotDrawer(slot);
                      }
                    }}
                  >
                    <div className={styles.slotMain}>
                      <span className={styles.slotName}>{slotTitle(slot.slot)}</span>
                      {slotDescription(slot.slot) && (
                        <span className={styles.slotDesc}>{slotDescription(slot.slot)}</span>
                      )}
                    </div>
                    <div className={styles.slotRight}>
                      <div className={styles.slotMeta}>
                        {label ? (
                          <span className={styles.providerName}>{label}</span>
                        ) : (
                          <span className={styles.providerEmpty}>
                            {t('admin.platform.notConfigured', undefined, 'Not configured')}
                          </span>
                        )}
                        {staged ? (
                          <UITooltip title={stagedTooltip} placement="top" trigger={['hover', 'focus']}>
                            <span className={styles.statusHint}>
                              <span className={`${styles.statusDot} ${styles.statusDotWarning}`} />
                              {t('admin.platform.statusStaged', undefined, 'Pending restart')}
                            </span>
                          </UITooltip>
                        ) : hasMissingSecret ? (
                          <UITooltip
                            title={t(
                              'admin.platform.statusKeyMissingTooltip',
                              undefined,
                              'Required secret key is not set. Click this adapter to configure it.',
                            )}
                            placement="top"
                            trigger={['hover', 'focus']}
                          >
                            <span className={styles.statusHint}>
                              <span className={`${styles.statusDot} ${styles.statusDotWarning}`} />
                              {t('admin.platform.statusKeyMissing', undefined, 'Key not set')}
                            </span>
                          </UITooltip>
                        ) : hasConfiguredSecret ? (
                          <span className={styles.statusHint}>
                            <span className={`${styles.statusDot} ${styles.statusDotSuccess}`} />
                            {t('admin.platform.secretSet', undefined, 'Set')}
                          </span>
                        ) : null}
                      </div>
                      <UIIcon name="chevron-right" size="sm" color="tertiary" className={styles.rowChevron} />
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        ))
      )}

      <UIDrawer
        open={Boolean(selectedSlot && draft)}
        title={selectedSlot ? slotTitle(selectedSlot.slot) : ''}
        extra={
          <Link
            to={selectedSlot ? `${PLATFORM_ADMIN_PATHS.QUOTAS}?resource=${encodeURIComponent(selectedSlot.slot)}` : PLATFORM_ADMIN_PATHS.QUOTAS}
            className={styles.drawerExtraLink}
          >
            {t('admin.platform.manageQuotasLink', undefined, 'Manage quotas & limits')}
          </Link>
        }
        width={500}
        mobileBottomSheet
        onClose={closeDrawer}
        footer={
          writable && selectedSlot && draft ? (
            <div className={styles.drawerFooter}>
              <UIButton onClick={closeDrawer}>
                {t('admin.platform.cancel', undefined, 'Cancel')}
              </UIButton>
              <UIButton
                variant="primary"
                disabled={!isDirty || Object.keys(jsonFieldErrors).length > 0}
                loading={patchMutation.isPending}
                onClick={() => void handleSaveDrawer()}
              >
                {t('admin.platform.save', undefined, 'Save')}
              </UIButton>
            </div>
          ) : null
        }
      >
        {selectedSlot && draft && (
          <div className={styles.drawerBody}>
            {slotDescription(selectedSlot.slot) && (
              <p className={styles.drawerDesc}>{slotDescription(selectedSlot.slot)}</p>
            )}

            {activePricingResource && activePricingModel && (
              <div className={styles.drawerDesc} data-testid="adapter-pricing-spoke">
                <span>
                  {t('admin.platform.pricingSpoke.label', undefined, 'Tariff')}{' · '}
                  {effectiveTariff?.decision.isFree
                    ? t('admin.quotas.pricing.freeBadge', undefined, 'Free')
                    : effectiveTariff?.decision.isPriced && effectiveTariff.decision.ratesPer1MUsd
                      ? activePricingResource === 'embeddings'
                        ? t(
                            'admin.platform.pricingSpoke.embRate',
                            { input: formatTariffRateUsd(effectiveTariff.decision.ratesPer1MUsd.input) },
                            '{input} / 1M',
                          )
                        : t(
                            'admin.platform.pricingSpoke.llmRate',
                            {
                              input: formatTariffRateUsd(effectiveTariff.decision.ratesPer1MUsd.input),
                              output: formatTariffRateUsd(effectiveTariff.decision.ratesPer1MUsd.output),
                            },
                            '{input} in / {output} out per 1M',
                          )
                      : t('admin.quotas.pricing.unpricedBadge', undefined, 'Unpriced')}
                  {' · '}
                </span>
                <Link to={pricingSpokeHref}>
                  {effectiveTariff?.decision.isPriced
                    ? t('admin.platform.pricingSpoke.editLink', undefined, 'Edit tariff ↗')
                    : t('admin.platform.pricingSpoke.setLink', undefined, 'Set tariff ↗')}
                </Link>
              </div>
            )}

            {drawerError && (
              <UIAlert
                variant="error"
                showIcon
                message={
                  drawerError.code === 'KB_ADAPTER_NOT_INSTALLED'
                    ? t(
                        'admin.platform.adapterNotInstalledTitle',
                        undefined,
                        'This adapter package is not installed on the platform yet.',
                      )
                    : drawerError.message
                }
                description={
                  drawerError.code === 'KB_ADAPTER_NOT_INSTALLED' ? (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                      <span>
                        {t(
                          'admin.platform.adapterNotInstalledDesc',
                          undefined,
                          'Install it from the Marketplace (Adapters) and reload this page to configure it.',
                        )}
                      </span>
                      <Link to="/marketplace?tab=discover&kind=adapter">
                        {t('admin.platform.openMarketplaceAdapters', undefined, 'Open Marketplace → Adapters')}
                      </Link>
                    </div>
                  ) : (
                    drawerError.hint
                  )
                }
              />
            )}

            <div className={styles.drawerSection}>
              <label className={styles.fieldLabel} htmlFor={`adapter-provider-${selectedSlot.slot}`}>
                {t('admin.platform.provider', undefined, 'Provider')}
              </label>
              <UISelect
                id={`adapter-provider-${selectedSlot.slot}`}
                aria-label={`${selectedSlot.slot} provider`}
                fullWidth
                disabled={!writable}
                options={drawerProviderOptions}
                value={draft.binding}
                onChange={(next) => updateDraftBinding(String(next))}
              />
              {drawerSwitchedProvider && draft.binding !== DISABLED_BINDING && (
                <p className={styles.fieldDesc}>
                  {t(
                    'admin.platform.providerSwitchNotice',
                    undefined,
                    'Switching providers clears previous options and credentials. Enter any required settings below.',
                  )}
                </p>
              )}
              {draft.binding === DISABLED_BINDING && (
                <p className={styles.fieldDesc}>
                  {t('admin.platform.noProviderSelected', undefined, 'No provider selected.')}{' '}
                  <Link to="/marketplace?kind=adapter">
                    {t('admin.platform.installAdapterFromMarketplace', undefined, 'Install an adapter from Marketplace')}
                  </Link>
                </p>
              )}
            </div>

            {draft.binding !== DISABLED_BINDING && Object.entries(drawerSchema).map(([key, field]) => {
              const fieldPath = `${selectedSlot.slot}.${key}`;
              const label = humanizeFieldKey(key, locale);
              const description = humanizeFieldDescription(key, field.description, locale);
              const rawValue = draft.options[key];
              const secretStatus = selectedSlot.secretFields[key];
              const isSecret = field.secret === true || Boolean(secretStatus);
              const isObjectValue = field.type === 'object' || isPlainObject(rawValue) || Array.isArray(rawValue);

              if (field.type === 'boolean') {
                return (
                  <div key={key} className={styles.drawerRowInline}>
                    <div style={{ minWidth: 0 }}>
                      <span className={styles.fieldLabel}>{label}</span>
                      {description && <p className={styles.fieldDesc}>{description}</p>}
                    </div>
                    <UISwitch
                      aria-label={fieldPath}
                      checked={Boolean(rawValue ?? field.default)}
                      disabled={!writable}
                      onChange={(checked) => updateDraftOption(key, checked)}
                    />
                  </div>
                );
              }

              if (isSecret) {
                return (
                  <div key={key} className={styles.drawerSection}>
                    <label className={styles.fieldLabel}>{label}</label>
                    {description && <p className={styles.fieldDesc}>{description}</p>}
                    <UIInput
                      aria-label={fieldPath}
                      disabled={!writable}
                      placeholder={`\${${field.env ?? secretStatus?.envVar ?? 'ENV_VAR'}}`}
                      value={typeof rawValue === 'string' ? rawValue : ''}
                      onChange={(next) => updateDraftOption(key, next)}
                    />
                    {secretStatus && (
                      <span className={styles.secretStatusLine}>
                        <span
                          className={`${styles.statusDot} ${secretStatus.isSet ? styles.statusDotSuccess : styles.statusDotWarning}`}
                        />
                        {secretStatus.isSet
                          ? t('admin.platform.secretEnvConfigured', { envVar: secretStatus.envVar }, 'Set in host environment ({envVar})')
                          : t('admin.platform.secretEnvMissing', { envVar: secretStatus.envVar }, 'Not set in host environment ({envVar})')}
                      </span>
                    )}
                    <p className={styles.fieldDesc}>
                      {t('admin.platform.secretRefHint', undefined, 'Enter an environment variable reference only. Plaintext secrets are never stored.')}
                    </p>
                  </div>
                );
              }

              if (isObjectValue) {
                const jsonValue =
                  key in jsonFieldText
                    ? jsonFieldText[key]!
                    : JSON.stringify(rawValue ?? field.default ?? {}, null, 2);
                return (
                  <div key={key} className={styles.drawerSection}>
                    <UIAccordion
                      className={styles.advancedDetails}
                      items={[{
                        key,
                        label: `${label} · ${t('admin.platform.advancedJson', undefined, 'Advanced (JSON)')}`,
                        children: (
                          <div className={styles.advancedBody}>
                            {description && <p className={styles.fieldDesc}>{description}</p>}
                            <UIInputTextArea
                              aria-label={fieldPath}
                              className={styles.monoTextarea}
                              rows={5}
                              disabled={!writable}
                              value={jsonValue}
                              onChange={(event) => {
                                const text = event.target.value;
                                setJsonFieldText((prev) => ({ ...prev, [key]: text }));
                                setDrawerError(null);
                                try {
                                  const parsed = JSON.parse(text);
                                  setJsonFieldErrors((prev) => {
                                    const next = { ...prev };
                                    delete next[key];
                                    return next;
                                  });
                                  updateDraftOption(key, parsed);
                                } catch {
                                  setJsonFieldErrors((prev) => ({
                                    ...prev,
                                    [key]: t('admin.platform.invalidJson', undefined, 'Fix invalid JSON before saving.'),
                                  }));
                                }
                              }}
                            />
                            {jsonFieldErrors[key] && (
                              <p className={styles.fieldError}>{jsonFieldErrors[key]}</p>
                            )}
                          </div>
                        ),
                      }]}
                    />
                  </div>
                );
              }

              if (Array.isArray(field.enum)) {
                return (
                  <div key={key} className={styles.drawerSection}>
                    <label className={styles.fieldLabel}>{label}</label>
                    {description && <p className={styles.fieldDesc}>{description}</p>}
                    <UISelect
                      aria-label={fieldPath}
                      fullWidth
                      disabled={!writable}
                      options={field.enum.map((opt) => ({
                        label: String(opt),
                        value: typeof opt === 'number' ? opt : String(opt),
                      }))}
                      value={(rawValue ?? field.default) as string | number | undefined}
                      onChange={(next) => updateDraftOption(key, next)}
                    />
                  </div>
                );
              }

              if (field.type === 'number' || field.type === 'integer') {
                const numericValue =
                  typeof rawValue === 'number'
                    ? rawValue
                    : typeof field.default === 'number'
                      ? field.default
                      : null;
                return (
                  <div key={key} className={styles.drawerSection}>
                    <label className={styles.fieldLabel}>{label}</label>
                    {description && <p className={styles.fieldDesc}>{description}</p>}
                    <UIInputNumber
                      aria-label={fieldPath}
                      disabled={!writable}
                      style={{ width: '100%' }}
                      value={numericValue}
                      min={field.minimum}
                      max={field.maximum}
                      step={smartNumberStep(key, field, numericValue)}
                      onChange={(next) => {
                        if (typeof next === 'number' && Number.isFinite(next)) {
                          updateDraftOption(key, next);
                        }
                      }}
                    />
                  </div>
                );
              }

              return (
                <div key={key} className={styles.drawerSection}>
                  <label className={styles.fieldLabel}>{label}</label>
                  {description && <p className={styles.fieldDesc}>{description}</p>}
                  <UIInput
                    aria-label={fieldPath}
                    disabled={!writable}
                    value={rawValue === undefined || rawValue === null ? '' : String(rawValue)}
                    onChange={(next) => updateDraftOption(key, next)}
                  />
                </div>
              );
            })}
          </div>
        )}
      </UIDrawer>

      <UIModal
        open={Boolean(activeWorkModal)}
        title={t('admin.platform.activeWorkTitle', undefined, 'Active work in progress')}
        description={activeWorkModal?.message}
        okText={t('admin.platform.interruptAndRestart', undefined, 'Interrupt and restart')}
        cancelText={t('admin.platform.cancelAndWait', undefined, 'Cancel / Wait')}
        onOk={() => void triggerRestart(true)}
        onCancel={() => setActiveWorkModal(null)}
        onClose={() => setActiveWorkModal(null)}
      >
        {activeWorkModal && activeWorkModal.items.length > 0 && (
          <ul className={styles.compactList}>
            {activeWorkModal.items.map((item) => (
              <li key={`${item.owningService}:${item.kind}:${item.id}`}>
                <strong>{item.owningService}</strong> — {item.kind}: <code>{item.id}</code>
              </li>
            ))}
          </ul>
        )}
      </UIModal>

      <UIModal
        open={Boolean(restartingState)}
        title={t('admin.platform.restartingTitle', undefined, 'Restarting host…')}
        closable={false}
        maskClosable={false}
        centered
        footer={null}
      >
        <p style={{ margin: 0 }}>
          {restartingState?.phase === 'verifying'
            ? t('admin.platform.restartingVerifying', undefined, 'Host is back online. Verifying new configuration…')
            : t(
                'admin.platform.restartingDesc',
                undefined,
                'Applying staged configuration and waiting for the host to reconnect. Transient network errors are suppressed.',
              )}
        </p>
      </UIModal>
    </div>
  );
}
