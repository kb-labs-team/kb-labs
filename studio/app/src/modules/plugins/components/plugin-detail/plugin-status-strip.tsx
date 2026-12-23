import { UISpace, UITag, UIIcon } from '@kb-labs/studio-ui-kit';
import { useLocale } from '@kb-labs/studio-hooks';
import type { PluginManifestEntry } from '@kb-labs/studio-data-client';
import './plugin-status-strip.css';

export interface PluginStatusStripProps {
  plugin: PluginManifestEntry;
}

const UNSAFE_URL_CHARS = /[\u0000-\u001F\u007F\u202A-\u202E\u2066-\u2069\\]/;
const MAX_EXTERNAL_URL_LENGTH = 4096;

export function toSafeExternalHttpUrl(raw: string | undefined): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_EXTERNAL_URL_LENGTH || UNSAFE_URL_CHARS.test(trimmed)) {
    return null;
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

export function PluginStatusStrip({ plugin }: PluginStatusStripProps) {
  const { t } = useLocale();
  const { manifest } = plugin;
  const display = manifest.display;
  const safeHomepage = toSafeExternalHttpUrl(display?.homepage);
  const safeRepository = toSafeExternalHttpUrl(display?.repository);
  const isValid = !plugin.validation || plugin.validation.valid;

  const cliCommands = manifest.cli?.commands || [];
  const restRoutes = manifest.rest?.routes || [];
  const workflowHandlers = manifest.workflows?.handlers || [];
  const jobs = manifest.jobs?.handlers || [];
  const permissions = manifest.permissions;
  const platformReqs = manifest.platform;

  const metrics: { value: string; label: string }[] = [
    { value: `v${manifest.version}`, label: typeof plugin.source === 'string' ? plugin.source : plugin.source?.kind || t('plugins.source.unknown', undefined, 'unknown') },
    ...(cliCommands.length > 0 ? [{ value: String(cliCommands.length), label: t('plugins.statusStrip.cliCommand', { count: cliCommands.length }, '{count, plural, one {CLI command} other {CLI commands}}') }] : []),
    ...(restRoutes.length > 0 ? [{ value: String(restRoutes.length), label: t('plugins.statusStrip.restRoute', { count: restRoutes.length }, '{count, plural, one {REST route} other {REST routes}}') }] : []),
    ...(workflowHandlers.length > 0 ? [{ value: String(workflowHandlers.length), label: t('plugins.statusStrip.workflow', { count: workflowHandlers.length }, '{count, plural, one {workflow} other {workflows}}') }] : []),
    ...(jobs.length > 0 ? [{ value: String(jobs.length), label: t('plugins.statusStrip.job', { count: jobs.length }, '{count, plural, one {scheduled job} other {scheduled jobs}}') }] : []),
  ];

  return (
    <div className="plugin-status-strip">
      <div className="plugin-status-strip__pulse">
        <div className="plugin-status-strip__status">
          <span className={`plugin-status-strip__dot${isValid ? '' : ' plugin-status-strip__dot--error'}`} />
          <span className="plugin-status-strip__status-label">
            {isValid ? t('plugins.statusStrip.validManifest', undefined, 'Valid manifest') : t('plugins.statusStrip.validationFailed', undefined, 'Validation failed')}
          </span>
        </div>

        <span className="plugin-status-strip__divider" />

        {metrics.map((metric, idx) => (
          <div className="plugin-status-strip__metric" key={`${metric.label}-${idx}`}>
            <span className="plugin-status-strip__value">{metric.value}</span>
            <span className="plugin-status-strip__label">{metric.label}</span>
          </div>
        ))}

        {permissions && (
          <div className="plugin-status-strip__metric plugin-status-strip__metric--warning">
            <UIIcon name="LockOutlined" />
            <span className="plugin-status-strip__value">{t('plugins.statusStrip.requiresPermissions', undefined, 'Requires permissions')}</span>
          </div>
        )}
      </div>

      {platformReqs?.requires && platformReqs.requires.length > 0 && (
        <UISpace wrap size="small">
          <span className="plugin-status-strip__label">{t('plugins.statusStrip.platformRequirements', undefined, 'Platform requirements:')}</span>
          {platformReqs.requires.map((req) => (
            <UITag key={req}>{req}</UITag>
          ))}
        </UISpace>
      )}

      {display?.tags && display.tags.length > 0 && (
        <UISpace wrap size="small">
          {display.tags.map((tag, idx) => (
            <UITag key={typeof tag === 'string' ? tag : `tag-${idx}`}>
              {typeof tag === 'string' ? tag : JSON.stringify(tag)}
            </UITag>
          ))}
        </UISpace>
      )}

      {(display?.homepage || display?.repository) && (
        <div className="plugin-status-strip__links">
          {display?.homepage && (
            safeHomepage ? (
              <a href={safeHomepage} target="_blank" rel="noopener noreferrer">
                <UIIcon name="GlobalOutlined" />
                {t('plugins.common.homepage', undefined, 'Homepage')}
              </a>
            ) : (
              <span className="plugin-status-strip__unsafe-link" data-blocked-url="true">
                <UIIcon name="GlobalOutlined" />
                {t('plugins.detail.homepageBlocked', undefined, 'Homepage (blocked unsafe URL)')}
              </span>
            )
          )}
          {display?.repository && (
            safeRepository ? (
              <a href={safeRepository} target="_blank" rel="noopener noreferrer">
                <UIIcon name="LinkOutlined" />
                {t('plugins.common.repository', undefined, 'Repository')}
              </a>
            ) : (
              <span className="plugin-status-strip__unsafe-link" data-blocked-url="true">
                <UIIcon name="LinkOutlined" />
                {t('plugins.detail.repositoryBlocked', undefined, 'Repository (blocked unsafe URL)')}
              </span>
            )
          )}
        </div>
      )}
    </div>
  );
}
