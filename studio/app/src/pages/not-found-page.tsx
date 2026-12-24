import * as React from 'react';
import { Link, useNavigate, useLocation } from 'react-router-dom';
import { useLocale } from '@kb-labs/studio-hooks';
import { UIButton } from '@kb-labs/studio-ui-kit';
import {
  ArrowLeft,
  Blocks,
  Check,
  Copy,
  Folder,
  Home,
  LayoutDashboard,
  LineChart,
  ScrollText,
  Search,
} from 'lucide-react';
import { useOptionalCommandPalette } from '../providers/command-palette-provider';
import styles from './not-found-page.module.css';

const QUICK_DESTINATIONS = [
  { to: '/', label: 'Dashboard', icon: LayoutDashboard },
  { to: '/projects', label: 'Projects', icon: Folder },
  { to: '/marketplace', label: 'Marketplace', icon: Blocks },
  { to: '/observability/prometheus-metrics', label: 'Metrics', icon: LineChart },
  { to: '/observability/logs', label: 'Logs', icon: ScrollText },
] as const;

function getShortcutLabel(): string {
  if (typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.platform)) {
    return '⌘K';
  }
  return 'Ctrl K';
}

export function NotFoundPage() {
  const { t } = useLocale();
  const navigate = useNavigate();
  const location = useLocation();
  const commandPalette = useOptionalCommandPalette();
  const [copied, setCopied] = React.useState(false);
  const resetTimerRef = React.useRef<number | undefined>(undefined);

  const fullPath = `${location.pathname}${location.search}`;
  const isPluginRoute = location.pathname.startsWith('/p/');
  const primaryTarget = isPluginRoute ? '/marketplace' : '/';
  const destinations = React.useMemo(
    () => QUICK_DESTINATIONS
      .filter((item) => item.to !== primaryTarget)
      .map((item) => ({
        ...item,
        label: item.to === '/'
          ? t('auth.notFound.destinations.dashboard', undefined, 'Dashboard')
          : item.to === '/projects'
            ? t('auth.notFound.destinations.projects', undefined, 'Projects')
            : item.to === '/marketplace'
              ? t('nav.marketplace', undefined, 'Marketplace')
              : item.to === '/observability/prometheus-metrics'
                ? t('auth.notFound.destinations.metrics', undefined, 'Metrics')
                : t('auth.notFound.destinations.logs', undefined, 'Logs'),
      })),
    [primaryTarget, t],
  );
  const shortcutLabel = React.useMemo(() => getShortcutLabel(), []);

  React.useEffect(() => {
    return () => {
      if (resetTimerRef.current !== undefined) {
        window.clearTimeout(resetTimerRef.current);
      }
    };
  }, []);

  const handleCopyPath = async () => {
    try {
      await navigator.clipboard.writeText(fullPath);
      setCopied(true);
      if (resetTimerRef.current !== undefined) {
        window.clearTimeout(resetTimerRef.current);
      }
      resetTimerRef.current = window.setTimeout(() => {
        setCopied(false);
      }, 1800);
    } catch {
      // Clipboard API can be unavailable in restricted contexts.
    }
  };

  return (
    <main className={styles.page}>
      <section className={styles.surface} aria-labelledby="not-found-title">
        <div className={styles.eyebrow}>
          <span className={styles.statusCode}>404</span>
          <span className={styles.contextLabel}>
            {isPluginRoute
              ? t('auth.notFound.pluginRouteUnavailable', undefined, 'Plugin route unavailable')
              : t('auth.notFound.routeNotFound', undefined, 'Route not found')}
          </span>
        </div>

        <h1 id="not-found-title" className={styles.title}>
          {t('auth.notFound.title', undefined, 'Page not found')}
        </h1>
        <p className={styles.description}>
          {isPluginRoute
            ? t(
                'auth.notFound.pluginDescription',
                undefined,
                'This plugin page is not registered for the active project or the plugin may be disabled.',
              )
            : t('auth.notFound.description', undefined, "The route you requested doesn't exist or has been moved.")}
        </p>

        {location.pathname !== '/' && (
          <div className={styles.pathBar}>
            <code className={styles.pathCode}>{fullPath}</code>
            <button
              type="button"
              className={styles.copyBtn}
              onClick={handleCopyPath}
              aria-label={copied
                ? t('auth.notFound.pathCopied', undefined, 'Path copied')
                : t('auth.notFound.copyPath', undefined, 'Copy path')}
              title={copied
                ? t('auth.notFound.pathCopied', undefined, 'Path copied')
                : t('auth.notFound.copyPath', undefined, 'Copy path')}
            >
              {copied ? <Check size={14} /> : <Copy size={14} />}
            </button>
          </div>
        )}

        <div className={styles.actions}>
          {isPluginRoute ? (
            <UIButton
              variant="primary"
              icon={<Blocks size={14} />}
              onClick={() => navigate('/marketplace')}
            >
              {t('shell.installPlugin', undefined, 'Install a plugin')}
            </UIButton>
          ) : (
            <UIButton
              variant="primary"
              icon={<Home size={14} />}
              onClick={() => navigate('/')}
            >
              {t('auth.notFound.goToDashboard', undefined, 'Go to Dashboard')}
            </UIButton>
          )}
          <UIButton
            icon={<ArrowLeft size={14} />}
            onClick={() => navigate(-1)}
          >
            {t('auth.notFound.goBack', undefined, 'Go back')}
          </UIButton>
          {commandPalette && (
            <UIButton
              className={styles.searchBtn}
              variant="text"
              icon={<Search size={14} />}
              onClick={() => commandPalette.open()}
            >
              {t('auth.notFound.search', undefined, 'Search')}
              <kbd className={styles.kbd}>{shortcutLabel}</kbd>
            </UIButton>
          )}
        </div>

        <nav className={styles.destinations} aria-label={t('auth.notFound.quickNavigation', undefined, 'Quick navigation')}>
          <p className={styles.destinationsLabel}>{t('auth.notFound.jumpTo', undefined, 'Jump to')}</p>
          <div className={styles.destinationList}>
            {destinations.map(({ to, label, icon: Icon }) => (
              <Link key={to} to={to} className={styles.destinationLink}>
                <Icon size={14} aria-hidden="true" />
                <span>{label}</span>
              </Link>
            ))}
          </div>
        </nav>
      </section>
    </main>
  );
}
