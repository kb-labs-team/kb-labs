import { useMemo, useState } from 'react';
import { UIButton, UICodeBlock, UICopyButton, UIIcon, UIModal, UITag, UIText } from '@kb-labs/studio-ui-kit';
import { useLocale } from '@kb-labs/studio-hooks';
import { permissionLabels } from './marketplace-detail-helpers';
import type { PackageKind } from '../model/marketplace-catalog';

export const SHARE_PACKAGE_SCHEMA = 'kb.share-package/1' as const;

export interface SharePackageManifestCapabilities {
  cli?: { commands?: ReadonlyArray<{ path?: string; describe?: string }> };
  rest?: { basePath?: string; routes?: ReadonlyArray<{ method?: string; path?: string }> };
  workflows?: { handlers?: ReadonlyArray<{ id?: string; describe?: string }> };
  jobs?: { handlers?: ReadonlyArray<{ id?: string; describe?: string }> };
}

export interface SharePackageInput {
  id: string;
  version?: string;
  kind: PackageKind;
  scope: 'project' | 'platform';
  permissions?: unknown;
  manifest?: SharePackageManifestCapabilities;
  adapterCapabilities?: readonly string[];
  adapterImplements?: readonly string[];
}

export interface SharePackageSpec {
  schema: typeof SHARE_PACKAGE_SCHEMA;
  id: string;
  version?: string;
  kind: PackageKind;
  scope: 'project' | 'platform';
  capabilities: string[];
}

const SECRET_VALUE_PATTERN =
  /(?:kbl_pat_|kbl_app_|ghp_|gho_|ghu_|ghs_|xoxb-|xoxp-|AKIA[0-9A-Z]{8,}|Bearer\s+|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|\bsk-[A-Za-z0-9_-]{8,})/i;
const ENV_ASSIGNMENT_PATTERN = /(?:^|[\s;,])(?:\.env\b|[A-Za-z_][A-Za-z0-9_]*\s*=)/i;
const SECRET_ASSIGNMENT_PATTERN = /\b(?:token|secret|password|passwd|api[_-]?key|private[_-]?key|access[_-]?key|auth)\s*[:=]/i;
const HOST_PATH_PATTERN =
  /(?:^|[\s:])(?:file:\/\/|~\/|[a-zA-Z]:[\\/]|\\\\|\/(?:Users|home|root|etc|var|tmp|opt|usr|srv|private|Volumes|mnt|media|marketplace|workspace)(?:\/|$))/i;
const SAFE_VERSION_PATTERN = /^[0-9A-Za-z][0-9A-Za-z._+-]*$/;
const SAFE_PACKAGE_ID_PATTERN = /^(?:@[a-zA-Z0-9._-]+\/)?[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

function containsUnsafeShareData(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (SECRET_VALUE_PATTERN.test(trimmed)) return true;
  if (SECRET_ASSIGNMENT_PATTERN.test(trimmed)) return true;
  if (ENV_ASSIGNMENT_PATTERN.test(trimmed)) return true;
  if (HOST_PATH_PATTERN.test(trimmed)) return true;
  if (trimmed.includes('/.env') || trimmed === '.env') return true;
  return false;
}

function sanitizePackageId(rawId: string): string {
  const trimmed = rawId.trim();
  if (!trimmed || containsUnsafeShareData(trimmed) || !SAFE_PACKAGE_ID_PATTERN.test(trimmed)) {
    return 'unknown-package';
  }
  return trimmed;
}

function sanitizeVersion(rawVersion?: string): string | undefined {
  if (!rawVersion) return undefined;
  const trimmed = rawVersion.trim();
  if (!trimmed || containsUnsafeShareData(trimmed) || !SAFE_VERSION_PATTERN.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

function sanitizeCapabilityEntry(entry: string): string | null {
  const trimmed = entry.trim();
  if (!trimmed || containsUnsafeShareData(trimmed)) return null;
  if (trimmed.includes('\n') || trimmed.includes('\r')) return null;
  return trimmed;
}

export function sanitizePermissionLabels(permissions: unknown): string[] {
  return permissionLabels(permissions)
    .map((label) => label.trim())
    .filter((label) => label.length > 0 && !containsUnsafeShareData(label));
}

export function buildShareInstallCommand(packageId: string, version?: string): string {
  const safeId = sanitizePackageId(packageId);
  const safeVersion = sanitizeVersion(version);
  return safeVersion
    ? `kb marketplace install ${safeId}@${safeVersion}`
    : `kb marketplace install ${safeId}`;
}

export function collectShareCapabilities(input: SharePackageInput): string[] {
  const result = new Set<string>();
  const add = (raw: string | undefined) => {
    if (!raw) return;
    const sanitized = sanitizeCapabilityEntry(raw);
    if (sanitized) result.add(sanitized);
  };

  for (const command of input.manifest?.cli?.commands ?? []) {
    if (command.path && !containsUnsafeShareData(command.path)) {
      add(`cli:${command.path}`);
    }
  }
  for (const route of input.manifest?.rest?.routes ?? []) {
    const method = route.method?.trim().toUpperCase();
    const path = route.path?.trim();
    if (method && path && !containsUnsafeShareData(method) && !containsUnsafeShareData(path)) {
      add(`rest:${method} ${path}`);
    }
  }
  for (const handler of input.manifest?.workflows?.handlers ?? []) {
    if (handler.id && !containsUnsafeShareData(handler.id)) {
      add(`workflow:${handler.id}`);
    }
  }
  for (const job of input.manifest?.jobs?.handlers ?? []) {
    if (job.id && !containsUnsafeShareData(job.id)) {
      add(`job:${job.id}`);
    }
  }
  for (const capability of input.adapterCapabilities ?? []) {
    if (capability && !containsUnsafeShareData(capability)) {
      add(`adapter:${capability}`);
    }
  }
  for (const iface of input.adapterImplements ?? []) {
    if (iface && !containsUnsafeShareData(iface)) {
      add(`implements:${iface}`);
    }
  }

  return [...result].sort();
}

/** Build a strictly allowlisted, sanitized share spec without secrets, env values, or host paths. */
export function buildSharePackageSpec(input: SharePackageInput): SharePackageSpec {
  const id = sanitizePackageId(input.id);
  const version = sanitizeVersion(input.version);
  const capabilities = collectShareCapabilities(input);

  return {
    schema: SHARE_PACKAGE_SCHEMA,
    id,
    ...(version ? { version } : {}),
    kind: input.kind,
    scope: input.scope,
    capabilities,
  };
}

export interface SharePluginModalProps {
  open: boolean;
  onClose: () => void;
  packageId: string;
  name: string;
  version?: string;
  kind: PackageKind;
  scope: 'project' | 'platform';
  permissions?: unknown;
  manifest?: SharePackageManifestCapabilities;
  adapterCapabilities?: readonly string[];
  adapterImplements?: readonly string[];
}

export function SharePluginModal({
  open,
  onClose,
  packageId,
  name,
  version,
  kind,
  scope,
  permissions,
  manifest,
  adapterCapabilities,
  adapterImplements,
}: SharePluginModalProps) {
  const { t } = useLocale();

  const shareInput = useMemo<SharePackageInput>(
    () => ({
      id: packageId,
      version,
      kind,
      scope,
      permissions,
      manifest,
      adapterCapabilities,
      adapterImplements,
    }),
    [packageId, version, kind, scope, permissions, manifest, adapterCapabilities, adapterImplements],
  );

  const installCommand = useMemo(
    () => buildShareInstallCommand(packageId, version),
    [packageId, version],
  );

  const shareSpec = useMemo(
    () => buildSharePackageSpec(shareInput),
    [shareInput],
  );

  const shareSpecJson = useMemo(
    () => JSON.stringify(shareSpec, null, 2),
    [shareSpec],
  );

  const declaredPermissions = useMemo(
    () => sanitizePermissionLabels(permissions),
    [permissions],
  );
  const [showAllPermissions, setShowAllPermissions] = useState(false);
  const visiblePermissions = showAllPermissions ? declaredPermissions : declaredPermissions.slice(0, 8);
  const hiddenPermissionsCount = Math.max(0, declaredPermissions.length - visiblePermissions.length);

  const sectionStyle: React.CSSProperties = {
    display: 'flex',
    flexDirection: 'column',
    gap: 'var(--space-2, 8px)',
  };

  const sectionDividerStyle: React.CSSProperties = {
    paddingTop: 'var(--space-4, 16px)',
    borderTop: '1px solid var(--border-hairline, var(--border-primary))',
  };

  const sectionHeaderStyle: React.CSSProperties = {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 'var(--space-2, 8px)',
    flexWrap: 'wrap',
  };

  const labelGroupStyle: React.CSSProperties = {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 'var(--space-2, 8px)',
  };

  const tagListStyle: React.CSSProperties = {
    display: 'flex',
    flexWrap: 'wrap',
    gap: 'var(--space-2, 8px)',
  };

  return (
    <UIModal
      open={open}
      onCancel={onClose}
      title={t('plugins.detail.shareTitle', { name }, 'Share {name}')}
      description={t(
        'plugins.detail.shareDescription',
        undefined,
        'Copy the CLI command or sanitized JSON spec. Tokens, secrets, and local paths are excluded.',
      )}
      width={600}
      footer={
        <UIButton onClick={onClose}>
          {t('plugins.detail.shareDone', undefined, 'Done')}
        </UIButton>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4, 16px)' }}>
        <section style={sectionStyle}>
          <div style={sectionHeaderStyle}>
            <span style={labelGroupStyle}>
              <UIIcon name="terminal" size="sm" color="secondary" />
              <UIText variant="label">
                {t('plugins.detail.shareCommandLabel', undefined, 'Install command (CLI)')}
              </UIText>
            </span>
            <UICopyButton
              value={installCommand}
              label={t('plugins.detail.shareCopyCommand', undefined, 'Copy command')}
              aria-label={t('plugins.detail.shareCopyCommand', undefined, 'Copy command')}
            />
          </div>
          <div translate="no">
            <UICodeBlock code={installCommand} wrappable={false} copyable={false} defaultWrap />
          </div>
        </section>

        <section style={{ ...sectionStyle, ...sectionDividerStyle }}>
          <div style={sectionHeaderStyle}>
            <span style={labelGroupStyle}>
              <UIIcon name="shield" size="sm" color="secondary" />
              <UIText variant="label">
                {t('plugins.detail.sharePermissionsLabel', undefined, 'Declared permissions')}
              </UIText>
            </span>
          </div>
          {declaredPermissions.length > 0 ? (
            <>
              <div style={tagListStyle} translate="no">
                {visiblePermissions.map((label) => (
                  <UITag key={label} variant="neutral">
                    <code>{label}</code>
                  </UITag>
                ))}
              </div>
              {declaredPermissions.length > 8 && (
                <div>
                  <UIButton variant="text" size="small" style={{ paddingInline: 0 }} onClick={() => setShowAllPermissions((prev) => !prev)}>
                    {showAllPermissions
                      ? t('plugins.trust.hidePermissions', undefined, 'Hide permissions')
                      : t('plugins.trust.moreCount', { count: hiddenPermissionsCount }, '+{count} more')}
                  </UIButton>
                </div>
              )}
            </>
          ) : (
            <UIText variant="body-sm" color="secondary">
              {t('plugins.detail.sharePermissionsEmpty', undefined, 'No extra permissions declared.')}
            </UIText>
          )}
          {shareSpec.capabilities.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-2, 8px)', marginTop: 'var(--space-2, 8px)' }}>
              <UIText variant="caption" color="tertiary">
                {t('plugins.detail.shareCapabilitiesLabel', undefined, 'Declared capabilities')}
              </UIText>
              <div style={tagListStyle} translate="no">
                {shareSpec.capabilities.map((cap) => (
                  <UITag key={cap} variant="info">
                    <code>{cap}</code>
                  </UITag>
                ))}
              </div>
            </div>
          )}
        </section>

        <section style={{ ...sectionStyle, ...sectionDividerStyle }}>
          <div style={sectionHeaderStyle}>
            <span style={labelGroupStyle}>
              <UIIcon name="file-json" size="sm" color="secondary" />
              <UIText variant="label">
                {t('plugins.detail.shareSpecLabel', undefined, 'Share spec (JSON)')}
              </UIText>
            </span>
            <UICopyButton
              value={shareSpecJson}
              label={t('plugins.detail.shareCopySpec', undefined, 'Copy JSON')}
              aria-label={t('plugins.detail.shareCopySpec', undefined, 'Copy JSON')}
            />
          </div>
          <div translate="no">
            <UICodeBlock code={shareSpecJson} wrappable={false} copyable={false} maxHeight={220} />
          </div>
        </section>
      </div>
    </UIModal>
  );
}
