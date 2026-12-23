import { UITable, UICard, UIText, UITag, useUITheme, type UITableColumn } from '@kb-labs/studio-ui-kit';
import { useLocale } from '@kb-labs/studio-hooks';

interface JobsTableProps {
  jobs: any[];
}

export function JobsTable({ jobs }: JobsTableProps) {
  const { t } = useLocale();
  const { token } = useUITheme();

  const columns: UITableColumn<any>[] = [
    {
      title: t('plugins.common.id', undefined, 'ID'),
      dataIndex: 'id',
      key: 'id',
      render: (id) => <UIText style={{ fontFamily: token.fontFamilyCode }}>{id}</UIText>,
    },
    {
      title: t('plugins.common.description', undefined, 'Description'),
      dataIndex: 'describe',
      key: 'describe',
      render: (desc) => (typeof desc === 'string' ? desc : desc ? JSON.stringify(desc) : '--'),
    },
    {
      title: t('plugins.capabilities.schedule', undefined, 'Schedule'),
      dataIndex: 'schedule',
      key: 'schedule',
      render: (schedule) =>
        schedule ? (
          <UITag variant="warning">{schedule}</UITag>
        ) : (
          <UIText color="secondary">{t('plugins.common.manual', undefined, 'Manual')}</UIText>
        ),
    },
    {
      title: t('plugins.common.enabled', undefined, 'Enabled'),
      dataIndex: 'enabled',
      key: 'enabled',
      render: (enabled) =>
        enabled !== false ? <UITag variant="success">{t('plugins.common.yes', undefined, 'Yes')}</UITag> : <UITag variant="error">{t('plugins.common.no', undefined, 'No')}</UITag>,
    },
    {
      title: t('plugins.capabilities.priority', undefined, 'Priority'),
      dataIndex: 'priority',
      key: 'priority',
      render: (priority) => priority || 5,
    },
    {
      title: t('plugins.common.handler', undefined, 'Handler'),
      dataIndex: 'handler',
      key: 'handler',
      render: (handler) => (
        <UIText style={{ fontSize: 11, fontFamily: token.fontFamilyCode }}>
          {handler}
        </UIText>
      ),
    },
  ];

  return (
    <UICard styles={{ body: { padding: 0 } }}>
      <UITable
        columns={columns}
        dataSource={jobs}
        rowKey="id"
        size="small"
        scroll={{ x: 'max-content' }}
        pagination={false}
        mobileCardRender={(job: any) => (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <UIText weight="semibold" style={{ fontFamily: token.fontFamilyCode, fontSize: 12.5 }}>{job.id}</UIText>
              <UITag variant={job.enabled !== false ? 'success' : 'error'}>{job.enabled !== false ? t('plugins.common.yes', undefined, 'Yes') : t('plugins.common.no', undefined, 'No')}</UITag>
            </div>
            {job.describe && <UIText variant="body-sm" color="secondary">{String(job.describe)}</UIText>}
            <UIText variant="caption" color="tertiary">{job.schedule ? job.schedule : t('plugins.common.manual', undefined, 'Manual')}</UIText>
          </div>
        )}
      />
    </UICard>
  );
}
