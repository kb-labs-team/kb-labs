/**
 * @module @kb-labs/studio-app/modules/projects/components/add-project-modal
 *
 * "+ Add project" dialog: registers a folder path through the host API. The
 * project repository is not inspected or modified by registration.
 */

import * as React from 'react';
import { UIModal, UIForm, UIFormItem, UIInput, UIMessage, UIButton, useUIForm } from '@kb-labs/studio-ui-kit';
import { useDataSources } from '@/providers/data-sources-provider';
import { useAddProject, usePickProjectDirectory } from '@kb-labs/studio-data-client';

export interface AddProjectModalProps {
  open: boolean;
  onClose: () => void;
  onAdded: () => void;
}

interface FormValues {
  path: string;
  name?: string;
}

export function AddProjectModal({ open, onClose, onAdded }: AddProjectModalProps) {
  const { projects: projectsSource } = useDataSources();
  const addProject = useAddProject(projectsSource);
  const pickDirectory = usePickProjectDirectory(projectsSource);
  const [form] = useUIForm<FormValues>();
  const [pickerError, setPickerError] = React.useState<string | null>(null);

  const reset = React.useCallback(() => {
    form.resetFields();
  }, [form]);

  const handleClose = React.useCallback(() => {
    reset();
    onClose();
  }, [reset, onClose]);

  const submit = React.useCallback(
    async (values: FormValues) => {
      try {
        await addProject.mutateAsync({ path: values.path, name: values.name || undefined });
        UIMessage.success(`Registered ${values.path}`);
        reset();
        onAdded();
      } catch (error) {
        UIMessage.error(error instanceof Error ? error.message : 'Failed to register the project');
      }
    },
    [addProject, reset, onAdded],
  );

  const handleOk = React.useCallback(() => {
    form.validateFields().then(submit).catch(() => undefined);
  }, [form, submit]);

  const handleBrowse = React.useCallback(async () => {
    setPickerError(null);
    try {
      const path = await pickDirectory.mutateAsync();
      if (path !== null) form.setFieldsValue({ path });
    } catch {
      setPickerError('Folder picker is unavailable. Enter the folder path manually.');
    }
  }, [form, pickDirectory]);

  return (
    <UIModal
      open={open}
      title="Add project"
      okText="Register"
      onOk={handleOk}
      onCancel={handleClose}
      confirmLoading={addProject.isPending}
    >
      <UIForm form={form} layout="vertical">
        <UIFormItem
          label="Folder path"
          name="path"
          rules={[{ required: true, message: 'Enter the absolute path of the project folder' }]}
        >
          <UIInput placeholder="/absolute/path/to/project" autoFocus />
        </UIFormItem>
        <UIButton htmlType="button" data-testid="project-browse" onClick={() => void handleBrowse()} disabled={pickDirectory.isPending}>
          {pickDirectory.isPending ? 'Opening folder picker…' : 'Browse'}
        </UIButton>
        {pickerError && <div role="alert">{pickerError}</div>}
        <UIFormItem label="Name (optional)" name="name">
          <UIInput placeholder="Defaults to the folder name" />
        </UIFormItem>
      </UIForm>
    </UIModal>
  );
}
