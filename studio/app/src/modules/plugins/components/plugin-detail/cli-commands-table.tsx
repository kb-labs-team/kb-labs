import { UITable, UISpace, UICard, UIText, UITag, UITitle, useUITheme, type UITableColumn } from '@kb-labs/studio-ui-kit';
import { useLocale } from '@kb-labs/studio-hooks';

interface CLICommandsTableProps {
  commands: any[];
}

export function CLICommandsTable({ commands }: CLICommandsTableProps) {
  const { t } = useLocale();
  const { token } = useUITheme();

  const columns: UITableColumn<any>[] = [
    {
      title: t('plugins.capabilities.command', undefined, 'Command'),
      dataIndex: 'path',
      key: 'path',
      width: '28%',
      render: (path: string) => (
        <UIText weight="semibold" style={{ fontFamily: token.fontFamilyCode, fontSize: 12, overflowWrap: 'anywhere', wordBreak: 'break-word' }}>
          {path}
        </UIText>
      ),
    },
    {
      title: t('plugins.common.description', undefined, 'Description'),
      dataIndex: 'describe',
      key: 'describe',
      render: (desc) => (
        <UIText style={{ fontSize: 12.5, overflowWrap: 'anywhere', wordBreak: 'break-word' }}>
          {typeof desc === 'string' ? desc : desc ? JSON.stringify(desc) : '--'}
        </UIText>
      ),
    },
    {
      title: t('plugins.common.flags', undefined, 'Flags'),
      dataIndex: 'flags',
      key: 'flags',
      width: 180,
      render: (flags) => {
        if (!flags?.length) {
          return <UIText color="secondary">{t('plugins.common.none', undefined, 'None')}</UIText>;
        }
        const visible = flags.slice(0, 2);
        const remaining = flags.length - visible.length;
        return (
          <UISpace wrap size={4}>
            {visible.map((flag: any) => (
              <UITag key={flag.name} style={{ maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                --{flag.name}
                {flag.required && <UIText color="error">*</UIText>}
              </UITag>
            ))}
            {remaining > 0 && (
              <UITag>+{remaining}</UITag>
            )}
          </UISpace>
        );
      },
    },
  ];

  return (
    <UICard styles={{ body: { padding: 0 } }}>
      <UITable
        columns={columns}
        dataSource={commands}
        rowKey="path"
        size="small"
        tableLayout="fixed"
        scroll={{}}
        pagination={false}
        mobileCardRender={(record: any) => (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <UIText weight="semibold" style={{ fontFamily: token.fontFamilyCode, fontSize: 13 }}>{record.path}</UIText>
            {record.describe && (
              <UIText variant="body-sm" color="secondary">{typeof record.describe === 'string' ? record.describe : JSON.stringify(record.describe)}</UIText>
            )}
            {record.flags?.length > 0 && (
              <UISpace wrap size={4}>
                {record.flags.slice(0, 4).map((flag: any) => (
                  <UITag key={flag.name}>--{flag.name}</UITag>
                ))}
                {record.flags.length > 4 && <UITag>+{record.flags.length - 4}</UITag>}
              </UISpace>
            )}
          </div>
        )}
        expandable={{
          columnWidth: 36,
          rowExpandable: (record) => Boolean((record.flags && record.flags.length > 0) || record.handler),
          expandedRowRender: (record) =>
            (record.flags && record.flags.length > 0) || record.handler ? (
              <div style={{ margin: 0, paddingLeft: 24, display: 'flex', flexDirection: 'column', gap: 10 }}>
                {record.handler && (
                  <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                    <strong>{t('plugins.common.handler', undefined, 'Handler')}: </strong>
                    <UIText style={{ fontFamily: token.fontFamilyCode, fontSize: 12, overflowWrap: 'anywhere' }}>{record.handler}</UIText>
                  </div>
                )}
                {record.flags && record.flags.length > 0 && (
                  <div>
                    <UITitle level={5}>{t('plugins.common.flags', undefined, 'Flags')}</UITitle>
                    {record.flags.map((flag: any) => (
                      <div key={flag.name} style={{ marginBottom: 8 }}>
                        <UISpace wrap size={6}>
                          <UIText style={{ fontFamily: token.fontFamilyCode }}>
                            --{flag.name}
                          </UIText>
                          {flag.alias && <UIText color="secondary">(-{flag.alias})</UIText>}
                          {flag.required && <UITag variant="error">{t('plugins.common.required', undefined, 'Required')}</UITag>}
                          <UITag>{flag.type}</UITag>
                          {flag.default !== undefined && (
                            <UITag>
                              {t('plugins.capabilities.defaultValue', { value: typeof flag.default === 'object' ? JSON.stringify(flag.default) : String(flag.default) }, 'Default: {value}')}
                            </UITag>
                          )}
                          {flag.choices && flag.choices.length > 0 && (
                            <UITag>
                              {t('plugins.capabilities.choices', { values: flag.choices.join(', ') }, 'Choices: {values}')}
                            </UITag>
                          )}
                        </UISpace>
                        <div>
                          <UIText color="secondary">{flag.description || '--'}</UIText>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ) : null,
        }}
      />
    </UICard>
  );
}
