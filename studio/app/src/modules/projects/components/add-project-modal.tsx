/** Project creation and connection dialog. Folder work is delegated to Host APIs. */

import * as React from 'react';
import { Link } from 'react-router-dom';
import { useLocale } from '@kb-labs/studio-hooks';
import { AuthContext } from '@/auth/guards';
import { getStudioAccess } from '@/auth/studio-access';
import {
  UIAlert,
  UIAuthShell,
  UIButton,
  UIInput,
  UIMessage,
  UIModal,
  UISegmented,
} from '@kb-labs/studio-ui-kit';
import type { ProjectEntry } from '@kb-labs/core-contracts';
import { KBError, useAddProject, useCreateProject } from '@kb-labs/studio-data-client';
import { useDataSources } from '@/providers/data-sources-provider';
import styles from './add-project-modal.module.css';

type ProjectMode = 'create' | 'connect';
export const PROJECT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

function isInvalidFolderName(value: string): boolean {
  return (
    value.length === 0 ||
    value === '.' ||
    value === '..' ||
    new TextEncoder().encode(value).length > 255 ||
    /[\\/\u0000-\u001f\u007f-\u009f<>:"|?*]/u.test(value) ||
    /[ .]$/u.test(value) ||
    WINDOWS_RESERVED_NAME.test(value)
  );
}

export interface AddProjectModalProps {
  open: boolean;
  onClose: () => void;
  onAdded: (project: ProjectEntry) => void;
  presentation?: 'modal' | 'onboarding';
}

export function AddProjectModal({ open, onClose, onAdded, presentation = 'modal' }: AddProjectModalProps) {
  const { t } = useLocale();
  const auth = React.useContext(AuthContext);
  const access = auth ? getStudioAccess(auth) : null;
  const canOpenAdminFromOnboarding = Boolean(
    access && (access.canViewAdminSection || access.canViewAuthProviders || access.canManageUsers),
  );
  const { projects: projectsSource } = useDataSources();
  const createProject = useCreateProject(projectsSource);
  const addProject = useAddProject(projectsSource);
  const [mode, setMode] = React.useState<ProjectMode>('create');
  const [projectName, setProjectName] = React.useState('');
  const [nameError, setNameError] = React.useState<string | null>(null);
  const [submissionError, setSubmissionError] = React.useState<{ message: string; hint?: string } | null>(null);
  const [parentPath, setParentPath] = React.useState('');
  const [folderName, setFolderName] = React.useState('');
  const [folderNameError, setFolderNameError] = React.useState<string | null>(null);
  const [projectPath, setProjectPath] = React.useState('');
  const [pickerPending, setPickerPending] = React.useState(false);
  const [pickerError, setPickerError] = React.useState(false);
  const pickerRequestId = React.useRef(0);
  const busy = createProject.isPending || addProject.isPending;

  const reset = React.useCallback(() => {
    pickerRequestId.current += 1;
    setMode('create');
    setProjectName('');
    setNameError(null);
    setSubmissionError(null);
    setParentPath('');
    setFolderName('');
    setFolderNameError(null);
    setProjectPath('');
    setPickerPending(false);
    setPickerError(false);
  }, []);

  const handleClose = React.useCallback(() => {
    reset();
    onClose();
  }, [onClose, reset]);

  const submit = React.useCallback(async () => {
    setSubmissionError(null);
    const name = projectName.trim();
    if (name && !PROJECT_NAME_PATTERN.test(name)) {
      setNameError(t('projects.modal.projectNameInvalid', undefined, 'Project name must start with a letter or number and contain only letters, numbers, dots, underscores, or hyphens (up to 64 characters).'));
      return;
    }
    setNameError(null);

    if (mode === 'create') {
      if (isInvalidFolderName(folderName)) {
        setFolderNameError(t('projects.modal.folderNameInvalid', undefined, 'Folder name must be one valid folder name: no separators or control characters, not . or .., no Windows-reserved names or characters, no trailing dot or space, and at most 255 UTF-8 bytes.'));
        return;
      }
      setFolderNameError(null);
    }

    try {
      const project = mode === 'create'
        ? await createProject.mutateAsync({
            parentPath: parentPath.trim(),
            folderName,
            name: name || undefined,
          })
        : await addProject.mutateAsync({ path: projectPath.trim(), name: name || undefined });
      UIMessage.success(
        mode === 'create'
          ? t('projects.modal.createdNotice', { name: project.name }, `Created ${project.name}`)
          : t('projects.modal.connectedNotice', { name: project.name }, `Connected ${project.name}`),
      );
      reset();
      onAdded(project);
    } catch (error) {
      setSubmissionError({
        message: error instanceof Error ? error.message : t('projects.modal.saveFailed', undefined, 'Failed to save the project'),
        ...(error instanceof KBError && error.hint ? { hint: error.hint } : {}),
      });
    }
  }, [addProject, createProject, folderName, mode, onAdded, parentPath, projectName, projectPath, reset, t]);

  const chooseFolder = React.useCallback(async (target: 'parent' | 'project') => {
    const requestId = pickerRequestId.current + 1;
    pickerRequestId.current = requestId;
    setPickerPending(true);
    setPickerError(false);
    try {
      const selectedPath = await projectsSource.pickFolder();
      if (requestId !== pickerRequestId.current) {
        return;
      }
      if (selectedPath !== null) {
        if (target === 'parent') {
          setParentPath(selectedPath);
        } else {
          setProjectPath(selectedPath);
        }
      }
    } catch {
      if (requestId === pickerRequestId.current) {
        setPickerError(true);
      }
    } finally {
      if (requestId === pickerRequestId.current) {
        setPickerPending(false);
      }
    }
  }, [projectsSource]);

  const canSubmit = mode === 'create'
    ? Boolean(parentPath.trim() && folderName.trim())
    : Boolean(projectPath.trim());

  const formContent = (
    <div className={styles.form}>
      <UISegmented
        aria-label={t('projects.modal.modeAria', undefined, 'Project setup mode')}
        block
        disabled={pickerPending || busy}
        options={[
          { label: t('projects.modal.createNew', undefined, 'Create new'), value: 'create' },
          { label: t('projects.modal.connectExisting', undefined, 'Connect existing'), value: 'connect' },
        ]}
        value={mode}
        onChange={(value) => {
          if (value !== 'create' && value !== 'connect') return;
          setMode(value);
          setSubmissionError(null);
          setPickerError(false);
        }}
      />

      <label className={styles.field}>
        {t('projects.modal.projectNameLabel', undefined, 'Project name (optional)')}
        <UIInput
          value={projectName}
          onChange={(value) => {
            setProjectName(value);
            setNameError(null);
            setSubmissionError(null);
          }}
          placeholder={t('projects.modal.projectNamePlaceholder', undefined, 'Defaults to folder name')}
          autoFocus
          aria-invalid={Boolean(nameError)}
          aria-describedby={nameError ? 'project-name-error' : 'project-name-help'}
        />
        <span id="project-name-help" className={styles.help}>
          {t('projects.modal.projectNameHelp', undefined, 'Alias: start with a letter or number; use only letters, numbers, dots, underscores, or hyphens (up to 64 characters).')}
        </span>
        {nameError && <span id="project-name-error" role="alert" className={styles.errorText}>{nameError}</span>}
      </label>

      {mode === 'create' ? (
        <>
          <label className={styles.field}>
            {t('projects.modal.parentFolderLabel', undefined, 'Parent folder')}
            <div className={styles.pathRow}>
              <UIInput
                value={parentPath}
                onChange={(value) => {
                  setParentPath(value);
                  setSubmissionError(null);
                  setPickerError(false);
                }}
                placeholder={t('projects.modal.pathPlaceholder', undefined, '/absolute/path/visible-to-host')}
              />
              <UIButton disabled={pickerPending || busy} onClick={() => void chooseFolder('parent')}>
                {pickerPending
                  ? t('projects.modal.openingPicker', undefined, 'Opening folder picker…')
                  : t('projects.modal.chooseParentFolder', undefined, 'Choose parent folder')}
              </UIButton>
            </div>
          </label>
          <label className={styles.field}>
            {t('projects.modal.newFolderNameLabel', undefined, 'New folder name')}
            <UIInput
              value={folderName}
              onChange={(value) => {
                setFolderName(value);
                setFolderNameError(null);
                setSubmissionError(null);
              }}
              placeholder={t('projects.modal.newFolderNamePlaceholder', undefined, 'project-folder')}
              aria-invalid={Boolean(folderNameError)}
              aria-describedby={folderNameError ? 'project-folder-name-error' : 'project-folder-name-help'}
            />
            <span id="project-folder-name-help" className={styles.help}>
              {t('projects.modal.newFolderNameHelp', undefined, 'Spaces and Unicode are allowed; this must be a single folder name.')}
            </span>
            {folderNameError && <span id="project-folder-name-error" role="alert" className={styles.errorText}>{folderNameError}</span>}
          </label>
        </>
      ) : (
        <label className={styles.field}>
          {t('projects.modal.projectFolderLabel', undefined, 'Project folder')}
          <div className={styles.pathRow}>
            <UIInput
              value={projectPath}
              onChange={(value) => {
                setProjectPath(value);
                setSubmissionError(null);
                setPickerError(false);
              }}
              placeholder={t('projects.modal.pathPlaceholder', undefined, '/absolute/path/visible-to-host')}
            />
            <UIButton disabled={pickerPending || busy} onClick={() => void chooseFolder('project')}>
              {pickerPending
                ? t('projects.modal.openingPicker', undefined, 'Opening folder picker…')
                : t('projects.modal.chooseProjectFolder', undefined, 'Choose project folder')}
            </UIButton>
          </div>
        </label>
      )}
      {pickerError && (
        <div>
          <UIAlert
            variant="error"
            showIcon
            message={t('projects.modal.pickerUnavailable', undefined, 'Folder picker unavailable on this Host. Enter an absolute path visible to Host.')}
          />
        </div>
      )}
      {submissionError && (
        <div>
          <UIAlert
            variant="error"
            showIcon
            message={submissionError.message}
            description={submissionError.hint}
          />
        </div>
      )}
      {presentation === 'onboarding' && (
        <UIButton
          variant="primary"
          className={styles.onboardingSubmit}
          disabled={!canSubmit || busy}
          loading={busy}
          onClick={() => void submit()}
        >
          {mode === 'create'
            ? t('projects.modal.createAction', undefined, 'Create project')
            : t('projects.modal.connectAction', undefined, 'Connect project')}
        </UIButton>
      )}
    </div>
  );

  if (presentation === 'onboarding') {
    if (!open) {
      return null;
    }
    return (
      <UIAuthShell
        testId="project-onboarding"
        title={t('projects.modal.onboardingTitle', undefined, 'Set up your first project')}
        description={t('projects.modal.onboardingDescription', undefined, 'Create a project folder or connect one that already exists to continue to Studio.')}
        maxWidth={540}
      >
        {formContent}
        {canOpenAdminFromOnboarding && (
          <div
            style={{
              marginTop: 18,
              paddingTop: 14,
              borderTop: '1px solid var(--border-primary)',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: 12,
              flexWrap: 'wrap',
              fontSize: 12.5,
              color: 'var(--text-secondary)',
            }}
          >
            <span>
              {t(
                'admin.auth.onboardingAdminPrompt',
                undefined,
                'Need to configure SSO, users, or platform adapters first?',
              )}
            </span>
            <Link
              to="/admin/authentication"
              style={{
                color: 'var(--text-primary)',
                fontWeight: 500,
                textDecoration: 'none',
              }}
            >
              {t('admin.auth.onboardingOpenAdmin', undefined, 'Open Administration →')}
            </Link>
          </div>
        )}
      </UIAuthShell>
    );
  }

  return (
    <UIModal
      open={open}
      title={mode === 'create'
        ? t('projects.modal.createTitle', undefined, 'Create project')
        : t('projects.modal.connectTitle', undefined, 'Connect existing project')}
      okText={mode === 'create'
        ? t('projects.modal.createAction', undefined, 'Create project')
        : t('projects.modal.connectAction', undefined, 'Connect project')}
      onOk={() => {
        if (canSubmit && !busy) {
          void submit();
        }
      }}
      onCancel={handleClose}
      confirmLoading={busy}
    >
      {formContent}
    </UIModal>
  );
}
