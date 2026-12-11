/** Project creation and connection dialog. Folder work is delegated to Host APIs. */

import * as React from 'react';
import {
  UIButton,
  UIInput,
  UIMessage,
  UIModal,
} from '@kb-labs/studio-ui-kit';
import type { ProjectEntry } from '@kb-labs/core-contracts';
import { KBError, useAddProject, useCreateProject } from '@kb-labs/studio-data-client';
import { useDataSources } from '@/providers/data-sources-provider';

type ProjectMode = 'create' | 'connect';
const PROJECT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

function folderNameValidationError(value: string): string | null {
  if (
    value.length === 0 ||
    value === '.' ||
    value === '..' ||
    new TextEncoder().encode(value).length > 255 ||
    /[\\/\u0000-\u001f\u007f-\u009f<>:"|?*]/u.test(value) ||
    /[ .]$/u.test(value) ||
    WINDOWS_RESERVED_NAME.test(value)
  ) {
    return 'Folder name must be one valid folder name: no separators or control characters, not . or .., no Windows-reserved names or characters, no trailing dot or space, and at most 255 UTF-8 bytes.';
  }
  return null;
}

export interface AddProjectModalProps {
  open: boolean;
  onClose: () => void;
  onAdded: (project: ProjectEntry) => void;
  presentation?: 'modal' | 'onboarding';
}

export function AddProjectModal({ open, onClose, onAdded, presentation = 'modal' }: AddProjectModalProps) {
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
      setNameError('Project name must start with a letter or number and contain only letters, numbers, dots, underscores, or hyphens (up to 64 characters).');
      return;
    }
    setNameError(null);

    if (mode === 'create') {
      const error = folderNameValidationError(folderName);
      if (error) {
        setFolderNameError(error);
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
      UIMessage.success(mode === 'create' ? `Created ${project.name}` : `Connected ${project.name}`);
      reset();
      onAdded(project);
    } catch (error) {
      setSubmissionError({
        message: error instanceof Error ? error.message : 'Failed to save the project',
        ...(error instanceof KBError && error.hint ? { hint: error.hint } : {}),
      });
    }
  }, [addProject, createProject, folderName, mode, onAdded, parentPath, projectName, projectPath, reset]);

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
      <div style={{ display: 'grid', gap: 16 }}>
        <div style={{ display: 'flex', gap: 8 }}>
          <UIButton
            disabled={pickerPending || busy}
            variant={mode === 'create' ? 'primary' : 'default'}
            onClick={() => {
              setMode('create');
              setSubmissionError(null);
              setPickerError(false);
            }}
          >
            Create new
          </UIButton>
          <UIButton
            disabled={pickerPending || busy}
            variant={mode === 'connect' ? 'primary' : 'default'}
            onClick={() => {
              setMode('connect');
              setSubmissionError(null);
              setPickerError(false);
            }}
          >
            Connect existing
          </UIButton>
        </div>

        <label style={{ display: 'grid', gap: 6 }}>
          Project name (optional)
          <UIInput
            value={projectName}
            onChange={(value) => {
              setProjectName(value);
              setNameError(null);
              setSubmissionError(null);
            }}
            placeholder="Defaults to folder name"
            autoFocus
            aria-invalid={Boolean(nameError)}
            aria-describedby={nameError ? 'project-name-error' : 'project-name-help'}
          />
          <span id="project-name-help" style={{ opacity: 0.7, fontSize: 12 }}>
            Alias: start with a letter or number; use only letters, numbers, dots, underscores, or hyphens (up to 64 characters).
          </span>
          {nameError && <span id="project-name-error" role="alert" style={{ color: '#cf1322' }}>{nameError}</span>}
        </label>

        {mode === 'create' ? (
          <>
            <label style={{ display: 'grid', gap: 6 }}>
              Parent folder
              <UIInput
                value={parentPath}
                onChange={(value) => {
                  setParentPath(value);
                  setSubmissionError(null);
                  setPickerError(false);
                }}
                placeholder="/absolute/path/visible-to-host"
              />
            </label>
            <UIButton disabled={pickerPending || busy} onClick={() => void chooseFolder('parent')}>
              {pickerPending ? 'Opening folder picker…' : 'Choose parent folder'}
            </UIButton>
            <label style={{ display: 'grid', gap: 6 }}>
              New folder name
              <UIInput
                value={folderName}
                onChange={(value) => {
                  setFolderName(value);
                  setFolderNameError(null);
                  setSubmissionError(null);
                }}
                placeholder="project-folder"
                aria-invalid={Boolean(folderNameError)}
                aria-describedby={folderNameError ? 'project-folder-name-error' : 'project-folder-name-help'}
              />
              <span id="project-folder-name-help" style={{ opacity: 0.7, fontSize: 12 }}>
                Spaces and Unicode are allowed; this must be a single folder name.
              </span>
              {folderNameError && <span id="project-folder-name-error" role="alert" style={{ color: '#cf1322' }}>{folderNameError}</span>}
            </label>
          </>
        ) : (
          <>
            <label style={{ display: 'grid', gap: 6 }}>
              Project folder
              <UIInput
                value={projectPath}
                onChange={(value) => {
                  setProjectPath(value);
                  setSubmissionError(null);
                  setPickerError(false);
                }}
                placeholder="/absolute/path/visible-to-host"
              />
            </label>
            <UIButton disabled={pickerPending || busy} onClick={() => void chooseFolder('project')}>
              {pickerPending ? 'Opening folder picker…' : 'Choose project folder'}
            </UIButton>
          </>
        )}
        {pickerError && (
          <div role="alert" style={{ color: '#cf1322' }}>
            Folder picker unavailable on this Host. Enter an absolute path visible to Host.
          </div>
        )}
        {submissionError && (
          <div role="alert" style={{ color: '#cf1322' }}>
            <div>{submissionError.message}</div>
            {submissionError.hint && <div>{submissionError.hint}</div>}
          </div>
        )}
        {presentation === 'onboarding' && (
          <UIButton variant="primary" disabled={!canSubmit || busy} loading={busy} onClick={() => void submit()}>
            {mode === 'create' ? 'Create project' : 'Connect project'}
          </UIButton>
        )}
      </div>
  );

  if (presentation === 'onboarding') {
    if (!open) {
      return null;
    }
    return (
      <main
        data-testid="project-onboarding"
        style={{
          minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center',
          padding: 24, backgroundColor: 'var(--bg-primary)',
          backgroundImage: 'radial-gradient(circle at 1px 1px, var(--border-primary) 1px, transparent 0)',
          backgroundSize: 28,
        }}
      >
        <section style={{ width: 'min(100%, 560px)', padding: 32, border: '1px solid var(--border-primary)', borderRadius: 16, background: 'var(--bg-primary)', boxShadow: 'var(--shadow-elevated)' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 22 }}>
            <div aria-hidden="true" style={{ display: 'grid', placeItems: 'center', width: 34, height: 34, borderRadius: 8, background: 'var(--link)', color: 'var(--text-inverse)', fontWeight: 700 }}>KB</div>
            <strong>KB Labs Studio</strong>
          </div>
          <h1 style={{ margin: '0 0 6px', fontSize: 22 }}>Set up your first project</h1>
          <p style={{ margin: '0 0 24px', color: 'var(--text-secondary)' }}>Create a project folder or connect one that already exists to continue to Studio.</p>
          {formContent}
        </section>
      </main>
    );
  }

  return (
    <UIModal
      open={open}
      title={mode === 'create' ? 'Create project' : 'Connect existing project'}
      okText={mode === 'create' ? 'Create project' : 'Connect project'}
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
