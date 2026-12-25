import { UIAlert, UICheckbox } from '@kb-labs/studio-ui-kit';
import { useLocale } from '@kb-labs/studio-hooks';
import styles from './marketplace-install-dialog.module.css';

export interface PermissionDiffResult {
  added: string[];
  removed: string[];
  unchanged: string[];
}

export function computePermissionDiff(
  previousPermissions: readonly string[] = [],
  nextPermissions: readonly string[] = [],
): PermissionDiffResult {
  const prevSet = new Set(previousPermissions);
  const nextSet = new Set(nextPermissions);

  const added: string[] = [];
  const unchanged: string[] = [];
  const removed: string[] = [];

  for (const permission of nextSet) {
    if (prevSet.has(permission)) {
      unchanged.push(permission);
    } else {
      added.push(permission);
    }
  }

  for (const permission of prevSet) {
    if (!nextSet.has(permission)) {
      removed.push(permission);
    }
  }

  return { added, removed, unchanged };
}

export function PluginTrustMatrixNotice() {
  const { t } = useLocale();

  return (
    <section
      className={styles.trustDisclosure}
      aria-label={t('plugins.trust.title', undefined, 'Plugin trust model')}
    >
      <h4 className={styles.trustDisclosureTitle}>
        {t('plugins.trust.title', undefined, 'Plugin trust model')}
      </h4>
      <dl className={styles.trustMatrix}>
        <div className={styles.trustRow}>
          <dt>{t('plugins.trust.enforcedLabel', undefined, 'Enforced')}</dt>
          <dd>
            {t(
              'plugins.trust.enforcedText',
              undefined,
              'backend execution runs under OS cell containment governed by manifest.json permissions.',
            )}
          </dd>
        </div>
        <div className={styles.trustRow}>
          <dt>{t('plugins.trust.notIsolatedLabel', undefined, 'Not isolated')}</dt>
          <dd>
            {t(
              'plugins.trust.notIsolatedText',
              undefined,
              'Studio UI plugin widgets share the same browser origin without <iframe sandbox>. Only install trusted UI plugins.',
            )}
          </dd>
        </div>
      </dl>
    </section>
  );
}

export interface PermissionDiffGateProps {
  previousPermissions?: readonly string[];
  nextPermissions?: readonly string[];
  approved: boolean;
  onApprovalChange: (approved: boolean) => void;
}

export function PermissionDiffGate({
  previousPermissions = [],
  nextPermissions = [],
  approved,
  onApprovalChange,
}: PermissionDiffGateProps) {
  const { t } = useLocale();
  const diff = computePermissionDiff(previousPermissions, nextPermissions);

  if (diff.added.length === 0 && diff.removed.length === 0) {
    return null;
  }

  const pluralSuffix = diff.added.length === 1 ? '' : 's';

  return (
    <section
      className={styles.permissions}
      aria-label={t('plugins.trust.diffAria', undefined, 'Permission changes for update')}
    >
      <h3>{t('plugins.trust.diffHeading', undefined, 'Permission changes')}</h3>
      {diff.added.length > 0 && (
        <UIAlert
          variant="warning"
          showIcon
          message={t(
            'plugins.trust.addedWarning',
            { count: diff.added.length, pluralSuffix },
            'Update requests {count} new permission{pluralSuffix}',
          )}
          description={(
            <ul className={styles.values}>
              {diff.added.map((permission) => (
                <li key={`add-${permission}`}><code>+ {permission}</code></li>
              ))}
            </ul>
          )}
        />
      )}
      {diff.removed.length > 0 && (
        <div className={styles.fact}>
          <dt>{t('plugins.trust.removedLabel', undefined, 'Removed')}</dt>
          <dd>
            <ul className={styles.values}>
              {diff.removed.map((permission) => (
                <li key={`rm-${permission}`}><code>- {permission}</code></li>
              ))}
            </ul>
          </dd>
        </div>
      )}
      {diff.added.length > 0 && (
        <div className={styles.diffApproval}>
          <UICheckbox checked={approved} onChange={onApprovalChange}>
            {t(
              'plugins.trust.approveCheckbox',
              undefined,
              'I understand and approve these new permissions',
            )}
          </UICheckbox>
        </div>
      )}
    </section>
  );
}
