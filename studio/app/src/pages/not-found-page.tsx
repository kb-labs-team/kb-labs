import * as React from 'react';
import { Link, useNavigate, useLocation } from 'react-router-dom';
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
  { to: '/plugins', label: 'Plugins', icon: Blocks },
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
  const navigate = useNavigate();
  const location = useLocation();
  const commandPalette = useOptionalCommandPalette();
  const [copied, setCopied] = React.useState(false);
  const resetTimerRef = React.useRef<number | undefined>(undefined);

  const fullPath = `${location.pathname}${location.search}`;
  const isPluginRoute = location.pathname.startsWith('/p/');
  const primaryTarget = isPluginRoute ? '/plugins' : '/';
  const destinations = React.useMemo(
    () => QUICK_DESTINATIONS.filter((item) => item.to !== primaryTarget),
    [primaryTarget],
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
    <div className={styles.page}>
      <section className={styles.surface} aria-labelledby="not-found-title">
        <div className={styles.eyebrow}>
          <span className={styles.statusCode}>404</span>
          <span className={styles.contextLabel}>
            {isPluginRoute ? 'Plugin route unavailable' : 'Route not found'}
          </span>
        </div>

        <h1 id="not-found-title" className={styles.title}>
          Page not found
        </h1>
        <p className={styles.description}>
          {isPluginRoute
            ? 'This plugin page is not registered for the active project or the plugin may be disabled.'
            : "The route you requested doesn't exist or has been moved."}
        </p>

        {location.pathname !== '/' && (
          <div className={styles.pathBar}>
            <code className={styles.pathCode}>{fullPath}</code>
            <button
              type="button"
              className={styles.copyBtn}
              onClick={handleCopyPath}
              aria-label={copied ? 'Path copied' : 'Copy path'}
              title={copied ? 'Path copied' : 'Copy path'}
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
              onClick={() => navigate('/plugins')}
            >
              Open Plugins
            </UIButton>
          ) : (
            <UIButton
              variant="primary"
              icon={<Home size={14} />}
              onClick={() => navigate('/')}
            >
              Go to Dashboard
            </UIButton>
          )}
          <UIButton
            icon={<ArrowLeft size={14} />}
            onClick={() => navigate(-1)}
          >
            Go back
          </UIButton>
          {commandPalette && (
            <UIButton
              className={styles.searchBtn}
              variant="text"
              icon={<Search size={14} />}
              onClick={() => commandPalette.open()}
            >
              Search
              <kbd className={styles.kbd}>{shortcutLabel}</kbd>
            </UIButton>
          )}
        </div>

        <nav className={styles.destinations} aria-label="Quick navigation">
          <p className={styles.destinationsLabel}>Jump to</p>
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
    </div>
  );
}
