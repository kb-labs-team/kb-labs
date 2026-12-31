import React from 'react';
import { UIButton, UIDropdown, UIIcon, UITypographyText, usePluginI18n, useUITheme } from '@kb-labs/sdk/studio';
import type { BackendDescriptorDto, BackendVerifyDto } from '../hooks/useAgentHarness';
import styles from './OnboardingCard.module.css';

interface OnboardingCardProps {
  backend: BackendDescriptorDto;
  verifyState: BackendVerifyDto | null;
  isVerifying: boolean;
  settingsError: string | null;
  onVerify: () => void;
  onUseNative: () => void;
  onLater: () => void;
  onDismissPermanently: () => void;
}

/**
 * Quiet single-row local CLI harness onboarding bar (`S-475.1–3`, `S-475.9`).
 * Sits beneath the starter grid and never competes with the composer.
 */
export function OnboardingCard({
  backend,
  verifyState,
  isVerifying,
  settingsError,
  onVerify,
  onUseNative,
  onLater,
  onDismissPermanently,
}: OnboardingCardProps) {
  const { t } = usePluginI18n('@kb-labs/agents');
  const { token } = useUITheme();

  const needsLogin = verifyState?.backendId === backend.id && verifyState.status === 'needs_login';
  const failed = verifyState?.backendId === backend.id && (verifyState.status === 'error' || verifyState.status === 'unavailable');
  const expanded = needsLogin || failed || Boolean(settingsError);

  return (
    <section
      aria-label={t('onboarding.ariaLabel', { label: backend.label }, `${backend.label} detected`)}
      className={styles.bar}
    >
      <div className={styles.mainRow}>
        <div className={styles.lead}>
          <UIIcon name="ConsoleSqlOutlined" size="sm" color="secondary" className={styles.icon} />
          <div className={styles.copy}>
            <span className={styles.title} style={{ color: token.colorText }}>
              {t('onboarding.detectedTitle', { label: backend.label }, `${backend.label} detected`)}
            </span>
            <span className={styles.subtitle} style={{ color: token.colorTextSecondary }}>
              {t('onboarding.shortBody', undefined, 'Run via local CLI subscription')}
            </span>
          </div>
        </div>
        <div className={styles.actions}>
          <UIButton
            size="small"
            variant="default"
            loading={isVerifying}
            disabled={isVerifying}
            onClick={onVerify}
          >
            {needsLogin || failed
              ? t('onboarding.checkAgain', undefined, 'Check again')
              : t('onboarding.connectShort', undefined, 'Connect')}
          </UIButton>
          <UIDropdown
            trigger={['click']}
            placement="bottomRight"
            menu={{
              items: [
                {
                  key: 'native',
                  label: t('onboarding.useNative', undefined, 'Use Native (API)'),
                  onClick: onUseNative,
                },
                {
                  key: 'dismiss',
                  label: t('onboarding.dontAskAgain', undefined, "Don't ask again"),
                  onClick: onDismissPermanently,
                },
              ],
            }}
          >
            <UIButton
              size="small"
              variant="text"
              disabled={isVerifying}
              aria-label={t('onboarding.moreActions', undefined, 'More options')}
              icon={<UIIcon name="MoreOutlined" size="sm" />}
              style={{ color: token.colorTextTertiary }}
            />
          </UIDropdown>
          <UIButton
            size="small"
            variant="text"
            disabled={isVerifying}
            aria-label={t('onboarding.later', undefined, 'Later')}
            icon={<UIIcon name="CloseOutlined" size="xs" />}
            onClick={onLater}
            style={{ color: token.colorTextTertiary }}
          />
        </div>
      </div>

      {expanded && (
        <div className={styles.detailRow} style={{ borderTopColor: token.colorBorderSecondary }}>
          {needsLogin && (
            <>
              <UITypographyText type="secondary" className={styles.detailText}>
                {t('onboarding.needsLoginBody', { command: verifyState?.loginCommand ?? 'codex login' }, `Sign in with \`${verifyState?.loginCommand ?? 'codex login'}\` in your terminal, then check again.`)}
              </UITypographyText>
              {verifyState?.loginCommand && (
                <code className={styles.commandCode} style={{ background: token.colorFillSecondary, color: token.colorText }}>
                  {verifyState.loginCommand}
                </code>
              )}
            </>
          )}
          {!needsLogin && failed && (
            <UITypographyText type="secondary" className={styles.detailText}>
              {verifyState?.hint || verifyState?.message || t('onboarding.verifyFailed', undefined, 'Verification did not succeed. Retry or use Native (API).')}
            </UITypographyText>
          )}
          {settingsError && (
            <UITypographyText type="danger" role="alert" className={styles.detailText}>
              {settingsError === 'KB_CONFIG_CONFLICT'
                ? t('onboarding.conflictError', undefined, 'Settings changed elsewhere. Refresh and try again.')
                : t('onboarding.saveError', undefined, 'Could not save runner preference.')}
            </UITypographyText>
          )}
        </div>
      )}
    </section>
  );
}
