import React, { useRef, useState } from 'react';
import {
  UIButton, UIInput, UIInputTextArea, UISwitch, UISelect, UICheckbox, UITypographyText,
  UISegmented, UIForm, UIFormItem, UIList, UIListItem, UIListItemMeta, UIEmptyState,
  UISkeleton, UIAlert, UIAccordion, UIModal, UICard, UIStack, UIFlex, UITitle, useData, useMutateData,
} from '@kb-labs/sdk/studio';
import type { BuiltinMcpEndpoint, McpServerConfig, McpDiscovery, McpProposal } from '../../contracts/index.js';

export function builtinMcpServerDraft(builtin: BuiltinMcpEndpoint): McpServerConfig {
  return {
    id: builtin.id,
    name: builtin.name,
    transport: builtin.transport,
    url: builtin.url,
    enabled: true,
    allowedTools: [],
  };
}

export function builtinMcpClientConfigJson(builtin: BuiltinMcpEndpoint): string {
  return JSON.stringify(
    { mcpServers: { [builtin.id]: { type: builtin.transport, url: builtin.url } } },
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
function errorText(error: unknown) { return error instanceof Error ? error.message : 'Request failed'; }

export function McpProposals({ sessionId }: { sessionId: string | null }) {
  const { data, refetch } = useData<{ proposals: McpProposal[] }>(base + '/mcp/proposals', { enabled: !!sessionId, pollingMs: 5000, retry: false });
  const decide = useMutateData<{ id: string; decision: 'approve' | 'decline' }>(
    input => base + '/mcp/proposals/' + encodeURIComponent(input.id) + '/' + input.decision,
    { method: 'POST', mapBody: () => undefined });
  const [error, setError] = useState('');
  const pending = (data?.proposals ?? []).filter(p => p.status === 'pending' && p.sessionId === sessionId);
  async function respond(id: string, decision: 'approve' | 'decline') {
    try { setError(''); await decide.mutateAsync({ id, decision }); await refetch(); } catch (e) { setError(errorText(e)); }
  }
  if (!pending.length && !error) { return null; }
  return <UIStack spacing={2}>
    {pending.map(p => <UICard key={p.id} size="small" title={p.operation + ' MCP server · ' + (p.config?.name ?? p.serverId)}>
      <UIStack spacing={2}>
        {p.config && <UIList size="small" dataSource={[
          ['Transport', p.config.transport],
          ...(p.config.command ? [['Command', p.config.command + ' ' + JSON.stringify(p.config.args ?? [])]] : []),
          ...(p.config.url ? [['URL', p.config.url]] : []),
          ['Secret references', Object.entries(p.config.envRefs ?? p.config.headerRefs ?? {}).map(([key, ref]) => key + ': ' + ref).join(', ') || 'None'],
          ['Allowed tools', p.config.allowedTools.length > 8
            ? p.config.allowedTools.slice(0, 8).join(', ') + ' and ' + (p.config.allowedTools.length - 8) + ' more'
            : p.config.allowedTools.join(', ') || 'None'],
          ['Enabled', p.config.enabled ? 'Yes' : 'No'],
        ]} renderItem={([label, value]) => <UIListItem><UITypographyText strong>{label}</UITypographyText> <UITypographyText>{value}</UITypographyText></UIListItem>} />}
        {p.config && p.config.allowedTools.length > 8 && <ProposalToolScope tools={p.config.allowedTools} />}
        {p.config?.enabled && <UIAlert variant="warning" message="Confirmation can activate this server and start a connection." />}
        <UIFlex gap={2} wrap="wrap">
          <UIButton size="small" disabled={decide.isLoading} onClick={() => void respond(p.id, 'approve')}>Confirm change</UIButton>
          <UIButton size="small" variant="text" disabled={decide.isLoading} onClick={() => void respond(p.id, 'decline')}>Decline change</UIButton>
        </UIFlex>
      </UIStack>
    </UICard>)}
    {error && <UIAlert variant="error" message={error} />}
  </UIStack>;
}

function ProposalToolScope({ tools }: { tools: string[] }) {
  const [filter, setFilter] = useState('');
  const [page, setPage] = useState(0);
  const filtered = tools.filter(tool => tool.toLowerCase().includes(filter.trim().toLowerCase()));
  const pageSize = 20;
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const current = Math.min(page, pages - 1);
  return <UIAccordion ghost items={[{
    key: 'scope', label: 'View all ' + tools.length + ' allowed tools',
    children: <UIStack spacing={2}>
      <UIInput placeholder="Filter allowed tools" aria-label="Filter allowed tools" value={filter}
        onChange={value => { setFilter(value); setPage(0); }} />
      {!!filtered.length && <UIList size="small" dataSource={filtered.slice(current * pageSize, (current + 1) * pageSize)}
        renderItem={tool => <UIListItem><UITypographyText>{tool}</UITypographyText></UIListItem>} />}
      {!filtered.length && <UITypographyText type="secondary">No matching tools</UITypographyText>}
      {pages > 1 && <UIFlex align="center" gap={2} wrap="wrap">
        <UIButton size="small" disabled={current === 0} onClick={() => setPage(current - 1)}>Previous</UIButton>
        <UITypographyText type="secondary">Page {current + 1} of {pages}</UITypographyText>
        <UIButton size="small" disabled={current >= pages - 1} onClick={() => setPage(current + 1)}>Next</UIButton>
      </UIFlex>}
    </UIStack>,
  }]} />;
}

const emptyServer = (): McpServerConfig => ({
  id: 'server-' + crypto.randomUUID(), name: '', transport: 'stdio', command: '',
  enabled: false, allowedTools: [],
});

export function McpSettings() {
  const servers = useData<{ servers: McpServerConfig[]; builtin?: BuiltinMcpEndpoint }>(base + '/mcp/servers', { retry: false });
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
    edit(builtinMcpServerDraft(builtin));
    // S-374.4: activating an MCP server always requires explicit human confirmation.
    setConfirmation('enable');
  }
  async function copyBuiltinConfig() {
    if (!builtin) { return; }
    const text = builtinMcpClientConfigJson(builtin);
    try {
      if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
        throw new Error('Clipboard unavailable');
      }
      await navigator.clipboard.writeText(text);
      setError('');
      setManualCopyConfig('');
      setNotice('MCP configuration copied');
    } catch {
      setNotice('');
      setError('Clipboard unavailable. Copy the MCP configuration manually below.');
      setManualCopyConfig(text);
    }
  }
  function update(patch: Partial<McpServerConfig>) {
    setEditing(previous => previous ? { ...previous, ...patch } : null);
    if ('command' in patch || 'url' in patch || 'transport' in patch) { clearDiscovery(); }
  }
  function configFromForm(): McpServerConfig {
    if (!editing) { throw new Error('No server selected'); }
    if (mode === 'json') {
      const parsed = JSON.parse(json) as Record<string, unknown>;
      if (parsed.mcpServers && typeof parsed.mcpServers === 'object' && !Array.isArray(parsed.mcpServers)) {
        const entries = Object.entries(parsed.mcpServers);
        if (entries.length !== 1) { throw new Error('Provide exactly one MCP server.'); }
        const [name, raw] = entries[0]!;
        if (!raw || typeof raw !== 'object') { throw new Error('Invalid server configuration.'); }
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
    } catch (e) { setError(errorText(e)); }
  }
  async function connect() {
    try {
      setError(''); setNotice(''); setConfirmation(null);
      const current = revision.current;
      const result = await test.mutateAsync({ config: configFromForm() });
      if (current !== revision.current) { return; }
      setDiscovery(result.discovery); setNotice('Connected');
    } catch (e) { setDiscovery(null); setError(errorText(e)); }
  }
  async function saveServer() {
    try {
      setError(''); const config = configFromForm();
      const current = servers.data?.servers.find(s => s.id === config.id);
      if (config.enabled && JSON.stringify(current) !== JSON.stringify(config) && confirmation !== 'enable') {
        setConfirmation('enable'); return;
      }
      await save.mutateAsync({ config }); await servers.refetch(); setEditing(null); setConfirmation(null); setNotice('Server saved');
    } catch (e) { setError(errorText(e)); }
  }
  async function removeServer() {
    if (!editing) { return; }
    try { await remove.mutateAsync({ id: editing.id }); await servers.refetch(); setEditing(null); setConfirmation(null); setNotice('Server removed'); }
    catch (e) { setError(errorText(e)); setConfirmation(null); }
  }
  function selectTool(name: string, checked: boolean) {
    if (!editing) { return; }
    const allowedTools = checked ? [...new Set([...editing.allowedTools, name])] : editing.allowedTools.filter(t => t !== name);
    setEditing({ ...editing, allowedTools });
    if (mode === 'json') { try { setJson(JSON.stringify({ ...configFromForm(), allowedTools }, null, 2)); } catch (e) { setError(errorText(e)); } }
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
      <UITitle level={4}>MCP servers</UITitle>
      {!editing && <UIFlex wrap="wrap" gap={2}>
        {showConnectBuiltin && <UIButton variant="primary" onClick={connectBuiltin}>Connect built-in KB Labs MCP</UIButton>}
        {builtin && <UIButton onClick={() => void copyBuiltinConfig()}>Copy MCP config</UIButton>}
        <UIButton onClick={() => edit(emptyServer())}>Add server</UIButton>
      </UIFlex>}
    </UIFlex>
    {servers.isLoading && <UISkeleton active lines={3} />}
    {servers.isError && <UIAlert variant="error" message={errorText(servers.error)} action={<UIButton onClick={() => void servers.refetch()}>Retry</UIButton>} />}
    {!editing && !servers.isLoading && !servers.isError && !servers.data?.servers.length && <UIEmptyState title="No MCP servers configured" />}
    {!!servers.data?.servers.length && <UIList dataSource={servers.data.servers} renderItem={server =>
      <UIListItem actions={[<UIButton key="edit" size="small" variant="text" aria-label={'Edit ' + server.name} onClick={() => edit(server)}>Edit</UIButton>]}>
        <UIListItemMeta title={server.name} description={server.transport + ' · ' + (server.enabled ? 'Enabled' : 'Disabled')} />
      </UIListItem>} />}
    {editing && <UICard title="Server configuration">
      <UIStack spacing={3}>
        <UISegmented aria-label="Configuration format" value={mode} options={[{ label: 'Form', value: 'form' }, { label: 'JSON', value: 'json' }]}
          onChange={value => switchMode(value as 'form' | 'json')} />
        <UIForm layout="vertical">
          {mode === 'json' ? <UIFormItem label="Server JSON or mcpServers configuration" htmlFor="mcp-json">
            <UIInputTextArea id="mcp-json" aria-label="Server JSON" value={json} onChange={event => { setJson(event.target.value); clearDiscovery(); }} rows={10} />
          </UIFormItem> : <>
            <UIFormItem label="Server name" htmlFor="mcp-name"><UIInput id="mcp-name" aria-label="Server name" value={editing.name} onChange={name => update({ name })} /></UIFormItem>
            <UIFormItem label="Transport" htmlFor="mcp-transport"><UISelect id="mcp-transport" aria-label="Transport" value={editing.transport} options={[
              { value: 'stdio', label: 'Stdio' }, { value: 'sse', label: 'SSE' }, { value: 'http', label: 'Streamable HTTP' },
            ]} onChange={value => { update({ transport: value as McpServerConfig['transport'] }); setRefs('{}'); }} /></UIFormItem>
            {editing.transport === 'stdio' ? <>
              <UIFormItem label="Command" htmlFor="mcp-command"><UIInput id="mcp-command" aria-label="Command" value={editing.command ?? ''} onChange={command => update({ command })} /></UIFormItem>
              <UIFormItem label="Arguments, one per line" htmlFor="mcp-args"><UIInputTextArea id="mcp-args" value={args} onChange={event => { setArgs(event.target.value); clearDiscovery(); }} rows={2} /></UIFormItem>
            </> : <UIFormItem label="Server URL" htmlFor="mcp-url"><UIInput id="mcp-url" value={editing.url ?? ''} onChange={url => update({ url })} /></UIFormItem>}
            <UIFormItem label="Enabled" htmlFor="mcp-enabled"><UISwitch id="mcp-enabled" checked={editing.enabled} onChange={enabled => update({ enabled })} /></UIFormItem>
          </>}
        </UIForm>
        {mode === 'form' && <UIAccordion ghost items={[{ key: 'refs', label: 'Advanced secret references', children:
          <UIForm layout="vertical"><UIFormItem label={editing.transport === 'stdio' ? 'Environment references' : 'Header references'} htmlFor="mcp-refs">
            <UIInputTextArea id="mcp-refs" value={refs} onChange={event => { setRefs(event.target.value); clearDiscovery(); }} rows={3} />
            <UITypographyText type="secondary">Use platform references such as {'${KB_MCP_TOKEN}'}.</UITypographyText>
          </UIFormItem></UIForm> }]} />}
        <UIStack spacing={2}>
          <UITypographyText strong>Allowed tools</UITypographyText>
          {discovery && <UITypographyText type="secondary">{discovery.definitionTokens} estimated tokens · full catalog</UITypographyText>}
          {!discovery && <UITypographyText type="secondary">Test the connection to select allowed tools.</UITypographyText>}
          {largeCatalog && <>
            <UITypographyText>{editing.allowedTools.length} selected · {visibleTools.length} tools</UITypographyText>
            <UIInput aria-label="Filter tools" placeholder="Filter tools" value={toolFilter} onChange={value => { setToolFilter(value); setToolPage(0); }} />
          </>}
          {!!shownTools.length && <UIList size="small" split={false} dataSource={shownTools} renderItem={name => <UIListItem>
            <UICheckbox checked={editing.allowedTools.includes(name)} onChange={checked => selectTool(name, checked)}>
              {name}{discovery?.tools.find(tool => tool.name === name)?.description ? ' · ' + discovery.tools.find(tool => tool.name === name)?.description : ''}
            </UICheckbox>
          </UIListItem>} />}
          {largeCatalog && !shownTools.length && <UIEmptyState title="No matching tools" />}
          {largeCatalog && pageCount > 1 && <UIFlex align="center" gap={2} wrap="wrap">
            <UIButton size="small" disabled={currentPage === 0} onClick={() => setToolPage(currentPage - 1)}>Previous</UIButton>
            <UITypographyText type="secondary">Page {currentPage + 1} of {pageCount}</UITypographyText>
            <UIButton size="small" disabled={currentPage >= pageCount - 1} onClick={() => setToolPage(currentPage + 1)}>Next</UIButton>
          </UIFlex>}
        </UIStack>
        <UIFlex wrap="wrap" gap={2}>
          <UIButton disabled={test.isLoading} onClick={() => setConfirmation('connect')}>Test connection</UIButton>
          <UIButton variant="primary" loading={save.isLoading} onClick={() => void saveServer()}>Save server</UIButton>
          <UIButton variant="text" onClick={() => { setEditing(null); setConfirmation(null); setError(''); }}>Cancel</UIButton>
          {servers.data?.servers.some(s => s.id === editing.id) && <UIButton danger onClick={() => setConfirmation('remove')}>Remove server</UIButton>}
        </UIFlex>
      </UIStack>
    </UICard>}
    <UIModal open={!!confirmation} title={confirmation === 'connect' ? 'Test connection' : confirmation === 'enable' ? 'Enable server' : 'Remove server'}
      okText={confirmation === 'connect' ? 'Confirm connection' : confirmation === 'enable' ? 'Confirm activation' : 'Confirm removal'}
      cancelText="Cancel confirmation" onCancel={() => setConfirmation(null)}
      onOk={() => void (confirmation === 'connect' ? connect() : confirmation === 'enable' ? saveServer() : removeServer())}>
      <UITypographyText>{confirmation === 'connect' ? 'Connecting may start a new process or contact a remote server.' : confirmation === 'enable' ? 'Enable this server for agent use?' : 'Remove this server?'}</UITypographyText>
    </UIModal>
    {error && <UIAlert variant="error" message={error} />}
    {manualCopyConfig && <UIInputTextArea aria-label="Manual MCP configuration JSON" readOnly value={manualCopyConfig} rows={8} />}
    {notice && <UIAlert variant="success" message={notice} />}
  </UIStack>;
}
