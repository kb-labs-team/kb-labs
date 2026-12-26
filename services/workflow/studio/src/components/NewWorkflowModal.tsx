import React, { useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Clock,
  FileCode2,
  GitPullRequest,
  Puzzle,
  Rocket,
  X,
} from 'lucide-react';
import { useDialogFocus } from '../hooks/use-dialog-focus';
import type { TranslateFn } from '../i18n/messages';
import styles from '../styles/studio.module.css';

export type StarterTemplateId =
  | 'blank'
  | 'ci-auto-fix'
  | 'release-approval'
  | 'scheduled-check'
  | 'plugin-action';

export interface StarterTemplateDef {
  id: StarterTemplateId;
  titleKey: string;
  descKey: string;
  metaKey: string;
  buildYaml: (name: string) => string;
}

export const STARTER_TEMPLATES: readonly StarterTemplateDef[] = [
  {
    id: 'blank',
    titleKey: 'newModal.tpl.blank.title',
    descKey: 'newModal.tpl.blank.desc',
    metaKey: 'newModal.tpl.blank.meta',
    buildYaml: (name) => `name: ${name}
version: 1.0.0
on:
  manual: true
jobs:
  main:
    runsOn: sandbox
    steps:
      - id: start
        name: First step
        uses: builtin:shell
        with:
          command: echo "ready"
`,
  },
  {
    id: 'ci-auto-fix',
    titleKey: 'newModal.tpl.ciAutoFix.title',
    descKey: 'newModal.tpl.ciAutoFix.desc',
    metaKey: 'newModal.tpl.ciAutoFix.meta',
    buildYaml: (name) => `name: ${name}
version: 1.0.0
description: Diagnose a failed CI check, apply a patch, wait for CI green, and request approval.
on:
  manual: true
jobs:
  fix:
    runsOn: sandbox
    steps:
      - id: diagnose
        name: Inspect failure logs
        uses: builtin:shell
        with:
          command: echo "Analyzing CI failure..."
      - id: patch
        name: Apply workspace patch
        uses: builtin:workspace-patch
      - id: wait-ci
        name: Wait for CI rerun
        uses: builtin:wait-event
        with:
          event: github.check_suite.completed
          correlationKey: \${{ trigger.data.sha }}
          timeoutMs: 300000
      - id: approve
        name: Approve merge summary
        uses: builtin:approval
        with:
          title: Confirm auto-fix PR
`,
  },
  {
    id: 'release-approval',
    titleKey: 'newModal.tpl.release.title',
    descKey: 'newModal.tpl.release.desc',
    metaKey: 'newModal.tpl.release.meta',
    buildYaml: (name) => `name: ${name}
version: 1.0.0
description: Build once, run tests and security checks in parallel, approve, and deploy.
on:
  manual: true
jobs:
  build:
    runsOn: sandbox
    outputs:
      artifact:
        source: \${{ steps.bundle.outputs.stdout }}
    steps:
      - id: bundle
        name: Build bundle
        uses: builtin:shell
        with:
          command: echo "dist-bundle.tar.gz"
  test:
    needs: [build]
    runsOn: sandbox
    steps:
      - id: unit
        name: Run tests
        uses: builtin:shell
        with:
          command: pnpm test
  security:
    needs: [build]
    runsOn: sandbox
    steps:
      - id: audit
        name: Security check
        uses: builtin:shell
        with:
          command: echo "audit ok"
  deploy:
    needs: [test, security]
    runsOn: sandbox
    steps:
      - id: approve
        name: Approve production deploy
        uses: builtin:approval
        with:
          title: Deploy release to production?
      - id: ship
        name: Publish release
        uses: builtin:shell
        with:
          command: echo "Deploying \${{ jobs.build.outputs.artifact }}"
`,
  },
  {
    id: 'scheduled-check',
    titleKey: 'newModal.tpl.scheduled.title',
    descKey: 'newModal.tpl.scheduled.desc',
    metaKey: 'newModal.tpl.scheduled.meta',
    buildYaml: (name) => `name: ${name}
version: 1.0.0
description: Run a recurring health check and branch on the decision gate.
on:
  manual: true
jobs:
  check:
    runsOn: sandbox
    steps:
      - id: probe
        name: Run health check
        uses: builtin:shell
        with:
          command: echo "status=ok"
      - id: gate
        name: Evaluate status
        uses: builtin:gate
        with:
          decision: \${{ steps.probe.outputs.stdout }}
          routes:
            ok: continue
`,
  },
  {
    id: 'plugin-action',
    titleKey: 'newModal.tpl.plugin.title',
    descKey: 'newModal.tpl.plugin.desc',
    metaKey: 'newModal.tpl.plugin.meta',
    buildYaml: (name) => `name: ${name}
version: 1.0.0
description: Trigger a plugin action from your installed workspace plugins.
on:
  manual: true
jobs:
  action:
    runsOn: sandbox
    steps:
      - id: run-action
        name: Create pull request
        uses: "@kb-labs/github/create-pr"
`,
  },
];

export function getStarterTemplateById(id?: string | null): StarterTemplateDef {
  return (
    STARTER_TEMPLATES.find((tpl) => tpl.id === id) ?? STARTER_TEMPLATES[0]!
  );
}

function slugifyWorkflowId(input: string): string {
  const cleaned = input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return cleaned || `workflow-${Date.now().toString(36)}`;
}

function renderTemplateIcon(id: StarterTemplateId): React.ReactNode {
  switch (id) {
    case 'ci-auto-fix':
      return <GitPullRequest size={16} aria-hidden="true" />;
    case 'release-approval':
      return <Rocket size={16} aria-hidden="true" />;
    case 'scheduled-check':
      return <Clock size={16} aria-hidden="true" />;
    case 'plugin-action':
      return <Puzzle size={16} aria-hidden="true" />;
    default:
      return <FileCode2 size={16} aria-hidden="true" />;
  }
}

export interface NewWorkflowModalProps {
  open: boolean;
  t: TranslateFn;
  onClose: () => void;
  onConfirm: (payload: {
    workflowId: string;
    name: string;
    templateId: StarterTemplateId;
  }) => void;
}

export const NewWorkflowModal: React.FC<NewWorkflowModalProps> = ({
  open,
  t,
  onClose,
  onConfirm,
}) => {
  const dialogRef = useRef<HTMLDivElement>(null);
  const [selectedTemplate, setSelectedTemplate] = useState<StarterTemplateId>('blank');
  const [nameInput, setNameInput] = useState('');

  useDialogFocus(open, dialogRef, onClose);

  const previewSlug = useMemo(() => {
    if (nameInput.trim()) {
      return nameInput
        .toLowerCase()
        .trim()
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 60) || 'my-workflow';
    }
    return selectedTemplate === 'blank' ? 'my-workflow' : selectedTemplate;
  }, [nameInput, selectedTemplate]);

  if (!open) {
    return null;
  }

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const rawName = nameInput.trim() || previewSlug;
    const workflowId = nameInput.trim()
      ? slugifyWorkflowId(nameInput)
      : `${selectedTemplate}-${Date.now().toString(36).slice(-4)}`;
    onConfirm({
      workflowId,
      name: rawName,
      templateId: selectedTemplate,
    });
  };

  const content = (
    <div
      ref={dialogRef}
      tabIndex={-1}
      className={styles.overlayBackdrop}
      role="dialog"
      aria-modal="true"
      aria-label={t('newModal.title')}
      data-testid="new-workflow-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <form className={styles.newWorkflowModal} onSubmit={handleSubmit}>
        <div className={styles.drawerHeader}>
          <div>
            <strong className={styles.drawerTitle}>{t('newModal.title')}</strong>
            <div className={styles.fieldHint} style={{ marginTop: 2 }}>
              {t('newModal.subtitle')}
            </div>
          </div>
          <button
            type="button"
            className={styles.toolBtn}
            aria-label={t('save.close')}
            onClick={onClose}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>

        <div className={styles.newWorkflowBody}>
          <label className={styles.fieldGroup}>
            <span className={styles.fieldLabel}>{t('newModal.nameLabel')}</span>
            <input
              type="text"
              autoFocus
              className={styles.input}
              placeholder={t('newModal.namePlaceholder')}
              value={nameInput}
              onChange={(e) => setNameInput(e.target.value)}
              data-testid="new-workflow-name-input"
            />
            <span className={styles.fieldHint}>
              {t('newModal.filePreview', { path: `.kb/workflows/${previewSlug}.yaml` })}
            </span>
          </label>

          <div className={styles.fieldGroup}>
            <span className={styles.fieldLabel}>{t('newModal.templatesLabel')}</span>
            <div className={styles.templateGrid} role="radiogroup" aria-label={t('newModal.templatesLabel')}>
              {STARTER_TEMPLATES.map((tpl) => {
                const selected = selectedTemplate === tpl.id;
                return (
                  <button
                    key={tpl.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    className={`${styles.templateCard} ${
                      selected ? styles.templateCardSelected : ''
                    }`}
                    onClick={() => setSelectedTemplate(tpl.id)}
                    data-testid={`template-card-${tpl.id}`}
                  >
                    <div className={styles.templateCardHeader}>
                      <span className={styles.templateCardIcon}>{renderTemplateIcon(tpl.id)}</span>
                      <span className={styles.templateCardTitle}>{t(tpl.titleKey)}</span>
                    </div>
                    <span className={styles.templateCardDesc}>{t(tpl.descKey)}</span>
                    <span className={styles.templateCardMeta}>{t(tpl.metaKey)}</span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        <div className={styles.drawerFooter}>
          <button type="button" className={styles.toolBtn} onClick={onClose}>
            {t('newModal.cancel')}
          </button>
          <button
            type="submit"
            className={styles.primaryCta}
            data-testid="create-workflow-confirm-btn"
          >
            {t('newModal.create')}
          </button>
        </div>
      </form>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(content, document.body) : content;
};
