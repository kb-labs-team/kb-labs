import * as React from 'react';
import {
  UIButton,
  UICodeBlock,
  UICopyButton,
  UIDrawer,
  UIIcon,
  UIInput,
  UITag,
  formatNumber,
  usePluginI18n,
} from '@kb-labs/sdk/studio';
import type {
  AuditDetectorId,
  AuditFinding,
  AuditSeverity,
} from '../../contracts/index.js';
import type { TranslateFn } from './quality-helpers';
import styles from './QualityStudio.module.css';

export interface AuditRuleGroup {
  key: string;
  id: string;
  detector: AuditDetectorId;
  severity: AuditSeverity;
  findings: AuditFinding[];
  activeCount: number;
  baselinedCount: number;
}

const RULE_I18N_MAP: Record<string, string> = {
  AUDIT_PHANTOM_YAML_KEY: 'phantomYamlKey',
  AUDIT_ZERO_MATCH_TASK_VARIANT: 'zeroMatchTaskVariant',
  AUDIT_ZERO_MATCH_CUSTOM_CHECK: 'zeroMatchCustomCheck',
  AUDIT_MISSING_SCRIPT_TARGET: 'missingScriptTarget',
  AUDIT_UNANCHORED_EXTERNAL_CHECK: 'unanchoredExternalCheck',
  AUDIT_UNCOVERED_PACKAGE_DIR: 'uncoveredPackageDir',
  AUDIT_E2E_MISSING_ZONE_FILE: 'e2eMissingZoneFile',
  AUDIT_SLEEPING_TEST_SUITE: 'sleepingTestSuite',
  AUDIT_SLEEPING_LINT_SCRIPT: 'sleepingLintScript',
  AUDIT_SLEEPING_TYPECHECK_SCRIPT: 'sleepingTypecheckScript',
  AUDIT_STALE_CI_ZONE_PATH: 'staleCiZonePath',
  AUDIT_INVALID_E2E_ZONE_FILE: 'invalidE2eZoneFile',
  AUDIT_STALE_E2E_ZONE_PATH: 'staleE2eZonePath',
  AUDIT_STUB_ONLY_DIR: 'stubOnlyDir',
  AUDIT_E2E_ZONE_DRIFT: 'e2eZoneDrift',
  AUDIT_MANUAL_ONLY_TASK_VARIANT: 'manualOnlyTaskVariant',
  AUDIT_BROKEN_WORKFLOW_REF: 'brokenWorkflowRef',
  AUDIT_STALE_AFFECTED_FIELD: 'staleAffectedField',
  AUDIT_DUPLICATE_SETUP_GO: 'duplicateSetupGo',
  AUDIT_SETUP_GO_DEFAULT_CACHE: 'setupGoDefaultCache',
};

function humanizeRuleCode(ruleId: string): string {
  const cleaned = ruleId.replace(/^AUDIT_/, '').toLowerCase().replace(/_/g, ' ');
  return cleaned ? cleaned.charAt(0).toUpperCase() + cleaned.slice(1) : ruleId;
}

export function getAuditRuleTitle(ruleId: string, t: TranslateFn): string {
  const suffix = RULE_I18N_MAP[ruleId];
  if (suffix) {
    return t(`audit.rules.${suffix}.title`, undefined, humanizeRuleCode(ruleId));
  }
  return humanizeRuleCode(ruleId);
}

export function getAuditRuleGuidance(ruleId: string, t: TranslateFn): string {
  const suffix = RULE_I18N_MAP[ruleId];
  if (suffix) {
    return t(
      `audit.rules.${suffix}.guidance`,
      undefined,
      'Inspect the affected files below and align repository configuration with active checks.',
    );
  }
  return t(
    'audit.rules.generic.guidance',
    undefined,
    'Inspect the affected files below and align repository configuration with active checks.',
  );
}

export function getAuditDetectorTitle(id: AuditDetectorId, t: TranslateFn): string {
  switch (id) {
    case 'dead-checks':
      return t('audit.detector.deadChecks.title', undefined, 'Unused checks');
    case 'uncovered-surface':
      return t('audit.detector.uncoveredSurface.title', undefined, 'Repository coverage');
    case 'zone-drift':
      return t('audit.detector.zoneDrift.title', undefined, 'Zone alignment');
    case 'ci-semantics':
      return t('audit.detector.ciSemantics.title', undefined, 'CI consistency');
  }
}

export function getAuditSeverityLabel(severity: AuditSeverity, t: TranslateFn): string {
  switch (severity) {
    case 'error':
      return t('audit.severity.error', undefined, 'Error');
    case 'warning':
      return t('audit.severity.warning', undefined, 'Warning');
    case 'info':
      return t('audit.severity.info', undefined, 'Info');
  }
}

export function getAuditSeverityVariant(severity: AuditSeverity): 'error' | 'warning' | 'info' {
  if (severity === 'error') {
    return 'error';
  }
  if (severity === 'warning') {
    return 'warning';
  }
  return 'info';
}

export function formatAuditTarget(finding: AuditFinding): string {
  const base = finding.file || finding.target;
  if (finding.line !== undefined && finding.line > 0) {
    return `${base}:${finding.line}`;
  }
  return base;
}

export function buildAuditAgentBrief(
  group: AuditRuleGroup,
  title: string,
  guidance: string,
): string {
  const lines = [
    `## Fix ${title} (\`${group.id}\`)`,
    '',
    `- **Category:** \`${group.detector}\``,
    `- **Severity:** \`${group.severity}\``,
    `- **Affected items:** ${group.findings.length} (${group.activeCount} active, ${group.baselinedCount} baselined)`,
    '',
    guidance,
    '',
    '### Affected targets',
    '',
  ];
  for (const finding of group.findings.slice(0, 50)) {
    const loc = formatAuditTarget(finding);
    const badge = finding.baselined ? ' [baselined]' : '';
    lines.push(`- \`${loc}\`${badge}: ${finding.message}`);
    if (finding.fix) {
      lines.push(`  - Fix: ${finding.fix}`);
    }
  }
  if (group.findings.length > 50) {
    lines.push(`- …and ${group.findings.length - 50} more item(s).`);
  }
  return lines.join('\n');
}

const MAX_DRAWER_ITEMS = 100;

export interface AuditRuleDrawerProps {
  group: AuditRuleGroup | null;
  onClose: () => void;
}

export function AuditRuleDrawer({ group, onClose }: AuditRuleDrawerProps) {
  const { t, locale } = usePluginI18n('@kb-labs/quality');
  const [query, setQuery] = React.useState('');

  React.useEffect(() => {
    setQuery('');
  }, [group?.key]);

  if (!group) {
    return (
      <UIDrawer
        open={false}
        width={520}
        mobileBottomSheet
        onClose={onClose}
        title={t('tabs.audit', undefined, 'Audit')}
      >
        {null}
      </UIDrawer>
    );
  }

  const title = getAuditRuleTitle(group.id, t);
  const guidance = getAuditRuleGuidance(group.id, t);
  const brief = buildAuditAgentBrief(group, title, guidance);
  const trimmed = query.trim().toLowerCase();
  const filteredFindings = trimmed
    ? group.findings.filter((f) =>
        `${f.file ?? ''} ${f.target} ${f.message} ${f.fix ?? ''}`
          .toLowerCase()
          .includes(trimmed),
      )
    : group.findings;
  const visibleItems = filteredFindings.slice(0, MAX_DRAWER_ITEMS);

  return (
    <UIDrawer
      open
      width={520}
      mobileBottomSheet
      onClose={onClose}
      title={title}
      footer={
        <div className={styles.drawerFooterBar}>
          <UIButton variant="default" onClick={onClose}>
            {t('common.close', undefined, 'Close')}
          </UIButton>
          <UICopyButton
            variant="primary"
            size="middle"
            value={brief}
            label={t('common.copyAgentBrief', undefined, 'Copy agent brief')}
          />
        </div>
      }
    >
      <div className={styles.drawerStack}>
        <div className={styles.drawerPathHeader}>
          <p className={styles.standardRationale}>{guidance}</p>
          <div className={styles.drawerTagsRow}>
            <UITag variant={getAuditSeverityVariant(group.severity)}>
              {getAuditSeverityLabel(group.severity, t)}
            </UITag>
            <UITag variant="neutral">{getAuditDetectorTitle(group.detector, t)}</UITag>
            <UITag variant="neutral">{group.id}</UITag>
            <UITag variant="neutral">
              {t('audit.itemsCount', { count: group.findings.length })}
            </UITag>
          </div>
        </div>

        <section className={styles.drawerSection}>
          <div className={styles.auditDrawerHead}>
            <h3 className={styles.drawerSectionTitle}>
              {t('audit.drawer.targetsTitle', { count: filteredFindings.length })}
            </h3>
            <UIInput
              value={query}
              onChange={(val) => setQuery(val)}
              allowClear
              spellCheck={false}
              prefix={<UIIcon name="search" />}
              placeholder={t(
                'audit.drawer.searchPlaceholder',
                undefined,
                'Filter targets or messages…',
              )}
            />
          </div>

          {visibleItems.length === 0 ? (
            <span className={styles.cellSecondary}>
              {t(
                'audit.drawer.noMatches',
                undefined,
                'No targets match the search query.',
              )}
            </span>
          ) : (
            <div className={styles.violationList}>
              {visibleItems.map((finding, idx) => (
                <div
                  key={`${finding.fingerprint || finding.id}-${idx}`}
                  className={styles.violationItem}
                >
                  <div className={styles.violationTopRow}>
                    <span className={styles.violationPath}>
                      {formatAuditTarget(finding)}
                    </span>
                    <span className={styles.violationTagWrap}>
                      {finding.baselined ? (
                        <UITag variant="neutral">
                          {t('audit.finding.baselined', undefined, 'Baselined')}
                        </UITag>
                      ) : (
                        <UITag variant={getAuditSeverityVariant(finding.severity)}>
                          {getAuditSeverityLabel(finding.severity, t)}
                        </UITag>
                      )}
                    </span>
                  </div>
                  <p className={styles.violationMessage}>{finding.message}</p>
                  {finding.fix && (
                    <p className={styles.violationHint}>
                      {t('audit.finding.fixPrefix', { fix: finding.fix })}
                    </p>
                  )}
                </div>
              ))}
              {filteredFindings.length > MAX_DRAWER_ITEMS && (
                <div className={styles.violationListFooter}>
                  {t('overview.preview.showingCount', {
                    shown: formatNumber(MAX_DRAWER_ITEMS, undefined, locale),
                    total: formatNumber(filteredFindings.length, undefined, locale),
                  })}
                </div>
              )}
            </div>
          )}
        </section>

        <section className={styles.drawerSection}>
          <h3 className={styles.drawerSectionTitle}>
            {t('drawer.agentBriefTitle', undefined, 'Agent refactoring brief')}
          </h3>
          <UICodeBlock
            code={brief}
            title={group.id}
            language="markdown"
            copyable
            wrappable
            defaultWrap
            maxHeight={240}
          />
        </section>
      </div>
    </UIDrawer>
  );
}
