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
import styles from './mcp-json-import-drawer.module.css';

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
  const fileInputRef = React.useRef<HTMLInputElement | null>(null);

  const [jsonText, setJsonText] = React.useState('');
  const [selectedFileName, setSelectedFileName] = React.useState<string | null>(null);
  const [preview, setPreview] = React.useState<PlatformMcpJsonImportPreview | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (!open) {
      setPreview(null);
      setError(null);
      setSelectedFileName(null);
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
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
      setSelectedFileName(file.name);
      setPreview(null);
      setError(null);
    } catch {
      setError(t('admin.mcp.importReadError', undefined, 'Could not read the selected file.'));
    }
  };

  const handleClearFile = () => {
    setSelectedFileName(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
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
        <div className={styles.footer}>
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
      <div className={styles.body}>
        <p className={styles.description}>
          {t(
            'admin.mcp.importDescription',
            undefined,
            'Supports Cursor/Claude (mcpServers) and VS Code (servers) formats. Plaintext secrets are rejected automatically without being echoed.',
          )}
        </p>

        <UIField label={t('admin.mcp.importFileLabel', undefined, 'JSON file (optional)')}>
          <div className={styles.fileRow}>
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,application/json"
              className={styles.hiddenFileInput}
              onChange={(e) => void handleFileChange(e)}
              aria-label={t('admin.mcp.importFileLabel', undefined, 'JSON file (optional)')}
            />
            <UIButton
              size="small"
              onClick={() => fileInputRef.current?.click()}
            >
              {t('admin.mcp.importChooseFile', undefined, 'Choose JSON file')}
            </UIButton>
            {selectedFileName ? (
              <>
                <span className={styles.fileName}>{selectedFileName}</span>
                <UIButton size="small" variant="text" onClick={handleClearFile}>
                  {t('admin.mcp.importClearFile', undefined, 'Clear')}
                </UIButton>
              </>
            ) : (
              <span className={styles.fileEmpty}>
                {t('admin.mcp.importNoFile', undefined, 'No file selected')}
              </span>
            )}
          </div>
        </UIField>

        <UIField label={t('admin.mcp.importTextareaLabel', undefined, 'mcp.json contents')}>
          <UIInputTextArea
            rows={10}
            className={styles.jsonInput}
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
          <div className={styles.previewSection} data-testid="mcp-import-preview-list">
            {preview.entries.length > 0 && (
              <div className={styles.previewGroup}>
                <div className={styles.previewHeading}>
                  {t(
                    'admin.mcp.importReadyHeading',
                    { count: preview.entries.length, format: preview.format ?? 'json' },
                    `Ready to import (${preview.entries.length}) · ${preview.format ?? 'json'}`,
                  )}
                </div>
                {preview.entries.map((entry) => (
                  <div key={entry.id} className={styles.previewCard}>
                    <div className={styles.previewCardInfo}>
                      <div className={styles.previewCardName}>{entry.name}</div>
                      <div className={styles.previewCardMeta}>
                        {entry.id} · {entry.url ?? entry.command}
                      </div>
                    </div>
                    <div className={styles.previewBadges}>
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
                  <ul className={styles.issuesList}>
                    {preview.issues.map((issue, idx) => (
                      <li key={`${issue.serverId ?? 'root'}-${issue.field ?? idx}`}>
                        {issue.serverId ? <code className={styles.issueCode}>{issue.serverId}</code> : null}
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
