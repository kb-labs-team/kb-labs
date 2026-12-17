import { useState } from 'react';
import { UIButton, UIJsonViewer, UITypographyText } from '@kb-labs/studio-ui-kit';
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
      data: resolveArtifactData(artifact.source, step.outputs, step.spec?.id),
    })),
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

export function RunArtifacts({ run, onOpenLogs }: { run: WorkflowRun; onOpenLogs: () => void }) {
  const artifacts = entriesFor(run);
  const [copyState, setCopyState] = useState<{ key: string; label: string } | null>(null);
  const copyJson = async (key: string, value: unknown) => {
    try {
      await navigator.clipboard.writeText(JSON.stringify(value, null, 2));
      setCopyState({ key, label: 'Copied' });
    } catch {
      setCopyState({ key, label: 'Copy failed' });
    }
  };
  if (artifacts.length === 0) {
    const outputs = run.jobs.flatMap(job => job.steps.filter(step => step.outputs && Object.keys(step.outputs).length > 0)
      .map(step => ({ id: step.id, name: step.spec?.summary ?? step.name, outputs: step.outputs! })));
    return <section aria-label="Artifacts" className={styles.capturedOutputs}>
      <UITypographyText className="typo-section">No declared artifacts</UITypographyText>
      <p className="text-secondary">Captured step output is not a published artifact.</p>
      <UIButton size="small" onClick={onOpenLogs}>View run logs</UIButton>
      {outputs.length ? outputs.map(output => <div className={styles.capturedOutput} key={output.id}>
        <UITypographyText className="typo-label">{output.name} · captured output</UITypographyText>
        <UIJsonViewer data={output.outputs} />
      </div>) : <UITypographyText className="text-secondary">No captured output is available for this run.</UITypographyText>}
    </section>;
  }
  return <section aria-label="Artifacts" className={styles.runArtifactList}>
    {artifacts.map(({ stepId, stepName, artifact, data }, index) => <article className={styles.runArtifact} key={`${stepId}:${index}`}>
      <div className={styles.runArtifactHeader}>
        <div><UITypographyText className="typo-label">{artifact.label}</UITypographyText>
        <UITypographyText className="typo-caption text-secondary">From {stepName}</UITypographyText></div>
        {data != null && artifact.type === 'json' && <div className={styles.artifactActions}><UIButton size="small" onClick={() => void copyJson(`${stepId}:${index}`, data)}>{copyState?.key === `${stepId}:${index}` ? copyState.label : 'Copy JSON'}</UIButton><UIButton size="small" onClick={() => downloadJson(artifact.label, data)}>Download JSON</UIButton></div>}
      </div>
      {data == null ? <UITypographyText className="text-secondary">Source unavailable: {artifact.source}</UITypographyText> : <ArtifactViewer type={artifact.type} data={data} label={artifact.label} />}
    </article>)}
  </section>;
}
