import React, { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  UIButton, UIFlex, UIIcon, UIInput, UISwitch, UITypographyText, UITabs, UIList, UIListItem,
  UIListItemMeta, UIStack, UIForm, UIFormItem, UIAlert, UIEmptyState, UISkeletonDetail, UISkeletonList, UIPage, UIPageHeader, UIModal, UIMarkdownEditor, useData, useMutateData, usePluginI18n, useShellBack,
} from '@kb-labs/sdk/studio';
import { WorkspaceMarkdown } from './WorkspaceMarkdown';
import type { ProjectSkill, InstructionFile, EffectiveInstructions } from '../../contracts/index.js';
import { CommandPermissions } from './CommandPermissions';
import {
  SettingsPanel,
  inlineCodeStyle,
  settingsPanelDividerStyle,
  settingsPanelHeaderStyle,
  settingsPanelTitleStyle,
} from './SettingsPanel';
import styles from './AgentProjectSettings.module.css';

const base = '/v1/plugins/agents/settings';

function errorText(error: unknown, fallback = 'Request failed') { return error instanceof Error ? error.message : fallback; }

function skillMarkdown(content: string) {
  return content.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '').trimStart();
}

export function useProjectSkills() {
  return useData<{ skills: ProjectSkill[] }>(base + '/skills', { staleTime: 15000, retry: false });
}

const VALID_SECTIONS = new Set(['skills', 'instructions', 'commands']);

export function AgentProjectSettings({ onBack, section, onSection }: {
  onBack: () => void; section: string; onSection: (value: string) => void;
}) {
  const { t } = usePluginI18n('@kb-labs/agents');
  const navigate = useNavigate();
  useShellBack({ onBack, label: t('settings.backToChat', undefined, 'Back to chat') });
  const activeSection = VALID_SECTIONS.has(section) ? section : 'skills';
  return (
    <UIPage width="narrow">
      <UIPageHeader
        title={t('settings.title', undefined, 'Agent settings')}
        description={t('settings.description', undefined, 'Skills, instructions, and command permissions for the selected project.')}
        tabs={
          <UITabs activeKey={activeSection} onChange={onSection} items={[
            { key: 'skills', label: t('settings.tabSkills', undefined, 'Skills'), children: <SkillsSettings /> },
            { key: 'instructions', label: t('settings.tabInstructions', undefined, 'Instructions'), children: <InstructionsSettings /> },
            { key: 'commands', label: t('settings.tabCommands', undefined, 'Command permissions'), children: <CommandPermissions /> },
          ]} />
        }
      />
      <SettingsPanel className={styles.platformPanel}>
        <UIStack spacing={2}>
          <div style={settingsPanelHeaderStyle}>
            <h2 style={settingsPanelTitleStyle}>
              {t('settings.platformMcpTitle', undefined, 'Platform MCP & external agents')}
            </h2>
            <UITypographyText type="secondary">
              {t('settings.platformMcpDescription', undefined, 'MCP servers and external agent connections are managed at the platform level.')}
            </UITypographyText>
          </div>
          <UIFlex gap={2} wrap="wrap">
            <UIButton
              size="sm"
              variant="default"
              icon={<UIIcon name="plug" size="xs" />}
              onClick={() => navigate('/admin/platform/mcp')}
            >
              {t('settings.openPlatformMcp', undefined, 'MCP servers')}
            </UIButton>
            <UIButton
              size="sm"
              variant="default"
              icon={<UIIcon name="LinkOutlined" size="xs" />}
              onClick={() => navigate('/admin/platform/mcp?tab=connect')}
            >
              {t('settings.openConnectExternal', undefined, 'Connect external agent')}
            </UIButton>
          </UIFlex>
        </UIStack>
      </SettingsPanel>
    </UIPage>
  );
}

function SkillsSettings() {
  const { t } = usePluginI18n('@kb-labs/agents');
  const skills = useProjectSkills();
  const update = useMutateData<{ name: string; enabled: boolean }>(
    input => base + '/skills/' + encodeURIComponent(input.name),
    { method: 'PUT', mapBody: input => ({ enabled: input.enabled }) });
  const [selected, setSelected] = useState<string | null>(null);
  const detail = useData<{ skill: ProjectSkill }>(base + '/skills/' + encodeURIComponent(selected ?? ''), { enabled: !!selected, retry: false });
  const [error, setError] = useState('');
  const fallbackErr = t('common.requestFailed', undefined, 'Request failed');
  async function toggle(name: string, enabled: boolean) {
    try { setError(''); await update.mutateAsync({ name, enabled }); await skills.refetch(); } catch (e) { setError(errorText(e, fallbackErr)); }
  }
  return (
    <SettingsPanel>
      <UIStack spacing={3}>
        <UITypographyText type="secondary">
          {t('settings.skillsHint', undefined, 'Enabled skills appear in the composer after typing $.')}
        </UITypographyText>
        {skills.isLoading && <UISkeletonList rows={4} trailing="action" compact />}
        {skills.isError && <UIAlert variant="error" showIcon message={errorText(skills.error, fallbackErr)} action={<UIButton onClick={() => void skills.refetch()}>{t('common.retry', undefined, 'Retry')}</UIButton>} />}
        {!skills.isLoading && !skills.isError && !skills.data?.skills?.length && (
          <UIEmptyState
            title={t('settings.skillsEmpty', undefined, 'No project skills yet')}
            className={styles.emptyState}
          >
            <UITypographyText type="secondary" className={styles.emptyDescription}>
              {t('settings.skillsEmptyBefore', undefined, 'Add reusable instructions in ')}
              <code style={inlineCodeStyle}>.agents/skills/&lt;name&gt;/SKILL.md</code>
              {t('settings.skillsEmptyAfter', undefined, ' in this project, then enable them here to invoke with ')}
              <code style={inlineCodeStyle}>$</code>
              {'.'}
            </UITypographyText>
          </UIEmptyState>
        )}
        {!!skills.data?.skills.length && <UIList dataSource={skills.data.skills} renderItem={skill => <UIListItem actions={[
          <UIButton key="view" size="small" variant="text" aria-label={t('settings.skillsViewAria', { name: skill.name }, 'View skill ' + skill.name)} onClick={() => setSelected(skill.name)}>{t('settings.skillsView', undefined, 'View')}</UIButton>,
          <UISwitch key="enabled" aria-label={t('settings.skillsEnableAria', { name: skill.name }, 'Enable ' + skill.name)} checked={skill.enabled} disabled={update.isLoading} onChange={enabled => void toggle(skill.name, enabled)} />,
        ]}>
          <UIListItemMeta title={skill.name} description={skill.description} />
        </UIListItem>} />}
        <UIModal open={!!selected} title={selected ? t('settings.skillContentTitle', { name: selected }, selected + ' · Skill content') : t('settings.skillContentFallback', undefined, 'Skill content')} width="large"
          onCancel={() => setSelected(null)} footer={<UIButton autoFocus onClick={() => setSelected(null)}>{t('common.close', undefined, 'Close')}</UIButton>}>
          {detail.isLoading ? <UISkeletonDetail variant="document" /> : detail.isError ? <UIAlert variant="error" message={errorText(detail.error, fallbackErr)} />
            : <WorkspaceMarkdown content={skillMarkdown(detail.data?.skill.content ?? '')} style={{ padding: 0 }} />}
        </UIModal>
        {error && <UIAlert variant="error" showIcon message={error} />}
      </UIStack>
    </SettingsPanel>
  );
}

function InstructionsSettings() {
  const { t } = usePluginI18n('@kb-labs/agents');
  const files = useData<{ files: InstructionFile[] }>(base + '/instructions', { retry: false });
  const [path, setPath] = useState('');
  const [content, setContent] = useState('');
  const [editing, setEditing] = useState(false);
  const [effectivePath, setEffectivePath] = useState<string | null>(null);
  const [directory, setDirectory] = useState('');
  const file = useData<InstructionFile>(base + '/instructions/file', { enabled: !!path, params: { path }, retry: false });
  const effective = useData<EffectiveInstructions>(base + '/instructions/effective', { enabled: effectivePath !== null, params: { path: effectivePath ?? '' }, retry: false });
  const save = useMutateData<{ path: string; content: string }>(base + '/instructions/file', 'PUT');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const fallbackErr = t('common.requestFailed', undefined, 'Request failed');
  useEffect(() => { if (file.data?.path === path) { setContent(file.data.content ?? ''); } }, [file.data, path]);
  async function saveFile() {
    try {
      await save.mutateAsync({ path, content });
      await file.refetch(); await files.refetch();
      if (effectivePath !== null) { await effective.refetch(); }
      setEditing(false); setError(''); setNotice(t('settings.instructionsSaved', undefined, 'Instructions saved'));
    }
    catch (e) { setError(errorText(e, fallbackErr)); }
  }
  function selectFile(item: InstructionFile) {
    if (editing) { return; }
    setPath(item.path); setDirectory(item.path.includes('/') ? item.path.slice(0, item.path.lastIndexOf('/')) : '');
    setEffectivePath(null); setNotice(''); setError('');
  }
  return (
    <UIStack spacing={4}>
      <SettingsPanel>
        <UIStack spacing={3}>
          <div style={settingsPanelHeaderStyle}>
            <h2 style={settingsPanelTitleStyle}>{t('settings.instructionsTitle', undefined, 'Instruction files')}</h2>
            <UITypographyText type="secondary">
              {t('settings.instructionsHint', undefined, 'Standing rules loaded for the agent in matching project directories.')}
            </UITypographyText>
          </div>
          {files.isLoading && <UISkeletonList rows={3} compact />}
          {files.isError && <UIAlert variant="error" showIcon message={errorText(files.error, fallbackErr)} action={<UIButton onClick={() => void files.refetch()}>{t('common.retry', undefined, 'Retry')}</UIButton>} />}
          {!files.isLoading && !files.isError && !files.data?.files.length && (
            <UIEmptyState
              title={t('settings.instructionsEmpty', undefined, 'No AGENTS.md files found')}
              className={styles.emptyState}
            >
              <UITypographyText type="secondary" className={styles.emptyDescription}>
                {t('settings.instructionsEmptyBefore', undefined, 'Create an ')}
                <code style={inlineCodeStyle}>AGENTS.md</code>
                {t('settings.instructionsEmptyAfter', undefined, ' file in the project root or any subdirectory to give the agent standing rules for that area.')}
              </UITypographyText>
            </UIEmptyState>
          )}
          {!!files.data?.files.length && <UIList dataSource={files.data.files} renderItem={item => <UIListItem actions={[
            <UITypographyText key="tokens" type="secondary">{t('common.tokens', { count: item.tokenEstimate }, '{count, plural, one {# token} other {# tokens}}')}</UITypographyText>,
          ]}><UIButton disabled={editing} variant={path === item.path ? 'default' : 'text'} onClick={() => selectFile(item)}>{item.path}</UIButton></UIListItem>} />}
          {path && (
            <div style={settingsPanelDividerStyle}>
              <UIStack spacing={2}>
                {editing ? <>
                  <UIMarkdownEditor value={content} onChange={setContent} aria-label={t('settings.instructionsAria', undefined, 'Instruction content')} preview="toggle" />
                  <UIStack direction="horizontal" spacing={2}>
                    <UIButton variant="primary" loading={save.isLoading} onClick={() => void saveFile()}>{t('common.save', undefined, 'Save')}</UIButton>
                    <UIButton disabled={save.isLoading} onClick={() => { setContent(file.data?.content ?? ''); setEditing(false); setError(''); }}>{t('common.cancel', undefined, 'Cancel')}</UIButton>
                  </UIStack>
                </> : <>
                  <div><UIButton disabled={file.isLoading || file.isError} onClick={() => { setEditing(true); setNotice(''); }}>{t('common.edit', undefined, 'Edit')}</UIButton></div>
                  {file.isLoading ? <UISkeletonDetail variant="document" /> : file.data && <WorkspaceMarkdown content={file.data.content ?? ''} style={{ padding: 0 }} />}
                </>}
              </UIStack>
            </div>
          )}
          {file.isError && <UIAlert variant="error" message={errorText(file.error, fallbackErr)} />}
          {error && <UIAlert variant="error" message={error} />}
          {notice && <UIAlert variant="success" message={notice} />}
        </UIStack>
      </SettingsPanel>
      <SettingsPanel>
        <UIStack spacing={3}>
          <div style={settingsPanelHeaderStyle}>
            <h2 style={settingsPanelTitleStyle}>{t('settings.effectiveInstructions', undefined, 'Effective instructions')}</h2>
            <UITypographyText type="secondary">
              {t('settings.effectiveInstructionsHint', undefined, 'Preview which instruction files apply when the agent works inside a specific directory.')}
            </UITypographyText>
          </div>
          <UIForm layout="vertical">
            <UIFormItem label={t('settings.instructionsDirLabel', undefined, 'Directory within project')} htmlFor="agent-instruction-directory" className={styles.dirField}>
              <UIInput id="agent-instruction-directory" disabled={editing} value={directory} onChange={setDirectory} placeholder={t('settings.instructionsDirPlaceholder', undefined, 'Project root')} />
            </UIFormItem>
            <UIButton disabled={editing} onClick={() => setEffectivePath(directory)}>{t('settings.effectiveInstructions', undefined, 'Effective instructions')}</UIButton>
          </UIForm>
          {effectivePath !== null && (
            <div style={settingsPanelDividerStyle}>
              <UIStack spacing={2}>
                {effective.isLoading ? <UISkeletonDetail variant="document" /> : effective.isError ? <UIAlert variant="error" message={errorText(effective.error, fallbackErr)} /> : <>
                  <UITypographyText strong>{t('common.tokens', { count: effective.data?.tokenEstimate ?? 0 }, '{count, plural, one {# token} other {# tokens}}')}</UITypographyText>
                  {effective.data?.files.map(item => <UITypographyText key={item.path}>{item.path}</UITypographyText>)}
                  <WorkspaceMarkdown content={effective.data?.content ?? ''} style={{ padding: 0 }} />
                </>}
              </UIStack>
            </div>
          )}
        </UIStack>
      </SettingsPanel>
    </UIStack>
  );
}
