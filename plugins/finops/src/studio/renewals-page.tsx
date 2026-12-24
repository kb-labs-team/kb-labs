import React, { useMemo, useState } from 'react';
import {
  UIButton,
  UIEmptyState,
  UIErrorState,
  UIField,
  UIFilterBar,
  UIInput,
  UIModal,
  UIPage,
  UIPageHeader,
  UISegmented,
  UISkeleton,
  UITable,
  UITag,
  UITimestamp,
  formatErrorMessage,
  useAsyncAction,
  useData,
  useMutateData,
  usePluginI18n,
} from '@kb-labs/sdk/studio';
import {
  formatDueDelta,
  formatMoney,
  statusTagColor,
  type RenewalItemView,
  type RenewalsSummary,
} from './types';

export default function RenewalsPage() {
  const { t } = usePluginI18n('@kb-labs/finops');
  const { data, isLoading, error, refetch } = useData<RenewalsSummary>('/v1/plugins/finops/renewals', {
    retry: false,
  });
  const paidMutation = useMutateData<{ itemId: string; amount?: number; note?: string }, unknown>(
    '/v1/plugins/finops/renewals/paid',
    'POST',
  );

  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'overdue' | 'due_soon' | 'upcoming'>('all');
  const [activeItem, setActiveItem] = useState<RenewalItemView | null>(null);
  const [paidAmount, setPaidAmount] = useState('');
  const [paidNote, setPaidNote] = useState('');

  const openMarkPaid = (item: RenewalItemView) => {
    setActiveItem(item);
    setPaidAmount(String(item.amount));
    setPaidNote('');
  };

  const paidAction = useAsyncAction(
    async () => {
      if (!activeItem) return;
      const numeric = Number(paidAmount);
      await paidMutation.mutateAsync({
        itemId: activeItem.id,
        ...(Number.isFinite(numeric) && numeric >= 0 ? { amount: numeric } : {}),
        ...(paidNote.trim() ? { note: paidNote.trim() } : {}),
      });
      setActiveItem(null);
      await refetch();
    },
    {
      successMessage: t('overview.paidSuccess', undefined, 'Payment recorded'),
      errorMode: 'inline',
    },
  );

  const filteredItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (data?.items ?? []).filter((item) => {
      if (statusFilter !== 'all' && item.status !== statusFilter) return false;
      if (q) {
        const hay = `${item.name} ${item.provider ?? ''} ${item.category} ${item.paymentHint ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [data?.items, query, statusFilter]);

  if (isLoading) {
    return (
      <UIPage>
        <UIPageHeader title={t('renewals.title', undefined, 'Renewals & subscriptions')} />
        <UISkeleton active lines={6} />
      </UIPage>
    );
  }

  if (error || !data) {
    return (
      <UIPage>
        <UIPageHeader title={t('renewals.title', undefined, 'Renewals & subscriptions')} />
        <UIErrorState
          layout="panel"
          title={t('overview.unavailable', undefined, 'FinOps data unavailable')}
          description={formatErrorMessage(error)}
          showRetry
          retryText={t('common.retry', undefined, 'Retry')}
          onRetry={() => void refetch()}
        />
      </UIPage>
    );
  }

  const statusLabel = (item: RenewalItemView) => {
    if (item.status === 'overdue') return t('renewals.statusOverdue', undefined, 'Overdue');
    if (item.status === 'due_soon') return t('renewals.statusDueSoon', undefined, 'Due soon');
    if (item.status === 'disabled') return t('renewals.statusDisabled', undefined, 'Paused');
    return t('renewals.statusUpcoming', undefined, 'Upcoming');
  };

  return (
    <UIPage>
      <UIPageHeader
        title={t('renewals.title', undefined, 'Renewals & subscriptions')}
        description={t('renewals.subtitle', undefined, 'Recurring VPS, domain, cloud, AI, and SaaS payments with local payment history.')}
      />

      <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        <UIFilterBar
          search={
            <UIInput
              value={query}
              onChange={(val) => setQuery(typeof val === 'string' ? val : '')}
              placeholder={t('renewals.searchPlaceholder', undefined, 'Search item or provider')}
              allowClear
            />
          }
          primary={
            <UISegmented
              value={statusFilter}
              onChange={(val) => setStatusFilter(val as typeof statusFilter)}
              options={[
                { label: t('renewals.filterAll', undefined, 'All'), value: 'all' },
                { label: t('renewals.filterOverdue', undefined, 'Overdue'), value: 'overdue' },
                { label: t('renewals.filterDueSoon', undefined, 'Due soon'), value: 'due_soon' },
                { label: t('renewals.filterUpcoming', undefined, 'Upcoming'), value: 'upcoming' },
              ]}
            />
          }
          meta={`${filteredItems.length} / ${data.items.length}`}
        />

        {filteredItems.length === 0 ? (
          <UIEmptyState
            title={t('renewals.emptyTitle', undefined, 'No matching renewals')}
            description={t('renewals.emptyDescription', undefined, 'Add items under plugins.finops.items in .kb/kb.config.local.jsonc.')}
          />
        ) : (
          <UITable<RenewalItemView>
            rowKey="id"
            dataSource={filteredItems}
            scroll={{ x: 'max-content' }}
            pagination={false}
            mobileCardRender={(item) => (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: '8px 0' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                  <span style={{ fontSize: 13, fontWeight: 500, color: 'var(--text-primary)' }}>{item.name}</span>
                  <UITag color={statusTagColor(item.status)}>{statusLabel(item)}</UITag>
                </div>
                <div style={{ fontSize: 12, color: 'var(--text-secondary)', fontVariantNumeric: 'tabular-nums' }}>
                  {formatMoney(item.amount, item.currency)} / {item.cycle} · {item.nextDueDate} ({formatDueDelta(item.daysUntilDue, t)})
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <UIButton variant="default" size="small" onClick={() => openMarkPaid(item)}>
                    {t('common.markPaid', undefined, 'Mark paid')}
                  </UIButton>
                </div>
              </div>
            )}
            columns={[
              {
                title: t('renewals.colName', undefined, 'Item'),
                key: 'name',
                render: (_, item) => (
                  <div>
                    <div style={{ fontWeight: 500, color: 'var(--text-primary)' }}>{item.name}</div>
                    <div style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>
                      {[item.provider, item.paymentHint].filter(Boolean).join(' · ') || item.id}
                    </div>
                  </div>
                ),
              },
              {
                title: t('renewals.colCategory', undefined, 'Category'),
                dataIndex: 'category',
                key: 'category',
              },
              {
                title: t('renewals.colCost', undefined, 'Cost'),
                key: 'cost',
                align: 'right',
                render: (_, item) => (
                  <div style={{ fontVariantNumeric: 'tabular-nums' }}>
                    <div style={{ fontWeight: 500, color: 'var(--text-primary)' }}>{formatMoney(item.amount, item.currency)}</div>
                    <div style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>
                      {formatMoney(item.monthlyBaseAmount, data.baseCurrency)}/mo
                    </div>
                  </div>
                ),
              },
              {
                title: t('renewals.colCycle', undefined, 'Cycle'),
                key: 'cycle',
                render: (_, item) => (
                  <div>
                    <div>{item.cycle}</div>
                    <div style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>
                      {item.autoRenew
                        ? t('renewals.autoRenew', undefined, 'Auto-renew')
                        : t('renewals.manualRenew', undefined, 'Manual')}
                    </div>
                  </div>
                ),
              },
              {
                title: t('renewals.colDue', undefined, 'Next due'),
                key: 'due',
                render: (_, item) => (
                  <div style={{ fontVariantNumeric: 'tabular-nums' }}>
                    <div style={{ color: 'var(--text-primary)' }}>{item.nextDueDate}</div>
                    <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{formatDueDelta(item.daysUntilDue, t)}</div>
                  </div>
                ),
              },
              {
                title: t('renewals.colStatus', undefined, 'Status'),
                key: 'status',
                render: (_, item) => <UITag color={statusTagColor(item.status)}>{statusLabel(item)}</UITag>,
              },
              {
                title: t('renewals.colActions', undefined, 'Actions'),
                key: 'actions',
                align: 'right',
                render: (_, item) => (
                  <div style={{ display: 'inline-flex', gap: 6 }}>
                    {item.billingUrl && (
                      <UIButton variant="text" size="small" onClick={() => window.open(item.billingUrl, '_blank', 'noopener,noreferrer')}>
                        {t('common.openBilling', undefined, 'Billing')}
                      </UIButton>
                    )}
                    <UIButton variant="default" size="small" onClick={() => openMarkPaid(item)}>
                      {t('common.markPaid', undefined, 'Mark paid')}
                    </UIButton>
                  </div>
                ),
              },
            ]}
          />
        )}

        <section
          style={{
            border: '1px solid var(--border-primary)',
            borderRadius: 10,
            background: 'var(--bg-secondary)',
            padding: '12px 16px',
          }}
        >
          <h2 style={{ margin: '0 0 8px', fontSize: 13, fontWeight: 600, color: 'var(--text-primary)' }}>
            {t('renewals.historyTitle', undefined, 'Recent payments')}
          </h2>
          {data.recentPayments.length === 0 ? (
            <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
              {t('renewals.historyEmpty', undefined, 'No payments recorded yet.')}
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column' }}>
              {data.recentPayments.slice(0, 10).map((record, idx) => (
                <div
                  key={record.id ?? `${record.itemId}-${record.paidAt}`}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 12,
                    padding: '8px 0',
                    borderTop: idx === 0 ? 0 : '1px solid var(--border-primary)',
                    fontSize: 12,
                  }}
                >
                  <div style={{ minWidth: 0 }}>
                    <span style={{ fontWeight: 500, color: 'var(--text-primary)' }}>{record.itemId}</span>
                    <span style={{ color: 'var(--text-tertiary)', marginLeft: 8 }}>
                      {record.previousDueDate} → {record.nextDueDate}
                    </span>
                    {record.note && (
                      <span style={{ color: 'var(--text-secondary)', marginLeft: 8 }}>· {record.note}</span>
                    )}
                  </div>
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: 10, flexShrink: 0, fontVariantNumeric: 'tabular-nums' }}>
                    <span style={{ color: 'var(--text-primary)' }}>{formatMoney(record.amount, record.currency)}</span>
                    <UITimestamp value={record.paidAt} mode="compact" />
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>

      <UIModal
        open={activeItem !== null}
        title={activeItem ? `${t('renewals.modalTitle', undefined, 'Record payment')}: ${activeItem.name}` : ''}
        description={t('renewals.modalDescription', undefined, 'Advances the next due date and appends a payment record to local storage.')}
        okText={t('common.markPaid', undefined, 'Mark paid')}
        cancelText={t('common.cancel', undefined, 'Cancel')}
        confirmLoading={paidAction.isPending}
        onCancel={() => {
          paidAction.clearError();
          setActiveItem(null);
        }}
        onOk={() => void paidAction.run()}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <UIField
            label={`${t('renewals.amountLabel', undefined, 'Amount paid')} (${activeItem?.currency ?? 'USD'})`}
            htmlFor="finops-paid-amount"
            error={paidAction.error ?? undefined}
          >
            <UIInput
              id="finops-paid-amount"
              value={paidAmount}
              onChange={(val) => setPaidAmount(typeof val === 'string' ? val : '')}
            />
          </UIField>
          <UIField label={t('renewals.noteLabel', undefined, 'Note (optional)')} htmlFor="finops-paid-note">
            <UIInput
              id="finops-paid-note"
              value={paidNote}
              onChange={(val) => setPaidNote(typeof val === 'string' ? val : '')}
              placeholder={t('renewals.notePlaceholder', undefined, 'Invoice ID or payment method hint')}
            />
          </UIField>
        </div>
      </UIModal>
    </UIPage>
  );
}
