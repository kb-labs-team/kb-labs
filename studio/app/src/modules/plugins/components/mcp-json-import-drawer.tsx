/**
 * @module @kb-labs/studio-app/modules/plugins/components/mcp-json-import-drawer
 *
 * Reusable Cursor/Claude/VS Code `mcp.json` preview & import drawer
 * (ADR-0069 / S-438). Never echoes rejected plaintext secrets.
 */

import * as React from 'react';
import {
  UIAlert,
  UIButton,
  UIDrawer,
  UIField,
  UIInputTextArea,
  UIMessage,
  UITag,
} from '@kb-labs/studio-ui-kit';
import {
  useImportMcpJson,
  usePreviewMcpJsonImport,
  type PlatformMcpJsonImportPreview,
  type PlatformMcpScope,
} from '@kb-labs/studio-data-client';
import { useLocale } from '@kb-labs/studio-hooks';
import { useDataSources } from '@/providers/data-sources-provider';

export interface McpJsonImportDrawerProps {
  open: boolean;
  scope: PlatformMcpScope;
  projectId?: string | null;
  onClose: () => void;
  onImported?: (count: number) => void;
}

const EXAMPLE_MCP_JSON = `{
  "mcpServers": {
    "figma": {
      "type": "http",
      "url": "https://mcp.figma.com/mcp",
      "auth": { "type": "oauth" }
    }
  }
}`;

export function McpJsonImportDrawer({
  open,
  scope,
  projectId,
  onClose,
  onImported,
}: McpJsonImportDrawerProps) {
  const { t } = useLocale();
  const sources = useDataSources();
  const previewMutation = usePreviewMcpJsonImport(sources.platform);
  const importMutation = useImportMcpJson(sources.platform);

  const [jsonText, setJsonText] = React.useState('');
  const [preview, setPreview] = React.useState<PlatformMcpJsonImportPreview | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (!open) {
      setPreview(null);
      setError(null);
    }
  }, [open]);

  const handleFileChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) {
      return;
    }
    try {
      const content = await file.text();
      setJsonText(content);
      setPreview(null);
      setError(null);
    } catch {
      setError(t('admin.mcp.importReadError', undefined, 'Could not read the selected file.'));
    }
  };

  const handlePreview = async () => {
    setError(null);
    if (!jsonText.trim()) {
      setError(t('admin.mcp.importEmpty', undefined, 'Paste mcp.json content or select a JSON file.'));
      return;
    }
    try {
      const res = await previewMutation.mutateAsync({
        scope,
        projectId: scope === 'platform' ? null : projectId,
        json: jsonText,
      });
      setPreview(res);
    } catch (err) {
      setPreview(null);
      setError(err instanceof Error ? err.message : t('admin.mcp.importPreviewError', undefined, 'Failed to preview mcp.json.'));
    }
  };

  const handleImport = async () => {
    setError(null);
    try {
      const res = await importMutation.mutateAsync({
        scope,
        projectId: scope === 'platform' ? null : projectId,
        json: jsonText,
      });
      if (res.imported.length > 0) {
        UIMessage.success(
          t(
            'admin.mcp.importSuccess',
            { count: res.imported.length },
            `Imported ${res.imported.length} MCP server(s).`,
          ),
        );
        onImported?.(res.imported.length);
        onClose();
        return;
      }
      setPreview({ format: res.format, entries: [], issues: res.issues });
      setError(t('admin.mcp.importNothingImported', undefined, 'No valid MCP servers could be imported.'));
    } catch (err) {
      setError(err instanceof Error ? err.message : t('admin.mcp.importError', undefined, 'Failed to import mcp.json.'));
    }
  };

  const canImport = Boolean(preview && preview.entries.length > 0);

  return (
    <UIDrawer
      open={open}
      onClose={onClose}
      title={t('admin.mcp.importTitle', undefined, 'Import from mcp.json')}
      width={560}
      footer={
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <UIButton onClick={onClose}>
            {t('common.cancel', undefined, 'Cancel')}
          </UIButton>
          <UIButton
            onClick={() => void handlePreview()}
            loading={previewMutation.isPending}
          >
            {t('admin.mcp.importPreviewBtn', undefined, 'Preview')}
          </UIButton>
          <UIButton
            variant="primary"
            disabled={!canImport}
            loading={importMutation.isPending}
            onClick={() => void handleImport()}
          >
            {t('admin.mcp.importConfirmBtn', { count: preview?.entries.length ?? 0 }, 'Import')}
          </UIButton>
        </div>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        <p style={{ margin: 0, fontSize: 13, color: 'var(--text-secondary)' }}>
          {t(
            'admin.mcp.importDescription',
            undefined,
            'Supports Cursor/Claude ({ mcpServers }) and VS Code ({ servers }) formats. Plaintext secrets are rejected automatically without being echoed.',
          )}
        </p>

        <UIField label={t('admin.mcp.importFileLabel', undefined, 'JSON file (optional)')}>
          <input
            type="file"
            accept=".json,application/json"
            onChange={(e) => void handleFileChange(e)}
            aria-label={t('admin.mcp.importFileLabel', undefined, 'JSON file (optional)')}
          />
        </UIField>

        <UIField label={t('admin.mcp.importTextareaLabel', undefined, 'mcp.json contents')}>
          <UIInputTextArea
            rows={10}
            value={jsonText}
            onChange={(e) => {
              setJsonText(e.target.value);
              setPreview(null);
            }}
            placeholder={EXAMPLE_MCP_JSON}
          />
        </UIField>

        {error && <UIAlert variant="error" showIcon message={error} />}

        {preview && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            {preview.entries.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)' }}>
                  {t(
                    'admin.mcp.importReadyHeading',
                    { count: preview.entries.length, format: preview.format ?? 'json' },
                    `Ready to import (${preview.entries.length}) · ${preview.format ?? 'json'}`,
                  )}
                </div>
                {preview.entries.map((entry) => (
                  <div
                    key={entry.id}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      padding: '8px 12px',
                      border: '1px solid var(--border-primary)',
                      borderRadius: 8,
                    }}
                  >
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontSize: 13, fontWeight: 500 }}>{entry.name}</div>
                      <div style={{ fontSize: 12, color: 'var(--text-tertiary)', overflowWrap: 'anywhere' }}>
                        {entry.id} · {entry.url ?? entry.command}
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                      <UITag>{entry.transport.toUpperCase()}</UITag>
                      {entry.auth?.type === 'oauth' && <UITag>OAuth 2.1</UITag>}
                    </div>
                  </div>
                ))}
              </div>
            )}

            {preview.issues.length > 0 && (
              <UIAlert
                variant="warning"
                showIcon
                message={t(
                  'admin.mcp.importIssuesTitle',
                  { count: preview.issues.length },
                  `${preview.issues.length} issue(s) found`,
                )}
                description={
                  <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                    {preview.issues.map((issue, idx) => (
                      <li key={`${issue.serverId ?? 'root'}-${issue.field ?? idx}`}>
                        {issue.serverId ? <strong>{issue.serverId}: </strong> : null}
                        {t(`plugins.mcpImport.issues.${issue.code}`, undefined, issue.message)}
                      </li>
                    ))}
                  </ul>
                }
              />
            )}
          </div>
        )}
      </div>
    </UIDrawer>
  );
}
