import { useWorkflowStudioI18n } from '../../i18n/messages';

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
      <span style={{ color: 'var(--text-tertiary)', fontSize: 13, padding: 12 }}>—</span>
    )
  }

  const safeHref = toSafeArtifactHref(url);
  if (!safeHref) {
    return (
      <span
        data-blocked-url="true"
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          padding: '5px 12px',
          background: 'var(--bg-secondary)',
          border: '1px solid var(--border-primary)',
          borderRadius: 6,
          fontSize: 13,
          color: 'var(--text-tertiary)',
          fontFamily: 'monospace' }}
      >
        {label ?? url}
        <span style={{ fontSize: 11, opacity: 0.75 }}>{t('workflow.artifacts.blockedUnsafeUrl', undefined, '(blocked unsafe URL scheme)')}</span>
      </span>
    )
  }

  return (
    <a
      href={safeHref}
      target="_blank"
      rel="noopener noreferrer"
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        padding: '5px 12px',
        background: 'var(--bg-secondary)',
        border: '1px solid var(--border-primary)',
        borderRadius: 6,
        fontSize: 13,
        color: 'var(--link)',
        textDecoration: 'none',
        fontWeight: 500 }}
    >
      {label ?? url}
      <span style={{ fontSize: 11, opacity: 0.6 }}>↗</span>
    </a>
  )
}
