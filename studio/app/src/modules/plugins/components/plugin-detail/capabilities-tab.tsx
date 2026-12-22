import { useState } from 'react';
import { UISegmented } from '@kb-labs/studio-ui-kit';
import { CLICommandsTable } from './cli-commands-table';
import { RestRoutesTable } from './rest-routes-table';
import { WorkflowsTable } from './workflows-table';
import { JobsTable } from './jobs-table';

export interface CapabilitiesTabProps {
  cliCommands: any[];
  restRoutes: any[];
  workflowHandlers: any[];
  jobs: any[];
  restBasePath?: string;
  apiBasePath?: string;
}

export function CapabilitiesTab({
  cliCommands,
  restRoutes,
  workflowHandlers,
  jobs,
  restBasePath,
  apiBasePath,
}: CapabilitiesTabProps) {
  const sections = [
    ...(cliCommands.length > 0 ? [{
      key: 'cli',
      label: `CLI Commands (${cliCommands.length})`,
      node: <CLICommandsTable commands={cliCommands} />,
    }] : []),
    ...(restRoutes.length > 0 ? [{
      key: 'rest',
      label: `REST API (${restRoutes.length})`,
      node: <RestRoutesTable routes={restRoutes} basePath={restBasePath} apiBasePath={apiBasePath} />,
    }] : []),
    ...(workflowHandlers.length > 0 ? [{
      key: 'workflows',
      label: `Workflows (${workflowHandlers.length})`,
      node: <WorkflowsTable handlers={workflowHandlers} />,
    }] : []),
    ...(jobs.length > 0 ? [{
      key: 'jobs',
      label: `Jobs (${jobs.length})`,
      node: <JobsTable jobs={jobs} />,
    }] : []),
  ];

  const [activeKey, setActiveKey] = useState<string>(sections[0]?.key ?? 'cli');
  const current = sections.find((s) => s.key === activeKey) ?? sections[0];

  if (sections.length <= 1) {
    return current?.node ?? null;
  }

  return (
    <div>
      <div style={{ marginBottom: 14, overflowX: 'auto' }}>
        <UISegmented
          value={current?.key}
          onChange={(value) => setActiveKey(String(value))}
          options={sections.map((section) => ({
            value: section.key,
            label: section.label,
          }))}
        />
      </div>
      {current?.node}
    </div>
  );
}
