import React, { useEffect, useMemo, useState } from 'react';
import type {
  AiGraphPatchOp,
  AiGraphPatchProposal,
  DerivedPermissionsSummary,
} from '@kb-labs/workflow-contracts';
import {
  AlertTriangle,
  Check,
  Edit3,
  Shield,
  Sparkles,
  X,
} from 'lucide-react';
import type { TranslateFn } from '../i18n/messages';
import styles from '../styles/studio.module.css';

export type AiDiffBadgeKind = 'added' | 'modified' | 'removed';

export interface AiProposalDrawerProps {
  open: boolean;
  proposals: readonly AiGraphPatchProposal[];
  activeProposalId: string | null;
  basePermissions: DerivedPermissionsSummary;
  submitting?: boolean;
  error?: string | null;
  t: TranslateFn;
  onSelectProposal: (proposalId: string) => void;
  onClose: () => void;
  onReviewChange?: (payload: {
    proposalId: string;
    acceptedOpIds: string[];
    rejectedOpIds: string[];
    tweaks: Record<string, unknown>;
    approvalInvalidated: boolean;
  }) => void;
  onApproveAndApply: (payload: {
    proposalId: string;
    proposalDigest: string;
    acceptedOpIds: string[];
    rejectedOpIds: string[];
    tweaks: Record<string, unknown>;
  }) => void;
}

export function classifyOpDiffKind(op: AiGraphPatchOp): AiDiffBadgeKind {
  if (op.kind === 'add_job' || op.kind === 'add_step' || op.kind === 'add_edge') {
    return 'added';
  }
  if (op.kind === 'remove_job' || op.kind === 'remove_step' || op.kind === 'remove_edge') {
    return 'removed';
  }
  return 'modified';
}

function collectCapabilitiesFromOp(op: AiGraphPatchOp, tweaks: Record<string, unknown>): string[] {
  const caps: string[] = [];
  const candidate = tweaks[op.opId] ?? op.after;
  if (candidate && typeof candidate === 'object') {
    const serialized = JSON.stringify(candidate);
    if (serialized.includes('builtin:shell')) {
      caps.push('shell');
    }
    if (serialized.includes('builtin:workspace-patch')) {
      caps.push('workspace-patch');
    }
    if (serialized.includes('builtin:approval')) {
      caps.push('approval');
    }
    if (serialized.includes('builtin:wait-event')) {
      caps.push('wait-event');
    }
    const secretRe = /secrets\.([a-zA-Z0-9_-]+)/g;
    let match: RegExpExecArray | null;
    while ((match = secretRe.exec(serialized)) !== null) {
      if (match[1]) {
        caps.push(`secret:${match[1]}`);
      }
    }
  }
  return caps;
}

export const AiProposalDrawer: React.FC<AiProposalDrawerProps> = ({
  open,
  proposals,
  activeProposalId,
  basePermissions,
  submitting = false,
  error,
  t,
  onSelectProposal,
  onClose,
  onReviewChange,
  onApproveAndApply,
}) => {
  const activeProposal = useMemo(
    () =>
      proposals.find((p) => p.proposalId === activeProposalId) ??
      proposals.find((p) => p.status === 'pending') ??
      proposals[0] ??
      null,
    [proposals, activeProposalId],
  );

  const [acceptedIds, setAcceptedIds] = useState<string[]>([]);
  const [rejectedIds, setRejectedIds] = useState<string[]>([]);
  const [tweaks, setTweaks] = useState<Record<string, unknown>>({});
  const [tweakingOpId, setTweakingOpId] = useState<string | null>(null);
  const [tweakText, setTweakText] = useState('');
  const [approvalInvalidated, setApprovalInvalidated] = useState(false);
  const [depBlockMessage, setDepBlockMessage] = useState<string | null>(null);

  useEffect(() => {
    if (!activeProposal) {
      return;
    }
    setAcceptedIds([...activeProposal.acceptedOpIds]);
    setRejectedIds([...activeProposal.rejectedOpIds]);
    setTweaks({});
    setTweakingOpId(null);
    setApprovalInvalidated(false);
    setDepBlockMessage(null);
  }, [activeProposal?.proposalId]); // eslint-disable-line react-hooks/exhaustive-deps

  const counts = useMemo(() => {
    const out = { added: 0, modified: 0, removed: 0 };
    for (const op of activeProposal?.operations ?? []) {
      const kind = classifyOpDiffKind(op);
      out[kind] += 1;
    }
    return out;
  }, [activeProposal]);

  const recalculatedPermissions = useMemo(() => {
    const set = new Set<string>();
    for (const s of basePermissions.secrets) set.add(`secret:${s}`);
    if (basePermissions.usesShell) set.add('shell');
    if (basePermissions.usesWorkspacePatch) set.add('workspace-patch');
    if (basePermissions.usesApproval) set.add('approval');
    if (basePermissions.usesWaitEvent) set.add('wait-event');
    for (const p of basePermissions.plugins) set.add(`plugin:${p}`);

    if (activeProposal) {
      for (const op of activeProposal.operations) {
        if (!acceptedIds.includes(op.opId)) {
          continue;
        }
        for (const cap of collectCapabilitiesFromOp(op, tweaks)) {
          set.add(cap);
        }
      }
      if (acceptedIds.length > 0 && activeProposal.permissionDiffSummary) {
        for (const s of activeProposal.permissionDiffSummary.addedSecrets) {
          set.add(`secret:${s}`);
        }
        for (const c of activeProposal.permissionDiffSummary.addedCapabilities) {
          set.add(c);
        }
      }
    }
    return [...set].sort();
  }, [basePermissions, activeProposal, acceptedIds, tweaks]);

  if (!open) {
    return null;
  }

  const handleAccept = (op: AiGraphPatchOp) => {
    if (!activeProposal) {
      return;
    }
    const rejectedDeps = op.dependsOnOpIds.filter((depId) => rejectedIds.includes(depId));
    if (rejectedDeps.length > 0) {
      setDepBlockMessage(
        t('ai.dependencyBlocked', {
          op: op.summary,
          deps: rejectedDeps.join(', '),
        }),
      );
      return;
    }
    setDepBlockMessage(null);
    const nextAccepted = acceptedIds.includes(op.opId)
      ? acceptedIds
      : [...acceptedIds, op.opId];
    const nextRejected = rejectedIds.filter((id) => id !== op.opId);
    setAcceptedIds(nextAccepted);
    setRejectedIds(nextRejected);
    onReviewChange?.({
      proposalId: activeProposal.proposalId,
      acceptedOpIds: nextAccepted,
      rejectedOpIds: nextRejected,
      tweaks,
      approvalInvalidated,
    });
  };

  const handleReject = (op: AiGraphPatchOp) => {
    if (!activeProposal) {
      return;
    }
    setDepBlockMessage(null);
    const nextRejected = rejectedIds.includes(op.opId)
      ? rejectedIds
      : [...rejectedIds, op.opId];
    const nextAccepted = acceptedIds.filter((id) => id !== op.opId);
    setAcceptedIds(nextAccepted);
    setRejectedIds(nextRejected);
    onReviewChange?.({
      proposalId: activeProposal.proposalId,
      acceptedOpIds: nextAccepted,
      rejectedOpIds: nextRejected,
      tweaks,
      approvalInvalidated,
    });
  };

  const handleStartTweak = (op: AiGraphPatchOp) => {
    setTweakingOpId(op.opId);
    const initial = tweaks[op.opId] ?? op.after ?? {};
    setTweakText(typeof initial === 'string' ? initial : JSON.stringify(initial, null, 2));
  };

  const handleSaveTweak = (op: AiGraphPatchOp) => {
    if (!activeProposal) {
      return;
    }
    let parsed: unknown = tweakText;
    try {
      parsed = JSON.parse(tweakText);
    } catch {
      parsed = tweakText;
    }
    const nextTweaks = { ...tweaks, [op.opId]: parsed };
    const nextAccepted = acceptedIds.includes(op.opId)
      ? acceptedIds
      : [...acceptedIds, op.opId];
    const nextRejected = rejectedIds.filter((id) => id !== op.opId);
    setTweaks(nextTweaks);
    setAcceptedIds(nextAccepted);
    setRejectedIds(nextRejected);
    setTweakingOpId(null);
    setApprovalInvalidated(true);
    onReviewChange?.({
      proposalId: activeProposal.proposalId,
      acceptedOpIds: nextAccepted,
      rejectedOpIds: nextRejected,
      tweaks: nextTweaks,
      approvalInvalidated: true,
    });
  };

  const hasAccepted = acceptedIds.length > 0;
  const unresolvedAcceptedBlock = Boolean(
    activeProposal?.operations.some(
      (op) =>
        acceptedIds.includes(op.opId) &&
        op.dependsOnOpIds.some((depId) => rejectedIds.includes(depId)),
    ),
  );

  return (
    <div
      className={styles.saveDrawerBackdrop}
      role="dialog"
      aria-modal="true"
      aria-label={t('ai.title')}
      data-testid="ai-proposal-drawer"
    >
      <div className={styles.saveDrawer}>
        <div className={styles.drawerHeader}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Sparkles size={15} aria-hidden="true" />
            <strong className={styles.drawerTitle}>{t('ai.title')}</strong>
          </div>
          <button
            type="button"
            className={styles.toolBtn}
            aria-label={t('save.close')}
            onClick={onClose}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>

        <div className={styles.saveDrawerBody}>
          {proposals.length === 0 ? (
            <div className={styles.stepSublabel} data-testid="ai-empty-state">
              {t('ai.empty')}
            </div>
          ) : (
            <>
              {proposals.length > 1 && (
                <div className={styles.fieldGroup}>
                  <label className={styles.fieldLabel} htmlFor="ai-proposal-select">
                    {t('ai.selectProposal')}
                  </label>
                  <select
                    id="ai-proposal-select"
                    className={styles.select}
                    value={activeProposal?.proposalId ?? ''}
                    onChange={(e) => onSelectProposal(e.target.value)}
                  >
                    {proposals.map((p) => (
                      <option key={p.proposalId} value={p.proposalId}>
                        {p.proposalId} · {p.status}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {activeProposal && (
                <>
                  <div className={styles.aiSummaryBar} data-testid="ai-diff-summary">
                    <span className={styles.diffCountAdd}>
                      +{counts.added} {t('ai.badge.added')}
                    </span>
                    <span className={styles.diffCountMod}>
                      ~{counts.modified} {t('ai.badge.modified')}
                    </span>
                    <span className={styles.diffCountRem}>
                      −{counts.removed} {t('ai.badge.removed')}
                    </span>
                    <span className={styles.provenancePill} data-testid="ai-proposal-digest">
                      {activeProposal.proposalDigest.slice(0, 12)}
                    </span>
                  </div>

                  {approvalInvalidated && (
                    <div
                      className={styles.noticeBox}
                      role="status"
                      data-testid="ai-tweak-invalidated-warning"
                    >
                      <AlertTriangle size={14} aria-hidden="true" />
                      <span>{t('ai.tweakInvalidatedWarning')}</span>
                    </div>
                  )}

                  {depBlockMessage && (
                    <div
                      className={styles.errorBox}
                      role="alert"
                      data-testid="ai-dependency-block-error"
                    >
                      {depBlockMessage}
                    </div>
                  )}

                  {error && (
                    <div className={styles.errorBox} role="alert">
                      {error}
                    </div>
                  )}

                  <div className={styles.aiOpList}>
                    {activeProposal.operations.map((op) => {
                      const diffKind = classifyOpDiffKind(op);
                      const isAccepted = acceptedIds.includes(op.opId);
                      const isRejected = rejectedIds.includes(op.opId);
                      const rejectedDeps = op.dependsOnOpIds.filter((d) =>
                        rejectedIds.includes(d),
                      );
                      const isBlocked = rejectedDeps.length > 0;

                      return (
                        <div
                          key={op.opId}
                          className={`${styles.aiOpCard} ${
                            diffKind === 'added'
                              ? styles.aiOpAdded
                              : diffKind === 'removed'
                                ? styles.aiOpRemoved
                                : styles.aiOpModified
                          }`}
                          data-testid={`ai-op-${op.opId}`}
                        >
                          <div className={styles.aiOpHeader}>
                            <span
                              className={
                                diffKind === 'added'
                                  ? styles.diffBadgeAdd
                                  : diffKind === 'removed'
                                    ? styles.diffBadgeRem
                                    : styles.diffBadgeMod
                              }
                            >
                              {diffKind === 'added'
                                ? `+ ${t('ai.badge.added')}`
                                : diffKind === 'removed'
                                  ? `− ${t('ai.badge.removed')}`
                                  : `~ ${t('ai.badge.modified')}`}
                            </span>
                            <span className={styles.inputMono} style={{ fontSize: 11 }}>
                              {op.targetNodeId}
                            </span>
                          </div>

                          <div className={styles.aiOpSummary}>{op.summary}</div>

                          {op.dependsOnOpIds.length > 0 && (
                            <div className={styles.stepSublabel}>
                              {t('ai.dependsOn', { deps: op.dependsOnOpIds.join(', ') })}
                            </div>
                          )}

                          {tweakingOpId === op.opId && (
                            <div className={styles.fieldGroup}>
                              <textarea
                                className={`${styles.textarea} ${styles.inputMono}`}
                                rows={4}
                                value={tweakText}
                                onChange={(e) => setTweakText(e.target.value)}
                                data-testid={`ai-tweak-input-${op.opId}`}
                              />
                              <div style={{ display: 'flex', gap: 6 }}>
                                <button
                                  type="button"
                                  className={styles.toolBtn}
                                  onClick={() => handleSaveTweak(op)}
                                  data-testid={`ai-tweak-save-${op.opId}`}
                                >
                                  {t('ai.saveTweak')}
                                </button>
                                <button
                                  type="button"
                                  className={styles.toolBtn}
                                  onClick={() => setTweakingOpId(null)}
                                >
                                  {t('save.close')}
                                </button>
                              </div>
                            </div>
                          )}

                          <div className={styles.aiOpActions}>
                            <button
                              type="button"
                              className={`${styles.toolBtn} ${isAccepted ? styles.toolBtnActive : ''}`}
                              aria-pressed={isAccepted}
                              aria-disabled={isBlocked ? 'true' : undefined}
                              onClick={() => handleAccept(op)}
                              data-testid={`ai-accept-${op.opId}`}
                            >
                              <Check size={12} aria-hidden="true" />
                              {t('ai.accept')}
                            </button>
                            <button
                              type="button"
                              className={`${styles.toolBtn} ${isRejected ? styles.toolBtnActive : ''}`}
                              aria-pressed={isRejected}
                              onClick={() => handleReject(op)}
                              data-testid={`ai-reject-${op.opId}`}
                            >
                              <X size={12} aria-hidden="true" />
                              {t('ai.reject')}
                            </button>
                            <button
                              type="button"
                              className={styles.toolBtn}
                              onClick={() => handleStartTweak(op)}
                              data-testid={`ai-tweak-${op.opId}`}
                            >
                              <Edit3 size={12} aria-hidden="true" />
                              {t('ai.tweak')}
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  <section
                    className={styles.aiPermissionsBox}
                    aria-label={t('save.permissionsTitle')}
                    data-testid="ai-recalculated-permissions"
                  >
                    <div className={styles.aiPermissionsTitle}>
                      <Shield size={13} aria-hidden="true" />
                      {t('save.permissionsTitle')}
                    </div>
                    {recalculatedPermissions.length === 0 ? (
                      <div className={styles.stepSublabel}>{t('save.permissionsNone')}</div>
                    ) : (
                      <div className={styles.chipBar}>
                        {recalculatedPermissions.map((cap) => (
                          <span key={cap} className={styles.metaBadge}>
                            {cap}
                          </span>
                        ))}
                      </div>
                    )}
                    <div className={styles.stepSublabel} style={{ marginTop: 6 }}>
                      {t('ai.draftOnlyHint')}
                    </div>
                  </section>
                </>
              )}
            </>
          )}
        </div>

        <div className={styles.drawerFooter}>
          <button type="button" className={styles.toolBtn} onClick={onClose}>
            {t('save.close')}
          </button>
          {activeProposal && (
            <button
              type="button"
              className={styles.primaryCta}
              disabled={
                submitting ||
                !hasAccepted ||
                unresolvedAcceptedBlock ||
                activeProposal.status === 'stale'
              }
              onClick={() =>
                onApproveAndApply({
                  proposalId: activeProposal.proposalId,
                  proposalDigest: approvalInvalidated
                    ? `${activeProposal.proposalDigest}:tweaked`
                    : activeProposal.proposalDigest,
                  acceptedOpIds: acceptedIds,
                  rejectedOpIds: rejectedIds,
                  tweaks,
                })
              }
              data-testid="ai-approve-apply-btn"
            >
              {t('ai.approveApply')}
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
