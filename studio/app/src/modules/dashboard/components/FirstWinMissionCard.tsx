import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useLocale } from '@kb-labs/studio-hooks';
import { UIButton, UICard, UIIcon, UITag } from '@kb-labs/studio-ui-kit';
import { useAuth } from '@/auth/auth-provider';
import { getStudioAccess } from '@/auth/studio-access';
import styles from './FirstWinMissionCard.module.css';

export const FIRST_WIN_DISMISSED_KEY = 'kb.studio.firstWinDismissed';

export type OnboardingPresetId =
  | 'custom-plugins'
  | 'ai-control-plane'
  | 'git-release'
  | 'team-gateway'
  | 'minimal';

export interface OnboardingMetadata {
  readonly schema: string;
  readonly preset: string;
  readonly title: string;
  readonly installedAt: string;
}

interface MissionStepConfig {
  readonly key: string;
  readonly to: string;
}

interface MissionDefinition {
  readonly key: OnboardingPresetId | 'default';
  readonly steps: readonly [MissionStepConfig, MissionStepConfig, MissionStepConfig];
  readonly promptKeys: readonly string[];
}

const MISSIONS: Record<OnboardingPresetId | 'default', MissionDefinition> = {
  'custom-plugins': {
    key: 'custom-plugins',
    steps: [
      { key: 'connectAgent', to: '/p/agent' },
      { key: 'browseMarketplace', to: '/marketplace' },
      { key: 'checkActivity', to: '/p/activity' },
    ],
    promptKeys: ['customPlugins1', 'customPlugins2'],
  },
  'ai-control-plane': {
    key: 'ai-control-plane',
    steps: [
      { key: 'openAgent', to: '/p/agent' },
      { key: 'reviewPlatform', to: '/admin/platform/apps' },
      { key: 'checkActivity', to: '/p/activity' },
    ],
    promptKeys: ['aiControlPlane1', 'aiControlPlane2'],
  },
  'git-release': {
    key: 'git-release',
    steps: [
      { key: 'checkApps', to: '/marketplace' },
      { key: 'openAgent', to: '/p/agent' },
      { key: 'checkActivity', to: '/p/activity' },
    ],
    promptKeys: ['gitRelease1', 'gitRelease2'],
  },
  'team-gateway': {
    key: 'team-gateway',
    steps: [
      { key: 'reviewPlatform', to: '/admin/platform/apps' },
      { key: 'connectAgent', to: '/p/agent' },
      { key: 'checkActivity', to: '/p/activity' },
    ],
    promptKeys: ['teamGateway1', 'teamGateway2'],
  },
  minimal: {
    key: 'minimal',
    steps: [
      { key: 'browseMarketplace', to: '/marketplace' },
      { key: 'reviewPlatform', to: '/admin/platform/apps' },
      { key: 'checkActivity', to: '/p/activity' },
    ],
    promptKeys: ['minimal1', 'minimal2'],
  },
  default: {
    key: 'default',
    steps: [
      { key: 'openAgent', to: '/p/agent' },
      { key: 'browseMarketplace', to: '/marketplace' },
      { key: 'reviewPlatform', to: '/admin/platform/apps' },
    ],
    promptKeys: ['default1', 'default2'],
  },
};

const PRESET_IDS = new Set<string>([
  'custom-plugins',
  'ai-control-plane',
  'git-release',
  'team-gateway',
  'minimal',
]);

function stepIcon(stepKey: string, stepHref: string): string {
  if (stepKey === 'connectAgent' || stepKey === 'openAgent' || stepHref === '/p/agent') {
    return 'bot';
  }
  if (stepKey === 'browseMarketplace' || stepKey === 'checkApps' || stepHref === '/marketplace') {
    return 'store';
  }
  if (stepKey === 'checkActivity' || stepHref === '/p/activity') {
    return 'activity';
  }
  if (stepKey === 'reviewPlatform' || stepHref === '/admin/platform/apps') {
    return 'settings-2';
  }
  return 'layout';
}

function resolveMission(preset: string | undefined): MissionDefinition {
  if (preset && PRESET_IDS.has(preset)) {
    return MISSIONS[preset as OnboardingPresetId];
  }
  return MISSIONS.default;
}

function readDismissed(): boolean {
  try {
    const value = window.localStorage.getItem(FIRST_WIN_DISMISSED_KEY);
    return value === '1' || value === 'true';
  } catch {
    return false;
  }
}

function writeDismissed(dismissed: boolean): void {
  try {
    if (dismissed) {
      window.localStorage.setItem(FIRST_WIN_DISMISSED_KEY, '1');
    } else {
      window.localStorage.removeItem(FIRST_WIN_DISMISSED_KEY);
    }
  } catch {
    // Ignore storage errors (private browsing or restricted environments).
  }
}

function parseOnboardingResponse(payload: unknown): OnboardingMetadata | null {
  if (typeof payload !== 'object' || payload === null) {
    return null;
  }
  const envelope = payload as { ok?: unknown; data?: unknown };
  const candidate = envelope.ok === true ? envelope.data : null;
  if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) {
    return null;
  }
  const rec = candidate as Record<string, unknown>;
  if (
    typeof rec.schema !== 'string' ||
    typeof rec.preset !== 'string' ||
    typeof rec.title !== 'string' ||
    typeof rec.installedAt !== 'string'
  ) {
    return null;
  }
  return {
    schema: rec.schema,
    preset: rec.preset,
    title: rec.title,
    installedAt: rec.installedAt,
  };
}

export function FirstWinMissionCard() {
  const { t } = useLocale();
  const auth = useAuth();
  const access = getStudioAccess(auth);
  const canOpenPlatformApps = access.canViewPlatform && !access.isMachine;
  const canViewMarketplace = access.canViewMarketplace;
  const [onboarding, setOnboarding] = useState<OnboardingMetadata | null>(null);
  const [dismissed, setDismissed] = useState<boolean>(() => readDismissed());
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [copyFailed, setCopyFailed] = useState(false);
  const resetTimerRef = useRef<number | null>(null);

  useEffect(() => {
    let active = true;
    void fetch('/api/v1/onboarding', { credentials: 'same-origin' })
      .then((res) => (res.ok ? res.json() : null))
      .then((payload: unknown) => {
        if (!active) { return; }
        setOnboarding(parseOnboardingResponse(payload));
      })
      .catch(() => {
        if (active) {
          setOnboarding(null);
        }
      });
    return () => {
      active = false;
      if (resetTimerRef.current !== null) {
        window.clearTimeout(resetTimerRef.current);
      }
    };
  }, []);

  const mission = resolveMission(onboarding?.preset);
  const presetLabel = onboarding && PRESET_IDS.has(onboarding.preset)
    ? t(`dashboard.firstWin.presets.${onboarding.preset}.label`, undefined, onboarding.title || onboarding.preset)
    : t('dashboard.firstWin.presets.default.label', undefined, 'Workspace');

  const handleDismiss = () => {
    writeDismissed(true);
    setDismissed(true);
  };

  const handleRestore = () => {
    writeDismissed(false);
    setDismissed(false);
  };

  const handleCopyPrompt = async (promptKey: string, text: string) => {
    if (resetTimerRef.current !== null) {
      window.clearTimeout(resetTimerRef.current);
      resetTimerRef.current = null;
    }
    try {
      if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
        throw new Error('clipboard-unavailable');
      }
      await navigator.clipboard.writeText(text);
      setCopyFailed(false);
      setCopiedKey(promptKey);
      resetTimerRef.current = window.setTimeout(() => {
        setCopiedKey(null);
      }, 2500);
    } catch {
      setCopiedKey(null);
      setCopyFailed(true);
    }
  };

  if (dismissed) {
    return (
      <div className={styles.restoreBar} data-testid="first-win-restore-bar">
        <div className={styles.restoreMeta}>
          <UITag variant="default">{presetLabel}</UITag>
          <span className={styles.restoreLabel}>
            {t('dashboard.firstWin.dismissedLabel', undefined, 'Getting started checklist is hidden.')}
          </span>
        </div>
        <UIButton
          size="small"
          variant="text"
          icon={<UIIcon name="rotate-ccw" size="sm" />}
          onClick={handleRestore}
        >
          {t('dashboard.firstWin.restore', undefined, 'Restore')}
        </UIButton>
      </div>
    );
  }

  const cardTitle = (
    <div className={styles.header}>
      <div className={styles.titleGroup}>
        <span className={styles.title}>
          {t('dashboard.firstWin.title', undefined, 'First steps')}
        </span>
        <UITag variant="info">{presetLabel}</UITag>
      </div>
      <UIButton
        size="small"
        variant="text"
        icon={<UIIcon name="close" size="sm" />}
        onClick={handleDismiss}
        aria-label={t('dashboard.firstWin.dismiss', undefined, 'Dismiss')}
      >
        {t('dashboard.firstWin.dismiss', undefined, 'Dismiss')}
      </UIButton>
    </div>
  );

  return (
    <UICard
      title={cardTitle}
      className={styles.card}
      data-testid="first-win-mission-card"
      data-preset={mission.key}
    >
      <p className={styles.subtitle}>
        {t(
          `dashboard.firstWin.presets.${mission.key}.summary`,
          undefined,
          'Three short steps to verify this workspace and run your first task.',
        )}
      </p>

      <div className={styles.steps}>
        {mission.steps
          .map((step) => {
            const fallbackStep = mission.key === 'minimal'
              ? { key: 'openAgent', to: '/p/agent' }
              : mission.key === 'default'
                ? { key: 'checkActivity', to: '/p/activity' }
                : canViewMarketplace
                  ? { key: 'browseMarketplace', to: '/marketplace' }
                  : { key: 'checkActivity', to: '/p/activity' };
            const stepHref = step.to === '/admin/platform/apps' && !canOpenPlatformApps
              ? fallbackStep.to
              : step.to;
            const stepKey = step.to === '/admin/platform/apps' && !canOpenPlatformApps
              ? fallbackStep.key
              : step.key;
            return { key: step.key, stepHref, stepKey };
          })
          .filter((item) => canViewMarketplace || item.stepHref !== '/marketplace')
          .map(({ key, stepHref, stepKey }, index) => (
            <div key={key} className={styles.step}>
              <div className={styles.stepBody}>
                <div className={styles.stepHeader}>
                  <span className={styles.stepIndex} aria-hidden="true">{index + 1}</span>
                  <span className={styles.stepTitle}>
                    {t(`dashboard.firstWin.steps.${stepKey}.title`, undefined, stepKey)}
                  </span>
                </div>
                <span className={styles.stepDescription}>
                  {t(`dashboard.firstWin.steps.${stepKey}.description`, undefined, '')}
                </span>
              </div>
              <Link to={stepHref} className={styles.stepLink}>
                <UIIcon name={stepIcon(stepKey, stepHref)} size="xs" />
                <span>{t(`dashboard.firstWin.steps.${stepKey}.cta`, undefined, 'Open')}</span>
              </Link>
            </div>
          ))}
      </div>

      <div className={styles.promptsSection}>
        <div className={styles.promptsHeader}>
          <span className={styles.promptsLabel}>
            {t('dashboard.firstWin.promptsLabel', undefined, 'Starter prompts')}
          </span>
          {copiedKey && (
            <span className={styles.copiedStatus} role="status">
              {t('dashboard.firstWin.promptCopied', undefined, 'Prompt copied')}
            </span>
          )}
          {copyFailed && (
            <span className={styles.copiedStatus} role="status">
              {t('dashboard.firstWin.clipboardUnavailable', undefined, 'Clipboard unavailable')}
            </span>
          )}
        </div>
        <div className={styles.chips}>
          {mission.promptKeys.map((promptKey) => {
            const promptText = t(`dashboard.firstWin.prompts.${promptKey}`, undefined, promptKey);
            const isCopied = copiedKey === promptKey;
            return (
              <button
                key={promptKey}
                type="button"
                className={styles.chip}
                onClick={() => void handleCopyPrompt(promptKey, promptText)}
                title={promptText}
              >
                {isCopied ? <UIIcon name="check" size="sm" /> : <UIIcon name="copy" size="sm" />}
                <span className={styles.chipText}>{promptText}</span>
              </button>
            );
          })}
        </div>
      </div>
    </UICard>
  );
}
