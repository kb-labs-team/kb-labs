import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type {
  AiGraphPatchOp,
  AiProposalWire,
  DerivedPermissionsSummary,
} from '@kb-labs/workflow-contracts/authoring';
import {
  AlertTriangle,
  Check,
  Edit3,
  Shield,
  Sparkles,
  X,
} from 'lucide-react';
import { useDialogFocus } from '../hooks/use-dialog-focus';
import type { TranslateFn } from '../i18n/messages';
import styles from '../styles/studio.module.css';

export type AiDiffBadgeKind = 'added' | 'modified' | 'removed';

export interface AiProposalDrawerProps {
  open: boolean;
  proposals: readonly AiProposalWire[];
  activeProposalId: string | null;
  basePermissions: DerivedPermissionsSummary;
  submitting?: boolean;
  error?: string | null;
  t: TranslateFn;
  onSelectProposal: (proposalId: string) => void;
  onClose: () => void;
  onReviewChange?: (payload: {
    proposalId: string;
    expectedRevision: number;
    expectedDigest: string;
    acceptNodeIds: string[];
    rejectNodeIds: string[];
    tweaks: Record<string, Record<string, unknown>>;
  }) => void;
  onApproveAndApply: (payload: {
    proposalId: string;
    expectedDigest: string;
    expectedRevision: number;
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

function collectCapabilitiesFromOp(
  op: AiGraphPatchOp,
  tweaks: Record<string, Record<string, unknown>>,
): string[] {
  const caps: string[] = [];
  const candidate = tweaks[op.targetNodeId] ?? tweaks[op.opId] ?? op.after;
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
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
  const dialogRef = useRef<HTMLDivElement>(null);
  useDialogFocus(open, dialogRef, onClose);

  const activeProposal = useMemo(
    () =>
      proposals.find((p) => p.proposalId === activeProposalId) ??
      proposals.find((p) => p.status === 'pending') ??
      proposals[0] ??
      null,
    [proposals, activeProposalId],
  );

  const [acceptedNodeIds, setAcceptedNodeIds] = useState<string[]>([]);
  const [rejectedNodeIds, setRejectedNodeIds] = useState<string[]>([]);
  const [tweaks, setTweaks] = useState<Record<string, Record<string, unknown>>>({});
  const [tweakingOpId, setTweakingOpId] = useState<string | null>(null);
  const [tweakText, setTweakText] = useState('');
  const [tweakError, setTweakError] = useState<string | null>(null);
  const [approvalInvalidated, setApprovalInvalidated] = useState(false);
  const [depBlockMessage, setDepBlockMessage] = useState<string | null>(null);

  useEffect(() => {
    if (!activeProposal) {
      return;
    }
    setAcceptedNodeIds([...activeProposal.acceptedNodeIds]);
    setRejectedNodeIds([...activeProposal.rejectedNodeIds]);
    setTweaks({ ...activeProposal.tweaks });
    setTweakingOpId(null);
    setTweakError(null);
    setApprovalInvalidated(Boolean(activeProposal.approvalInvalidated));
    setDepBlockMessage(null);
  }, [activeProposal?.proposalId, activeProposal?.revision, activeProposal?.proposalDigest]); // eslint-disable-line react-hooks/exhaustive-deps

  const opById = useMemo(() => {
    const map = new Map<string, AiGraphPatchOp>();
    for (const op of activeProposal?.ops ?? []) {
      map.set(op.opId, op);
    }
    return map;
  }, [activeProposal]);

  const counts = useMemo(() => {
    const out = { added: 0, modified: 0, removed: 0 };
    for (const op of activeProposal?.ops ?? []) {
      const kind = classifyOpDiffKind(op);
      out[kind] += 1;
    }
    return out;
  }, [activeProposal]);

  const recalculatedPermissions = useMemo(() => {
    const set = new Set<string>();
    const perms = activeProposal?.derivedPermissions ?? basePermissions;
    for (const s of perms.secrets) set.add(`secret:${s}`);
    if (perms.usesShell) set.add('shell');
    if (perms.usesWorkspacePatch) set.add('workspace-patch');
    if (perms.usesApproval) set.add('approval');
    if (perms.usesWaitEvent) set.add('wait-event');
    for (const p of perms.plugins) set.add(`plugin:${p}`);

    if (activeProposal) {
      for (const op of activeProposal.ops) {
        if (!acceptedNodeIds.includes(op.targetNodeId)) {
          continue;
        }
        for (const cap of collectCapabilitiesFromOp(op, tweaks)) {
          set.add(cap);
        }
      }
      if (acceptedNodeIds.length > 0) {
        for (const s of activeProposal.permissionDiff.addedSecrets) {
          set.add(`secret:${s}`);
        }
        for (const c of activeProposal.permissionDiff.addedCapabilities) {
          set.add(c);
        }
      }
    }
    return [...set].sort();
  }, [basePermissions, activeProposal, acceptedNodeIds, tweaks]);

  if (!open) {
    return null;
  }

  const getRejectedDepIds = (op: AiGraphPatchOp): string[] =>
    op.dependsOnOpIds.filter((depId) => {
      const depOp = opById.get(depId);
      return depOp ? rejectedNodeIds.includes(depOp.targetNodeId) : rejectedNodeIds.includes(depId);
    });

  const handleAccept = (op: AiGraphPatchOp) => {
    if (!activeProposal) {
      return;
    }
    const rejectedDeps = getRejectedDepIds(op);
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
    const nextAccepted = acceptedNodeIds.includes(op.targetNodeId)
      ? acceptedNodeIds
      : [...acceptedNodeIds, op.targetNodeId];
    const nextRejected = rejectedNodeIds.filter((id) => id !== op.targetNodeId);
    setAcceptedNodeIds(nextAccepted);
    setRejectedNodeIds(nextRejected);
    onReviewChange?.({
      proposalId: activeProposal.proposalId,
      expectedRevision: activeProposal.revision,
      expectedDigest: activeProposal.proposalDigest,
      acceptNodeIds: nextAccepted,
      rejectNodeIds: nextRejected,
      tweaks,
    });
  };

  const handleReject = (op: AiGraphPatchOp) => {
    if (!activeProposal) {
      return;
    }
    setDepBlockMessage(null);
    const nextRejected = rejectedNodeIds.includes(op.targetNodeId)
      ? rejectedNodeIds
      : [...rejectedNodeIds, op.targetNodeId];
    const nextAccepted = acceptedNodeIds.filter((id) => id !== op.targetNodeId);
    setAcceptedNodeIds(nextAccepted);
    setRejectedNodeIds(nextRejected);
    onReviewChange?.({
      proposalId: activeProposal.proposalId,
      expectedRevision: activeProposal.revision,
      expectedDigest: activeProposal.proposalDigest,
      acceptNodeIds: nextAccepted,
      rejectNodeIds: nextRejected,
      tweaks,
    });
  };

  const handleStartTweak = (op: AiGraphPatchOp) => {
    setTweakingOpId(op.opId);
    setTweakError(null);
    const initial = tweaks[op.targetNodeId] ?? op.after ?? {};
    setTweakText(typeof initial === 'string' ? initial : JSON.stringify(initial, null, 2));
  };

  const handleSaveTweak = (op: AiGraphPatchOp) => {
    if (!activeProposal) {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(tweakText);
    } catch {
      setTweakError(t('pin.errorJson'));
      return;
    }
    if (!isRecord(parsed)) {
      setTweakError(t('pin.errorObject'));
      return;
    }
    setTweakError(null);
    const nextTweaks = { ...tweaks, [op.targetNodeId]: parsed };
    const nextAccepted = acceptedNodeIds.includes(op.targetNodeId)
      ? acceptedNodeIds
      : [...acceptedNodeIds, op.targetNodeId];
    const nextRejected = rejectedNodeIds.filter((id) => id !== op.targetNodeId);
    setTweaks(nextTweaks);
    setAcceptedNodeIds(nextAccepted);
    setRejectedNodeIds(nextRejected);
    setTweakingOpId(null);
    setApprovalInvalidated(true);
    onReviewChange?.({
      proposalId: activeProposal.proposalId,
      expectedRevision: activeProposal.revision,
      expectedDigest: activeProposal.proposalDigest,
      acceptNodeIds: nextAccepted,
      rejectNodeIds: nextRejected,
      tweaks: nextTweaks,
    });
  };

  const hasAccepted = acceptedNodeIds.length > 0;
  const unresolvedAcceptedBlock = Boolean(
    activeProposal?.ops.some(
      (op) =>
        acceptedNodeIds.includes(op.targetNodeId) && getRejectedDepIds(op).length > 0,
    ),
  );

  const content = (
    <div
      ref={dialogRef}
      tabIndex={-1}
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
          {error && (
            <div className={styles.errorBox} role="alert" data-testid="ai-proposal-error">
              {error}
            </div>
          )}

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
                        {p.proposalId} · {p.status} · r{p.revision}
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

                  <div className={styles.aiOpList}>
                    {activeProposal.ops.map((op) => {
                      const diffKind = classifyOpDiffKind(op);
                      const isAccepted = acceptedNodeIds.includes(op.targetNodeId);
                      const isRejected = rejectedNodeIds.includes(op.targetNodeId);
                      const rejectedDeps = getRejectedDepIds(op);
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
                              {tweakError && (
                                <div className={styles.errorBox} role="alert">
                                  {tweakError}
                                </div>
                              )}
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
                                  onClick={() => {
                                    setTweakingOpId(null);
                                    setTweakError(null);
                                  }}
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
                activeProposal.status === 'stale' ||
                activeProposal.status === 'conflict'
              }
              onClick={() =>
                onApproveAndApply({
                  proposalId: activeProposal.proposalId,
                  expectedDigest: activeProposal.proposalDigest,
                  expectedRevision: activeProposal.revision,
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

  return typeof document !== 'undefined' ? createPortal(content, document.body) : content;
};
