import { useWorkflowStudioI18n } from '../../i18n/messages';
import styles from './LinkViewer.module.css';

const UNSAFE_URL_CHARS = /[\u0000-\u001F\u007F\u202A-\u202E\u2066-\u2069\\]/;
const MAX_ARTIFACT_URL_LENGTH = 4096;

export function toSafeArtifactHref(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_ARTIFACT_URL_LENGTH || UNSAFE_URL_CHARS.test(trimmed)) {
    return null;
  }
  if (trimmed.startsWith('/')) {
    return trimmed.startsWith('//') ? null : trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

export function LinkViewer({ data, label }: { data: unknown; label?: string }) {
  const { t } = useWorkflowStudioI18n();
  const url = typeof data === 'string' ? data : null

  if (!url) {
    return (
      <span className={styles.empty}>—</span>
    )
  }

  const safeHref = toSafeArtifactHref(url);
  if (!safeHref) {
    return (
      <span data-blocked-url="true" className={styles.blocked}>
        {label ?? url}
        <span className={styles.blockedHint}>{t('workflow.artifacts.blockedUnsafeUrl', undefined, '(blocked unsafe URL scheme)')}</span>
      </span>
    )
  }

  return (
    <a
      href={safeHref}
      target="_blank"
      rel="noopener noreferrer"
      className={styles.link}
    >
      {label ?? url}
      <span className={styles.arrow}>↗</span>
    </a>
  )
}
