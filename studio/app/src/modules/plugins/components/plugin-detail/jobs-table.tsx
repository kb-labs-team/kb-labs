import { UITable, UICard, UIText, UITag, useUITheme, type UITableColumn } from '@kb-labs/studio-ui-kit';

interface JobsTableProps {
  jobs: any[];
}

export function JobsTable({ jobs }: JobsTableProps) {
  const { token } = useUITheme();

  const columns: UITableColumn<any>[] = [
    {
      title: 'ID',
      dataIndex: 'id',
      key: 'id',
      render: (id) => <UIText style={{ fontFamily: token.fontFamilyCode }}>{id}</UIText>,
    },
    {
      title: 'Description',
      dataIndex: 'describe',
      key: 'describe',
      render: (desc) => (typeof desc === 'string' ? desc : desc ? JSON.stringify(desc) : '--'),
    },
    {
      title: 'Schedule',
      dataIndex: 'schedule',
      key: 'schedule',
      render: (schedule) =>
        schedule ? (
          <UITag variant="warning">{schedule}</UITag>
        ) : (
          <UIText color="secondary">Manual</UIText>
        ),
    },
    {
      title: 'Enabled',
      dataIndex: 'enabled',
      key: 'enabled',
      render: (enabled) =>
        enabled !== false ? <UITag variant="success">Yes</UITag> : <UITag variant="error">No</UITag>,
    },
    {
      title: 'Priority',
      dataIndex: 'priority',
      key: 'priority',
      render: (priority) => priority || 5,
    },
    {
      title: 'Handler',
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
              <UITag variant={job.enabled !== false ? 'success' : 'error'}>{job.enabled !== false ? 'Yes' : 'No'}</UITag>
            </div>
            {job.describe && <UIText variant="body-sm" color="secondary">{String(job.describe)}</UIText>}
            <UIText variant="caption" color="tertiary">{job.schedule ? job.schedule : 'Manual'}</UIText>
          </div>
        )}
      />
    </UICard>
  );
}
