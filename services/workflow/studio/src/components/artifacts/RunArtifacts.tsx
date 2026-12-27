import { useWorkflowStudioI18n } from '../../i18n/messages';
import { UIButton, UICopyButton, UIJsonViewer, UITypographyText } from '@kb-labs/sdk/studio';
import type { WorkflowRun, StepArtifact } from '@kb-labs/workflow-contracts';
import { ArtifactViewer } from './ArtifactViewer';
import { resolveArtifactData } from './resolveArtifactData';
import styles from './artifacts.module.css';

type ArtifactEntry = { stepId: string; stepName: string; artifact: StepArtifact; data: unknown };

function entriesFor(run: WorkflowRun): ArtifactEntry[] {
  return run.jobs.flatMap(job => job.steps.flatMap(step =>
    Object.values(step.spec?.artifacts ?? {}).map(artifact => ({
      stepId: step.id,
      stepName: step.spec?.summary ?? step.name,
      artifact,
      data: resolveArtifactData(artifact.source, step.outputs, step.spec?.id) })),
  ));
}

function downloadJson(label: string, value: unknown) {
  const blob = new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `${label.toLowerCase().replace(/[^a-z0-9]+/g, '-') || 'artifact'}.json`;
  anchor.click();
  URL.revokeObjectURL(url);
}

export function RunArtifacts({ run, projectId, onOpenLogs }: { run: WorkflowRun; projectId?: string; onOpenLogs: () => void }) {
  const { t } = useWorkflowStudioI18n();
  const artifacts = entriesFor(run);
  const artifactsAria = t('workflow.artifacts.ariaLabel', undefined, 'Artifacts');
  if (artifacts.length === 0) {
    const outputs = run.jobs.flatMap(job => job.steps.filter(step => step.outputs && Object.keys(step.outputs).length > 0)
      .map(step => ({ id: step.id, name: step.spec?.summary ?? step.name, outputs: step.outputs! })));
    return <section aria-label={artifactsAria} className={styles.capturedOutputs}>
      <UITypographyText className="typo-section">{t('workflow.artifacts.noDeclaredArtifacts', undefined, 'No declared artifacts')}</UITypographyText>
      <p className="text-secondary">{t('workflow.artifacts.capturedNotPublished', undefined, 'Captured step output is not a published artifact.')}</p>
      <UIButton size="small" onClick={onOpenLogs}>{t('workflow.actions.viewRunLogs', undefined, 'View run logs')}</UIButton>
      {outputs.length ? outputs.map(output => <div className={styles.capturedOutput} key={output.id}>
        <UITypographyText className="typo-label">{t('workflow.artifacts.capturedOutputSuffix', { name: output.name }, `${output.name} · captured output`)}</UITypographyText>
        <UIJsonViewer data={output.outputs} />
      </div>) : <UITypographyText className="text-secondary">{t('workflow.artifacts.noCapturedOutput', undefined, 'No captured output is available for this run.')}</UITypographyText>}
    </section>;
  }
  return <section aria-label={artifactsAria} className={styles.runArtifactList}>
    {artifacts.map(({ stepId, stepName, artifact, data }, index) => {
      const actionKey = `${stepId}:${index}`;
      return <article className={styles.runArtifact} key={actionKey}>
      <div className={styles.runArtifactHeader}>
        <div><UITypographyText className="typo-label">{artifact.label}</UITypographyText>
        <UITypographyText className="typo-caption text-secondary">{t('workflow.artifacts.fromStep', { stepName }, `From ${stepName}`)}</UITypographyText></div>
        {data != null && artifact.type === 'json' && <div className={styles.artifactActions}><UICopyButton variant="default" size="small" value={() => JSON.stringify(data, null, 2)} label={t('workflow.actions.copyJson', undefined, 'Copy JSON')} /><UIButton size="small" onClick={() => downloadJson(artifact.label, data)}>{t('workflow.actions.downloadJson', undefined, 'Download JSON')}</UIButton></div>}
      </div>
      {data == null ? <UITypographyText className="text-secondary">{t('workflow.artifacts.sourceUnavailable', { source: artifact.source }, `Source unavailable: ${artifact.source}`)}</UITypographyText> : <ArtifactViewer type={artifact.type} data={data} label={artifact.label} projectId={projectId} runId={run.id} />}
    </article>;
    })}
  </section>;
}
