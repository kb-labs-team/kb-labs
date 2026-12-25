import React, { useState } from 'react';
import {
  UIAlert,
  UIButton,
  UICard,
  UICodeBlock,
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
  flattenRbacCatalogPermissions,
  renderExternalMcpSetup,
  type ExternalMcpClient,
  type RbacCatalogPayload,
} from '../external-mcp-config';

interface ServersPayload {
  servers: McpServerConfig[];
  builtin?: BuiltinMcpEndpoint;
  securedMode?: boolean;
  mcpAuthRequired?: boolean;
  canMintTokens?: boolean;
  projectId?: string;
}

interface RoleProfileOption {
  id: string;
  title: string;
  scope: string;
  permissions: string[];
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

  // Project-scoped PAT minting (available to verified local operator and secured human sessions).
  const [tokenName, setTokenName] = useState('external-mcp');
  const [tokenScopeMode, setTokenScopeMode] = useState<'role' | 'custom' | 'all'>('role');
  const [tokenProfile, setTokenProfile] = useState('role:viewer');
  const [roleProfiles, setRoleProfiles] = useState<RoleProfileOption[]>([]);
  const [catalogOptions, setCatalogOptions] = useState<Array<{ value: string; label: string }>>([]);
  const [selectedPermissions, setSelectedPermissions] = useState<string[]>([]);
  const [catalogUnavailable, setCatalogUnavailable] = useState(false);
  const [tokenDays, setTokenDays] = useState('30');
  const [minting, setMinting] = useState(false);
  const [mintedToken, setMintedToken] = useState<string | null>(null);

  React.useEffect(() => {
    let active = true;
    void fetch('/api/auth/token-profiles', { credentials: 'same-origin' })
      .then((res) => (res.ok ? res.json() : null))
      .then((payload: { roles?: RoleProfileOption[]; data?: { roles?: RoleProfileOption[] } } | null) => {
        if (!active || !payload) { return; }
        const roles = payload.data?.roles ?? payload.roles ?? [];
        setRoleProfiles(roles);
        if (roles.length > 0 && !roles.some((r) => r.id === tokenProfile)) {
          const viewer = roles.find((r) => r.id === 'role:viewer');
          setTokenProfile((viewer ?? roles[0]!).id);
        }
      })
      .catch(() => {
        // Fallback to `all` when profiles cannot be loaded.
      });
    void fetch('/api/v1/admin/rbac/catalog', { credentials: 'same-origin' })
      .then((res) => {
        if (!res.ok) {
          throw new Error('catalog-unavailable');
        }
        return res.json();
      })
      .then((payload: RbacCatalogPayload) => {
        if (!active) { return; }
        setCatalogOptions(flattenRbacCatalogPermissions(payload));
        setCatalogUnavailable(false);
      })
      .catch(() => {
        if (active) {
          setCatalogUnavailable(true);
        }
      });
    return () => { active = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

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
  const mcpAuthRequired = query.data?.mcpAuthRequired ?? true;
  const canMintTokens = query.data?.canMintTokens ?? true;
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

  const setup = renderExternalMcpSetup(client, builtin.url, mcpAuthRequired);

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
      const response = await fetch('/api/auth/tokens', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          ...(csrf ? { 'x-csrf-token': csrf } : {}),
        },
        body: JSON.stringify({
          name: tokenName.trim() || 'external-mcp',
          allowedProjectIds: [projectId],
          ...(tokenScopeMode === 'all'
            ? { profile: 'all' }
            : tokenScopeMode === 'role'
              ? { profile: tokenProfile }
              : { allowedPermissions: selectedPermissions }),
          purpose: 'mcp',
          expiresInDays: Number(tokenDays) || 30,
        }),
      });
      const payload = await response.json() as {
        token?: string;
        data?: { token?: string };
        error?: { message?: string };
        message?: string;
      };
      const revealed = payload.token ?? payload.data?.token;
      if (!response.ok || !revealed) {
        throw new Error(
          payload.error?.message ??
            payload.message ??
            t('connect.tokenCreateFailed', undefined, 'Could not create scoped MCP token.'),
        );
      }
      setMintedToken(revealed);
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
          label: renderExternalMcpSetup(id, builtin.url, mcpAuthRequired).label,
        }))}
      />

      {setup.deeplink && (
        <UIFlex gap={2} align="center" wrap="wrap">
          <UIButton variant="primary" href={setup.deeplink}>
            {t('connect.openInCursor', undefined, 'Open in Cursor')}
          </UIButton>
          {mcpAuthRequired && (
            <UITypographyText type="secondary">
              {t(
                'connect.openInCursorHint',
                undefined,
                'Uses ${KB_MCP_TOKEN} placeholder only. Set KB_MCP_TOKEN in your environment before connecting.',
              )}
            </UITypographyText>
          )}
        </UIFlex>
      )}

      {setup.command && (
        <UICodeBlock
          title={t('connect.commandTitle', undefined, 'One-line CLI setup')}
          language="bash"
          code={setup.command}
          copyable
          wrappable
        />
      )}

      <UICodeBlock
        title={t('connect.configTitle', { path: setup.configPathHint }, `Config (${setup.configPathHint})`)}
        language={setup.configPathHint.endsWith('.toml') ? 'toml' : 'json'}
        code={setup.config}
        copyable
        wrappable
      />

      {canMintTokens && (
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
              <UIFormItem label={t('connect.tokenScopeMode', undefined, 'Token scope')}>
                <UISegmented
                  value={tokenScopeMode}
                  onChange={(value) => setTokenScopeMode(value as 'role' | 'custom' | 'all')}
                  options={[
                    { value: 'role', label: t('connect.scopeRole', undefined, 'By role') },
                    { value: 'custom', label: t('connect.scopeCustom', undefined, 'Custom permissions') },
                    { value: 'all', label: t('connect.scopeAll', undefined, 'Full access') },
                  ]}
                />
              </UIFormItem>
              {tokenScopeMode === 'role' && (
                <UIFormItem label={t('connect.tokenProfile', undefined, 'Role')} htmlFor="ext-mcp-token-profile">
                  <UISelect
                    id="ext-mcp-token-profile"
                    value={tokenProfile}
                    onChange={(value) => setTokenProfile(String(value ?? 'role:viewer'))}
                    options={roleProfiles.map((role) => {
                      const scopeLabel = role.scope === 'organization'
                        ? t('connect.scopeOrganization', undefined, 'organization')
                        : t('connect.scopeProject', undefined, 'project');
                      return {
                        value: role.id,
                        label: `${role.title} (${scopeLabel}) · ${t('connect.permsShort', { count: role.permissions.length }, '{count} perms')}`,
                      };
                    })}
                  />
                </UIFormItem>
              )}
              {tokenScopeMode === 'custom' && (
                <UIFormItem label={t('connect.tokenPermissions', undefined, 'Explicit permissions')} htmlFor="ext-mcp-token-permissions">
                  {catalogUnavailable ? (
                    <UITypographyText type="secondary">
                      {t('connect.catalogUnavailable', undefined, "Individual permissions aren't available for this account. Choose a role or open the API tokens page.")}
                    </UITypographyText>
                  ) : (
                    <UISelect
                      id="ext-mcp-token-permissions"
                      mode="multiple"
                      value={selectedPermissions}
                      onChange={(values) => setSelectedPermissions(Array.isArray(values) ? values.map(String) : [])}
                      options={catalogOptions}
                    />
                  )}
                </UIFormItem>
              )}
              <UIFormItem label={t('connect.tokenExpiry', undefined, 'Expiry (days)')} htmlFor="ext-mcp-token-expiry">
                <UISelect
                  id="ext-mcp-token-expiry"
                  value={tokenDays}
                  onChange={(value) => setTokenDays(String(value ?? '30'))}
                  options={[
                    { value: '7', label: t('connect.expiry7', undefined, '7 days') },
                    { value: '30', label: t('connect.expiry30', undefined, '30 days') },
                    { value: '90', label: t('connect.expiry90', undefined, '90 days') },
                  ]}
                />
              </UIFormItem>
              <UIFlex gap={2} align="center" wrap="wrap">
                <UIButton variant="primary" loading={minting} onClick={() => void mintProjectToken()}>
                  {t('connect.createToken', undefined, 'Create project-scoped MCP token')}
                </UIButton>
                <a href="/account/tokens">{t('connect.openTokensPage', undefined, 'Manage all tokens')}</a>
                <a href="/admin/roles">{t('connect.openRolesPage', undefined, 'Manage roles')}</a>
              </UIFlex>
            </UIForm>
            {mintedToken && (
              <UIStack spacing={2}>
                <UIAlert
                  variant="warning"
                  message={t('connect.copyTokenNow', undefined, 'Copy this token now. It is shown once and is not saved by Studio.')}
                />
                <UIInputTextArea value={mintedToken} readOnly rows={2} aria-label={t('connect.mintedTokenAria', undefined, 'New MCP token')} />
                <UIFlex gap={2}>
                  <UIButton
                    size="small"
                    onClick={() =>
                      void copyText(mintedToken, t('connect.mcpTokenLabel', undefined, 'MCP token'))
                    }
                  >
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
