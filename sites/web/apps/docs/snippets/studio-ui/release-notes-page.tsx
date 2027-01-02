import * as React from 'react';
import {
  UIButton,
  UICard,
  UIEmptyState,
  UIPage,
  UIPageHeader,
  useData,
  usePluginI18n,
} from '@kb-labs/sdk/studio';

interface ReleaseNotesStatus {
  tagPrefix: string;
  draftByDefault: boolean;
  recentTags: string[];
}

export function ReleaseNotesPage() {
  const { t } = usePluginI18n('@acme/release-notes');
  const statusQuery = useData<ReleaseNotesStatus>('/v1/plugins/@acme/release-notes/status');
  const tags = statusQuery.data?.recentTags ?? [];

  return (
    <UIPage>
      <UIPageHeader
        title={t('page.title')}
        description={t('page.subtitle')}
        actions={
          <UIButton onClick={() => void statusQuery.refetch()}>
            {t('actions.refresh')}
          </UIButton>
        }
      />
      <UICard title={t('recent.heading')}>
        {tags.length === 0 ? (
          <UIEmptyState
            title={t('recent.emptyTitle')}
            description={t('recent.emptyDesc')}
          />
        ) : (
          <ul>
            {tags.map((tag) => (
              <li key={tag}>{tag}</li>
            ))}
          </ul>
        )}
      </UICard>
    </UIPage>
  );
}
