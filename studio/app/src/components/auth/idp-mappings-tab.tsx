/**
 * @module @kb-labs/studio-app/components/auth/idp-mappings-tab
 *
 * IdP group-to-role mappings CRUD tab (`S-506.10`):
 * - Desktop: aligned hairline table resolving human role titles and compact orphaned namespaces
 * - Mobile (<= 767px): single L1 inset hairline list with zero horizontal overflow
 */

import * as React from 'react';
import { MEDIA_QUERIES } from '@kb-labs/studio-ui-core';
import { useLocale } from '@kb-labs/studio-hooks';
import {
  UIAlert,
  UIButton,
  UIConfirmModal,
  UIEmptyState,
  UIField,
  UIIcon,
  UIInput,
  UIInputNumber,
  UIModal,
  UISelect,
  UISkeletonTable,
  UIStatusBadge,
  UISwitch,
  UITable,
  UITag,
  UIText,
} from '@kb-labs/studio-ui-kit';
import {
  useAdminRolesQuery,
  useCreateIdpMappingMutation,
  useDeleteIdpMappingMutation,
  useIdpMappingsQuery,
  useUpdateIdpMappingMutation,
} from '@/auth/use-auth-queries';
import {
  extractGatewayError,
  type AdminAuthProviderView,
  type IdpGroupMappingRecord,
} from '@/auth/auth-admin-client';
import pageStyles from '@/pages/admin-authentication-page.module.css';
import drawerStyles from './oidc-provider-drawer.module.css';

interface RoleOption {
  roleId: string;
  slug?: string;
  title?: string;
  scope?: 'organization' | 'project' | string;
}

function formatClaimAge(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '—';
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round((minutes / 60) * 10) / 10;
  return `${hours}h`;
}

function shortenNamespaceId(ns: string): string {
  if (ns.length <= 18) return ns;
  return `${ns.slice(0, 10)}…${ns.slice(-6)}`;
}

function useIsMobileViewport(): boolean {
  const [mobile, setMobile] = React.useState(false);
  React.useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    const mq = window.matchMedia(MEDIA_QUERIES.mobile);
    const update = () => setMobile(mq.matches);
    update();
    mq.addEventListener('change', update);
    return () => mq.removeEventListener('change', update);
  }, []);
  return mobile;
}

export interface IdpMappingsTabProps {
  providers: readonly AdminAuthProviderView[];
  canManage: boolean;
}

export function IdpMappingsTab({ providers, canManage }: IdpMappingsTabProps) {
  const { t } = useLocale();
  const isMobile = useIsMobileViewport();
  const mappingsQuery = useIdpMappingsQuery(true);
  const rolesQuery = useAdminRolesQuery<RoleOption>(true);
  const createMutation = useCreateIdpMappingMutation();
  const updateMutation = useUpdateIdpMappingMutation();
  const deleteMutation = useDeleteIdpMappingMutation();

  const [modalOpen, setModalOpen] = React.useState(false);
  const [editing, setEditing] = React.useState<IdpGroupMappingRecord | null>(null);
  const [deleteTarget, setDeleteTarget] = React.useState<IdpGroupMappingRecord | null>(null);
  const [formError, setFormError] = React.useState<string | null>(null);

  const [providerNamespaceId, setProviderNamespaceId] = React.useState('');
  const [externalGroupId, setExternalGroupId] = React.useState('');
  const [scopeType, setScopeType] = React.useState<'organization' | 'project'>('organization');
  const [projectId, setProjectId] = React.useState('');
  const [roleId, setRoleId] = React.useState('');
  const [enabled, setEnabled] = React.useState(true);
  const [requireFreshClaims, setRequireFreshClaims] = React.useState(false);
  const [maxAgeMinutes, setMaxAgeMinutes] = React.useState(60);

  const externalProviders = React.useMemo(
    () =>
      providers.filter(
        (p) => p.id !== 'email-password' && Boolean(p.providerNamespaceId),
      ),
    [providers],
  );

  const providerNameByNs = React.useMemo(() => {
    const map = new Map<string, string>();
    for (const p of externalProviders) {
      if (p.providerNamespaceId) {
        map.set(p.providerNamespaceId, p.displayName);
      }
    }
    return map;
  }, [externalProviders]);

  const roleTitleById = React.useMemo(() => {
    const map = new Map<string, string>();
    for (const r of rolesQuery.data ?? []) {
      map.set(r.roleId, r.title ?? r.slug ?? r.roleId);
    }
    return map;
  }, [rolesQuery.data]);

  const roleOptions = React.useMemo(() => {
    return (rolesQuery.data ?? [])
      .filter((r) => !r.scope || r.scope === scopeType)
      .map((r) => ({ label: r.title ?? r.slug ?? r.roleId, value: r.roleId }));
  }, [rolesQuery.data, scopeType]);

  const openCreate = () => {
    setEditing(null);
    setFormError(null);
    setProviderNamespaceId(externalProviders[0]?.providerNamespaceId ?? '');
    setExternalGroupId('');
    setScopeType('organization');
    setProjectId('');
    setRoleId('org-member');
    setEnabled(true);
    setRequireFreshClaims(false);
    setMaxAgeMinutes(60);
    setModalOpen(true);
  };

  const openEdit = (record: IdpGroupMappingRecord) => {
    setEditing(record);
    setFormError(null);
    setProviderNamespaceId(record.providerNamespaceId);
    setExternalGroupId(record.externalGroupId);
    setScopeType(record.scopeType);
    setProjectId(record.projectId);
    setRoleId(record.roleId);
    setEnabled(record.enabled);
    setRequireFreshClaims(record.requireFreshClaims);
    setMaxAgeMinutes(Math.max(1, Math.round((record.maxGroupClaimAgeMs || 3_600_000) / 60_000)));
    setModalOpen(true);
  };

  const handleSave = async () => {
    setFormError(null);
    try {
      if (editing) {
        await updateMutation.mutateAsync({
          mappingId: editing.mappingId,
          payload: {
            roleId,
            enabled,
            requireFreshClaims,
            maxGroupClaimAgeMs: Math.max(1, maxAgeMinutes) * 60_000,
          },
        });
      } else {
        await createMutation.mutateAsync({
          providerNamespaceId,
          externalGroupId: externalGroupId.trim(),
          scopeType,
          ...(scopeType === 'project' ? { projectId: projectId.trim() } : {}),
          roleId,
          enabled,
          requireFreshClaims,
          maxGroupClaimAgeMs: Math.max(1, maxAgeMinutes) * 60_000,
        });
      }
      setModalOpen(false);
    } catch (err) {
      setFormError(
        extractGatewayError(err).message ??
          t('admin.auth.mappings.saveError', undefined, 'Failed to save group mapping.'),
      );
    }
  };

  const confirmDelete = async () => {
    if (!deleteTarget) return;
    try {
      await deleteMutation.mutateAsync(deleteTarget.mappingId);
      setDeleteTarget(null);
    } catch (err) {
      setFormError(extractGatewayError(err).message ?? 'Failed to delete mapping.');
      setDeleteTarget(null);
    }
  };

  const providerSelectOptions = React.useMemo(() => {
    const opts = externalProviders.map((p) => ({
      label: p.displayName,
      value: p.providerNamespaceId!,
    }));
    if (editing && !opts.some((o) => o.value === editing.providerNamespaceId)) {
      opts.push({
        label: `${t('admin.auth.mappings.deletedProvider', undefined, 'Removed provider')} (${shortenNamespaceId(editing.providerNamespaceId)})`,
        value: editing.providerNamespaceId,
      });
    }
    return opts;
  }, [editing, externalProviders, t]);

  if (mappingsQuery.isLoading) {
    return (
      <div className={`${pageStyles.panel} ${pageStyles.panelPadded}`}>
        <UISkeletonTable rows={4} />
      </div>
    );
  }

  if (mappingsQuery.isError) {
    return (
      <UIAlert
        variant="error"
        showIcon
        message={t('admin.auth.mappings.loadError', undefined, 'Failed to load IdP group mappings.')}
      />
    );
  }

  const mappings = mappingsQuery.data ?? [];

  const renderProviderCell = (nsId: string) => {
    const resolvedName = providerNameByNs.get(nsId);
    if (resolvedName) {
      return <UIText weight="medium" size="sm">{resolvedName}</UIText>;
    }
    return (
      <div className={pageStyles.providerMeta} title={nsId}>
        <UIText size="xs" color="secondary">
          {t('admin.auth.mappings.deletedProvider', undefined, 'Removed provider')}
        </UIText>
        <span className={pageStyles.providerId}>{shortenNamespaceId(nsId)}</span>
      </div>
    );
  };

  return (
    <div className={pageStyles.sectionStack}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
        <UIText size="sm" color="secondary">
          {t(
            'admin.auth.mappings.description',
            undefined,
            'Map identity provider groups or roles to organization and project RBAC roles.',
          )}
        </UIText>
        {canManage && (
          <UIButton
            variant="primary"
            icon={<UIIcon name="plus" size="sm" />}
            disabled={externalProviders.length === 0}
            onClick={openCreate}
          >
            {t('admin.auth.mappings.add', undefined, 'Add mapping')}
          </UIButton>
        )}
      </div>

      {mappings.length === 0 ? (
        <div className={`${pageStyles.panel} ${pageStyles.panelPadded}`}>
          <UIEmptyState
            title={t('admin.auth.mappings.emptyTitle', undefined, 'No group mappings configured')}
            description={t(
              'admin.auth.mappings.emptyDescription',
              undefined,
              'Connect an external SSO provider and map its groups to roles for automatic access management.',
            )}
          />
        </div>
      ) : isMobile ? (
        <div className={pageStyles.mobileInsetList}>
          {mappings.map((m) => (
            <div key={m.mappingId} className={pageStyles.mobileRow}>
              <div className={pageStyles.mobileCardHeader}>
                <div className={pageStyles.providerMeta}>
                  <UIText weight="semibold" size="sm">{m.externalGroupId}</UIText>
                  {renderProviderCell(m.providerNamespaceId)}
                </div>
                <UIStatusBadge status={m.enabled ? 'active' : 'disabled'} />
              </div>
              <div className={pageStyles.mobileCardMeta}>
                <UITag>{m.scopeType === 'project' ? `${m.projectId}` : t('admin.auth.mappings.scopeOrg', undefined, 'Organization')}</UITag>
                <UITag>{roleTitleById.get(m.roleId) ?? m.roleId}</UITag>
                {m.requireFreshClaims && (
                  <UITag>{t('admin.auth.mappings.freshAge', { age: formatClaimAge(m.maxGroupClaimAgeMs) }, 'Fresh ≤ {age}')}</UITag>
                )}
              </div>
              {canManage && (
                <div className={pageStyles.mobileCardActions}>
                  <UIButton size="small" onClick={() => openEdit(m)}>
                    {t('common.edit', undefined, 'Edit')}
                  </UIButton>
                  <UIButton size="small" danger onClick={() => setDeleteTarget(m)}>
                    {t('common.delete', undefined, 'Delete')}
                  </UIButton>
                </div>
              )}
            </div>
          ))}
        </div>
      ) : (
        <div className={`${pageStyles.panel} ${canManage ? pageStyles.clickableTable : ''}`}>
          <UITable<IdpGroupMappingRecord>
            rowKey="mappingId"
            dataSource={mappings}
            pagination={false}
            onRow={(row) =>
              canManage
                ? {
                    onClick: () => openEdit(row),
                  }
                : {}
            }
            columns={[
              {
                key: 'provider',
                title: t('admin.auth.mappings.colProvider', undefined, 'Provider'),
                render: (_v, row) => renderProviderCell(row.providerNamespaceId),
              },
              {
                key: 'group',
                title: t('admin.auth.mappings.colGroup', undefined, 'External group'),
                render: (_v, row) => (
                  <span className={drawerStyles.monoInput}>{row.externalGroupId}</span>
                ),
              },
              {
                key: 'scope',
                title: t('admin.auth.mappings.colScope', undefined, 'Scope'),
                render: (_v, row) =>
                  row.scopeType === 'project'
                    ? `${t('admin.auth.mappings.scopeProject', undefined, 'Project')}: ${row.projectId}`
                    : t('admin.auth.mappings.scopeOrg', undefined, 'Organization'),
              },
              {
                key: 'role',
                title: t('admin.auth.mappings.colRole', undefined, 'Role'),
                render: (_v, row) => (
                  <UITag>{roleTitleById.get(row.roleId) ?? row.roleId}</UITag>
                ),
              },
              {
                key: 'freshness',
                title: t('admin.auth.mappings.colFreshness', undefined, 'Claim freshness'),
                render: (_v, row) =>
                  row.requireFreshClaims
                    ? t('admin.auth.mappings.freshAge', { age: formatClaimAge(row.maxGroupClaimAgeMs) }, 'Fresh ≤ {age}')
                    : t('admin.auth.mappings.anyAge', undefined, 'Any'),
              },
              {
                key: 'status',
                title: t('admin.auth.mappings.colStatus', undefined, 'Status'),
                render: (_v, row) => <UIStatusBadge status={row.enabled ? 'active' : 'disabled'} />,
              },
              ...(canManage
                ? [
                    {
                      key: 'actions',
                      title: '',
                      align: 'right' as const,
                      render: (_v: unknown, row: IdpGroupMappingRecord) => (
                        <div
                          className={pageStyles.rowActionCell}
                          onClick={(e) => {
                            e.stopPropagation();
                          }}
                        >
                          <UIButton size="small" onClick={() => openEdit(row)}>
                            {t('common.edit', undefined, 'Edit')}
                          </UIButton>
                          <UIButton size="small" danger onClick={() => setDeleteTarget(row)}>
                            {t('common.delete', undefined, 'Delete')}
                          </UIButton>
                        </div>
                      ),
                    },
                  ]
                : []),
            ]}
          />
        </div>
      )}

      <UIModal
        open={modalOpen}
        onCancel={() => setModalOpen(false)}
        title={
          editing
            ? t('admin.auth.mappings.editTitle', undefined, 'Edit group mapping')
            : t('admin.auth.mappings.createTitle', undefined, 'Add group mapping')
        }
        footer={[
          <UIButton key="cancel" onClick={() => setModalOpen(false)}>
            {t('common.cancel', undefined, 'Cancel')}
          </UIButton>,
          <UIButton
            key="save"
            variant="primary"
            loading={createMutation.isPending || updateMutation.isPending}
            disabled={!providerNamespaceId || !externalGroupId.trim() || !roleId}
            onClick={() => {
              void handleSave();
            }}
          >
            {t('common.save', undefined, 'Save')}
          </UIButton>,
        ]}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {formError && <UIAlert variant="error" showIcon message={formError} />}

          <div className={drawerStyles.gridTwoCol}>
            <UIField
              label={t('admin.auth.mappings.colProvider', undefined, 'Provider')}
              required
            >
              <UISelect
                fullWidth
                value={providerNamespaceId}
                disabled={Boolean(editing)}
                onChange={(v) => setProviderNamespaceId(String(v))}
                options={providerSelectOptions}
              />
            </UIField>

            <UIField
              label={t('admin.auth.mappings.colGroup', undefined, 'External group')}
              required
              hint={
                editing
                  ? t('admin.auth.mappings.immutableCoord', undefined, 'Mapping coordinates are read-only after creation.')
                  : undefined
              }
            >
              <UIInput
                className={drawerStyles.monoInput}
                value={externalGroupId}
                disabled={Boolean(editing)}
                placeholder="engineering"
                onChange={(v) => setExternalGroupId(v)}
              />
            </UIField>
          </div>

          <div className={drawerStyles.gridTwoCol}>
            <UIField label={t('admin.auth.mappings.colScope', undefined, 'Scope')}>
              <UISelect
                fullWidth
                value={scopeType}
                disabled={Boolean(editing)}
                onChange={(v) => {
                  const nextScope = v as 'organization' | 'project';
                  setScopeType(nextScope);
                }}
                options={[
                  { label: t('admin.auth.mappings.scopeOrg', undefined, 'Organization'), value: 'organization' },
                  { label: t('admin.auth.mappings.scopeProject', undefined, 'Project'), value: 'project' },
                ]}
              />
            </UIField>

            <UIField label={t('admin.auth.mappings.colRole', undefined, 'Role')} required>
              <UISelect
                fullWidth
                value={roleId}
                onChange={(v) => setRoleId(String(v))}
                options={roleOptions.length > 0 ? roleOptions : [{ label: roleTitleById.get(roleId) ?? roleId, value: roleId }]}
              />
            </UIField>
          </div>

          {scopeType === 'project' && (
            <UIField label={t('admin.auth.mappings.projectId', undefined, 'Project ID')} required>
              <UIInput
                className={drawerStyles.monoInput}
                value={projectId}
                disabled={Boolean(editing)}
                placeholder="project-alpha"
                onChange={(v) => setProjectId(v)}
              />
            </UIField>
          )}

          <div className={drawerStyles.settingList}>
            <div className={drawerStyles.settingRow}>
              <div className={drawerStyles.settingCopy}>
                <span className={drawerStyles.settingTitle}>
                  {t('admin.auth.drawer.enabled', undefined, 'Enabled')}
                </span>
                <p className={drawerStyles.settingDesc}>
                  {t(
                    'admin.auth.mappings.enabledHint',
                    undefined,
                    'Grant this role immediately to members matching the external group.',
                  )}
                </p>
              </div>
              <UISwitch
                checked={enabled}
                onChange={setEnabled}
                aria-label={t('admin.auth.drawer.enabled', undefined, 'Enabled')}
              />
            </div>

            <div className={drawerStyles.settingRow}>
              <div className={drawerStyles.settingCopy}>
                <span className={drawerStyles.settingTitle}>
                  {t('admin.auth.mappings.requireFresh', undefined, 'Require fresh group claims')}
                </span>
                <p className={drawerStyles.settingDesc}>
                  {t(
                    'admin.auth.mappings.requireFreshHint',
                    undefined,
                    'Only enforce this grant when group claims were verified by the IdP within the max age window.',
                  )}
                </p>
              </div>
              <UISwitch
                checked={requireFreshClaims}
                onChange={setRequireFreshClaims}
                aria-label={t('admin.auth.mappings.requireFresh', undefined, 'Require fresh group claims')}
              />
            </div>
          </div>

          {requireFreshClaims && (
            <UIField label={t('admin.auth.mappings.maxAgeMinutes', undefined, 'Max claim age (minutes)')}>
              <UIInputNumber
                min={1}
                max={10080}
                value={maxAgeMinutes}
                onChange={(v) => setMaxAgeMinutes(typeof v === 'number' ? v : 60)}
                style={{ width: '100%' }}
              />
            </UIField>
          )}
        </div>
      </UIModal>

      <UIConfirmModal
        open={Boolean(deleteTarget)}
        title={t('admin.auth.mappings.deleteConfirmTitle', undefined, 'Delete group mapping?')}
        description={t(
          'admin.auth.mappings.deleteConfirmBody',
          { group: deleteTarget?.externalGroupId ?? '' },
          'Users granted access through {group} will lose those mapped permissions on next evaluation.',
        )}
        confirmLabel={t('common.delete', undefined, 'Delete')}
        danger
        loading={deleteMutation.isPending}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => {
          void confirmDelete();
        }}
      />
    </div>
  );
}
