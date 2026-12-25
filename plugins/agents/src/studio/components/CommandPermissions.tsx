import React, { useState } from 'react';
import {
  UIAlert, UIButton, UIEmptyState, UIForm, UIFormItem, UIInput, UIList, UIListItem,
  UISkeleton, UIStack, UITypographyText, useData, useMutateData, usePluginI18n,
} from '@kb-labs/sdk/studio';
import type { ProjectToolApproval } from '../../contracts/index.js';
import { SettingsPanel, inlineCodeStyle, settingsPanelHeaderStyle, settingsPanelTitleStyle } from './SettingsPanel';

const endpoint = '/v1/plugins/agents/settings/tool-approvals';

export function CommandPermissions() {
  const { t } = usePluginI18n('@kb-labs/agents');
  const list = useData<{ approvals: ProjectToolApproval[] }>(endpoint, { retry: false, staleTime: 0 });
  const add = useMutateData<Pick<ProjectToolApproval, 'command' | 'cwd'>>(endpoint);
  const revoke = useMutateData<string>(id => endpoint + '/' + encodeURIComponent(id), {
    method: 'DELETE', mapBody: () => undefined,
  });
  const [command, setCommand] = useState('');
  const [directory, setDirectory] = useState('.');
  const [error, setError] = useState('');
  const busy = add.isLoading || revoke.isLoading;

  async function update(id?: string) {
    setError('');
    try {
      if (id) {
        await revoke.mutateAsync(id);
      } else {
        await add.mutateAsync({ command: command.trim(), cwd: directory.trim() || '.' });
        setCommand('');
      }
      await list.refetch();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('commands.updateError', undefined, 'Could not update command permissions.'));
    }
  }

  return (
    <UIStack spacing={4}>
      <SettingsPanel>
        <UIStack spacing={3}>
          <div style={settingsPanelHeaderStyle}>
            <h2 style={settingsPanelTitleStyle}>{t('commands.addTitle', undefined, 'Add command permission')}</h2>
            <UITypographyText type="secondary">
              {t('commands.intro', undefined, 'Allow routine commands across chats in this project. Each permission matches the exact command and working directory.')}
            </UITypographyText>
          </div>
          <UIForm layout="vertical">
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'flex-start' }}>
              <div style={{ flex: '2 1 260px', minWidth: 0 }}>
                <UIFormItem label={t('commands.exactCommand', undefined, 'Exact command')} htmlFor="agent-command">
                  <UIInput id="agent-command" value={command} onChange={setCommand} disabled={busy} placeholder="git status --short" />
                </UIFormItem>
              </div>
              <div style={{ flex: '1 1 160px', minWidth: 0 }}>
                <UIFormItem label={t('commands.workingDirectory', undefined, 'Working directory')} htmlFor="agent-command-directory">
                  <UIInput id="agent-command-directory" value={directory} onChange={setDirectory} disabled={busy} placeholder="." />
                </UIFormItem>
              </div>
            </div>
            <UITypographyText type="secondary" style={{ display: 'block', marginBottom: 12 }}>
              {t('commands.hintBefore', undefined, 'Use a project-relative directory or ')}
              <code style={inlineCodeStyle}>.</code>
              {t('commands.hintAfter', undefined, ' for the project root. Wildcards and risky commands cannot be saved.')}
            </UITypographyText>
            <UIButton variant="primary" disabled={!command.trim() || busy || list.isError || list.isLoading}
              onClick={() => void update()}>{t('commands.add', undefined, 'Add permission')}</UIButton>
          </UIForm>
          {error && <UIAlert variant="error" showIcon message={error} />}
        </UIStack>
      </SettingsPanel>

      <SettingsPanel>
        <UIStack spacing={3}>
          <h2 style={settingsPanelTitleStyle}>{t('commands.savedTitle', undefined, 'Saved permissions')}</h2>
          {list.isLoading ? <UISkeleton active lines={3} /> : list.isError ? <UIAlert variant="error" showIcon
            message={list.error?.message ?? t('commands.loadError', undefined, 'Could not load permissions')}
            action={<UIButton onClick={() => void list.refetch()}>{t('common.retry', undefined, 'Retry')}</UIButton>} />
            : !list.data?.approvals?.length ? (
              <UIEmptyState
                title={t('commands.empty', undefined, 'No saved command permissions yet')}
                description={t('commands.emptyDescription', undefined, 'Saved permissions let the agent run routine exact commands in this project without asking in every chat. Add one above or choose Allow for project during a run.')}
                style={{ padding: '24px 16px' }}
              />
            ) : <UIList dataSource={list.data.approvals} renderItem={item =>
              <UIListItem actions={[<UIButton key="revoke" size="small" danger disabled={busy}
                aria-label={t('commands.revokeAria', { command: item.command, cwd: item.cwd }, 'Revoke ' + item.command + ' in ' + item.cwd)}
                onClick={() => void update(item.id)}>{t('commands.revoke', undefined, 'Revoke')}</UIButton>]}>
                <div style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                  <code style={{ fontFamily: 'var(--font-mono, monospace)', fontSize: 13, color: 'var(--text-primary)', whiteSpace: 'pre-wrap' }}>{item.command}</code>
                  <div style={{ marginTop: 2 }}>
                    <UITypographyText type="secondary" style={{ fontFamily: 'var(--font-mono, monospace)', fontSize: 12 }}>{item.cwd}</UITypographyText>
                  </div>
                </div>
              </UIListItem>} />}
        </UIStack>
      </SettingsPanel>
    </UIStack>
  );
}
