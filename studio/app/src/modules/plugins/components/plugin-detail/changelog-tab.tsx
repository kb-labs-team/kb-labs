import * as React from 'react';
import {
  UIButton,
  UIEmptyState,
  UIErrorState,
  UIInput,
  UIMarkdownViewer,
  UISkeleton,
} from '@kb-labs/studio-ui-kit';
import { Search } from 'lucide-react';
import { useLocale } from '@kb-labs/studio-hooks';
import { parseChangelogSections, type ChangelogSection } from './changelog-parser';
import styles from './changelog-tab.module.css';

const INITIAL_BATCH = 5;
const LOAD_STEP = 10;

export interface ChangelogTabProps {
  content: string | null;
  loading: boolean;
  error: string | null;
  onRetry?: () => void;
}

const ChangelogSectionBlock = React.memo(function ChangelogSectionBlock({
  section,
}: {
  section: ChangelogSection;
}) {
  return (
    <article className={styles.section} data-testid="changelog-section">
      <UIMarkdownViewer content={section.body} style={{ padding: 0 }} />
    </article>
  );
});

export function ChangelogTab({ content, loading, error, onRetry }: ChangelogTabProps) {
  const { t } = useLocale();
  const [query, setQuery] = React.useState('');
  const deferredQuery = React.useDeferredValue(query);
  const [visibleCount, setVisibleCount] = React.useState(INITIAL_BATCH);

  const sections = React.useMemo(
    () => (content ? parseChangelogSections(content) : []),
    [content],
  );

  React.useEffect(() => {
    setVisibleCount(INITIAL_BATCH);
  }, [content, deferredQuery]);

  const normalizedQuery = deferredQuery.trim().toLowerCase();
  const filtered = React.useMemo(() => {
    if (!normalizedQuery) {
      return sections;
    }
    return sections.filter((section) => section.searchText.includes(normalizedQuery));
  }, [sections, normalizedQuery]);

  if (loading) {
    return <UISkeleton active lines={6} />;
  }

  if (error) {
    return (
      <UIErrorState
        layout="panel"
        title={t('plugins.changelog.loadErrorTitle', undefined, 'Could not load changelog')}
        description={error}
        showRetry={Boolean(onRetry)}
        retryText={t('plugins.common.retry', undefined, 'Retry')}
        onRetry={onRetry}
      />
    );
  }

  if (!content || !content.trim() || sections.length === 0) {
    return (
      <UIEmptyState
        title={t('plugins.changelog.emptyTitle', undefined, 'No changelog')}
        description={t('plugins.changelog.emptyDesc', undefined, 'This plugin has no CHANGELOG.md.')}
      />
    );
  }

  const visibleSections = filtered.slice(0, visibleCount);
  const remaining = filtered.length - visibleSections.length;
  const showToolbar = sections.length > INITIAL_BATCH;

  return (
    <div className={styles.root}>
      {showToolbar && (
        <div className={styles.toolbar}>
          <div className={styles.search}>
            <UIInput
              aria-label={t('plugins.changelog.filterAria', undefined, 'Filter releases')}
              placeholder={t('plugins.changelog.filterPlaceholder', undefined, 'Filter releases…')}
              allowClear
              prefix={<Search size={14} strokeWidth={1.6} aria-hidden="true" />}
              value={query}
              onChange={(value) => setQuery(value)}
            />
          </div>
          <span className={styles.count}>
            {normalizedQuery
              ? t('plugins.changelog.matchingReleases', { count: filtered.length }, '{count, plural, one {# matching release} other {# matching releases}}')
              : t('plugins.changelog.showingReleases', { visible: visibleSections.length, total: sections.length }, 'Showing {visible} of {total} releases')}
          </span>
        </div>
      )}

      {visibleSections.length === 0 ? (
        <UIEmptyState
          title={t('plugins.changelog.noMatchingTitle', undefined, 'No matching releases')}
          description={t('plugins.changelog.noMatchingDesc', undefined, 'Try a different version number or keyword.')}
        />
      ) : (
        <div className={styles.sections}>
          {visibleSections.map((section) => (
            <ChangelogSectionBlock key={section.id} section={section} />
          ))}
        </div>
      )}

      {remaining > 0 && (
        <div className={styles.footer}>
          <UIButton onClick={() => setVisibleCount((prev) => prev + LOAD_STEP)}>
            {t('plugins.changelog.showMore', { count: Math.min(LOAD_STEP, remaining) }, 'Show {count} more')}
          </UIButton>
          <UIButton variant="text" onClick={() => setVisibleCount(filtered.length)}>
            {t('plugins.changelog.showAll', { count: remaining }, 'Show all ({count} remaining)')}
          </UIButton>
        </div>
      )}
    </div>
  );
}
