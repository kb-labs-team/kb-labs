import React, { useRef, useState } from 'react';
import {
  UIButton, UIInput, UIInputTextArea, UISwitch, UISelect, UICheckbox, UITypographyText,
  UISegmented, UIForm, UIFormItem, UIList, UIListItem, UIListItemMeta, UIEmptyState,
  UISkeleton, UIAlert, UIAccordion, UIModal, UICard, UIStack, UIFlex, UITitle, useData, useMutateData, usePluginI18n,
} from '@kb-labs/sdk/studio';
import type { BuiltinMcpEndpoint, McpServerConfig, McpDiscovery, McpProposal } from '../../contracts/index.js';

export function builtinMcpServerDraft(
  builtin: BuiltinMcpEndpoint,
  requireAuth = true,
): McpServerConfig {
  return {
    id: builtin.id,
    name: builtin.name,
    transport: builtin.transport,
    url: builtin.url,
    enabled: true,
    allowedTools: [],
    ...(requireAuth
      ? { headerRefs: { Authorization: 'Bearer ${KB_MCP_TOKEN}' } }
      : {}),
  };
}

export function builtinMcpClientConfigJson(
  builtin: BuiltinMcpEndpoint,
  requireAuth = true,
): string {
  return JSON.stringify(
    {
      mcpServers: {
        [builtin.id]: {
          type: builtin.transport,
          url: builtin.url,
          ...(requireAuth
            ? { headers: { Authorization: 'Bearer ${KB_MCP_TOKEN}' } }
            : {}),
        },
      },
    },
    null,
    2,
  );
}

export function canConnectBuiltinMcp(
  builtin: BuiltinMcpEndpoint | undefined,
  servers: McpServerConfig[] | undefined,
): boolean {
  return Boolean(builtin && !servers?.some(server => server.id === 'kb-labs' && server.enabled));
}

const base = '/v1/plugins/agents/settings';
function errorText(error: unknown, fallback = 'Request failed') { return error instanceof Error ? error.message : fallback; }

export function McpProposals({ sessionId }: { sessionId: string | null }) {
  const { t } = usePluginI18n('@kb-labs/agents');
  const { data, refetch } = useData<{ proposals: McpProposal[] }>(base + '/mcp/proposals', { enabled: !!sessionId, pollingMs: 5000, retry: false });
  const decide = useMutateData<{ id: string; decision: 'approve' | 'decline' }>(
    input => base + '/mcp/proposals/' + encodeURIComponent(input.id) + '/' + input.decision,
    { method: 'POST', mapBody: () => undefined });
  const [error, setError] = useState('');
  const pending = (data?.proposals ?? []).filter(p => p.status === 'pending' && p.sessionId === sessionId);
  async function respond(id: string, decision: 'approve' | 'decline') {
    try { setError(''); await decide.mutateAsync({ id, decision }); await refetch(); } catch (e) { setError(errorText(e, t('common.requestFailed', undefined, 'Request failed'))); }
  }
  if (!pending.length && !error) { return null; }
  return <UIStack spacing={2}>
    {pending.map(p => <UICard key={p.id} size="small" title={t('mcp.proposalTitle', { operation: p.operation, name: p.config?.name ?? p.serverId }, p.operation + ' MCP server · ' + (p.config?.name ?? p.serverId))}>
      <UIStack spacing={2}>
        {p.config && <UIList size="small" dataSource={[
          [t('mcp.transport', undefined, 'Transport'), p.config.transport],
          ...(p.config.command ? [[t('mcp.command', undefined, 'Command'), p.config.command + ' ' + JSON.stringify(p.config.args ?? [])]] : []),
          ...(p.config.url ? [[t('mcp.proposalUrl', undefined, 'URL'), p.config.url]] : []),
          [t('mcp.proposalSecretRefs', undefined, 'Secret references'), Object.entries(p.config.envRefs ?? p.config.headerRefs ?? {}).map(([key, ref]) => key + ': ' + ref).join(', ') || t('common.none', undefined, 'None')],
          [t('mcp.allowedTools', undefined, 'Allowed tools'), p.config.allowedTools.length > 8
            ? t('mcp.proposalMoreTools', { preview: p.config.allowedTools.slice(0, 8).join(', '), count: p.config.allowedTools.length - 8 }, p.config.allowedTools.slice(0, 8).join(', ') + ' and ' + (p.config.allowedTools.length - 8) + ' more')
            : p.config.allowedTools.join(', ') || t('common.none', undefined, 'None')],
          [t('mcp.enabled', undefined, 'Enabled'), p.config.enabled ? t('common.yes', undefined, 'Yes') : t('common.no', undefined, 'No')],
        ]} renderItem={([label, value]) => <UIListItem><UITypographyText strong>{label}</UITypographyText> <UITypographyText>{value}</UITypographyText></UIListItem>} />}
        {p.config && p.config.allowedTools.length > 8 && <ProposalToolScope tools={p.config.allowedTools} />}
        {p.config?.enabled && <UIAlert variant="warning" message={t('mcp.proposalEnableWarning', undefined, 'Confirmation can activate this server and start a connection.')} />}
        <UIFlex gap={2} wrap="wrap">
          <UIButton size="small" disabled={decide.isLoading} onClick={() => void respond(p.id, 'approve')}>{t('mcp.proposalConfirm', undefined, 'Confirm change')}</UIButton>
          <UIButton size="small" variant="text" disabled={decide.isLoading} onClick={() => void respond(p.id, 'decline')}>{t('mcp.proposalDecline', undefined, 'Decline change')}</UIButton>
        </UIFlex>
      </UIStack>
    </UICard>)}
    {error && <UIAlert variant="error" message={error} />}
  </UIStack>;
}

function ProposalToolScope({ tools }: { tools: string[] }) {
  const { t } = usePluginI18n('@kb-labs/agents');
  const [filter, setFilter] = useState('');
  const [page, setPage] = useState(0);
  const filtered = tools.filter(tool => tool.toLowerCase().includes(filter.trim().toLowerCase()));
  const pageSize = 20;
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const current = Math.min(page, pages - 1);
  return <UIAccordion ghost items={[{
    key: 'scope', label: t('mcp.proposalViewAllTools', { count: tools.length }, '{count, plural, one {View all # allowed tool} other {View all # allowed tools}}'),
    children: <UIStack spacing={2}>
      <UIInput placeholder={t('mcp.filterAllowedTools', undefined, 'Filter allowed tools')} aria-label={t('mcp.filterAllowedTools', undefined, 'Filter allowed tools')} value={filter}
        onChange={value => { setFilter(value); setPage(0); }} />
      {!!filtered.length && <UIList size="small" dataSource={filtered.slice(current * pageSize, (current + 1) * pageSize)}
        renderItem={tool => <UIListItem><UITypographyText>{tool}</UITypographyText></UIListItem>} />}
      {!filtered.length && <UITypographyText type="secondary">{t('mcp.noMatchingTools', undefined, 'No matching tools')}</UITypographyText>}
      {pages > 1 && <UIFlex align="center" gap={2} wrap="wrap">
        <UIButton size="small" disabled={current === 0} onClick={() => setPage(current - 1)}>{t('common.previous', undefined, 'Previous')}</UIButton>
        <UITypographyText type="secondary">{t('mcp.pageOf', { current: current + 1, total: pages }, `Page ${current + 1} of ${pages}`)}</UITypographyText>
        <UIButton size="small" disabled={current >= pages - 1} onClick={() => setPage(current + 1)}>{t('common.next', undefined, 'Next')}</UIButton>
      </UIFlex>}
    </UIStack>,
  }]} />;
}

const emptyServer = (): McpServerConfig => ({
  id: 'server-' + crypto.randomUUID(), name: '', transport: 'stdio', command: '',
  enabled: false, allowedTools: [],
});

export function McpSettings() {
  const { t } = usePluginI18n('@kb-labs/agents');
  const fallbackErr = t('common.requestFailed', undefined, 'Request failed');
  const servers = useData<{
    servers: McpServerConfig[];
    builtin?: BuiltinMcpEndpoint;
    mcpAuthRequired?: boolean;
  }>(base + '/mcp/servers', { retry: false });
  const save = useMutateData<{ config: McpServerConfig }>(base + '/mcp/servers', 'PUT');
  const remove = useMutateData<{ id: string }>(input => base + '/mcp/servers/' + encodeURIComponent(input.id), { method: 'DELETE', mapBody: () => undefined });
  const test = useMutateData<{ config: McpServerConfig }, { discovery: McpDiscovery }>(base + '/mcp/test');
  const [editing, setEditing] = useState<McpServerConfig | null>(null);
  const [mode, setMode] = useState<'form' | 'json'>('form');
  const [json, setJson] = useState('');
  const [args, setArgs] = useState('');
  const [refs, setRefs] = useState('{}');
  const [discovery, setDiscovery] = useState<McpDiscovery | null>(null);
  const [toolFilter, setToolFilter] = useState('');
  const [toolPage, setToolPage] = useState(0);
  const [confirmation, setConfirmation] = useState<'connect' | 'enable' | 'remove' | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [manualCopyConfig, setManualCopyConfig] = useState('');
  const revision = useRef(0);
  const builtin = servers.data?.builtin;
  const mcpAuthRequired = servers.data?.mcpAuthRequired ?? true;
  const showConnectBuiltin = canConnectBuiltinMcp(builtin, servers.data?.servers);

  function clearDiscovery() { revision.current++; setDiscovery(null); setToolFilter(''); setToolPage(0); setNotice(''); }
  function edit(config: McpServerConfig) {
    setEditing({ ...config, allowedTools: [...config.allowedTools] }); setArgs((config.args ?? []).join('\n'));
    setRefs(JSON.stringify(config.transport === 'stdio' ? config.envRefs ?? {} : config.headerRefs ?? {}));
    setJson(JSON.stringify(config, null, 2)); setMode('form'); clearDiscovery(); setConfirmation(null); setError('');
    setManualCopyConfig('');
  }
  function connectBuiltin() {
    if (!builtin) { return; }
    edit(builtinMcpServerDraft(builtin, mcpAuthRequired));
    // S-374.4: activating an MCP server always requires explicit human confirmation.
    setConfirmation('enable');
  }
  async function copyBuiltinConfig() {
    if (!builtin) { return; }
    const text = builtinMcpClientConfigJson(builtin, mcpAuthRequired);
    try {
      if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
        throw new Error('Clipboard unavailable');
      }
      await navigator.clipboard.writeText(text);
      setError('');
      setManualCopyConfig('');
      setNotice(t('mcp.configCopied', undefined, 'MCP configuration copied'));
    } catch {
      setNotice('');
      setError(t('mcp.clipboardUnavailable', undefined, 'Clipboard unavailable. Copy the MCP configuration manually below.'));
      setManualCopyConfig(text);
    }
  }
  function update(patch: Partial<McpServerConfig>) {
    setEditing(previous => previous ? { ...previous, ...patch } : null);
    if ('command' in patch || 'url' in patch || 'transport' in patch) { clearDiscovery(); }
  }
  function configFromForm(): McpServerConfig {
    if (!editing) { throw new Error(t('mcp.errorNoServer', undefined, 'No server selected')); }
    if (mode === 'json') {
      const parsed = JSON.parse(json) as Record<string, unknown>;
      if (parsed.mcpServers && typeof parsed.mcpServers === 'object' && !Array.isArray(parsed.mcpServers)) {
        const entries = Object.entries(parsed.mcpServers);
        if (entries.length !== 1) { throw new Error(t('mcp.errorOneServer', undefined, 'Provide exactly one MCP server.')); }
        const [name, raw] = entries[0]!;
        if (!raw || typeof raw !== 'object') { throw new Error(t('mcp.errorInvalidConfig', undefined, 'Invalid server configuration.')); }
        const server = raw as { command?: string; args?: string[]; url?: string; env?: Record<string, string>; headers?: Record<string, string>; type?: string };
        return { id: editing.id, name, transport: server.command ? 'stdio' : server.type === 'sse' ? 'sse' : 'http',
          ...(server.command ? { command: server.command, args: server.args ?? [], envRefs: server.env ?? {} }
            : { url: server.url ?? '', headerRefs: server.headers ?? {} }),
          enabled: false, allowedTools: editing.allowedTools };
      }
      return parsed as unknown as McpServerConfig;
    }
    const references = JSON.parse(refs || '{}') as Record<string, string>;
    if (editing.transport === 'stdio') {
      return { id: editing.id, name: editing.name.trim(), transport: 'stdio', command: editing.command?.trim() ?? '',
        args: args.split('\n').map(arg => arg.trim()).filter(Boolean), envRefs: references,
        enabled: editing.enabled, allowedTools: editing.allowedTools };
    }
    return { id: editing.id, name: editing.name.trim(), transport: editing.transport, url: editing.url?.trim() ?? '',
      headerRefs: references, enabled: editing.enabled, allowedTools: editing.allowedTools };
  }
  function switchMode(next: 'form' | 'json') {
    try {
      if (next === 'json') { setJson(JSON.stringify(configFromForm(), null, 2)); }
      else { const config = configFromForm(); setEditing(config); setArgs((config.args ?? []).join('\n')); setRefs(JSON.stringify(config.envRefs ?? config.headerRefs ?? {})); }
      setMode(next); setError('');
    } catch (e) { setError(errorText(e, fallbackErr)); }
  }
  async function connect() {
    try {
      setError(''); setNotice(''); setConfirmation(null);
      const current = revision.current;
      const result = await test.mutateAsync({ config: configFromForm() });
      if (current !== revision.current) { return; }
      setDiscovery(result.discovery); setNotice(t('mcp.connected', undefined, 'Connected'));
    } catch (e) { setDiscovery(null); setError(errorText(e, fallbackErr)); }
  }
  async function saveServer() {
    try {
      setError(''); const config = configFromForm();
      const current = servers.data?.servers.find(s => s.id === config.id);
      if (config.enabled && JSON.stringify(current) !== JSON.stringify(config) && confirmation !== 'enable') {
        setConfirmation('enable'); return;
      }
      await save.mutateAsync({ config }); await servers.refetch(); setEditing(null); setConfirmation(null); setNotice(t('mcp.serverSaved', undefined, 'Server saved'));
    } catch (e) { setError(errorText(e, fallbackErr)); }
  }
  async function removeServer() {
    if (!editing) { return; }
    try { await remove.mutateAsync({ id: editing.id }); await servers.refetch(); setEditing(null); setConfirmation(null); setNotice(t('mcp.serverRemoved', undefined, 'Server removed')); }
    catch (e) { setError(errorText(e, fallbackErr)); setConfirmation(null); }
  }
  function selectTool(name: string, checked: boolean) {
    if (!editing) { return; }
    const allowedTools = checked ? [...new Set([...editing.allowedTools, name])] : editing.allowedTools.filter(t => t !== name);
    setEditing({ ...editing, allowedTools });
    if (mode === 'json') { try { setJson(JSON.stringify({ ...configFromForm(), allowedTools }, null, 2)); } catch (e) { setError(errorText(e, fallbackErr)); } }
  }
  const visibleTools = [...new Set([...(discovery?.tools.map(tool => tool.name) ?? []), ...(editing?.allowedTools ?? [])])];
  const largeCatalog = visibleTools.length > 32;
  const query = toolFilter.trim().toLowerCase();
  const filteredTools = largeCatalog && query ? visibleTools.filter(name =>
    name.toLowerCase().includes(query) || discovery?.tools.find(tool => tool.name === name)?.description?.toLowerCase().includes(query)) : visibleTools;
  const pageSize = 20;
  const pageCount = Math.max(1, Math.ceil(filteredTools.length / pageSize));
  const currentPage = Math.min(toolPage, pageCount - 1);
  const shownTools = largeCatalog ? filteredTools.slice(currentPage * pageSize, (currentPage + 1) * pageSize) : visibleTools;
  return <UIStack spacing={4}>
    <UIFlex justify="between" align="center" wrap="wrap" gap={2}>
      <UITitle level={4}>{t('mcp.title', undefined, 'MCP servers')}</UITitle>
      {!editing && <UIFlex wrap="wrap" gap={2}>
        {showConnectBuiltin && <UIButton variant="primary" onClick={connectBuiltin}>{t('mcp.connectBuiltin', undefined, 'Connect built-in KB Labs MCP')}</UIButton>}
        {builtin && <UIButton onClick={() => void copyBuiltinConfig()}>{t('mcp.copyConfig', undefined, 'Copy MCP config')}</UIButton>}
        <UIButton onClick={() => edit(emptyServer())}>{t('mcp.addServer', undefined, 'Add server')}</UIButton>
      </UIFlex>}
    </UIFlex>
    {servers.isLoading && <UISkeleton active lines={3} />}
    {servers.isError && <UIAlert variant="error" message={errorText(servers.error, fallbackErr)} action={<UIButton onClick={() => void servers.refetch()}>{t('common.retry', undefined, 'Retry')}</UIButton>} />}
    {!editing && !servers.isLoading && !servers.isError && !servers.data?.servers.length && <UIEmptyState title={t('mcp.empty', undefined, 'No MCP servers configured')} />}
    {!!servers.data?.servers.length && <UIList dataSource={servers.data.servers} renderItem={server =>
      <UIListItem actions={[<UIButton key="edit" size="small" variant="text" aria-label={t('mcp.editAria', { name: server.name }, 'Edit ' + server.name)} onClick={() => edit(server)}>{t('common.edit', undefined, 'Edit')}</UIButton>]}>
        <UIListItemMeta title={server.name} description={server.transport + ' · ' + (server.enabled ? t('mcp.enabled', undefined, 'Enabled') : t('mcp.disabled', undefined, 'Disabled'))} />
      </UIListItem>} />}
    {editing && <UICard title={t('mcp.serverConfigTitle', undefined, 'Server configuration')}>
      <UIStack spacing={3}>
        <UISegmented aria-label={t('mcp.configFormatAria', undefined, 'Configuration format')} value={mode} options={[{ label: t('mcp.formatForm', undefined, 'Form'), value: 'form' }, { label: t('mcp.formatJson', undefined, 'JSON'), value: 'json' }]}
          onChange={value => switchMode(value as 'form' | 'json')} />
        <UIForm layout="vertical">
          {mode === 'json' ? <UIFormItem label={t('mcp.jsonLabel', undefined, 'Server JSON or mcpServers configuration')} htmlFor="mcp-json">
            <UIInputTextArea id="mcp-json" aria-label={t('mcp.jsonAria', undefined, 'Server JSON')} value={json} onChange={event => { setJson(event.target.value); clearDiscovery(); }} rows={10} />
          </UIFormItem> : <>
            <UIFormItem label={t('mcp.serverName', undefined, 'Server name')} htmlFor="mcp-name"><UIInput id="mcp-name" aria-label={t('mcp.serverName', undefined, 'Server name')} value={editing.name} onChange={name => update({ name })} /></UIFormItem>
            <UIFormItem label={t('mcp.transport', undefined, 'Transport')} htmlFor="mcp-transport"><UISelect id="mcp-transport" aria-label={t('mcp.transport', undefined, 'Transport')} value={editing.transport} options={[
              { value: 'stdio', label: t('mcp.transportStdio', undefined, 'Stdio') }, { value: 'sse', label: t('mcp.transportSse', undefined, 'SSE') }, { value: 'http', label: t('mcp.transportHttp', undefined, 'Streamable HTTP') },
            ]} onChange={value => { update({ transport: value as McpServerConfig['transport'] }); setRefs('{}'); }} /></UIFormItem>
            {editing.transport === 'stdio' ? <>
              <UIFormItem label={t('mcp.command', undefined, 'Command')} htmlFor="mcp-command"><UIInput id="mcp-command" aria-label={t('mcp.command', undefined, 'Command')} value={editing.command ?? ''} onChange={command => update({ command })} /></UIFormItem>
              <UIFormItem label={t('mcp.args', undefined, 'Arguments, one per line')} htmlFor="mcp-args"><UIInputTextArea id="mcp-args" value={args} onChange={event => { setArgs(event.target.value); clearDiscovery(); }} rows={2} /></UIFormItem>
            </> : <UIFormItem label={t('mcp.serverUrl', undefined, 'Server URL')} htmlFor="mcp-url"><UIInput id="mcp-url" value={editing.url ?? ''} onChange={url => update({ url })} /></UIFormItem>}
            <UIFormItem label={t('mcp.enabled', undefined, 'Enabled')} htmlFor="mcp-enabled"><UISwitch id="mcp-enabled" checked={editing.enabled} onChange={enabled => update({ enabled })} /></UIFormItem>
          </>}
        </UIForm>
        {mode === 'form' && <UIAccordion ghost items={[{ key: 'refs', label: t('mcp.secretRefsAccordion', undefined, 'Advanced secret references'), children:
          <UIForm layout="vertical"><UIFormItem label={editing.transport === 'stdio' ? t('mcp.envRefs', undefined, 'Environment references') : t('mcp.headerRefs', undefined, 'Header references')} htmlFor="mcp-refs">
            <UIInputTextArea id="mcp-refs" value={refs} onChange={event => { setRefs(event.target.value); clearDiscovery(); }} rows={3} />
            <UITypographyText type="secondary">{t('mcp.refsHint', { example: '${KB_MCP_TOKEN}' }, 'Use platform references such as ${KB_MCP_TOKEN}.')}</UITypographyText>
          </UIFormItem></UIForm> }]} />}
        <UIStack spacing={2}>
          <UITypographyText strong>{t('mcp.allowedTools', undefined, 'Allowed tools')}</UITypographyText>
          {discovery && <UITypographyText type="secondary">{t('mcp.discoveryTokens', { count: discovery.definitionTokens }, '{count, plural, one {# estimated token} other {# estimated tokens}} · full catalog')}</UITypographyText>}
          {!discovery && <UITypographyText type="secondary">{t('mcp.testToSelectTools', undefined, 'Test the connection to select allowed tools.')}</UITypographyText>}
          {largeCatalog && <>
            <UITypographyText>{t('mcp.selectedToolsCount', { selected: editing.allowedTools.length, total: visibleTools.length }, `${editing.allowedTools.length} selected · ${visibleTools.length} tools`)}</UITypographyText>
            <UIInput aria-label={t('mcp.filterTools', undefined, 'Filter tools')} placeholder={t('mcp.filterTools', undefined, 'Filter tools')} value={toolFilter} onChange={value => { setToolFilter(value); setToolPage(0); }} />
          </>}
          {!!shownTools.length && <UIList size="small" split={false} dataSource={shownTools} renderItem={name => <UIListItem>
            <UICheckbox checked={editing.allowedTools.includes(name)} onChange={checked => selectTool(name, checked)}>
              {name}{discovery?.tools.find(tool => tool.name === name)?.description ? ' · ' + discovery.tools.find(tool => tool.name === name)?.description : ''}
            </UICheckbox>
          </UIListItem>} />}
          {largeCatalog && !shownTools.length && <UIEmptyState title={t('mcp.noMatchingTools', undefined, 'No matching tools')} />}
          {largeCatalog && pageCount > 1 && <UIFlex align="center" gap={2} wrap="wrap">
            <UIButton size="small" disabled={currentPage === 0} onClick={() => setToolPage(currentPage - 1)}>{t('common.previous', undefined, 'Previous')}</UIButton>
            <UITypographyText type="secondary">{t('mcp.pageOf', { current: currentPage + 1, total: pageCount }, `Page ${currentPage + 1} of ${pageCount}`)}</UITypographyText>
            <UIButton size="small" disabled={currentPage >= pageCount - 1} onClick={() => setToolPage(currentPage + 1)}>{t('common.next', undefined, 'Next')}</UIButton>
          </UIFlex>}
        </UIStack>
        <UIFlex wrap="wrap" gap={2}>
          <UIButton disabled={test.isLoading} onClick={() => setConfirmation('connect')}>{t('mcp.testConnection', undefined, 'Test connection')}</UIButton>
          <UIButton variant="primary" loading={save.isLoading} onClick={() => void saveServer()}>{t('mcp.saveServer', undefined, 'Save server')}</UIButton>
          <UIButton variant="text" onClick={() => { setEditing(null); setConfirmation(null); setError(''); }}>{t('common.cancel', undefined, 'Cancel')}</UIButton>
          {servers.data?.servers.some(s => s.id === editing.id) && <UIButton danger onClick={() => setConfirmation('remove')}>{t('mcp.removeServer', undefined, 'Remove server')}</UIButton>}
        </UIFlex>
      </UIStack>
    </UICard>}
    <UIModal open={!!confirmation} title={confirmation === 'connect' ? t('mcp.testConnection', undefined, 'Test connection') : confirmation === 'enable' ? t('mcp.enableServer', undefined, 'Enable server') : t('mcp.removeServer', undefined, 'Remove server')}
      okText={confirmation === 'connect' ? t('mcp.confirmConnection', undefined, 'Confirm connection') : confirmation === 'enable' ? t('mcp.confirmActivation', undefined, 'Confirm activation') : t('mcp.confirmRemoval', undefined, 'Confirm removal')}
      cancelText={t('mcp.cancelConfirmation', undefined, 'Cancel confirmation')} onCancel={() => setConfirmation(null)}
      onOk={() => void (confirmation === 'connect' ? connect() : confirmation === 'enable' ? saveServer() : removeServer())}>
      <UITypographyText>{confirmation === 'connect' ? t('mcp.confirmConnectBody', undefined, 'Connecting may start a new process or contact a remote server.') : confirmation === 'enable' ? t('mcp.confirmEnableBody', undefined, 'Enable this server for agent use?') : t('mcp.confirmRemoveBody', undefined, 'Remove this server?')}</UITypographyText>
    </UIModal>
    {error && <UIAlert variant="error" message={error} />}
    {manualCopyConfig && <UIInputTextArea aria-label={t('mcp.manualCopyAria', undefined, 'Manual MCP configuration JSON')} readOnly value={manualCopyConfig} rows={8} />}
    {notice && <UIAlert variant="success" message={notice} />}
  </UIStack>;
}
