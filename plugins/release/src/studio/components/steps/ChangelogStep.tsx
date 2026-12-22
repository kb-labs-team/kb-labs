/**
 * Step 2: Generate and edit changelog
 */

import * as React from 'react';
import {
  UIButton,
  UICard,
  UIEmptyState,
  UISkeleton,
  UISpace,
  UIMarkdownEditor,
  UITypographyText,
  UICheckbox,
  UITag,
  UIIcon,
  UIMarkdownViewer,
  useAsyncAction,
} from '@kb-labs/sdk/studio';
import { useData, useMutateData } from '@kb-labs/sdk/studio';
import type {
  ChangelogResponse,
  GenerateChangelogRequest,
  GenerateChangelogResponse,
  SaveChangelogRequest,
  SaveChangelogResponse,
} from '../../../contracts/index.js';

interface ChangelogStepProps {
  selectedScope: string;
  onChangelogReady: (ready: boolean) => void;
}

export function ChangelogStep({ selectedScope, onChangelogReady }: ChangelogStepProps) {
  const [editMode, setEditMode] = React.useState(true);
  const [markdown, setMarkdown] = React.useState('');
  const [hasUnsavedChanges, setHasUnsavedChanges] = React.useState(false);
  const [useLLM, setUseLLM] = React.useState(true);

  const changelogUrl = selectedScope ? `/v1/plugins/release/changelog?scope=${encodeURIComponent(selectedScope)}` : '';
  const { data: changelogData, isLoading: changelogLoading } = useData<ChangelogResponse>(changelogUrl);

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
        if (result.commitsCount) { parts.push(`${result.commitsCount} commits`); }
        if (result.tokensUsed) { parts.push(`${result.tokensUsed} tokens`); }
        const method = result.usedLLM ? 'AI-enhanced' : useLLM ? 'Template' : 'Simple';
        const details = parts.length > 0 ? ` (${parts.join(', ')})` : '';
        return `${method} changelog generated${details}`;
      },
      errorMessage: (error) => `Failed to generate changelog: ${error instanceof Error ? error.message : 'Unknown error'}`,
      onSuccess: (result) => {
        setMarkdown(result.markdown);
        setHasUnsavedChanges(true);
      },
    },
  );

  const saveAction = useAsyncAction(
    async () => saveChangelog({ scope: selectedScope, markdown }),
    {
      successMessage: 'Changelog saved',
      errorMessage: (error) => `Failed to save: ${error instanceof Error ? error.message : 'Unknown error'}`,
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
    return <UICard><UISkeleton active lines={5} /></UICard>;
  }

  if (!changelogData?.markdown && !markdown) {
    return (
      <UICard>
        <UIEmptyState
          description="No changelog generated yet"
          image={UIEmptyState.PRESENTED_IMAGE_SIMPLE}
        >
          <UISpace direction="vertical" size="middle" style={{ display: 'flex', alignItems: 'center' }}>
            <UICheckbox checked={useLLM} onChange={(checked) => setUseLLM(checked)}>
              Use AI-powered generation (requires LLM)
            </UICheckbox>
            <UIButton
              variant="primary"
              icon={<UIIcon name="ThunderboltOutlined" />}
              onClick={() => void handleGenerate()}
              loading={generateLoading}
              size="large"
            >
              Generate Changelog
            </UIButton>
            <UITypographyText type="secondary" style={{ fontSize: 12 }}>
              {useLLM
                ? 'AI will analyze git commits and generate a detailed changelog'
                : 'Generate a simple changelog from package versions'}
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
            <UITag color="warning">Unsaved</UITag>
          ) : (
            <UITag color="success">Saved</UITag>
          )}
          <span>Changelog</span>
        </UISpace>
      }
      extra={
        <UISpace>
          <UICheckbox checked={useLLM} onChange={(checked) => setUseLLM(checked)}>Use AI</UICheckbox>
          <UIButton
            icon={<UIIcon name="ThunderboltOutlined" />}
            onClick={() => void handleGenerate()}
            loading={generateLoading}
            size="small"
          >
            Regenerate
          </UIButton>
          <UIButton
            icon={editMode ? <UIIcon name="EyeOutlined" /> : <UIIcon name="EditOutlined" />}
            onClick={() => setEditMode(!editMode)}
            size="small"
          >
            {editMode ? 'Preview' : 'Edit'}
          </UIButton>
          <UIButton
            variant="primary"
            icon={<UIIcon name="SaveOutlined" />}
            onClick={() => void handleSave()}
            loading={saveLoading}
            disabled={!hasUnsavedChanges}
            size="small"
          >
            Save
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
          aria-label="Changelog Markdown"
          placeholder="Write your changelog in Markdown..."
        />
      ) : (
        <div style={{ maxHeight: 500, overflow: 'auto' }}>
          <UIMarkdownViewer content={markdown} />
        </div>
      )}

      {hasUnsavedChanges && (
        <div style={{ marginTop: 16, textAlign: 'center' }}>
          <UITypographyText type="warning" style={{ fontSize: 12 }}>
            Save changelog to proceed to the next step
          </UITypographyText>
        </div>
      )}
    </UICard>
  );
}
