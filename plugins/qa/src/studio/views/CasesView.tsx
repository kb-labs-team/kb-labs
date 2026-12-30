import * as React from 'react';
import {
  UIAlert,
  UIButton,
  UICard,
  UICodeBlock,
  UIDrawer,
  UIEmptyState,
  UIErrorState,
  UIField,
  UIFilterBar,
  UIIcon,
  UIInput,
  UIInputTextArea,
  UIKeyValueList,
  UIMessage,
  UISegmented,
  UISelect,
  UISkeletonDetail,
  UISkeletonTable,
  UIStatusBadge,
  UIStatusMark,
  UITable,
  UITag,
  formatErrorMessage,
  useAsyncAction,
  useData,
  useHostBridge,
  useMutateData,
  usePermissions,
  usePluginI18n,
  type UITableColumn,
} from '@kb-labs/sdk/studio';
import type {
  QACaseDetailResponse,
  QACaseListItem,
  QACasesListResponse,
  QACatalogDefaultScope,
  QACreateProposalInput,
  QADiscoveredSurface,
  QAProposal,
  QAProposalTrigger,
  QASurfaceKind,
  QAUnmappedListResponse,
} from '../../contracts/index.js';
import {
  resolveCategoryPresentation,
  resolveLocalizedModuleLabel,
  resolveStepProfileTone,
  resolveSurfaceKindLabel,
  resolveVerificationPresentation,
} from '../utils/qa-presentation.js';
import type { QACasesSliceKey, QAUrlPatch } from '../utils/url-state.js';
import styles from './CasesView.module.css';

export interface CasesViewProps {
  scope: QACatalogDefaultScope;
  slice: QACasesSliceKey;
  moduleFilter: string;
  statusFilter: string;
  queryText: string;
  selectedCaseId: string;
  refreshNonce: number;
  onNavigateUrl: (patch: QAUrlPatch) => void;
  onProposalCreated?: () => void;
}

const PAGE_LIMIT = 50;

export function CasesView({
  scope,
  slice,
  moduleFilter,
  statusFilter,
  queryText,
  selectedCaseId,
  refreshNonce,
  onNavigateUrl,
  onProposalCreated,
}: CasesViewProps) {
  const { t } = usePluginI18n('@kb-labs/qa');
  const { hasPermission } = usePermissions();
  const hostBridge = useHostBridge();
  const canPropose = hasPermission('propose');

  const [offset, setOffset] = React.useState(0);
  const [searchDraft, setSearchDraft] = React.useState(queryText);

  // Proposal form state (Case Inspector)
  const [proposalOpen, setProposalOpen] = React.useState(false);
  const [proposalTrigger, setProposalTrigger] =
    React.useState<QAProposalTrigger>('expectation_change');
  const [proposalReason, setProposalReason] = React.useState('');

  // Unmapped surface proposal drawer state
  const [activeSurface, setActiveSurface] = React.useState<QADiscoveredSurface | null>(null);
  const [surfaceReason, setSurfaceReason] = React.useState('');

  React.useEffect(() => {
    setSearchDraft(queryText);
  }, [queryText]);

  React.useEffect(() => {
    setOffset(0);
  }, [scope, slice, moduleFilter, statusFilter, queryText]);

  // Debounce search query changes into URL params
  React.useEffect(() => {
    const trimmed = searchDraft.trim();
    if (trimmed === queryText.trim()) {
      return undefined;
    }
    const timer = window.setTimeout(() => {
      onNavigateUrl({ q: trimmed || null });
    }, 220);
    return () => {
      window.clearTimeout(timer);
    };
  }, [searchDraft, queryText, onNavigateUrl]);

  const isUnmappedSlice = slice === 'unmapped';

  const casesQueryParams = React.useMemo(() => {
    const params: Record<string, string | number | boolean> = {
      scope,
      slice: isUnmappedSlice ? 'all' : slice,
      offset,
      limit: PAGE_LIMIT,
    };
    if (moduleFilter) {
      params.module = moduleFilter;
    }
    if (statusFilter && !isUnmappedSlice) {
      params.status = statusFilter;
    }
    if (queryText.trim()) {
      params.q = queryText.trim();
    }
    return params;
  }, [scope, slice, isUnmappedSlice, offset, moduleFilter, statusFilter, queryText]);

  const unmappedQueryParams = React.useMemo(() => {
    const params: Record<string, string | number | boolean> = {
      kind: 'unmapped',
      offset,
      limit: PAGE_LIMIT,
    };
    if (moduleFilter) {
      params.module = moduleFilter;
    }
    if (statusFilter && isUnmappedSlice) {
      params.surfaceKind = statusFilter;
    }
    if (queryText.trim()) {
      params.q = queryText.trim();
    }
    return params;
  }, [offset, moduleFilter, statusFilter, isUnmappedSlice, queryText]);

  const casesQuery = useData<QACasesListResponse>('/v1/plugins/qa/cases', {
    params: casesQueryParams,
    enabled: !isUnmappedSlice,
  });

  const unmappedQuery = useData<QAUnmappedListResponse>('/v1/plugins/qa/cases', {
    params: unmappedQueryParams,
    enabled: isUnmappedSlice,
  });

  const detailEndpoint = selectedCaseId
    ? `/v1/plugins/qa/cases/${encodeURIComponent(selectedCaseId)}`
    : '';
  const detailQuery = useData<QACaseDetailResponse>(detailEndpoint, {
    enabled: Boolean(selectedCaseId),
  });

  const refetchRef = React.useRef({
    cases: casesQuery.refetch,
    unmapped: unmappedQuery.refetch,
    detail: detailQuery.refetch,
  });
  refetchRef.current = {
    cases: casesQuery.refetch,
    unmapped: unmappedQuery.refetch,
    detail: detailQuery.refetch,
  };

  React.useEffect(() => {
    if (refreshNonce === 0) {
      return;
    }
    if (isUnmappedSlice) {
      void refetchRef.current.unmapped();
    } else {
      void refetchRef.current.cases();
    }
    if (selectedCaseId) {
      void refetchRef.current.detail();
    }
  }, [refreshNonce, isUnmappedSlice, selectedCaseId]);

  React.useEffect(() => {
    setProposalOpen(false);
    setProposalReason('');
    setProposalTrigger('expectation_change');
  }, [selectedCaseId]);

  const createProposalMutation = useMutateData<QACreateProposalInput, QAProposal>(
    '/v1/plugins/qa/proposals',
    'POST',
  );

  const submitCaseProposalAction = useAsyncAction(
    async () => {
      if (!selectedCaseId || !proposalReason.trim()) {
        throw new Error(
          t('cases.inspector.reasonRequired', undefined, 'Provide a concise rationale for the change.'),
        );
      }
      return createProposalMutation.mutateAsync({
        caseId: selectedCaseId,
        trigger: proposalTrigger,
        reason: proposalReason.trim(),
      });
    },
    {
      errorMode: 'inline',
      successMessage: t('cases.proposal.createdToast', undefined, 'Proposal added to the Review queue.'),
      onSuccess: (created) => {
        setProposalOpen(false);
        setProposalReason('');
        onProposalCreated?.();
        onNavigateUrl({ case: null, tab: 'review', proposal: created.id });
      },
    },
  );

  const submitSurfaceProposalAction = useAsyncAction(
    async () => {
      if (!activeSurface || !surfaceReason.trim()) {
        throw new Error(
          t('cases.inspector.reasonRequired', undefined, 'Provide a concise rationale for the change.'),
        );
      }
      return createProposalMutation.mutateAsync({
        surfaceId: activeSurface.id,
        title: activeSurface.label,
        trigger: 'unmapped_surface',
        reason: surfaceReason.trim(),
      });
    },
    {
      errorMode: 'inline',
      successMessage: t('cases.proposal.createdToast', undefined, 'Proposal added to the Review queue.'),
      onSuccess: (created) => {
        setActiveSurface(null);
        setSurfaceReason('');
        onProposalCreated?.();
        onNavigateUrl({ slice: null, tab: 'review', proposal: created.id });
      },
    },
  );

  const handleCopyBrief = async (brief: string) => {
    const ok = await hostBridge.copyText(brief);
    if (ok) {
      void UIMessage.success(t('cases.inspector.briefCopied', undefined, 'Agent brief copied.'));
    } else {
      void UIMessage.error(t('cases.inspector.briefCopyFailed', undefined, 'Could not copy brief.'));
    }
  };

  const activeTotal = isUnmappedSlice
    ? (unmappedQuery.data?.total ?? 0)
    : (casesQuery.data?.total ?? 0);

  const moduleOptions = React.useMemo(() => {
    const rawModules = isUnmappedSlice
      ? (unmappedQuery.data?.modules ?? [])
      : (casesQuery.data?.modules ?? []);
    return [
      { label: t('cases.filter.allModules', undefined, 'All modules'), value: '' },
      ...rawModules.map((mod) => ({
        label: `${resolveLocalizedModuleLabel(mod.id || mod.label, t)} (${mod.count})`,
        value: mod.id,
      })),
    ];
  }, [isUnmappedSlice, unmappedQuery.data?.modules, casesQuery.data?.modules, t]);

  const statusOrKindOptions = React.useMemo(() => {
    if (isUnmappedSlice) {
      const kinds: QASurfaceKind[] = ['cli', 'rest', 'plugin', 'adapter', 'kb-create', 'e2e'];
      return [
        { label: t('cases.filter.allKinds', undefined, 'All surface kinds'), value: '' },
        ...kinds.map((kind) => ({
          label: resolveSurfaceKindLabel(kind, t),
          value: kind,
        })),
      ];
    }
    return [
      { label: t('cases.filter.allStatuses', undefined, 'All statuses'), value: '' },
      { label: t('status.verified', undefined, 'Verified'), value: 'verified' },
      { label: t('status.failed', undefined, 'Failed'), value: 'failed' },
      { label: t('status.skipped', undefined, 'Skipped'), value: 'skipped' },
      { label: t('status.noRun', undefined, 'No run'), value: 'no-run' },
      { label: t('status.unitOnly', undefined, 'Unit only'), value: 'unit-only' },
      { label: t('status.uncovered', undefined, 'Uncovered'), value: 'uncovered' },
      { label: t('status.archived', undefined, 'Archived'), value: 'archived' },
    ];
  }, [isUnmappedSlice, t]);

  const activeFilterCount = (moduleFilter ? 1 : 0) + (statusFilter ? 1 : 0);

  const renderSummaryProgress = (summary: {
    required: number;
    verified: number;
    applicable: boolean;
  }) => {
    if (!summary.applicable || summary.required <= 0) {
      return (
        <span className={styles.mutedText}>
          {t('status.notRequired', undefined, 'Not required')}
        </span>
      );
    }
    return (
      <UIStatusMark
        tone={summary.verified >= summary.required ? 'success' : 'error'}
        label={`${summary.verified} / ${summary.required}`}
      />
    );
  };

  const caseColumns: UITableColumn<QACaseListItem>[] = [
    {
      key: 'case',
      title: t('cases.col.case', undefined, 'Case'),
      render: (_val, record) => (
        <div className={styles.caseCell}>
          <div className={styles.caseTitleLine}>
            <span className={styles.monoId}>{record.id}</span>
            <span className={styles.caseTitle} title={record.title}>
              {record.title}
            </span>
          </div>
          <div className={styles.caseSub}>
            <span>{resolveLocalizedModuleLabel(record.module, t)}</span>
            <span className={styles.dot} aria-hidden="true">·</span>
            <span>{record.priority}</span>
            <span className={styles.dot} aria-hidden="true">·</span>
            <span>
              {t(
                'cases.stepsCount',
                { count: record.stepCount },
                '{count, plural, =0 {0 steps} one {# step} other {# steps}}',
              )}
            </span>
          </div>
        </div>
      ),
    },
    {
      key: 'category',
      title: t('cases.col.category', undefined, 'Category'),
      width: 150,
      render: (_val, record) => {
        const cat = resolveCategoryPresentation(record.category, t);
        return <UITag variant={cat.variant}>{cat.label}</UITag>;
      },
    },
    {
      key: 'local',
      title: t('cases.col.local', undefined, 'Local'),
      width: 130,
      render: (_val, record) => renderSummaryProgress(record.localSummary),
    },
    {
      key: 'secured',
      title: t('cases.col.secured', undefined, 'Secured'),
      width: 130,
      render: (_val, record) => renderSummaryProgress(record.securedSummary),
    },
    {
      key: 'verification',
      title: t('cases.col.verification', undefined, 'Verification'),
      width: 160,
      render: (_val, record) => {
        const presentation = resolveVerificationPresentation(record.verification, t);
        return (
          <UIStatusBadge
            status={record.verification}
            variant={presentation.variant}
            label={presentation.label}
          />
        );
      },
    },
  ];

  const unmappedColumns: UITableColumn<QADiscoveredSurface>[] = [
    {
      key: 'surface',
      title: t('cases.unmapped.col.surface', undefined, 'Surface'),
      render: (_val, record) => (
        <div className={styles.caseCell}>
          <span className={styles.caseTitle} title={record.label}>
            {record.label}
          </span>
          {record.summary && (
            <span className={styles.caseSub}>{record.summary}</span>
          )}
        </div>
      ),
    },
    {
      key: 'kind',
      title: t('cases.unmapped.col.kind', undefined, 'Kind'),
      width: 150,
      render: (_val, record) => (
        <UITag variant="default">{resolveSurfaceKindLabel(record.kind, t)}</UITag>
      ),
    },
    {
      key: 'module',
      title: t('cases.unmapped.col.module', undefined, 'Module'),
      width: 160,
      render: (_val, record) => <span>{resolveLocalizedModuleLabel(record.module, t)}</span>,
    },
    {
      key: 'sourcePath',
      title: t('cases.unmapped.col.sourcePath', undefined, 'Source path'),
      render: (_val, record) => (
        <span className={styles.sourcePath} title={record.sourcePath}>
          {record.sourcePath}
        </span>
      ),
    },
    {
      key: 'action',
      title: t('cases.unmapped.col.action', undefined, 'Action'),
      width: 160,
      align: 'right',
      render: (_val, record) =>
        canPropose ? (
          <UIButton
            variant="link"
            size="sm"
            onClick={(e) => {
              e.stopPropagation();
              submitSurfaceProposalAction.clearError();
              setActiveSurface(record);
              setSurfaceReason('');
            }}
          >
            {t('cases.unmapped.proposeAction', undefined, 'Propose case →')}
          </UIButton>
        ) : (
          <span className={styles.mutedText}>—</span>
        ),
    },
  ];

  const isTableLoading = isUnmappedSlice
    ? unmappedQuery.isLoading && !unmappedQuery.data
    : casesQuery.isLoading && !casesQuery.data;
  const isTableError = isUnmappedSlice
    ? unmappedQuery.isError && !unmappedQuery.data
    : casesQuery.isError && !casesQuery.data;
  const tableError = isUnmappedSlice ? unmappedQuery.error : casesQuery.error;

  const hasPagination = activeTotal > PAGE_LIMIT;
  const rangeStart = activeTotal === 0 ? 0 : offset + 1;
  const rangeEnd = Math.min(offset + PAGE_LIMIT, activeTotal);

  const detailCase = detailQuery.data?.case;

  return (
    <div className={styles.stack}>
      <UIFilterBar
        primary={
          <UISegmented
            size="sm"
            value={slice}
            onChange={(val) =>
              onNavigateUrl({
                slice: val as QACasesSliceKey,
                status: null,
              })
            }
            options={[
              { label: t('cases.slice.all', undefined, 'All cases'), value: 'all' },
              { label: t('cases.slice.blockers', undefined, 'Blockers'), value: 'blockers' },
              {
                label: t('cases.slice.outsideRelease', undefined, 'Outside release'),
                value: 'outside-release',
              },
              { label: t('cases.slice.unmapped', undefined, 'Unmapped'), value: 'unmapped' },
            ]}
          />
        }
        search={
          <UIInput
            allowClear
            spellCheck={false}
            prefix={<UIIcon name="SearchOutlined" />}
            placeholder={
              isUnmappedSlice
                ? t('cases.searchUnmappedPlaceholder', undefined, 'Search surfaces or paths…')
                : t('cases.searchPlaceholder', undefined, 'Search case ID, title, or path…')
            }
            value={searchDraft}
            onChange={setSearchDraft}
          />
        }
        secondary={
          <div className={styles.secondaryFilters}>
            <UISelect
              className={styles.filterSelect}
              value={moduleFilter}
              options={moduleOptions}
              onChange={(val) => onNavigateUrl({ module: String(val ?? '') || null })}
              aria-label={t('cases.filter.moduleAria', undefined, 'Filter by module')}
            />
            <UISelect
              className={styles.filterSelect}
              value={statusFilter}
              options={statusOrKindOptions}
              onChange={(val) => onNavigateUrl({ status: String(val ?? '') || null })}
              aria-label={
                isUnmappedSlice
                  ? t('cases.filter.kindAria', undefined, 'Filter by surface kind')
                  : t('cases.filter.statusAria', undefined, 'Filter by verification status')
              }
            />
          </div>
        }
        activeFilterCount={activeFilterCount}
        showDesktopReset
        onReset={() => onNavigateUrl({ module: null, status: null, q: null })}
        meta={
          <span className={styles.metaCount}>
            {isUnmappedSlice
              ? t(
                  'cases.meta.surfacesCount',
                  { count: activeTotal },
                  '{count, plural, =0 {0 surfaces} one {# surface} other {# surfaces}}',
                )
              : t(
                  'cases.meta.casesCount',
                  { count: activeTotal },
                  '{count, plural, =0 {0 cases} one {# case} other {# cases}}',
                )}
          </span>
        }
      />

      {isTableLoading ? (
        <UISkeletonTable rows={6} />
      ) : isTableError ? (
        <UIErrorState
          layout="panel"
          title={t('cases.error.title', undefined, 'Could not load catalog')}
          description={formatErrorMessage(
            tableError,
            t('cases.error.description', undefined, 'The QA catalog endpoint did not respond.'),
          )}
          showRetry
          retryText={t('common.retry', undefined, 'Retry')}
          onRetry={() =>
            void (isUnmappedSlice ? unmappedQuery.refetch() : casesQuery.refetch())
          }
        />
      ) : (
        <UICard
          footer={
            hasPagination ? (
              <div className={styles.paginationFooter}>
                <span className={styles.metaCount}>
                  {t(
                    'cases.pagination.range',
                    { start: rangeStart, end: rangeEnd, total: activeTotal },
                    '{start}–{end} of {total}',
                  )}
                </span>
                <div className={styles.paginationButtons}>
                  <UIButton
                    variant="default"
                    size="sm"
                    disabled={offset === 0}
                    onClick={() => setOffset((prev) => Math.max(0, prev - PAGE_LIMIT))}
                  >
                    {t('cases.pagination.previous', undefined, 'Previous')}
                  </UIButton>
                  <UIButton
                    variant="default"
                    size="sm"
                    disabled={offset + PAGE_LIMIT >= activeTotal}
                    onClick={() => setOffset((prev) => prev + PAGE_LIMIT)}
                  >
                    {t('cases.pagination.next', undefined, 'Next')}
                  </UIButton>
                </div>
              </div>
            ) : undefined
          }
        >
          {isUnmappedSlice ? (
            (unmappedQuery.data?.items.length ?? 0) === 0 ? (
              <UIEmptyState
                compact
                title={t('cases.unmapped.emptyTitle', undefined, 'No unmapped surfaces')}
                description={t(
                  'cases.unmapped.emptyDescription',
                  undefined,
                  'Every discovered public surface matching these filters is covered by a product case.',
                )}
              />
            ) : (
              <UITable<QADiscoveredSurface>
                ariaLabel={t('cases.unmapped.tableAria', undefined, 'Unmapped public surfaces')}
                columns={unmappedColumns}
                dataSource={unmappedQuery.data?.items ?? []}
                rowKey="id"
                pagination={false}
                scroll={{ x: 'max-content' }}
                onRow={(record) => ({
                  onClick: canPropose
                    ? () => {
                        submitSurfaceProposalAction.clearError();
                        setActiveSurface(record);
                        setSurfaceReason('');
                      }
                    : undefined,
                })}
                mobileCardRender={(record) => (
                  <div className={styles.mobileRow}>
                    <div className={styles.mobileHead}>
                      <span className={styles.mobileTitle}>{record.label}</span>
                      <UITag variant="default">{resolveSurfaceKindLabel(record.kind, t)}</UITag>
                    </div>
                    <div className={styles.mobileMeta}>
                      <span>{resolveLocalizedModuleLabel(record.module, t)}</span>
                      <span className={styles.dot} aria-hidden="true">·</span>
                      <span className={styles.sourcePath}>{record.sourcePath}</span>
                    </div>
                  </div>
                )}
              />
            )
          ) : (casesQuery.data?.items.length ?? 0) === 0 ? (
            <UIEmptyState
              compact
              title={t('cases.emptyTitle', undefined, 'No matching product cases')}
              description={t(
                'cases.emptyDescription',
                undefined,
                'Adjust the active slice, scope, or filter criteria to view scenarios.',
              )}
            />
          ) : (
            <UITable<QACaseListItem>
              ariaLabel={t('cases.tableAria', undefined, 'Product case catalog')}
              columns={caseColumns}
              dataSource={casesQuery.data?.items ?? []}
              rowKey="id"
              pagination={false}
              scroll={{ x: 'max-content' }}
              onRow={(record) => ({
                onClick: () => onNavigateUrl({ case: record.id }),
              })}
              mobileCardRender={(record) => {
                const presentation = resolveVerificationPresentation(record.verification, t);
                const cat = resolveCategoryPresentation(record.category, t);
                return (
                  <div className={styles.mobileRow}>
                    <div className={styles.mobileHead}>
                      <span className={styles.monoId}>{record.id}</span>
                      <UIStatusBadge
                        status={record.verification}
                        variant={presentation.variant}
                        label={presentation.label}
                      />
                    </div>
                    <div className={styles.mobileTitle}>{record.title}</div>
                    <div className={styles.mobileMeta}>
                      <span>{resolveLocalizedModuleLabel(record.module, t)}</span>
                      <span className={styles.dot} aria-hidden="true">·</span>
                      <span>{cat.label}</span>
                      <span className={styles.dot} aria-hidden="true">·</span>
                      <span>{record.priority}</span>
                    </div>
                  </div>
                );
              }}
            />
          )}
        </UICard>
      )}

      <UIDrawer
        open={Boolean(selectedCaseId)}
        onClose={() => onNavigateUrl({ case: null })}
        title={
          detailCase
            ? `${detailCase.id} · ${detailCase.title}`
            : selectedCaseId || t('cases.inspector.title', undefined, 'Case details')
        }
        placement="right"
        width={520}
        mobileBottomSheet
        snapPoints={[0.65, 0.92]}
      >
        {detailQuery.isLoading && !detailCase ? (
          <UISkeletonDetail variant="drawer" />
        ) : detailQuery.isError && !detailCase ? (
          <UIErrorState
            layout="panel"
            title={t('cases.inspector.errorTitle', undefined, 'Could not load case details')}
            description={formatErrorMessage(detailQuery.error)}
            showRetry
            retryText={t('common.retry', undefined, 'Retry')}
            onRetry={() => void detailQuery.refetch()}
          />
        ) : detailCase ? (
          <div className={styles.drawerStack}>
            <UIKeyValueList
              columns={2}
              items={[
                {
                  key: 'id',
                  label: t('cases.inspector.caseId', undefined, 'Case ID'),
                  value: detailCase.id,
                  mono: true,
                  copyText: detailCase.id,
                },
                {
                  key: 'verification',
                  label: t('cases.col.verification', undefined, 'Verification'),
                  value: (() => {
                    const pres = resolveVerificationPresentation(detailCase.verification, t);
                    return (
                      <UIStatusBadge
                        status={detailCase.verification}
                        variant={pres.variant}
                        label={pres.label}
                      />
                    );
                  })(),
                },
                {
                  key: 'module',
                  label: t('overview.modules.col.module', undefined, 'Module'),
                  value: resolveLocalizedModuleLabel(detailCase.module, t),
                },
                {
                  key: 'category',
                  label: t('cases.col.category', undefined, 'Category'),
                  value: resolveCategoryPresentation(detailCase.category, t).label,
                },
                {
                  key: 'priority',
                  label: t('cases.inspector.priority', undefined, 'Priority'),
                  value: detailCase.priority,
                },
                {
                  key: 'persona',
                  label: t('cases.inspector.persona', undefined, 'Persona'),
                  value: detailCase.persona || '—',
                },
                {
                  key: 'file',
                  label: t('cases.inspector.file', undefined, 'Scenario file'),
                  value: detailCase.file,
                  mono: true,
                  copyText: detailCase.file,
                  span: 2,
                },
                {
                  key: 'supersededBy',
                  label: t('cases.inspector.supersededBy', undefined, 'Superseded by'),
                  value: detailCase.supersededBy ?? '',
                  mono: true,
                  hidden: !detailCase.supersededBy,
                },
              ]}
            />

            <section className={styles.sectionBlock}>
              <div className={styles.sectionHeader}>
                <h3 className={styles.sectionTitle}>
                  {t(
                    'cases.inspector.stepsHeading',
                    { count: detailCase.steps.length },
                    'Steps & profile evidence ({count})',
                  )}
                </h3>
              </div>

              <div className={styles.stepsList}>
                {detailCase.steps.map((step) => {
                  const stepPres = resolveVerificationPresentation(step.verification, t);
                  const profileEntries = Object.entries(step.profileResults);
                  return (
                    <div key={step.id} className={styles.stepRow}>
                      <div className={styles.stepHead}>
                        <span className={styles.monoId}>{step.id}</span>
                        <UIStatusBadge
                          status={step.verification}
                          variant={stepPres.variant}
                          label={stepPres.label}
                        />
                      </div>
                      <div className={styles.stepAction}>{step.action}</div>
                      <div className={styles.stepExpected}>{step.expected}</div>

                      {profileEntries.length > 0 && (
                        <div className={styles.profileMatrix}>
                          {profileEntries.map(([profileId, result]) => {
                            const toneInfo = resolveStepProfileTone(result, t);
                            return (
                              <span key={profileId} className={styles.profilePair}>
                                <span className={styles.profileName}>{profileId}</span>
                                <UIStatusMark
                                  tone={toneInfo.tone}
                                  label={toneInfo.label}
                                  muted={toneInfo.muted}
                                />
                              </span>
                            );
                          })}
                        </div>
                      )}

                      {step.claims.length > 0 && (
                        <div className={styles.claimsList}>
                          {step.claims.map((claim, idx) => (
                            <span key={`${claim.source}:${claim.line}:${idx}`}>
                              {`${claim.kind} · ${claim.source}:${claim.line}`}
                              {claim.trust !== 'trusted'
                                ? ` (${t('status.noRun', undefined, 'No run')})`
                                : ''}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </section>

            <section className={styles.sectionBlock}>
              <div className={styles.sectionHeader}>
                <h3 className={styles.sectionTitle}>
                  {t('cases.inspector.agentBriefTitle', undefined, 'Agent brief')}
                </h3>
                <UIButton
                  variant="default"
                  size="sm"
                  icon={<UIIcon name="CopyOutlined" />}
                  onClick={() => void handleCopyBrief(detailCase.agentBrief)}
                >
                  {t('cases.inspector.copyAgentBrief', undefined, 'Copy agent brief')}
                </UIButton>
              </div>
              <UICodeBlock
                code={detailCase.agentBrief}
                copyable
                maxHeight={200}
              />
            </section>

            {canPropose && (
              <section className={styles.sectionBlock}>
                <div className={styles.sectionHeader}>
                  <h3 className={styles.sectionTitle}>
                    {t('cases.inspector.proposeHeading', undefined, 'Case change proposal')}
                  </h3>
                  {!proposalOpen && (
                    <UIButton
                      variant="default"
                      size="sm"
                      onClick={() => {
                        submitCaseProposalAction.clearError();
                        setProposalOpen(true);
                      }}
                    >
                      {t('cases.inspector.proposeToggle', undefined, 'Propose change…')}
                    </UIButton>
                  )}
                </div>

                {proposalOpen && (
                  <div className={styles.proposalForm}>
                    <UIField
                      label={t('cases.inspector.proposalTriggerLabel', undefined, 'Change type')}
                      htmlFor="qa-case-proposal-trigger"
                    >
                      <UISelect
                        id="qa-case-proposal-trigger"
                        fullWidth
                        value={proposalTrigger}
                        onChange={(val) => setProposalTrigger(val as QAProposalTrigger)}
                        options={[
                          {
                            label: t(
                              'trigger.expectation_change',
                              undefined,
                              'Expectation update',
                            ),
                            value: 'expectation_change',
                          },
                          {
                            label: t('trigger.scope_relaxation', undefined, 'Scope change'),
                            value: 'scope_relaxation',
                          },
                        ]}
                      />
                    </UIField>

                    <UIField
                      label={t('cases.inspector.proposalReasonLabel', undefined, 'Rationale')}
                      htmlFor="qa-case-proposal-reason"
                      required
                      hint={t(
                        'cases.inspector.proposalReasonHint',
                        undefined,
                        'Reviewed by a project administrator in Studio before protected obligations change.',
                      )}
                      error={submitCaseProposalAction.error}
                    >
                      <UIInputTextArea
                        id="qa-case-proposal-reason"
                        rows={3}
                        value={proposalReason}
                        onChange={(e) => {
                          if (submitCaseProposalAction.error) {
                            submitCaseProposalAction.clearError();
                          }
                          setProposalReason(e.target.value);
                        }}
                        placeholder={t(
                          'cases.inspector.proposalReasonPlaceholder',
                          undefined,
                          'Explain why the user-visible expectation or release scope should change…',
                        )}
                      />
                    </UIField>

                    <div className={styles.proposalActions}>
                      <UIButton
                        variant="default"
                        disabled={submitCaseProposalAction.isPending}
                        onClick={() => {
                          setProposalOpen(false);
                          submitCaseProposalAction.clearError();
                        }}
                      >
                        {t('common.cancel', undefined, 'Cancel')}
                      </UIButton>
                      <UIButton
                        variant="primary"
                        loading={submitCaseProposalAction.isPending}
                        onClick={() => void submitCaseProposalAction.run()}
                      >
                        {t('cases.inspector.submitProposal', undefined, 'Submit proposal')}
                      </UIButton>
                    </div>
                  </div>
                )}
              </section>
            )}
          </div>
        ) : null}
      </UIDrawer>

      <UIDrawer
        open={Boolean(activeSurface)}
        onClose={() => setActiveSurface(null)}
        title={
          activeSurface
            ? `${t('cases.unmapped.drawerTitle', undefined, 'Propose product case')} · ${activeSurface.label}`
            : t('cases.unmapped.drawerTitle', undefined, 'Propose product case')
        }
        placement="right"
        width={520}
        mobileBottomSheet
        snapPoints={[0.65, 0.92]}
      >
        {activeSurface && (
          <div className={styles.drawerStack}>
            <UIKeyValueList
              columns={2}
              items={[
                {
                  key: 'surface',
                  label: t('cases.unmapped.col.surface', undefined, 'Surface'),
                  value: activeSurface.label,
                },
                {
                  key: 'kind',
                  label: t('cases.unmapped.col.kind', undefined, 'Kind'),
                  value: resolveSurfaceKindLabel(activeSurface.kind, t),
                },
                {
                  key: 'module',
                  label: t('cases.unmapped.col.module', undefined, 'Module'),
                  value: resolveLocalizedModuleLabel(activeSurface.module, t),
                },
                {
                  key: 'sourcePath',
                  label: t('cases.unmapped.col.sourcePath', undefined, 'Source path'),
                  value: activeSurface.sourcePath,
                  mono: true,
                  copyText: activeSurface.sourcePath,
                  span: 2,
                },
              ]}
            />

            {activeSurface.summary && (
              <UIAlert
                variant="info"
                message={activeSurface.summary}
              />
            )}

            <div className={styles.proposalForm}>
              <UIField
                label={t('cases.unmapped.reasonLabel', undefined, 'Proposed case scope & rationale')}
                htmlFor="qa-surface-proposal-reason"
                required
                error={submitSurfaceProposalAction.error}
              >
                <UIInputTextArea
                  id="qa-surface-proposal-reason"
                  rows={4}
                  value={surfaceReason}
                  onChange={(e) => {
                    if (submitSurfaceProposalAction.error) {
                      submitSurfaceProposalAction.clearError();
                    }
                    setSurfaceReason(e.target.value);
                  }}
                  placeholder={t(
                    'cases.unmapped.reasonPlaceholder',
                    undefined,
                    'Describe the user expectation to cover or explain why this surface is internal…',
                  )}
                />
              </UIField>

              <div className={styles.proposalActions}>
                <UIButton
                  variant="default"
                  disabled={submitSurfaceProposalAction.isPending}
                  onClick={() => setActiveSurface(null)}
                >
                  {t('common.cancel', undefined, 'Cancel')}
                </UIButton>
                <UIButton
                  variant="primary"
                  loading={submitSurfaceProposalAction.isPending}
                  onClick={() => void submitSurfaceProposalAction.run()}
                >
                  {t('cases.inspector.submitProposal', undefined, 'Submit proposal')}
                </UIButton>
              </div>
            </div>
          </div>
        )}
      </UIDrawer>
    </div>
  );
}
