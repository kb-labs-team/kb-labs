/**
 * @module @kb-labs/studio-app/modules/admin/external-mcp-connect-panel
 *
 * Shared external coding agent MCP onboarding & project-scoped PAT minting
 * panel reused by both:
 *   - Account -> Personal MCP servers (`/account/connections?tab=connect`)
 *   - Admin   -> Platform & Project MCP (`/admin/platform/mcp?tab=connect`)
 *
 * Non-admin human users can connect their own CLI runners (Codex, AGY, Claude
 * Code, Gemini CLI, Cursor) to KB Labs MCP and mint attenuated personal tokens
 * without needing platform admin permissions.
 */

import * as React from 'react';
import { Link } from 'react-router-dom';
import {
  UIAlert,
  UIButton,
  UICodeBlock,
  UICopyButton,
  UIEmptyState,
  UIField,
  UIInput,
  UISegmented,
  UISelect,
  UISkeletonList,
} from '@kb-labs/studio-ui-kit';
import { useLocale } from '@kb-labs/studio-hooks';
import { useAuth } from '@/auth/auth-provider';
import { authClient } from '@/auth/shared-client';
import {
  EXTERNAL_MCP_CLIENTS,
  generateExternalMcpConfig,
  type ExternalMcpClient,
} from './external-mcp-config';
import {
  McpPermissionPicker,
  filterGrantablePermissions,
  normalizeCatalogPermissions,
  type NormalizedPermissionOption,
  type RawRbacCatalog,
} from './mcp-permission-picker';
import styles from './platform-mcp-page.module.css';

type TokenScopeMode = 'role' | 'permissions' | 'all';

interface TokenRoleOption {
  id: string;
  roleId: string;
  slug: string;
  title: string;
  scope: string;
  permissions: string[];
}

interface TokenProfilesPayload {
  profiles?: Array<{ id: string; label: string; description?: string }>;
  roles?: TokenRoleOption[];
  catalog?: RawRbacCatalog;
}

function pluralRule(count: number, locale: string): 'one' | 'few' | 'many' | 'other' {
  try {
    const rule = new Intl.PluralRules(locale === 'ru' ? 'ru' : 'en').select(count);
    if (rule === 'one' || rule === 'few' || rule === 'many') {
      return rule;
    }
    return 'other';
  } catch {
    return count === 1 ? 'one' : 'other';
  }
}

function formatPermissionCount(
  count: number,
  locale: string,
  t: ReturnType<typeof useLocale>['t'],
): string {
  const rule = pluralRule(count, locale);
  if (rule === 'one') {
    return t('admin.mcp.permCountOne', { count }, `${count} permission`);
  }
  if (rule === 'few') {
    return t('admin.mcp.permCountFew', { count }, `${count} permissions`);
  }
  return t('admin.mcp.permCountMany', { count }, `${count} permissions`);
}

export interface ExternalMcpConnectPanelProps {
  projects: Array<{ id: string; name: string }>;
  projectsLoading?: boolean;
  projectId: string | null;
  onProjectChange?: (projectId: string) => void;
  builtinUrl: string | null;
  builtinLoading?: boolean;
  builtinError?: string | null;
  mcpAuthRequired: boolean;
  canMintTokens: boolean;
  initialClient?: ExternalMcpClient;
  onFallbackCopy?: (payload: { label: string; text: string }) => void;
}

export function ExternalMcpConnectPanel({
  projects,
  projectsLoading = false,
  projectId,
  onProjectChange,
  builtinUrl,
  builtinLoading = false,
  builtinError = null,
  mcpAuthRequired,
  canMintTokens,
  initialClient = 'claude',
  onFallbackCopy,
}: ExternalMcpConnectPanelProps) {
  const { locale, t } = useLocale();
  const auth = useAuth();
  const connectProject = projects.find((p) => p.id === projectId);

  const [selectedClient, setSelectedClient] = React.useState<ExternalMcpClient>(initialClient);
  React.useEffect(() => {
    setSelectedClient(initialClient);
  }, [initialClient]);

  const [tokenName, setTokenName] = React.useState('');
  const [tokenScopeMode, setTokenScopeMode] = React.useState<TokenScopeMode>('role');
  const [selectedRoleId, setSelectedRoleId] = React.useState('');
  const [selectedPermissions, setSelectedPermissions] = React.useState<string[]>([]);
  const [tokenRoles, setTokenRoles] = React.useState<TokenRoleOption[]>([]);
  const [rawCatalog, setRawCatalog] = React.useState<RawRbacCatalog | null>(null);
  const [catalogFromFallback, setCatalogFromFallback] = React.useState(false);
  const [catalogUnavailable, setCatalogUnavailable] = React.useState(false);
  const [mintingToken, setMintingToken] = React.useState(false);
  const [mintError, setMintError] = React.useState<string | null>(null);
  const [revealedToken, setRevealedToken] = React.useState<string | null>(null);
  const mintGenerationRef = React.useRef(0);

  const catalogPermissions: NormalizedPermissionOption[] = React.useMemo(() => {
    if (!rawCatalog) {
      return [];
    }
    const normalized = normalizeCatalogPermissions(rawCatalog, locale);
    if (catalogFromFallback && auth.status === 'authenticated') {
      return filterGrantablePermissions(normalized, auth.permissions);
    }
    return normalized;
  }, [rawCatalog, locale, catalogFromFallback, auth]);

  React.useEffect(() => {
    mintGenerationRef.current += 1;
    setRevealedToken(null);
    setMintError(null);
  }, [projectId]);

  React.useEffect(() => {
    if (!canMintTokens) {
      return;
    }
    let cancelled = false;
    const query = projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
    void (async () => {
      let receivedCatalog = false;
      try {
        const profiles = await authClient.fetch<TokenProfilesPayload>(`/auth/token-profiles${query}`);
        if (cancelled) {
          return;
        }
        if (Array.isArray(profiles.roles)) {
          const roles = profiles.roles;
          setTokenRoles(roles);
          if (roles.length > 0) {
            const firstRoleId = roles[0]!.roleId || roles[0]!.id;
            setSelectedRoleId((prev) =>
              prev && roles.some((r) => (r.roleId || r.id) === prev) ? prev : firstRoleId,
            );
          }
        }
        if (profiles.catalog) {
          receivedCatalog = true;
          setRawCatalog(profiles.catalog);
          setCatalogFromFallback(false);
          setCatalogUnavailable(false);
        }
      } catch {
        // Optional in local setups lacking profiles endpoint.
      }
      if (!receivedCatalog && !cancelled) {
        try {
          const catalog = await authClient.fetch<RawRbacCatalog>('/v1/admin/rbac/catalog');
          if (!cancelled) {
            setRawCatalog(catalog);
            setCatalogFromFallback(true);
            setCatalogUnavailable(false);
          }
        } catch {
          if (!cancelled) {
            setCatalogUnavailable(true);
          }
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [canMintTokens, projectId]);

  React.useEffect(() => {
    const allowed = new Set(catalogPermissions.map((opt) => opt.value));
    setSelectedPermissions((prev) => {
      if (prev.length === 0) {
        return prev;
      }
      const pruned = prev.filter((perm) => allowed.has(perm));
      return pruned.length === prev.length ? prev : pruned;
    });
  }, [catalogPermissions]);

  const generated = builtinUrl
    ? generateExternalMcpConfig(selectedClient, builtinUrl, { authRequired: mcpAuthRequired })
    : null;

  const canSubmitMint =
    Boolean(projectId)
    && (
      tokenScopeMode === 'all'
      || (tokenScopeMode === 'role' && Boolean(selectedRoleId))
      || (tokenScopeMode === 'permissions' && selectedPermissions.length > 0)
    );

  const handleMintToken = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!projectId || !canSubmitMint) {
      return;
    }
    const gen = ++mintGenerationRef.current;
    setMintingToken(true);
    setMintError(null);
    setRevealedToken(null);
    try {
      const body: Record<string, unknown> = {
        name: tokenName.trim() || t('admin.mcp.defaultTokenName', undefined, 'MCP token'),
        allowedProjectIds: [projectId],
        purpose: 'mcp',
      };
      if (tokenScopeMode === 'role') {
        body.profile = `role:${selectedRoleId}`;
      } else if (tokenScopeMode === 'permissions') {
        body.allowedPermissions = selectedPermissions;
      } else {
        body.profile = 'all';
      }
      const created = await authClient.fetch<{ token: string }>('/auth/tokens', {
        method: 'POST',
        body: JSON.stringify(body),
      });
      if (mintGenerationRef.current === gen) {
        setRevealedToken(created.token);
      }
    } catch (err) {
      if (mintGenerationRef.current === gen) {
        setMintError(err instanceof Error ? err.message : t('admin.mcp.mintFailed', undefined, 'Failed to create token.'));
      }
    } finally {
      if (mintGenerationRef.current === gen) {
        setMintingToken(false);
      }
    }
  };

  return (
    <div className={styles.tabBody}>
      {(projects.length > 1 || builtinUrl) && (
        <div className={styles.connectTopBar}>
          {projects.length > 1 && onProjectChange && (
            <div className={styles.connectProjectSelect}>
              <UISelect
                id="mcp-connect-project"
                fullWidth
                aria-label={t('admin.mcp.connectProjectLabel', undefined, 'Project')}
                value={projectId ?? undefined}
                onChange={(value) => onProjectChange(String(value))}
                options={projects.map((p) => ({ value: p.id, label: p.name }))}
              />
            </div>
          )}
          {builtinUrl && (
            <div className={styles.endpointChip}>
              <span className={styles.endpointChipLabel}>
                {t('admin.mcp.endpointLabel', undefined, 'Endpoint')}
              </span>
              <code className={styles.endpointChipUrl}>{builtinUrl}</code>
              <UICopyButton
                value={builtinUrl}
                size="small"
                aria-label={t('admin.mcp.copyEndpointAria', undefined, 'Copy MCP endpoint URL')}
                onCopyError={() =>
                  onFallbackCopy?.({
                    label: t('admin.mcp.endpointLabel', undefined, 'MCP endpoint'),
                    text: builtinUrl,
                  })
                }
              />
            </div>
          )}
        </div>
      )}

      {!projectId ? (
        <section className={styles.panel}>
          {projectsLoading ? (
            <div className={styles.panelBody}>
              <UISkeletonList
                rows={3}
                trailing="action"
                bordered={false}
                label={t('admin.mcp.loadingProposals', undefined, 'Loading requests…')}
              />
            </div>
          ) : (
            <div className={styles.emptyState}>
              <UIEmptyState
                title={t('admin.mcp.selectProjectTitle', undefined, 'No projects available')}
                description={t(
                  'admin.mcp.selectProjectDescription',
                  undefined,
                  'Register a project to generate its external MCP endpoint and scoped access token.',
                )}
              />
            </div>
          )}
        </section>
      ) : !builtinUrl ? (
        <section className={styles.panel}>
          <div className={styles.panelBody}>
            {builtinLoading ? (
              <UISkeletonList
                rows={3}
                trailing="action"
                bordered={false}
                label={t('admin.mcp.loadingProposals', undefined, 'Loading requests…')}
              />
            ) : (
              <UIAlert
                variant="error"
                message={t('admin.mcp.connectEndpointUnavailableTitle', undefined, 'Could not load MCP endpoint')}
                description={
                  builtinError
                  ?? t(
                    'admin.mcp.connectEndpointUnavailableDesc',
                    undefined,
                    'Check that Gateway and Host are running, then retry.',
                  )
                }
              />
            )}
          </div>
        </section>
      ) : (
        <>
          <section className={styles.panel}>
            <div className={styles.panelHeader}>
              <div className={styles.panelTitleBlock}>
                <h2 className={styles.panelTitle}>
                  {t('admin.mcp.connectClientTitle', undefined, 'External coding agent setup')}
                </h2>
                <p className={styles.panelDesc}>
                  {t(
                    'admin.mcp.connectClientDesc',
                    { project: connectProject?.name ?? projectId },
                    `Connect an external client to ${connectProject?.name ?? projectId} using environment variable references instead of plaintext secrets.`,
                  )}
                </p>
              </div>
            </div>
            <div className={styles.panelBodyStack}>
              <div className={styles.segmentedScroll}>
                <UISegmented
                  aria-label={t('admin.mcp.clientAriaLabel', undefined, 'External MCP client')}
                  value={selectedClient}
                  onChange={(val) => setSelectedClient(val as ExternalMcpClient)}
                  options={EXTERNAL_MCP_CLIENTS.map((client) => ({
                    value: client.id,
                    label: client.label,
                  }))}
                />
              </div>

              {generated && (
                <>
                  {generated.command && (
                    <UICodeBlock
                      title={t('admin.mcp.cliCommandLabel', undefined, 'CLI command')}
                      language="bash"
                      code={generated.command}
                      defaultWrap
                      wrappable={false}
                      copyable
                    />
                  )}

                  <UICodeBlock
                    title={generated.configPathHint}
                    language={generated.format}
                    code={generated.config}
                    defaultWrap
                    maxHeight={220}
                    wrappable={false}
                    copyable
                  />
                </>
              )}
            </div>
          </section>

          <section className={styles.panel}>
            <div className={styles.panelHeader}>
              <div className={styles.panelTitleBlock}>
                <h2 className={styles.panelTitle}>
                  {t('admin.mcp.mintTokenTitle', undefined, 'Project-scoped MCP token')}
                </h2>
                <p className={styles.panelDesc}>
                  {t(
                    'admin.mcp.mintTokenDesc',
                    undefined,
                    'Create a personal access token scoped to this project. Export it as KB_MCP_TOKEN in your shell — secrets are shown once and never stored.',
                  )}{' '}
                  <Link to="/account/tokens" style={{ color: 'var(--text-primary)', textDecoration: 'underline' }}>
                    {t('admin.mcp.manageTokensLink', undefined, 'Manage API tokens')}
                  </Link>
                </p>
              </div>
            </div>
            <div className={styles.panelBody}>
              {!canMintTokens ? (
                <UIAlert
                  variant="info"
                  message={t(
                    'admin.mcp.mintUnavailable',
                    undefined,
                    'Sign in with a human account (not a delegated token) to mint a new MCP token.',
                  )}
                />
              ) : (
                <form className={styles.tokenForm} onSubmit={(e) => void handleMintToken(e)}>
                  <div className={styles.tokenTopGrid}>
                    <UIField label={t('admin.mcp.tokenNameLabel', undefined, 'Token name')} htmlFor="mcp-token-name">
                      <UIInput
                        id="mcp-token-name"
                        value={tokenName}
                        onChange={setTokenName}
                        placeholder={t('admin.mcp.tokenNamePlaceholder', undefined, 'e.g. Claude Code')}
                      />
                    </UIField>
                    <UIField label={t('admin.mcp.tokenScopeLabel', undefined, 'Permissions scope')}>
                      <div className={styles.segmentedScroll}>
                        <UISegmented
                          value={tokenScopeMode}
                          onChange={(value) => setTokenScopeMode(value as TokenScopeMode)}
                          options={[
                            { value: 'role', label: t('admin.mcp.scopeRole', undefined, 'By role') },
                            { value: 'permissions', label: t('admin.mcp.scopePermissions', undefined, 'Custom') },
                            { value: 'all', label: t('admin.mcp.scopeAll', undefined, 'Full access') },
                          ]}
                        />
                      </div>
                    </UIField>
                  </div>

                  {tokenScopeMode === 'role' && tokenRoles.length > 0 && (
                    <UIField label={t('admin.mcp.selectRoleLabel', undefined, 'Role')} htmlFor="mcp-token-role">
                      <UISelect
                        id="mcp-token-role"
                        fullWidth
                        value={selectedRoleId}
                        onChange={(value) => setSelectedRoleId(String(value))}
                        options={tokenRoles.map((role) => ({
                          value: role.roleId || role.id,
                          label: `${role.title || role.slug} · ${formatPermissionCount(role.permissions.length, locale, t)}`,
                        }))}
                      />
                    </UIField>
                  )}

                  {tokenScopeMode === 'permissions' && (
                    <UIField label={t('admin.mcp.selectPermissionsLabel', undefined, 'Allowed permissions')}>
                      {catalogUnavailable ? (
                        <UIAlert
                          variant="info"
                          message={t(
                            'admin.mcp.catalogUnavailable',
                            undefined,
                            'Individual permission selection is unavailable for this account. Choose a role instead.',
                          )}
                        />
                      ) : (
                        <McpPermissionPicker
                          options={catalogPermissions}
                          selected={selectedPermissions}
                          onChange={setSelectedPermissions}
                        />
                      )}
                    </UIField>
                  )}

                  {mintError && <UIAlert variant="error" message={mintError} />}

                  <div className={styles.tokenFooter}>
                    <span className={styles.tokenFooterHint}>
                      {tokenScopeMode === 'all'
                        ? t('admin.mcp.scopeAllHint', undefined, 'Token inherits all of your permissions in this project.')
                        : tokenScopeMode === 'permissions' && selectedPermissions.length === 0
                          ? t('admin.mcp.selectAtLeastOnePerm', undefined, 'Select at least one permission to continue.')
                          : ''}
                    </span>
                    <UIButton variant="primary" htmlType="submit" loading={mintingToken} disabled={!canSubmitMint}>
                      {t('admin.mcp.createToken', undefined, 'Create MCP token')}
                    </UIButton>
                  </div>

                  {revealedToken && (
                    <div className={styles.tokenRevealed}>
                      <UIAlert
                        variant="warning"
                        message={t('admin.mcp.tokenRevealedTitle', undefined, 'Copy this token now — it is shown only once')}
                      />
                      <UICodeBlock
                        title="KB_MCP_TOKEN"
                        language="bash"
                        code={`export KB_MCP_TOKEN=${revealedToken}`}
                        defaultWrap
                        wrappable={false}
                        copyable
                      />
                      <div>
                        <UICopyButton
                          variant="default"
                          size="small"
                          value={revealedToken}
                          label={t('admin.mcp.copyToken', undefined, 'Copy token')}
                          onCopyError={() =>
                            onFallbackCopy?.({
                              label: 'KB_MCP_TOKEN',
                              text: revealedToken,
                            })
                          }
                        />
                      </div>
                    </div>
                  )}
                </form>
              )}
            </div>
          </section>
        </>
      )}
    </div>
  );
}
