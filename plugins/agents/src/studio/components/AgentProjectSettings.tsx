import React, { useEffect, useState } from 'react';
import {
  UIButton, UICopyButton, UIField, UIFlex, UIInput, UISelect, UIStatusMark, UISwitch, UITag, UITypographyText, UITabs, UIList, UIListItem,
  UIListItemMeta, UIStack, UIForm, UIFormItem, UIAlert, UIEmptyState, UISkeleton, UISkeletonDetail, UISkeletonList, UIPage, UIPageHeader, UIModal,
  UIMarkdownEditor, useData, useMutateData, usePluginI18n, useProjectScope, useShellBack, useStudioSystem,
  type StudioSystemExternalMcpClient,
} from '@kb-labs/sdk/studio';
import { WorkspaceMarkdown } from './WorkspaceMarkdown';
import type { ProjectSkill, InstructionFile, EffectiveInstructions, WorkspaceContextResponse } from '../../contracts/index.js';
import { useAgentHarness, type AgentHarnessState, type BackendDescriptorDto, type BackendVerifyDto } from '../hooks/useAgentHarness';
import { formatExternalEffortLabel } from '../model-efforts';
import { useAgentLimits } from '../hooks/useAgentLimits';
import { useWorkspaceContext } from '../hooks/useWorkspaceContext';
import { CommandPermissions } from './CommandPermissions';
import { LimitsSummary } from './LimitsSummary';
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

type WorkspaceContextQueryLike = {
  data?: WorkspaceContextResponse;
  isLoading: boolean;
  isError: boolean;
  error?: unknown;
  refetch: () => unknown;
};

const VALID_SECTIONS = new Set(['runners', 'skills', 'instructions', 'commands']);

export function AgentProjectSettings({
  onBack,
  section,
  onSection,
  harness: harnessProp,
  workspaceContext: workspaceContextProp,
}: {
  onBack: () => void;
  section: string;
  onSection: (value: string) => void;
  harness?: AgentHarnessState;
  workspaceContext?: WorkspaceContextQueryLike;
}) {
  const { t } = usePluginI18n('@kb-labs/agents');
  useShellBack({ onBack, label: t('settings.backToChat', undefined, 'Back to chat') });
  const activeSection = VALID_SECTIONS.has(section) ? section : 'runners';
  const projectId = useProjectScope();
  const internalHarness = useAgentHarness(harnessProp ? null : projectId);
  const internalWorkspaceContext = useWorkspaceContext(workspaceContextProp ? null : projectId);
  const harness = harnessProp ?? internalHarness;
  const workspaceContext = workspaceContextProp ?? internalWorkspaceContext;

  return (
    <UIPage width="narrow">
      <UIPageHeader
        title={t('settings.title', undefined, 'Agent settings')}
        description={t('settings.description', undefined, 'Runners, skills, instructions, and command permissions for the selected project.')}
        tabs={
          <UITabs
            activeKey={activeSection}
            onChange={onSection}
            items={[
              {
                key: 'runners',
                label: t('settings.tabRunners', undefined, 'Runners'),
                children: <RunnersSettings harness={harness} workspaceContext={workspaceContext} />,
              },
              { key: 'skills', label: t('settings.tabSkills', undefined, 'Skills'), children: <SkillsSettings /> },
              { key: 'instructions', label: t('settings.tabInstructions', undefined, 'Instructions'), children: <InstructionsSettings /> },
              { key: 'commands', label: t('settings.tabCommands', undefined, 'Commands'), children: <CommandPermissions /> },
            ]}
          />
        }
      />
    </UIPage>
  );
}

function verifyBadgeLabel(
  verify: BackendVerifyDto | undefined,
  runner: BackendDescriptorDto,
  t: ReturnType<typeof usePluginI18n>['t'],
): { text: string; tone: 'success' | 'warning' | 'muted' | 'danger' } {
  if (verify) {
    if (verify.status === 'ready') {
      return {
        text: verify.version
          ? t('settings.runnerReadyVersion', { version: verify.version }, `Ready · ${verify.version}`)
          : t('settings.runnerReady', undefined, 'Ready'),
        tone: 'success',
      };
    }
    if (verify.status === 'needs_login') {
      return { text: t('settings.runnerNeedsLogin', undefined, 'Sign in required'), tone: 'warning' };
    }
    if (verify.status === 'unavailable') {
      return { text: t('settings.runnerUnavailable', undefined, 'Unavailable'), tone: 'muted' };
    }
    return { text: t('settings.runnerVerifyError', undefined, 'Check failed'), tone: 'danger' };
  }
  if (!runner.available) {
    return { text: t('settings.runnerNotFound', undefined, 'Not detected'), tone: 'muted' };
  }
  if (runner.kind === 'cli') {
    return { text: t('settings.runnerDetected', undefined, 'Detected'), tone: 'muted' };
  }
  return { text: t('settings.runnerReady', undefined, 'Ready'), tone: 'success' };
}

function RunnerLimitsSection({ runner, modelId }: { runner: BackendDescriptorDto; modelId?: string }) {
  const { t } = usePluginI18n('@kb-labs/agents');
  const limits = useAgentLimits({
    backendId: runner.id,
    modelId,
    enabled: runner.available && runner.enabled,
    autoRefresh: runner.available && runner.enabled && runner.id === 'agy',
  });
  return (
    <LimitsSummary
      limits={limits.data}
      title={t('limits.titleForRunner', { runner: runner.label }, `Limits · ${runner.label}`)}
      variant="section"
      isLoading={limits.isLoading}
      isRefreshing={limits.isRefreshing}
      refreshError={limits.refreshError}
      onRefresh={() => void limits.refresh(runner.id, modelId)}
      showWhenUnsupported={false}
    />
  );
}

function RunnersSettings({
  harness,
  workspaceContext,
}: {
  harness: AgentHarnessState;
  workspaceContext: WorkspaceContextQueryLike;
}) {
  const { t } = usePluginI18n('@kb-labs/agents');
  const studioSystem = useStudioSystem();
  const canOpenPersonalConnections = studioSystem.canOpen({ kind: 'account.connections', tab: 'servers' });
  const canOpenPlatformMcp = studioSystem.canOpen({ kind: 'admin.mcp' });
  const fallbackErr = t('common.requestFailed', undefined, 'Request failed');
  const allBackends = (harness.backendsQuery.data?.backends ?? []).filter((b) => b.implemented);
  const visibleRunners = harness.securedMode
    ? allBackends.filter((b) => b.id === 'native')
    : allBackends;
  const activeRunner = visibleRunners.find((r) => r.id === harness.effectiveDefaultBackend);
  const supportsModel = Boolean(
    activeRunner
    && activeRunner.kind === 'cli'
    && activeRunner.supportsModelSelection !== false
    && activeRunner.models?.length,
  );
  const runnerModels = activeRunner?.models ?? [];
  const validPersistedModel = harness.persistedDefaultModel
    && (!runnerModels.length || runnerModels.some((m) => m.id === harness.persistedDefaultModel))
    ? harness.persistedDefaultModel
    : undefined;
  const selectedModelId = validPersistedModel ?? activeRunner?.defaultModel ?? runnerModels[0]?.id;
  const selectedModel = runnerModels.find((m) => m.id === selectedModelId);
  const selectedEffortOptions = selectedModel?.supportedEfforts ?? [];
  const validPersistedEffort = harness.persistedDefaultEffort
    && selectedEffortOptions.includes(harness.persistedDefaultEffort)
    ? harness.persistedDefaultEffort
    : undefined;
  const selectedEffort = validPersistedEffort ?? selectedModel?.defaultEffort ?? selectedEffortOptions[0];
  const supportsEffort = Boolean(
    activeRunner
    && activeRunner.kind === 'cli'
    && activeRunner.supportsEffortSelection !== false
    && selectedEffortOptions.length,
  );
  const mcpServers = workspaceContext.data?.mcpServers ?? [];
  const enabledMcpCount = mcpServers.filter((s) => s.enabled).length;
  const externalRunnerWithoutMcp = activeRunner && activeRunner.id !== 'native' && activeRunner.supportsMcpInjection === false
    ? activeRunner
    : null;
  const quotaRunners = !harness.securedMode
    ? visibleRunners.filter((r) => r.id === 'agy' && r.available && r.enabled)
    : [];

  return (
    <UIStack spacing={4}>
      <SettingsPanel>
        <UIStack spacing={3}>
          <div style={settingsPanelHeaderStyle}>
            <h2 style={settingsPanelTitleStyle}>
              {t('settings.runnersTitle', undefined, 'Your defaults for this project')}
            </h2>
            <UITypographyText type="secondary" className={styles.panelSubtitle}>
              {t('settings.runnersSubtitle', undefined, 'Applies to new chats only. Per-chat selection always takes priority and project policy remains authoritative.')}
            </UITypographyText>
          </div>

          {harness.settingsError === 'KB_CONFIG_CONFLICT' && (
            <UIAlert
              variant="warning"
              showIcon
              message={t('onboarding.conflictError', undefined, 'Settings changed elsewhere. Refresh and try again.')}
              action={
                <UIButton size="small" onClick={() => void harness.refetchSettings()}>
                  {t('common.retry', undefined, 'Retry')}
                </UIButton>
              }
            />
          )}
          {harness.settingsError && harness.settingsError !== 'KB_CONFIG_CONFLICT' && (
            <UIAlert
              variant="error"
              showIcon
              message={t('onboarding.saveError', undefined, 'Could not save runner preference.')}
            />
          )}

          {harness.backendsQuery.isLoading && <UISkeleton active lines={3} />}
          {harness.backendsQuery.isError && (
            <UIAlert
              variant="error"
              showIcon
              message={errorText(harness.backendsQuery.error, fallbackErr)}
              action={
                <UIButton size="small" onClick={() => void harness.backendsQuery.refetch()}>
                  {t('common.retry', undefined, 'Retry')}
                </UIButton>
              }
            />
          )}

          {!harness.backendsQuery.isLoading && !harness.backendsQuery.isError && harness.securedMode && (
            <div className={styles.securedNotice} role="status">
              <UITypographyText type="secondary">
                {t('settings.runnersSecuredNotice', undefined, 'Local CLI runners are disabled in secured mode. Only KB Labs Native is available.')}
              </UITypographyText>
            </div>
          )}

          {!harness.backendsQuery.isLoading && !harness.backendsQuery.isError && visibleRunners.length > 0 && (
            <div className={styles.runnerList} role="list">
              {visibleRunners.map((runner) => {
                const isDefault = runner.id === harness.effectiveDefaultBackend;
                const verify = harness.verifyByBackend[runner.id];
                const badge = verifyBadgeLabel(verify, runner, t);
                const statusTone = badge.tone === 'danger'
                  ? 'error'
                  : badge.tone === 'warning'
                    ? 'warning'
                    : badge.tone === 'success'
                      ? 'success'
                      : 'default';
                const isCheckingThis = harness.verifyingBackendId === runner.id;
                const canMakeDefault = !isDefault && runner.available && runner.enabled;
                const kindLabel = runner.kind === 'cli'
                  ? t('settings.runnerKindCli', undefined, 'Local CLI')
                  : t('settings.runnerKindPlatform', undefined, 'Platform');
                return (
                  <div
                    key={runner.id}
                    role="listitem"
                    className={styles.runnerRow}
                    data-default={isDefault || undefined}
                    data-unavailable={!runner.available || undefined}
                  >
                    <div className={styles.runnerMain}>
                      <div className={styles.runnerTitleRow}>
                        <span className={styles.runnerName}>{runner.label}</span>
                        {isDefault && (
                          <UITag variant="default" className={styles.defaultTag}>
                            {t('settings.runnerDefaultBadge', undefined, 'Default')}
                          </UITag>
                        )}
                      </div>
                      <div className={styles.runnerMetaRow}>
                        <UIStatusMark tone={statusTone} label={badge.text} muted={!runner.available} />
                        <span className={styles.metaSep} aria-hidden="true">·</span>
                        <span className={styles.runnerKindText}>{kindLabel}</span>
                      </div>
                      {verify?.status === 'needs_login' && verify.loginCommand && (
                        <div className={styles.loginHintBox}>
                          <UITypographyText type="secondary" className={styles.loginHintText}>
                            {t('settings.runnerLoginHint', undefined, 'Run in terminal, then check again:')}
                          </UITypographyText>
                          <div className={styles.loginCommandRow}>
                            <code style={inlineCodeStyle}>{verify.loginCommand}</code>
                            <UICopyButton
                              value={verify.loginCommand}
                              label={t('settings.copyCommand', undefined, 'Copy')}
                              copiedLabel={t('settings.copiedCommand', undefined, 'Copied')}
                            />
                          </div>
                        </div>
                      )}
                      {verify?.status === 'error' && verify.message && (
                        <UITypographyText type="secondary" className={styles.verifyErrorText}>
                          {verify.message}
                        </UITypographyText>
                      )}
                    </div>
                    <div className={styles.runnerActions}>
                      {runner.kind === 'cli' && runner.available && !harness.securedMode && (
                        <UIButton
                          size="small"
                          loading={isCheckingThis}
                          disabled={harness.isVerifying && !isCheckingThis}
                          onClick={() => void harness.verifyBackend(runner.id, { connectOnReady: false })}
                        >
                          {verify?.status === 'needs_login'
                            ? t('onboarding.checkAgain', undefined, 'Check again')
                            : t('settings.runnerVerify', undefined, 'Verify')}
                        </UIButton>
                      )}
                      {canMakeDefault && (
                        <UIButton
                          size="small"
                          variant="default"
                          onClick={() => void harness.chooseBackendPreferences({
                            defaultBackend: runner.id,
                            ...(runner.defaultModel ? { defaultModel: runner.defaultModel } : {}),
                            ...(runner.defaultEffort ? { defaultEffort: runner.defaultEffort } : {}),
                          })}
                        >
                          {t('settings.runnerUseDefault', undefined, 'Use as default')}
                        </UIButton>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {!harness.securedMode && supportsModel && activeRunner?.models && (
            <div style={settingsPanelDividerStyle} className={styles.defaultsSection}>
              <UITypographyText type="secondary" className={styles.defaultsHeading}>
                {t('settings.defaultsForRunner', { runner: activeRunner.label }, `Model & reasoning · ${activeRunner.label}`)}
              </UITypographyText>
              <div className={styles.defaultsGrid}>
                <UIField
                  htmlFor="agent-default-model"
                  label={t('settings.defaultModelLabel', undefined, 'Default model')}
                >
                  <UISelect
                    id="agent-default-model"
                    style={{ width: '100%' }}
                    value={selectedModelId}
                    options={activeRunner.models.map((m) => ({ value: m.id, label: m.label }))}
                    onChange={(value) => {
                      const nextModelId = String(value);
                      const nextModel = activeRunner.models?.find((m) => m.id === nextModelId);
                      void harness.chooseBackendPreferences({
                        defaultModel: nextModelId,
                        ...(nextModel?.defaultEffort ? { defaultEffort: nextModel.defaultEffort } : {}),
                      });
                    }}
                  />
                </UIField>
                {supportsEffort && selectedModel?.supportedEfforts && (
                  <UIField
                    htmlFor="agent-default-effort"
                    label={t('settings.defaultEffortLabel', undefined, 'Reasoning effort')}
                  >
                    <UISelect
                      id="agent-default-effort"
                      style={{ width: '100%' }}
                      value={selectedEffort}
                      options={selectedModel.supportedEfforts.map((effort) => ({
                        value: effort,
                        label: formatExternalEffortLabel(effort, t),
                      }))}
                      onChange={(value) => {
                        void harness.chooseBackendPreferences({ defaultEffort: String(value) });
                      }}
                    />
                  </UIField>
                )}
              </div>
            </div>
          )}

          {!harness.securedMode && harness.detectedCliHarness && harness.onboardingDismissed && (
            <div style={settingsPanelDividerStyle} className={styles.onboardingResetRow}>
              <UITypographyText type="secondary" className={styles.onboardingResetText}>
                {t('settings.onboardingHiddenHint', undefined, 'Local CLI setup banner is hidden.')}
              </UITypographyText>
              <UIButton
                size="small"
                variant="text"
                onClick={() => void harness.resetOnboarding()}
              >
                {t('settings.onboardingReset', undefined, 'Show again')}
              </UIButton>
            </div>
          )}
        </UIStack>
      </SettingsPanel>

      {quotaRunners.length > 0 && (
        <SettingsPanel>
          <UIStack spacing={4}>
            {quotaRunners.map((runner) => (
              <RunnerLimitsSection
                key={runner.id}
                runner={runner}
                modelId={runner.id === harness.effectiveDefaultBackend ? selectedModelId : runner.defaultModel}
              />
            ))}
          </UIStack>
        </SettingsPanel>
      )}

      <SettingsPanel>
        <UIStack spacing={3}>
          <div style={settingsPanelHeaderStyle}>
            <h2 style={settingsPanelTitleStyle}>
              {t('settings.mcpSummaryTitle', undefined, 'Available MCP servers')}
            </h2>
            <UITypographyText type="secondary" className={styles.panelSubtitle}>
              {t('settings.mcpSummaryHint', undefined, 'Effective servers visible in this workspace. Personal credentials are configured in your account.')}
            </UITypographyText>
          </div>
          {workspaceContext.isLoading && <UISkeleton active lines={2} />}
          {workspaceContext.isError && (
            <UIAlert
              variant="warning"
              showIcon
              message={t('settings.mcpSummaryError', undefined, 'Could not load available MCP servers.')}
              action={
                <UIButton size="small" onClick={() => void workspaceContext.refetch()}>
                  {t('common.retry', undefined, 'Retry')}
                </UIButton>
              }
            />
          )}
          {!workspaceContext.isLoading && !workspaceContext.isError && mcpServers.length === 0 && (
            <UITypographyText type="secondary" className={styles.emptyMcpText}>
              {t('settings.mcpSummaryEmpty', undefined, 'No MCP servers configured for this workspace yet.')}
            </UITypographyText>
          )}
          {!workspaceContext.isLoading && !workspaceContext.isError && mcpServers.length > 0 && (
            <div className={styles.mcpList}>
              <UITypographyText type="secondary" className={styles.skillsCounter}>
                {t('settings.mcpSummaryCount', { enabled: enabledMcpCount, total: mcpServers.length }, `${enabledMcpCount} / ${mcpServers.length} active`)}
              </UITypographyText>
              <div className={styles.mcpItems}>
                {mcpServers.map((server) => (
                  <div key={server.id} className={styles.mcpItem}>
                    <UIStatusMark
                      tone={server.enabled ? 'success' : 'default'}
                      label={server.name || server.id}
                      muted={!server.enabled}
                    />
                  </div>
                ))}
              </div>
            </div>
          )}
          {externalRunnerWithoutMcp && (
            <UIAlert
              variant="info"
              showIcon
              message={t(
                'settings.mcpExternalRunnerNote',
                { runner: externalRunnerWithoutMcp.label },
                `Project MCP servers are automatically injected into KB Labs Native. ${externalRunnerWithoutMcp.label} uses its own CLI MCP configuration — connect KB Labs MCP to expose platform tools to ${externalRunnerWithoutMcp.label}.`,
              )}
            />
          )}
          <div style={settingsPanelDividerStyle} className={styles.mcpLinksRow}>
            {externalRunnerWithoutMcp && studioSystem.canOpen({
              kind: 'account.connections',
              tab: 'connect',
              client: externalRunnerWithoutMcp.id as StudioSystemExternalMcpClient,
            }) && (
              <UIButton
                size="small"
                variant="default"
                onClick={() => studioSystem.open(
                  {
                    kind: 'account.connections',
                    tab: 'connect',
                    client: externalRunnerWithoutMcp.id as StudioSystemExternalMcpClient,
                  },
                  { presentation: 'drawer' },
                )}
              >
                {t(
                  'settings.connectMcpForRunner',
                  { runner: externalRunnerWithoutMcp.label },
                  `Connect KB Labs MCP to ${externalRunnerWithoutMcp.label} →`,
                )}
              </UIButton>
            )}
            {canOpenPersonalConnections && (
              <UIButton
                size="small"
                variant="default"
                onClick={() => studioSystem.open(
                  { kind: 'account.connections', tab: 'servers' },
                  { presentation: 'navigate' },
                )}
              >
                {t('settings.openPersonalMcp', undefined, 'Personal MCP servers →')}
              </UIButton>
            )}
            {canOpenPlatformMcp && (
              <UIButton
                size="small"
                variant="text"
                onClick={() => studioSystem.open({ kind: 'admin.mcp' }, { presentation: 'navigate' })}
              >
                {t('settings.openPlatformMcp', undefined, 'Platform MCP →')}
              </UIButton>
            )}
          </div>
        </UIStack>
      </SettingsPanel>
    </UIStack>
  );
}

function SkillsSettings() {
  const { t } = usePluginI18n('@kb-labs/agents');
  const skills = useProjectSkills();
  const update = useMutateData<{ name: string; enabled: boolean }>(
    input => base + '/skills/' + encodeURIComponent(input.name),
    { method: 'PUT', mapBody: input => ({ enabled: input.enabled }) });
  const [selected, setSelected] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const detail = useData<{ skill: ProjectSkill }>(base + '/skills/' + encodeURIComponent(selected ?? ''), { enabled: !!selected, retry: false });
  const [error, setError] = useState('');
  const fallbackErr = t('common.requestFailed', undefined, 'Request failed');
  const allSkills = skills.data?.skills ?? [];
  const enabledCount = allSkills.filter(skill => skill.enabled).length;
  const filteredSkills = allSkills.filter(skill => {
    const needle = query.trim().toLowerCase();
    if (!needle) { return true; }
    return skill.name.toLowerCase().includes(needle) || (skill.description ?? '').toLowerCase().includes(needle);
  });
  async function toggle(name: string, enabled: boolean) {
    try { setError(''); await update.mutateAsync({ name, enabled }); await skills.refetch(); } catch (e) { setError(errorText(e, fallbackErr)); }
  }
  const sourceBadgeLabel = (source: string) => {
    const isPlatform = source.includes('/platform/') || source.includes('kb-labs-platform') || source.startsWith('platform:');
    return isPlatform
      ? t('settings.skillSourcePlatform', undefined, 'Platform')
      : t('settings.skillSourceProject', undefined, 'Project');
  };
  return (
    <SettingsPanel>
      <UIStack spacing={3}>
        <UITypographyText type="secondary" className={styles.panelSubtitle}>
          {t('settings.skillsHint', undefined, 'Enabled skills appear in the composer after typing $.')}
        </UITypographyText>
        {!!allSkills.length && (
          <UIFlex gap={2} align="center" wrap="wrap" className={styles.skillsToolbar}>
            <UIInput
              value={query}
              onChange={setQuery}
              placeholder={t('settings.skillsSearchPlaceholder', undefined, 'Search skills')}
              aria-label={t('settings.skillsSearchPlaceholder', undefined, 'Search skills')}
              allowClear
              className={styles.skillsSearch}
            />
            <UITypographyText type="secondary" className={styles.skillsCounter}>
              {t('settings.skillsCount', { enabled: enabledCount, total: allSkills.length }, `${enabledCount} / ${allSkills.length} enabled`)}
            </UITypographyText>
          </UIFlex>
        )}
        {skills.isLoading && <UISkeletonList rows={4} trailing="action" compact />}
        {skills.isError && <UIAlert variant="error" showIcon message={errorText(skills.error, fallbackErr)} action={<UIButton onClick={() => void skills.refetch()}>{t('common.retry', undefined, 'Retry')}</UIButton>} />}
        {!skills.isLoading && !skills.isError && !allSkills.length && (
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
        {!!allSkills.length && !filteredSkills.length && (
          <UIEmptyState title={t('settings.skillsNoMatches', undefined, 'No matching skills')} className={styles.emptyState} />
        )}
        {!!filteredSkills.length && (
          <UIList
            className={styles.skillsList}
            dataSource={filteredSkills}
            renderItem={skill => (
              <UIListItem
                className={styles.skillRow}
                actions={[
                  <div key="actions" className={styles.skillRowActions}>
                    <UIButton
                      size="small"
                      variant="text"
                      aria-label={t('settings.skillsViewAria', { name: skill.name }, 'View skill ' + skill.name)}
                      onClick={() => setSelected(skill.name)}
                    >
                      {t('settings.skillsView', undefined, 'View')}
                    </UIButton>
                    <UISwitch
                      size="small"
                      aria-label={t('settings.skillsEnableAria', { name: skill.name }, 'Enable ' + skill.name)}
                      checked={skill.enabled}
                      disabled={update.isLoading}
                      onChange={enabled => void toggle(skill.name, enabled)}
                    />
                  </div>,
                ]}
              >
                <UIListItemMeta
                  title={
                    <UIFlex gap={2} align="center" wrap="wrap">
                      <span className={styles.skillName}>{skill.name}</span>
                      <span className={styles.quietPill}>{sourceBadgeLabel(skill.source)}</span>
                    </UIFlex>
                  }
                  description={<span className={styles.skillDesc}>{skill.description}</span>}
                />
              </UIListItem>
            )}
          />
        )}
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
            <UITypographyText type="secondary" className={styles.panelSubtitle}>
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
          {!!files.data?.files.length && (
            <UIList
              dataSource={files.data.files}
              renderItem={item => (
                <UIListItem
                  className={styles.instructionRow}
                  data-selected={path === item.path || undefined}
                  actions={[
                    <UITypographyText key="tokens" type="secondary" className={styles.tokenCount}>
                      {t('common.tokens', { count: item.tokenEstimate }, '{count, plural, one {# token} other {# tokens}}')}
                    </UITypographyText>,
                  ]}
                >
                  <UIButton
                    disabled={editing}
                    variant="text"
                    className={styles.instructionFileBtn}
                    onClick={() => selectFile(item)}
                  >
                    <span className={styles.instructionFilePath}>{item.path}</span>
                  </UIButton>
                </UIListItem>
              )}
            />
          )}
          {path && (
            <div style={settingsPanelDividerStyle}>
              <UIStack spacing={2}>
                {editing ? <>
                  <UIMarkdownEditor value={content} onChange={setContent} aria-label={t('settings.instructionsAria', undefined, 'Instruction content')} preview="toggle" />
                  <UIStack direction="horizontal" spacing={2}>
                    <UIButton variant="primary" className={styles.graphiteButton} loading={save.isLoading} onClick={() => void saveFile()}>{t('common.save', undefined, 'Save')}</UIButton>
                    <UIButton disabled={save.isLoading} onClick={() => { setContent(file.data?.content ?? ''); setEditing(false); setError(''); }}>{t('common.cancel', undefined, 'Cancel')}</UIButton>
                  </UIStack>
                </> : <>
                  <div><UIButton size="small" disabled={file.isLoading || file.isError} onClick={() => { setEditing(true); setNotice(''); }}>{t('common.edit', undefined, 'Edit')}</UIButton></div>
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
            <UITypographyText type="secondary" className={styles.panelSubtitle}>
              {t('settings.effectiveInstructionsHint', undefined, 'Preview which instruction files apply when the agent works inside a specific directory.')}
            </UITypographyText>
          </div>
          <UIForm layout="vertical">
            <div className={styles.effectiveRow}>
              <UIFormItem
                label={t('settings.instructionsDirLabel', undefined, 'Directory within project')}
                htmlFor="agent-instruction-directory"
                className={styles.effectiveInputWrap}
              >
                <UIInput
                  id="agent-instruction-directory"
                  disabled={editing}
                  value={directory}
                  onChange={setDirectory}
                  placeholder={t('settings.instructionsDirPlaceholder', undefined, 'Project root')}
                />
              </UIFormItem>
              <UIButton
                disabled={editing}
                className={styles.effectiveSubmit}
                onClick={() => setEffectivePath(directory)}
              >
                {t('settings.previewEffective', undefined, 'Preview effective')}
              </UIButton>
            </div>
          </UIForm>
          {effectivePath !== null && (
            <div style={settingsPanelDividerStyle}>
              <UIStack spacing={2}>
                {effective.isLoading ? <UISkeletonDetail variant="document" /> : effective.isError ? <UIAlert variant="error" message={errorText(effective.error, fallbackErr)} /> : <>
                  <UITypographyText strong className={styles.tokenCount}>{t('common.tokens', { count: effective.data?.tokenEstimate ?? 0 }, '{count, plural, one {# token} other {# tokens}}')}</UITypographyText>
                  <div className={styles.effectivePaths}>
                    {effective.data?.files.map(item => (
                      <code key={item.path} style={inlineCodeStyle}>{item.path}</code>
                    ))}
                  </div>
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
