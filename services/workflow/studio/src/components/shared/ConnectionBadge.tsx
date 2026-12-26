import { useWorkflowStudioI18n } from '../../i18n/messages';
import { UITooltip, type SSEConnectionStatus } from '@kb-labs/sdk/studio'

interface ConnectionBadgeProps {
  status: SSEConnectionStatus;
  lastEventAt?: Date;
}

const DOT_STYLE: React.CSSProperties = {
  display: 'inline-block',
  width: 7,
  height: 7,
  borderRadius: '50%',
  marginRight: 5,
  flexShrink: 0 }

const CONTAINER: React.CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  fontSize: 12,
  fontWeight: 500,
  cursor: 'default',
  userSelect: 'none' }

export function ConnectionBadge({ status, lastEventAt }: ConnectionBadgeProps) {
  const { t } = useWorkflowStudioI18n();
  if (status === 'closed') {return null}

  const tooltip = lastEventAt
    ? t(
        'workflow.connection.lastUpdate',
        { seconds: Math.round((Date.now() - lastEventAt.getTime()) / 1000) },
        `Last update: ${Math.round((Date.now() - lastEventAt.getTime()) / 1000)}s ago`,
      )
    : undefined

  if (status === 'live') {
    return (
      <UITooltip title={tooltip}>
        <span style={{ ...CONTAINER, color: 'var(--success-text)' }}>
          <span
            style={{
              ...DOT_STYLE,
              background: 'var(--success-text)',
              boxShadow: '0 0 0 0 rgba(63,185,80,0.4)',
              animation: 'kb-sse-pulse 2s ease-in-out infinite',
            }}
          />
          {t('workflow.connection.live', undefined, 'Live')}
          <style>{`
            @keyframes kb-sse-pulse {
              0%   { box-shadow: 0 0 0 0 rgba(63,185,80,0.5); }
              70%  { box-shadow: 0 0 0 5px rgba(63,185,80,0); }
              100% { box-shadow: 0 0 0 0 rgba(63,185,80,0); }
            }
          `}</style>
        </span>
      </UITooltip>
    )
  }

  if (status === 'reconnecting') {
    return (
      <UITooltip title={t('workflow.connection.reconnectingTitle', undefined, 'Reconnecting to event stream…')}>
        <span style={{ ...CONTAINER, color: 'var(--warning-text)' }}>
          <span style={{ ...DOT_STYLE, background: 'var(--warning-text)', opacity: 0.9 }} />
          {t('workflow.connection.reconnectingEllipsis', undefined, 'Reconnecting…')}
        </span>
      </UITooltip>
    )
  }

  // connecting
  return (
    <UITooltip title={t('workflow.connection.connectingTitle', undefined, 'Connecting to event stream…')}>
      <span style={{ ...CONTAINER, color: 'var(--text-tertiary)' }}>
        <span style={{ ...DOT_STYLE, background: 'var(--text-tertiary)' }} />
        {t('workflow.connection.connectingEllipsis', undefined, 'Connecting…')}
      </span>
    </UITooltip>
  )
}
