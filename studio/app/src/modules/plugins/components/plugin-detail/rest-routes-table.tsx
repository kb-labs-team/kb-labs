import { UITable, UICard, UIText, UITag, UITitle, useUITheme, type UITableColumn, type UITagVariant } from '@kb-labs/studio-ui-kit';
import { useLocale } from '@kb-labs/studio-hooks';

interface RestRoutesTableProps {
  routes: any[];
  basePath?: string;
  apiBasePath?: string;
}

export function RestRoutesTable({ routes, basePath, apiBasePath }: RestRoutesTableProps) {
  const { locale, t } = useLocale();
  const { token } = useUITheme();

  // Combine API base path with plugin base path, avoiding duplicate /v1
  const fullBasePath =
    apiBasePath && basePath
      ? basePath.startsWith('/v1')
        ? apiBasePath + basePath.slice(3) // Remove /v1 from plugin basePath if API already has /api/v1
        : apiBasePath + basePath
      : basePath || '';

  const columns: UITableColumn<any>[] = [
    {
      title: t('plugins.capabilities.method', undefined, 'Method'),
      dataIndex: 'method',
      key: 'method',
      width: 78,
      render: (method) => {
        const variants: Record<string, UITagVariant> = {
          GET: 'success',
          POST: 'info',
          PUT: 'warning',
          PATCH: 'warning',
          DELETE: 'error',
        };
        return <UITag variant={variants[method] || 'default'}>{method}</UITag>;
      },
    },
    {
      title: t('plugins.capabilities.path', undefined, 'Path'),
      dataIndex: 'path',
      key: 'path',
      width: '38%',
      render: (path) => (
        <UIText style={{ fontFamily: token.fontFamilyCode, fontSize: 12, overflowWrap: 'anywhere', wordBreak: 'break-word' }}>
          {fullBasePath}
          {path}
        </UIText>
      ),
    },
    {
      title: t('plugins.common.description', undefined, 'Description'),
      dataIndex: 'description',
      key: 'description',
      render: (desc) => (
        <UIText style={{ fontSize: 12.5, overflowWrap: 'anywhere', wordBreak: 'break-word' }}>
          {typeof desc === 'string' ? desc : desc ? JSON.stringify(desc) : '--'}
        </UIText>
      ),
    },
  ];

  const formatSchemaRef = (schema: any): string => {
    if (!schema) {
      return '--';
    }
    if (typeof schema === 'string') {
      return schema;
    }
    if ('$ref' in schema) {
      return schema.$ref;
    }
    if ('zod' in schema) {
      return schema.zod;
    }
    return JSON.stringify(schema);
  };

  return (
    <UICard styles={{ body: { padding: 0 } }}>
      {fullBasePath && (
        <div
          style={{
            padding: '10px 16px',
            borderBottom: '1px solid var(--border-hairline, var(--border-primary))',
            fontSize: 12.5,
            color: 'var(--text-secondary)',
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            flexWrap: 'wrap',
          }}
        >
          <span>{t('plugins.capabilities.basePath', undefined, 'Base path')}</span>
          <UIText style={{ fontFamily: token.fontFamilyCode, fontSize: 12.5 }}>
            {fullBasePath}
          </UIText>
        </div>
      )}
      <UITable
        columns={columns}
        dataSource={routes}
        rowKey={(record) => `${record.method} ${record.path}`}
        size="small"
        tableLayout="fixed"
        scroll={{}}
        pagination={false}
        mobileCardRender={(record: any) => (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <UITag variant={record.method === 'GET' ? 'success' : record.method === 'POST' ? 'info' : record.method === 'DELETE' ? 'error' : 'warning'}>{record.method}</UITag>
              <UIText style={{ fontFamily: token.fontFamilyCode, fontSize: 12.5, overflowWrap: 'anywhere' }}>{fullBasePath}{record.path}</UIText>
            </div>
            {record.description && (
              <UIText variant="body-sm" color="secondary">{typeof record.description === 'string' ? record.description : JSON.stringify(record.description)}</UIText>
            )}
          </div>
        )}
        expandable={{
          columnWidth: 36,
          expandedRowRender: (record) => {
            const hasInput = record.input;
            const hasOutput = record.output;
            const hasErrors = record.errors && record.errors.length > 0;
            const hasHandler = Boolean(record.handler);
            const hasTimeout = Boolean(record.timeoutMs);

            if (!hasInput && !hasOutput && !hasErrors && !hasHandler && !hasTimeout) {
              return null;
            }

            return (
              <div style={{ margin: 0, paddingLeft: 24, display: 'flex', flexDirection: 'column', gap: 12 }}>
                {(hasHandler || hasTimeout) && (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px 20px', fontSize: 12, color: 'var(--text-secondary)' }}>
                    {hasHandler && (
                      <span>
                        <strong>{t('plugins.common.handler', undefined, 'Handler')}: </strong>
                        <UIText style={{ fontFamily: token.fontFamilyCode, fontSize: 12, overflowWrap: 'anywhere' }}>{record.handler}</UIText>
                      </span>
                    )}
                    {hasTimeout && (
                      <span>
                        <strong>{t('plugins.capabilities.timeout', undefined, 'Timeout')}: </strong>
                        {`${Number(record.timeoutMs).toLocaleString(locale)} ${t('plugins.capabilities.ms', undefined, 'ms')}`}
                      </span>
                    )}
                  </div>
                )}
                {hasInput && (
                  <div>
                    <UITitle level={5}>
                      {record.method === 'GET' ? t('plugins.capabilities.queryParameters', undefined, 'Query Parameters') : t('plugins.capabilities.requestBody', undefined, 'Request Body')}
                    </UITitle>
                    <UIText style={{ fontFamily: token.fontFamilyCode, overflowWrap: 'anywhere' }}>
                      {formatSchemaRef(record.input)}
                    </UIText>
                  </div>
                )}
                {hasOutput && (
                  <div>
                    <UITitle level={5}>{t('plugins.capabilities.response', undefined, 'Response')}</UITitle>
                    <UIText style={{ fontFamily: token.fontFamilyCode, overflowWrap: 'anywhere' }}>
                      {formatSchemaRef(record.output)}
                    </UIText>
                  </div>
                )}
                {hasErrors && (
                  <div>
                    <UITitle level={5}>{t('plugins.capabilities.errorResponses', undefined, 'Error Responses')}</UITitle>
                    {record.errors.map((error: any, idx: number) => (
                      <div key={idx} style={{ marginBottom: 8 }}>
                        <UITag variant="error">{error.code}</UITag>
                        <UIText>{error.message || '--'}</UIText>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          },
          rowExpandable: (record) =>
            !!(record.input || record.output || (record.errors && record.errors.length > 0) || record.handler || record.timeoutMs),
        }}
      />
    </UICard>
  );
}
