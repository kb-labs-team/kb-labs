/**
 * Drawer showing per-package issues from the latest check snapshot.
 * Opens from the overview tab or can be used standalone.
 */

import * as React from 'react';
import {
  UIDrawer,
  UITable,
  UITag,
  type UITagVariant,
  UIInput,
  UISpace,
  UITypographyText,
  UIAlert,
  UIEmptyState,
  UISkeletonDetail,
  UIIcon,
  UIAccordion,
  useData,
  useTheme,
  usePluginI18n,
} from '@kb-labs/sdk/studio';
import type { CheckSnapshot, DevkitCheckIssue } from '../../contracts/index.js';
import { QA_BASE_PATH, QA_ROUTES } from '../../contracts/index.js';

interface CheckDetailDrawerProps {
  open: boolean;
  onClose: () => void;
}

const SEVERITY_CONFIG: Record<string, { variant: UITagVariant; iconName: string }> = {
  error:   { variant: 'error',   iconName: 'CloseCircleOutlined' },
  warning: { variant: 'warning', iconName: 'WarningOutlined' },
  info:    { variant: 'neutral', iconName: 'InfoCircleOutlined' },
};

interface FlatIssue extends DevkitCheckIssue {
  pkg: string;
}

/** Summary endpoint shape as documented in the REST API contract. */
interface SummaryResponse {
  latestRun: unknown;
  latestCheck: CheckSnapshot | null;
  latestStats: unknown;
  baseline: unknown;
}

export function CheckDetailDrawer({ open, onClose }: CheckDetailDrawerProps) {
  const { antdToken: token } = useTheme();
  const { t } = usePluginI18n('@kb-labs/qa');
  const [search, setSearch] = React.useState('');

  const { data: summaryData, isLoading } = useData<SummaryResponse>(
    `${QA_BASE_PATH}${QA_ROUTES.SUMMARY}`,
  );

  const latestCheck = summaryData?.latestCheck ?? null;

  // Flatten all issues from all packages
  const allIssues: FlatIssue[] = React.useMemo(() => {
    if (!latestCheck) { return []; }
    const issues: FlatIssue[] = [];
    for (const [pkg, pkgData] of Object.entries(latestCheck.raw.packages)) {
      for (const issue of pkgData.issues ?? []) {
        issues.push({ ...issue, pkg });
      }
    }
    return issues;
  }, [latestCheck]);

  const filteredIssues = React.useMemo(() => {
    if (!search) { return allIssues; }
    const q = search.toLowerCase();
    return allIssues.filter(
      (i) =>
        i.pkg.toLowerCase().includes(q) ||
        i.check.toLowerCase().includes(q) ||
        i.message.toLowerCase().includes(q) ||
        (i.file ?? '').toLowerCase().includes(q),
    );
  }, [allIssues, search]);

  const errorCount = filteredIssues.filter(i => i.severity === 'error').length;
  const warningCount = filteredIssues.filter(i => i.severity === 'warning').length;

  const severityLabel = (severity: string) => {
    if (severity === 'error' || severity === 'warning' || severity === 'info') {
      return t(`common.severity.${severity}`, undefined, severity);
    }
    return severity;
  };

  const columns = [
    {
      title: t('common.severity', undefined, 'Severity'),
      dataIndex: 'severity',
      key: 'severity',
      width: 90,
      filters: [
        { text: t('common.severityFilter.error', undefined, 'Error'), value: 'error' },
        { text: t('common.severityFilter.warning', undefined, 'Warning'), value: 'warning' },
        { text: t('common.severityFilter.info', undefined, 'Info'), value: 'info' },
      ],
      onFilter: (value: unknown, record: FlatIssue) => record.severity === value,
      render: (severity: string) => {
        const cfg = SEVERITY_CONFIG[severity];
        return cfg
          ? <UITag variant={cfg.variant} icon={<UIIcon name={cfg.iconName} />}>{severityLabel(severity)}</UITag>
          : <UITag>{severityLabel(severity)}</UITag>;
      },
    },
    {
      title: t('common.package', undefined, 'Package'),
      dataIndex: 'pkg',
      key: 'pkg',
      width: 200,
      sorter: (a: FlatIssue, b: FlatIssue) => a.pkg.localeCompare(b.pkg),
      render: (pkg: string) => (
        <UITypographyText code style={{ fontSize: token.fontSizeSM }}>{pkg}</UITypographyText>
      ),
    },
    {
      title: t('common.check', undefined, 'Check'),
      dataIndex: 'check',
      key: 'check',
      width: 150,
      render: (check: string) => <UITag style={{ fontSize: token.fontSizeSM }}>{check}</UITag>,
    },
    {
      title: t('common.message', undefined, 'Message'),
      dataIndex: 'message',
      key: 'message',
      render: (message: string, record: FlatIssue) => (
        <div>
          <span style={{ fontSize: token.fontSizeSM }}>{message}</span>
          {record.file && (
            <div>
              <UITypographyText type="secondary" style={{ fontSize: token.fontSizeSM }}>
                {record.file}
              </UITypographyText>
            </div>
          )}
        </div>
      ),
    },
  ];

  const expandedRowRender = (record: FlatIssue) => {
    if (!record.fix) { return null; }
    return (
      <UIAccordion
        ghost
        items={[{
          key: '1',
          label: t('checkDrawer.suggestedFix', undefined, 'Suggested fix'),
          children: (
            <pre style={{
              background: token.colorFillTertiary,
              color: token.colorText,
              padding: token.paddingSM,
              borderRadius: token.borderRadius,
              fontSize: token.fontSizeSM,
              maxHeight: 200,
              overflow: 'auto',
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-all',
            }}>
              {record.fix}
            </pre>
          ),
        }]}
      />
    );
  };

  return (
    <UIDrawer
      title={
        <UISpace>
          <span>{t('checkDrawer.title', undefined, 'Check Issues')}</span>
          {errorCount > 0 && <UITag variant="error">{t('common.errorsCount', { count: errorCount }, `${errorCount} errors`)}</UITag>}
          {warningCount > 0 && <UITag variant="warning">{t('common.warningsCount', { count: warningCount }, `${warningCount} warnings`)}</UITag>}
        </UISpace>
      }
      placement="right"
      width={820}
      open={open}
      onClose={onClose}
      mobileBottomSheet
      height="88dvh"
    >
      {isLoading && (
        <UISkeletonDetail variant="drawer" />
      )}

      {!isLoading && !latestCheck && (
        <UIAlert
          variant="info"
          showIcon
          message={t('checkDrawer.noData', undefined, 'No check data available')}
          description={t('checkDrawer.noDataDesc', undefined, "Run 'kb qa check run --save' to generate check results.")}
        />
      )}

      {!isLoading && latestCheck && (
        <>
          <UIInput
            placeholder={t('checkDrawer.filterPlaceholder', undefined, 'Filter by package, check, message, or file...')}
            prefix={<UIIcon name="SearchOutlined" />}
            value={search}
            onChange={(value) => setSearch(value)}
            style={{ marginBottom: token.marginMD }}
            allowClear
          />

          {filteredIssues.length === 0 ? (
            <UIEmptyState
              description={
                search
                  ? t('checkDrawer.noMatches', undefined, 'No issues match your filter')
                  : t('checkDrawer.noIssues', undefined, 'No issues found')
              }
            />
          ) : (
            <UITable<FlatIssue>
              dataSource={filteredIssues}
              columns={columns}
              rowKey={(record: FlatIssue, idx?: number) => `${record.pkg}-${record.check}-${idx ?? 0}`}
              size="small"
              pagination={{ pageSize: 50 }}
              expandable={{
                expandedRowRender,
                rowExpandable: (record) => !!record.fix,
              }}
            />
          )}
        </>
      )}
    </UIDrawer>
  );
}
