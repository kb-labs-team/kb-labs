import React, { useState } from 'react';
import {
  UIAlert, UIButton, UIEmptyState, UIForm, UIFormItem, UIInput, UIList, UIListItem,
  UISkeletonList, UIStack, UITypographyText, useData, useMutateData, usePluginI18n,
} from '@kb-labs/sdk/studio';
import type { ProjectToolApproval } from '../../contracts/index.js';
import { SettingsPanel, inlineCodeStyle, settingsPanelHeaderStyle, settingsPanelTitleStyle } from './SettingsPanel';
import styles from './CommandPermissions.module.css';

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

  function extractReason(cause: unknown): string | undefined {
    if (!cause || typeof cause !== 'object') { return undefined; }
    const direct = (cause as { details?: { reason?: unknown } }).details?.reason;
    if (typeof direct === 'string') { return direct; }
    const nested = (cause as { error?: { details?: { reason?: unknown } } }).error?.details?.reason;
    return typeof nested === 'string' ? nested : undefined;
  }

  function formatCommandError(cause: unknown): string {
    const reason = extractReason(cause);
    if (reason === 'invalid_read_only_command') {
      return t('commands.invalidReadOnlyError', undefined, 'Only exact read-only commands such as git status or git diff --stat can be saved. Remove wildcards and arbitrary arguments.');
    }
    if (reason === 'invalid_working_directory') {
      return t('commands.invalidCwdError', undefined, 'Choose an existing directory relative to the project root, or use . for the root.');
    }
    if (reason === 'missing_command_input') {
      return t('commands.emptyInputError', undefined, 'Enter an exact command and a project-relative directory.');
    }
    if (reason === 'database_unavailable') {
      return t('commands.dbUnavailableError', undefined, 'Project command permissions are unavailable. Configure a document database.');
    }
    const raw = cause instanceof Error ? cause.message : '';
    if (/only exact bounded read-only commands/i.test(raw)) {
      return t('commands.invalidReadOnlyError', undefined, 'Only exact read-only commands such as git status or git diff --stat can be saved. Remove wildcards and arbitrary arguments.');
    }
    if (/choose an existing directory inside the project|must be relative to the project root/i.test(raw)) {
      return t('commands.invalidCwdError', undefined, 'Choose an existing directory relative to the project root, or use . for the root.');
    }
    if (/enter an exact command and a project-relative directory/i.test(raw)) {
      return t('commands.emptyInputError', undefined, 'Enter an exact command and a project-relative directory.');
    }
    return t('commands.updateError', undefined, 'Could not update command permissions.');
  }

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
      setError(formatCommandError(cause));
    }
  }

  return (
    <UIStack spacing={4}>
      <SettingsPanel>
        <UIStack spacing={3}>
          <div style={settingsPanelHeaderStyle}>
            <h2 style={settingsPanelTitleStyle}>{t('commands.addTitle', undefined, 'Add command permission')}</h2>
            <UITypographyText type="secondary">
              {t('commands.intro', undefined, 'Your saved read-only commands across chats in this project. Each permission matches the exact command and working directory.')}
            </UITypographyText>
          </div>
          <UIForm layout="vertical">
            <div className={styles.formRow}>
              <div className={styles.commandCol}>
                <UIFormItem label={t('commands.exactCommand', undefined, 'Exact command')} htmlFor="agent-command">
                  <UIInput id="agent-command" value={command} onChange={setCommand} disabled={busy} placeholder="git diff --stat" />
                </UIFormItem>
              </div>
              <div className={styles.cwdCol}>
                <UIFormItem label={t('commands.workingDirectory', undefined, 'Working directory')} htmlFor="agent-command-directory">
                  <UIInput id="agent-command-directory" value={directory} onChange={setDirectory} disabled={busy} placeholder="." />
                </UIFormItem>
              </div>
            </div>
            <UITypographyText type="secondary" className={styles.hintText}>
              {t('commands.hintBefore', undefined, 'Use a project-relative directory or ')}
              <code style={inlineCodeStyle}>.</code>
              {t('commands.hintAfter', undefined, ' for the project root. Wildcards and risky commands cannot be saved.')}
            </UITypographyText>
            <UIButton
              variant="primary"
              className={styles.primaryAction}
              disabled={!command.trim() || busy || list.isError || list.isLoading}
              onClick={() => void update()}
            >
              {t('commands.add', undefined, 'Add permission')}
            </UIButton>
          </UIForm>
          {error && <UIAlert variant="error" showIcon message={error} />}
        </UIStack>
      </SettingsPanel>

      <SettingsPanel>
        <UIStack spacing={3}>
          <h2 style={settingsPanelTitleStyle}>{t('commands.savedTitle', undefined, 'Your saved permissions')}</h2>
          {list.isLoading ? <UISkeletonList rows={3} trailing="badge" compact /> : list.isError ? <UIAlert variant="error" showIcon
            message={t('commands.loadError', undefined, 'Could not load permissions')}
            action={<UIButton onClick={() => void list.refetch()}>{t('common.retry', undefined, 'Retry')}</UIButton>} />
            : !list.data?.approvals?.length ? (
              <UIEmptyState
                title={t('commands.empty', undefined, 'No saved command permissions yet')}
                description={t('commands.emptyDescription', undefined, 'Saved permissions let the agent run routine exact commands in this project without asking in every chat. Add one above or choose Allow for project during a run.')}
                className={styles.emptyState}
              />
            ) : <UIList dataSource={list.data.approvals} renderItem={item =>
              <UIListItem actions={[<UIButton key="revoke" size="small" danger disabled={busy}
                aria-label={t('commands.revokeAria', { command: item.command, cwd: item.cwd }, 'Revoke ' + item.command + ' in ' + item.cwd)}
                onClick={() => void update(item.id)}>{t('commands.revoke', undefined, 'Revoke')}</UIButton>]}>
                <div className={styles.itemBody}>
                  <code className={styles.commandCode}>{item.command}</code>
                  <div className={styles.cwdWrap}>
                    <UITypographyText type="secondary" className={styles.cwdText}>
                      {item.cwd === '.' ? t('commands.projectRoot', undefined, 'Project root (.)') : item.cwd}
                    </UITypographyText>
                  </div>
                </div>
              </UIListItem>} />}
        </UIStack>
      </SettingsPanel>
    </UIStack>
  );
}
