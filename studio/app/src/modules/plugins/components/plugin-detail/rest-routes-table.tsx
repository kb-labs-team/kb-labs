import { UITable, UICard, UIText, UITag, UITitle, type UITableColumn, type UITagVariant } from '@kb-labs/studio-ui-kit';
import { useLocale } from '@kb-labs/studio-hooks';
import styles from './rest-routes-table.module.css';

interface RestRoutesTableProps {
  routes: any[];
  basePath?: string;
  apiBasePath?: string;
}

export function RestRoutesTable({ routes, basePath, apiBasePath }: RestRoutesTableProps) {
  const { locale, t } = useLocale();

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
        <UIText className={styles.routePath}>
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
        <UIText className={styles.description}>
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
        <div className={styles.basePathBar}>
          <span>{t('plugins.capabilities.basePath', undefined, 'Base path')}</span>
          <UIText className={styles.basePathCode}>{fullBasePath}</UIText>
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
          <div className={styles.mobileCard}>
            <div className={styles.mobileHeader}>
              <UITag variant={record.method === 'GET' ? 'success' : record.method === 'POST' ? 'info' : record.method === 'DELETE' ? 'error' : 'warning'}>{record.method}</UITag>
              <UIText className={styles.mobileRoutePath}>{fullBasePath}{record.path}</UIText>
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
              <div className={styles.expanded}>
                {(hasHandler || hasTimeout) && (
                  <div className={styles.metaRow}>
                    {hasHandler && (
                      <span>
                        <strong>{t('plugins.common.handler', undefined, 'Handler')}: </strong>
                        <UIText className={styles.handlerCode}>{record.handler}</UIText>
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
                    <UIText className={styles.schemaRef}>
                      {formatSchemaRef(record.input)}
                    </UIText>
                  </div>
                )}
                {hasOutput && (
                  <div>
                    <UITitle level={5}>{t('plugins.capabilities.response', undefined, 'Response')}</UITitle>
                    <UIText className={styles.schemaRef}>
                      {formatSchemaRef(record.output)}
                    </UIText>
                  </div>
                )}
                {hasErrors && (
                  <div>
                    <UITitle level={5}>{t('plugins.capabilities.errorResponses', undefined, 'Error Responses')}</UITitle>
                    {record.errors.map((error: any, idx: number) => (
                      <div key={idx} className={styles.errorRow}>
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
