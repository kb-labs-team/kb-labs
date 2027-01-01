import React, { useEffect, useState } from 'react';
import { UIButton, UIIcon, UITag, UITypographyText, usePluginI18n, useUITheme } from '@kb-labs/sdk/studio';
import styles from './AgentGateCard.module.css';

interface AgentGateCardProps {
  title: React.ReactNode;
  risk?: string;
  statusLabel?: string;
  expiresAt?: string;
  children?: React.ReactNode;
  footerLeft?: React.ReactNode;
  secondaryActions?: React.ReactNode;
  declineLabel?: string;
  approveLabel?: string;
  busy?: boolean;
  error?: string;
  onDecline: () => void;
  onApproveOnce: () => void;
  onApprovePrimary?: () => void;
}

/**
 * Unified confirmation card grammar (`S-365.9`) shared by ToolApprovals,
 * MCP proposals, trigger proposals, and plugin activation.
 * - Pressing `Y` while focused inside the card triggers one-shot approval ONLY.
 * - Pressing `Escape` never declines or cancels a proposal.
 */
export function AgentGateCard({
  title,
  risk,
  statusLabel,
  expiresAt,
  children,
  footerLeft,
  secondaryActions,
  declineLabel,
  approveLabel,
  busy = false,
  error,
  onDecline,
  onApproveOnce,
  onApprovePrimary,
}: AgentGateCardProps) {
  const { t } = usePluginI18n('@kb-labs/agents');
  const { token } = useUITheme();
  const deadline = expiresAt ? Date.parse(expiresAt) : Infinity;
  const [remainingSeconds, setRemainingSeconds] = useState<number | null>(() =>
    Number.isFinite(deadline) ? Math.max(0, Math.ceil((deadline - Date.now()) / 1000)) : null);

  useEffect(() => {
    if (!Number.isFinite(deadline)) { setRemainingSeconds(null); return; }
    const update = () => setRemainingSeconds(Math.max(0, Math.ceil((deadline - Date.now()) / 1000)));
    update();
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, [deadline]);

  const expired = remainingSeconds !== null && remainingSeconds <= 0;

  return (
    <div
      tabIndex={-1}
      onKeyDown={(event) => {
        // `Y` strictly approves one-shot only when focused inside this card; `Escape` never rejects.
        if (event.key.toLowerCase() === 'y' && !event.metaKey && !event.ctrlKey && !event.altKey && !expired && !busy) {
          event.preventDefault();
          onApproveOnce();
        }
      }}
      className={styles.card}
      style={{
        background: token.colorBgElevated,
        borderColor: token.colorBorderSecondary,
        color: token.colorText,
      }}
    >
      <div className={styles.header}>
        <div className={styles.titleRow}>
          <UIIcon name="SafetyCertificateOutlined" size="sm" style={{ color: token.colorWarning }} />
          <span className={styles.title}>{title}</span>
        </div>
        <div className={styles.metaRow} role="status">
          {!expired && statusLabel && (
            <span className={styles.countdown} style={{ color: token.colorTextSecondary }}>
              {statusLabel}
            </span>
          )}
          {risk && (
            <UITag>{t('gate.riskLabel', { risk }, `${risk} risk`)}</UITag>
          )}
          {remainingSeconds !== null && (
            <span className={styles.countdown} style={{ color: expired ? token.colorError : token.colorTextTertiary }}>
              {expired
                ? t('gate.expired', undefined, 'Request expired')
                : t('gate.expiresIn', { seconds: remainingSeconds }, `Expires in ${remainingSeconds}s`)}
            </span>
          )}
        </div>
      </div>
      {children && <div className={styles.body}>{children}</div>}
      {error && (
        <UITypographyText type="danger" role="alert" className={styles.errorText}>
          {error}
        </UITypographyText>
      )}
      {!expired && (
        <div className={styles.footer}>
          <div>{footerLeft}</div>
          <div className={styles.buttons}>
            <UIButton size="small" disabled={busy} onClick={onDecline}>
              {declineLabel ?? t('gate.decline', undefined, 'Decline')}
            </UIButton>
            {secondaryActions}
            <UIButton
              size="small"
              variant="primary"
              disabled={busy}
              onClick={onApprovePrimary ?? onApproveOnce}
              style={{ background: token.colorText, color: token.colorBgContainer, borderColor: token.colorText }}
            >
              {approveLabel ?? t('gate.approveOnce', undefined, 'Allow once')}
            </UIButton>
          </div>
        </div>
      )}
    </div>
  );
}
