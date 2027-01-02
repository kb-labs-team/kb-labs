import * as React from 'react';
import {
  UIAlert,
  UIButton,
  UIField,
  UIInput,
  UIInputTextArea,
  UIModal,
  UISegmented,
  formatErrorMessage,
  studioFetch,
  useNavigation,
  usePluginI18n,
  useProjectScope,
} from '@kb-labs/sdk/studio';
import {
  type AspectRatio,
  type ReelProject,
} from '../../contracts/index.js';
import { buildVideoApiPath, slugifyReelTitle } from './video-helpers';
import styles from './VideoStudio.module.css';

export interface NewReelModalProps {
  open: boolean;
  onClose: () => void;
  onCreated: (reelId: string) => void;
}

export function NewReelModal({
  open,
  onClose,
  onCreated,
}: NewReelModalProps): React.ReactElement {
  const { t } = usePluginI18n('@kb-labs/video');
  const { navigate } = useNavigation();
  const projectScope = useProjectScope();

  const [title, setTitle] = React.useState('');
  const [brief, setBrief] = React.useState('');
  const [aspect, setAspect] = React.useState<AspectRatio>('16:9');
  const [isCreating, setIsCreating] = React.useState(false);
  const [errorText, setErrorText] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (open) {
      setErrorText(null);
      setIsCreating(false);
    }
  }, [open]);

  const slug = slugifyReelTitle(title);

  const handleCreateStarter = async () => {
    if (!title.trim() || isCreating) {return;}
    setIsCreating(true);
    setErrorText(null);
    const targets: AspectRatio[] =
      aspect === '1:1' ? ['1:1', '16:9', '9:16'] : ['16:9', '9:16'];
    try {
      const res = await studioFetch<ReelProject | { reel?: ReelProject }>(
        buildVideoApiPath('/reels', projectScope),
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: slug,
            title: title.trim(),
            brief: brief.trim() || title.trim(),
            defaultAspect: aspect,
            targets,
          }),
        },
      );
      const createdId =
        res && typeof res === 'object' && 'reel' in res && res.reel?.id
          ? res.reel.id
          : (res as ReelProject)?.id ?? slug;
      setTitle('');
      setBrief('');
      setAspect('16:9');
      onCreated(createdId);
    } catch (err) {
      setErrorText(formatErrorMessage(err));
    } finally {
      setIsCreating(false);
    }
  };

  const handleOpenAgentChat = () => {
    const cleanTitle = title.trim() || 'Release Video';
    const cleanBrief = brief.trim() || cleanTitle;
    const prompt = `Create video reel "${cleanTitle}" (${slug}) in ${aspect}: ${cleanBrief}`;
    onClose();
    navigate(`/p/agent?draft=${encodeURIComponent(prompt)}`);
  };

  return (
    <UIModal
      open={open}
      title={t('modal.createTitle', undefined, 'New release reel')}
      onCancel={onClose}
      footer={
        <div className={styles.settingsFooterBar}>
          <UIButton variant="default" onClick={onClose} disabled={isCreating}>
            {t('common.cancel', undefined, 'Cancel')}
          </UIButton>
          <UIButton variant="default" onClick={handleOpenAgentChat} disabled={isCreating}>
            {t('header.editInAgent', undefined, 'Edit in Agent')}
          </UIButton>
          <UIButton
            variant="primary"
            loading={isCreating}
            disabled={!title.trim()}
            onClick={() => void handleCreateStarter()}
          >
            {t('modal.createAction', undefined, 'Create reel')}
          </UIButton>
        </div>
      }
    >
      <div className={styles.formStack}>
        {errorText && <UIAlert variant="error" showIcon message={errorText} />}

        <UIField
          label={t('table.reel', undefined, 'Reel')}
          htmlFor="new-reel-title"
          hint={title.trim() ? `ID: ${slug}` : undefined}
          required
        >
          <UIInput
            id="new-reel-title"
            value={title}
            placeholder={t('modal.titlePlaceholder', undefined, 'e.g. KB Labs 1.0 Release')}
            onChange={setTitle}
            maxLength={140}
          />
        </UIField>

        <UIField
          label={t('modal.briefLabel', undefined, 'Creative brief')}
          htmlFor="new-reel-brief"
        >
          <UIInputTextArea
            id="new-reel-brief"
            rows={3}
            value={brief}
            placeholder={t(
              'modal.briefPlaceholder',
              undefined,
              'What should this release video highlight?',
            )}
            maxLength={600}
            onChange={(e) => setBrief(e.target.value)}
          />
        </UIField>

        <UIField label={t('settings.aspectLabel', undefined, 'Default aspect ratio')}>
          <UISegmented
            value={aspect}
            options={[
              { label: '16:9', value: '16:9' },
              { label: '9:16', value: '9:16' },
              { label: '1:1', value: '1:1' },
            ]}
            onChange={(val) => setAspect(String(val) as AspectRatio)}
          />
        </UIField>
      </div>
    </UIModal>
  );
}
