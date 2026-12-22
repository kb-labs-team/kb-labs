import { UITable, UICard, UIText, useUITheme, type UITableColumn } from '@kb-labs/studio-ui-kit';
import { useLocale } from '@kb-labs/studio-hooks';

interface WorkflowsTableProps {
  handlers: any[];
}

export function WorkflowsTable({ handlers }: WorkflowsTableProps) {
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
        dataSource={handlers}
        rowKey="id"
        size="small"
        scroll={{ x: 'max-content' }}
        pagination={false}
        mobileCardRender={(wf: any) => (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <UIText weight="semibold" style={{ fontFamily: token.fontFamilyCode, fontSize: 12.5 }}>{wf.id}</UIText>
            {wf.describe && <UIText variant="body-sm" color="secondary">{String(wf.describe)}</UIText>}
          </div>
        )}
      />
    </UICard>
  );
}
