import React, { useState } from 'react';
import {
  UIAlert, UIButton, UIEmptyState, UIForm, UIFormItem, UIInput, UIList, UIListItem,
  UISkeleton, UIStack, UITypographyText, useData, useMutateData, usePluginI18n,
} from '@kb-labs/sdk/studio';
import type { ProjectToolApproval } from '../../contracts/index.js';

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

  return <UIStack spacing={3}>
    <UITypographyText>
      {t('commands.intro', undefined, 'Allow routine commands across chats in this project. Each permission matches the exact command and working directory.')}
    </UITypographyText>
    <UITypographyText type="secondary">
      {t('commands.hint', undefined, 'Use a project-relative directory or . for the project root. Wildcards and risky commands cannot be saved.')}
    </UITypographyText>
    <UIForm layout="vertical">
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'baseline' }}>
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
      <UIButton variant="primary" disabled={!command.trim() || busy || list.isError || list.isLoading}
        onClick={() => void update()}>{t('commands.add', undefined, 'Add permission')}</UIButton>
    </UIForm>
    {error && <UIAlert variant="error" showIcon message={error} />}
    {list.isLoading ? <UISkeleton active lines={3} /> : list.isError ? <UIAlert variant="error" showIcon
      message={list.error?.message ?? t('commands.loadError', undefined, 'Could not load permissions')}
      action={<UIButton onClick={() => void list.refetch()}>{t('common.retry', undefined, 'Retry')}</UIButton>} />
      : !list.data?.approvals?.length ? <UIEmptyState title={t('commands.empty', undefined, 'No saved commands')} />
        : <UIList dataSource={list.data.approvals} renderItem={item =>
          <UIListItem actions={[<UIButton key="revoke" size="small" danger disabled={busy}
            aria-label={t('commands.revokeAria', { command: item.command, cwd: item.cwd }, 'Revoke ' + item.command + ' in ' + item.cwd)}
            onClick={() => void update(item.id)}>{t('commands.revoke', undefined, 'Revoke')}</UIButton>]}>
            <div style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
              <code style={{ whiteSpace: 'pre-wrap' }}>{item.command}</code>
              <div><UITypographyText type="secondary">{item.cwd}</UITypographyText></div>
            </div>
          </UIListItem>} />}
  </UIStack>;
}
