/**
 * Step 2: Generate and edit changelog
 */

import * as React from 'react';
import {
  UIButton,
  UICard,
  UIEmptyState,
  UISkeletonDetail,
  UISpace,
  UIMarkdownEditor,
  UITypographyText,
  UICheckbox,
  UITag,
  UIIcon,
  UIMarkdownViewer,
  useAsyncAction,
  useData,
  useMutateData,
  usePluginI18n,
} from '@kb-labs/sdk/studio';
import type {
  ChangelogResponse,
  GenerateChangelogRequest,
  GenerateChangelogResponse,
  SaveChangelogRequest,
  SaveChangelogResponse,
} from '../../../contracts/index.js';
import styles from './ChangelogStep.module.css';

interface ChangelogStepProps {
  selectedScope: string;
  onChangelogReady: (ready: boolean) => void;
}

export function ChangelogStep({ selectedScope, onChangelogReady }: ChangelogStepProps) {
  const { t } = usePluginI18n('@kb-labs/release');
  const [editMode, setEditMode] = React.useState(true);
  const [markdown, setMarkdown] = React.useState('');
  const [hasUnsavedChanges, setHasUnsavedChanges] = React.useState(false);
  const [useLLM, setUseLLM] = React.useState(true);

  const changelogUrl = selectedScope ? `/v1/plugins/release/changelog?scope=${encodeURIComponent(selectedScope)}` : '';
  const { data: changelogData, isLoading: changelogLoading } = useData<ChangelogResponse>(changelogUrl, { enabled: Boolean(changelogUrl) });

  const { mutateAsync: generateChangelog, isLoading: generateLoading } = useMutateData<GenerateChangelogRequest, GenerateChangelogResponse>(
    '/v1/plugins/release/changelog/generate',
    'POST',
  );
  const { mutateAsync: saveChangelog, isLoading: saveLoading } = useMutateData<SaveChangelogRequest, SaveChangelogResponse>(
    '/v1/plugins/release/changelog/save',
    'POST',
  );

  React.useEffect(() => {
    if (changelogData?.markdown) {
      setMarkdown(changelogData.markdown);
      setHasUnsavedChanges(false);
    } else {
      setMarkdown('');
      setHasUnsavedChanges(false);
    }
  }, [changelogData]);

  React.useEffect(() => {
    const hasChangelog = !!(markdown && !hasUnsavedChanges);
    onChangelogReady(hasChangelog);
  }, [markdown, hasUnsavedChanges, onChangelogReady]);

  const generateAction = useAsyncAction(
    async () => generateChangelog({ scope: selectedScope, useLLM }),
    {
      successMessage: (result) => {
        const parts: string[] = [];
        if (result.commitsCount) {
          parts.push(t('changelog.commitsPart', { count: result.commitsCount }, '{count, plural, one {# commit} other {# commits}}'));
        }
        if (result.tokensUsed) {
          parts.push(t('changelog.tokensPart', { count: result.tokensUsed }, '{count, plural, one {# token} other {# tokens}}'));
        }
        const method = result.usedLLM
          ? t('changelog.method.ai', undefined, 'AI-enhanced')
          : useLLM
            ? t('changelog.method.template', undefined, 'Template')
            : t('changelog.method.simple', undefined, 'Simple');
        if (parts.length > 0) {
          return t('changelog.generatedSuccessWithDetails', { method, details: parts.join(', ') }, '{method} changelog generated ({details})');
        }
        return t('changelog.generatedSuccess', { method }, '{method} changelog generated');
      },
      errorMessage: (error) => t(
        'changelog.generatedError',
        { error: error instanceof Error ? error.message : t('common.unknownError', undefined, 'Unknown error') },
        'Failed to generate changelog: {error}',
      ),
      onSuccess: (result) => {
        setMarkdown(result.markdown);
        setHasUnsavedChanges(true);
      },
    },
  );

  const saveAction = useAsyncAction(
    async () => saveChangelog({ scope: selectedScope, markdown }),
    {
      successMessage: () => t('changelog.savedSuccess', undefined, 'Changelog saved'),
      errorMessage: (error) => t(
        'changelog.savedError',
        { error: error instanceof Error ? error.message : t('common.unknownError', undefined, 'Unknown error') },
        'Failed to save: {error}',
      ),
      onSuccess: () => setHasUnsavedChanges(false),
    },
  );

  const handleGenerate = async () => {
    await generateAction.run();
  };

  const handleSave = async () => {
    await saveAction.run();
  };

  const handleMarkdownChange = (value: string) => {
    setMarkdown(value);
    setHasUnsavedChanges(true);
  };

  if (changelogLoading) {
    return <UICard><UISkeletonDetail variant="document" /></UICard>;
  }

  if (!changelogData?.markdown && !markdown) {
    return (
      <UICard>
        <UIEmptyState
          description={t('changelog.empty', undefined, 'No changelog generated yet')}
          compact
          icon={<UIIcon name="file-text" size="base" />}
        >
          <UISpace direction="vertical" size="middle" style={{ display: 'flex', alignItems: 'center' }}>
            <UICheckbox checked={useLLM} onChange={(checked) => setUseLLM(checked)}>
              {t('changelog.useAiLong', undefined, 'Use AI-powered generation (requires LLM)')}
            </UICheckbox>
            <UIButton
              variant="primary"
              icon={<UIIcon name="ThunderboltOutlined" />}
              onClick={() => void handleGenerate()}
              loading={generateLoading}
              size="large"
            >
              {t('changelog.generate', undefined, 'Generate Changelog')}
            </UIButton>
            <UITypographyText type="secondary" className={styles.emptyHint}>
              {useLLM
                ? t('changelog.hint.ai', undefined, 'AI will analyze git commits and generate a detailed changelog')
                : t('changelog.hint.simple', undefined, 'Generate a simple changelog from package versions')}
            </UITypographyText>
          </UISpace>
        </UIEmptyState>
      </UICard>
    );
  }

  return (
    <UICard
      title={
        <UISpace>
          {hasUnsavedChanges ? (
            <UITag variant="warning">{t('changelog.unsaved', undefined, 'Unsaved')}</UITag>
          ) : (
            <UITag variant="success">{t('changelog.saved', undefined, 'Saved')}</UITag>
          )}
          <span>{t('changelog.title', undefined, 'Changelog')}</span>
        </UISpace>
      }
      extra={
        <UISpace>
          <UICheckbox checked={useLLM} onChange={(checked) => setUseLLM(checked)}>{t('common.useAi', undefined, 'Use AI')}</UICheckbox>
          <UIButton
            icon={<UIIcon name="ThunderboltOutlined" />}
            onClick={() => void handleGenerate()}
            loading={generateLoading}
            size="small"
          >
            {t('common.regenerate', undefined, 'Regenerate')}
          </UIButton>
          <UIButton
            icon={editMode ? <UIIcon name="EyeOutlined" /> : <UIIcon name="EditOutlined" />}
            onClick={() => setEditMode(!editMode)}
            size="small"
          >
            {editMode ? t('changelog.preview', undefined, 'Preview') : t('changelog.edit', undefined, 'Edit')}
          </UIButton>
          <UIButton
            variant="primary"
            icon={<UIIcon name="SaveOutlined" />}
            onClick={() => void handleSave()}
            loading={saveLoading}
            disabled={!hasUnsavedChanges}
            size="small"
          >
            {t('changelog.save', undefined, 'Save')}
          </UIButton>
        </UISpace>
      }
    >
      {editMode ? (
        <UIMarkdownEditor
          value={markdown}
          onChange={handleMarkdownChange}
          preview="split"
          rows={20}
          aria-label={t('changelog.editorAria', undefined, 'Changelog Markdown')}
          placeholder={t('changelog.editorPlaceholder', undefined, 'Write your changelog in Markdown...')}
        />
      ) : (
        <div className={styles.previewContainer}>
          <UIMarkdownViewer content={markdown} />
        </div>
      )}

      {hasUnsavedChanges && (
        <div className={styles.unsavedNotice}>
          <UITypographyText type="warning" className={styles.unsavedText}>
            {t('changelog.saveToProceed', undefined, 'Save changelog to proceed to the next step')}
          </UITypographyText>
        </div>
      )}
    </UICard>
  );
}
