import React, { useState } from 'react';
import {
  UIAlert,
  UIButton,
  UICard,
  UIFlex,
  UIForm,
  UIFormItem,
  UIInput,
  UIInputTextArea,
  UISegmented,
  UISelect,
  UISkeleton,
  UIStack,
  UITypographyText,
  useData,
  usePluginI18n,
} from '@kb-labs/sdk/studio';
import type { BuiltinMcpEndpoint, McpServerConfig } from '../../contracts/index.js';
import {
  EXTERNAL_MCP_CLIENTS,
  renderExternalMcpSetup,
  type ExternalMcpClient,
} from '../external-mcp-config';

interface ServersPayload {
  servers: McpServerConfig[];
  builtin?: BuiltinMcpEndpoint;
  securedMode?: boolean;
  projectId?: string;
}

function readCsrfCookie(): string | undefined {
  if (typeof document === 'undefined') { return undefined; }
  const match = document.cookie.match(/(?:^|;\s*)kb_csrf=([^;]+)/);
  return match?.[1] ? decodeURIComponent(match[1]) : undefined;
}

export function ExternalMcpConnect() {
  const { t } = usePluginI18n('@kb-labs/agents');
  const query = useData<ServersPayload>('/v1/plugins/agents/settings/mcp/servers', { retry: false });
  const [client, setClient] = useState<ExternalMcpClient>('gemini');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [manualText, setManualText] = useState('');

  // Optional one-click project-scoped PAT minting in secured mode (human browser session only).
  const [tokenName, setTokenName] = useState('external-mcp');
  const [tokenProfile, setTokenProfile] = useState('read-only');
  const [tokenDays, setTokenDays] = useState('30');
  const [minting, setMinting] = useState(false);
  const [mintedToken, setMintedToken] = useState<string | null>(null);

  if (query.isLoading) {
    return <UISkeleton active lines={4} />;
  }
  if (query.isError) {
    return (
      <UIAlert
        variant="error"
        showIcon
        message={query.error instanceof Error ? query.error.message : t('common.requestFailed', undefined, 'Request failed')}
        action={<UIButton onClick={() => void query.refetch()}>{t('common.retry', undefined, 'Retry')}</UIButton>}
      />
    );
  }

  const builtin = query.data?.builtin;
  const securedMode = Boolean(query.data?.securedMode);
  const projectId = query.data?.projectId;

  if (!builtin) {
    return (
      <UIAlert
        variant="info"
        showIcon
        message={t('connect.noGateway', undefined, 'Start the local Gateway to expose this project’s Streamable HTTP MCP endpoint.')}
      />
    );
  }

  const setup = renderExternalMcpSetup(client, builtin.url, securedMode);

  async function copyText(text: string, label: string) {
    try {
      if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
        throw new Error('Clipboard unavailable');
      }
      await navigator.clipboard.writeText(text);
      setError('');
      setManualText('');
      setNotice(t('connect.copied', { label }, `${label} copied`));
    } catch {
      setNotice('');
      setError(t('connect.clipboardUnavailable', undefined, 'Clipboard unavailable. Copy the snippet manually below.'));
      setManualText(text);
    }
  }

  async function mintProjectToken() {
    if (!projectId) {
      setError(t('connect.missingProjectId', undefined, 'Project ID is unavailable for scoped token creation.'));
      return;
    }
    setMinting(true);
    setError('');
    setNotice('');
    try {
      const csrf = readCsrfCookie();
      const response = await fetch('/auth/tokens', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          ...(csrf ? { 'x-csrf-token': csrf } : {}),
        },
        body: JSON.stringify({
          name: tokenName.trim() || 'external-mcp',
          allowedProjectIds: [projectId],
          profile: tokenProfile,
          purpose: 'mcp',
          expiresInDays: Number(tokenDays) || 30,
        }),
      });
      const payload = await response.json() as { token?: string; error?: { message?: string }; message?: string };
      if (!response.ok || !payload.token) {
        throw new Error(payload.error?.message ?? payload.message ?? 'Could not create scoped MCP token.');
      }
      setMintedToken(payload.token);
      setNotice(t('connect.tokenCreated', undefined, 'Scoped MCP token created. Copy it now — it will not be shown again.'));
    } catch (err) {
      setError(err instanceof Error ? err.message : t('common.requestFailed', undefined, 'Request failed'));
    } finally {
      setMinting(false);
    }
  }

  return (
    <UIStack spacing={3}>
      <UITypographyText type="secondary">
        {t(
          'connect.description',
          undefined,
          'Keep using your preferred external coding agent while giving it governed access to this KB Labs project over MCP.',
        )}
      </UITypographyText>

      <UISegmented
        value={client}
        onChange={(value) => {
          setClient(value as ExternalMcpClient);
          setManualText('');
          setNotice('');
        }}
        options={EXTERNAL_MCP_CLIENTS.map((id) => ({
          value: id,
          label: renderExternalMcpSetup(id, builtin.url, securedMode).label,
        }))}
      />

      {setup.command && (
        <UICard size="small" title={t('connect.commandTitle', undefined, 'One-line CLI setup')}>
          <UIStack spacing={2}>
            <pre style={{ margin: 0, whiteSpace: 'pre', overflowX: 'auto' }}>{setup.command}</pre>
            <UIFlex gap={2}>
              <UIButton size="small" onClick={() => void copyText(setup.command!, setup.label + ' command')}>
                {t('connect.copyCommand', undefined, 'Copy command')}
              </UIButton>
            </UIFlex>
          </UIStack>
        </UICard>
      )}

      <UICard
        size="small"
        title={t('connect.configTitle', { path: setup.configPathHint }, `Config (${setup.configPathHint})`)}
      >
        <UIStack spacing={2}>
          <pre style={{ margin: 0, whiteSpace: 'pre', overflowX: 'auto' }}>{setup.config}</pre>
          <UIFlex gap={2}>
            <UIButton size="small" onClick={() => void copyText(setup.config, setup.configPathHint)}>
              {t('connect.copyConfig', undefined, 'Copy config')}
            </UIButton>
          </UIFlex>
        </UIStack>
      </UICard>

      {securedMode && (
        <UICard size="small" title={t('connect.tokenCardTitle', undefined, 'Project-scoped MCP token (KB_MCP_TOKEN)')}>
          <UIStack spacing={2}>
            <UITypographyText type="secondary">
              {t(
                'connect.tokenHint',
                undefined,
                'Set KB_MCP_TOKEN in your environment before launching the external client. Never paste secrets directly into argv.',
              )}
            </UITypographyText>
            <UIForm layout="vertical">
              <UIFormItem label={t('connect.tokenName', undefined, 'Token name')} htmlFor="ext-mcp-token-name">
                <UIInput id="ext-mcp-token-name" value={tokenName} onChange={setTokenName} maxLength={80} />
              </UIFormItem>
              <UIFormItem label={t('connect.tokenProfile', undefined, 'Access profile')} htmlFor="ext-mcp-token-profile">
                <UISelect
                  id="ext-mcp-token-profile"
                  value={tokenProfile}
                  onChange={(value) => setTokenProfile(String(value ?? 'read-only'))}
                  options={[
                    { value: 'read-only', label: 'Read-only (recommended)' },
                    { value: 'dev', label: 'Developer' },
                    { value: 'ci', label: 'CI' },
                    { value: 'all', label: 'All (account permissions)' },
                  ]}
                />
              </UIFormItem>
              <UIFormItem label={t('connect.tokenExpiry', undefined, 'Expiry (days)')} htmlFor="ext-mcp-token-expiry">
                <UISelect
                  id="ext-mcp-token-expiry"
                  value={tokenDays}
                  onChange={(value) => setTokenDays(String(value ?? '30'))}
                  options={[
                    { value: '7', label: '7 days' },
                    { value: '30', label: '30 days' },
                    { value: '90', label: '90 days' },
                  ]}
                />
              </UIFormItem>
              <UIButton variant="primary" loading={minting} onClick={() => void mintProjectToken()}>
                {t('connect.createToken', undefined, 'Create project-scoped MCP token')}
              </UIButton>
            </UIForm>
            {mintedToken && (
              <UIStack spacing={2}>
                <UIAlert
                  variant="warning"
                  message={t('connect.copyTokenNow', undefined, 'Copy this token now. It is shown once and is not saved by Studio.')}
                />
                <UIInputTextArea value={mintedToken} readOnly rows={2} aria-label={t('connect.mintedTokenAria', undefined, 'New MCP token')} />
                <UIFlex gap={2}>
                  <UIButton size="small" onClick={() => void copyText(mintedToken, 'MCP token')}>
                    {t('connect.copyToken', undefined, 'Copy token')}
                  </UIButton>
                </UIFlex>
              </UIStack>
            )}
          </UIStack>
        </UICard>
      )}

      {notice && <UIAlert variant="success" showIcon message={notice} />}
      {error && <UIAlert variant="error" showIcon message={error} />}
      {manualText && (
        <UIInputTextArea
          value={manualText}
          readOnly
          rows={6}
          aria-label={t('connect.manualCopyAria', undefined, 'Manual copy snippet')}
        />
      )}
    </UIStack>
  );
}
