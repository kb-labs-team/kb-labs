'use client';

import * as React from 'react';
import { Terminal, LayoutDashboard, GitBranch, Plug } from 'lucide-react';
import { cn } from '../../lib/utils';

export interface ManifestSurfaceDiagramLabels {
  fileLabel: string;
  blockedLabel: string;
  blockedItems: [string, string, string];
  fanOutLabel: string;
  surfaces: {
    cli: { title: string; detail?: string };
    studio: { title: string; detail?: string };
    workflow: { title: string; detail?: string };
    mcp: { title: string; detail?: string };
  };
  trustTitle?: string;
  trustLocalLabel?: string;
  trustLocalDetail?: string;
  trustLocalBadge?: string;
  trustContainerLabel?: string;
  trustContainerDetail?: string;
  trustContainerBadge?: string;
}

export interface ManifestSurfaceDiagramProps {
  labels: ManifestSurfaceDiagramLabels;
  className?: string;
}

type PluginKey = 'release' | 'mind' | 'agents';

const PLUGINS: Record<
  PluginKey,
  {
    cli: string;
    studio: string;
    workflow: string;
    mcp: string;
    lines: string[];
  }
> = {
  release: {
    cli: 'kb release plan',
    studio: '/p/release',
    workflow: 'dry-run · release',
    mcp: 'release__plan',
    lines: [
      'permissions: {',
      "  env: ['NPM_TOKEN', 'GITHUB_TOKEN'],",
      "  network: ['registry.npmjs.org'],",
      "  shell: ['git', 'npm', 'pnpm'],",
      "  cache: ['release:']",
      '}',
    ],
  },
  mind: {
    cli: 'kb mind ask',
    studio: 'REST · MCP',
    workflow: 'index · query',
    mcp: 'mind__ask',
    lines: [
      'permissions: {',
      "  env: ['NODE_ENV', 'KB_*'],",
      '  llm: true, embeddings: true,',
      "  vectorStore: ['mind:'],",
      '  storage: true',
      '}',
    ],
  },
  agents: {
    cli: 'kb agent run',
    studio: '/p/agent',
    workflow: 'task · approval',
    mcp: 'Ask / Auto / Full',
    lines: [
      'permissions: {',
      "  env: ['HOME', 'PATH', 'KB_*'],",
      '  workspace: { materialize: true },',
      '  activity: { publish: true },',
      "  database: ['tool_approvals']",
      '}',
    ],
  },
};

const PLUGIN_ORDER: PluginKey[] = ['release', 'mind', 'agents'];

export function ManifestSurfaceDiagram({ labels, className }: ManifestSurfaceDiagramProps) {
  const [selected, setSelected] = React.useState<PluginKey>('release');
  const active = PLUGINS[selected];

  const surfaceCards = [
    { icon: Terminal, title: labels.surfaces.cli.title, command: active.cli },
    { icon: LayoutDashboard, title: labels.surfaces.studio.title, command: active.studio },
    { icon: GitBranch, title: labels.surfaces.workflow.title, command: active.workflow },
    { icon: Plug, title: labels.surfaces.mcp.title, command: active.mcp },
  ];

  return (
    <div className={cn('w-full select-none space-y-4', className)}>
      {/* Manifest card */}
      <div className="overflow-hidden rounded-2xl border border-line bg-surface">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-2.5">
          <div className="flex items-center gap-1">
            {PLUGIN_ORDER.map((key) => {
              const isActive = selected === key;
              return (
                <button
                  key={key}
                  type="button"
                  onClick={() => setSelected(key)}
                  data-analytics="manifest_plugin_select"
                  data-analytics-meta={key}
                  className={cn(
                    'rounded-md px-2.5 py-1 font-mono text-[0.72rem] transition-colors',
                    isActive
                      ? 'bg-accent/15 font-medium text-accent'
                      : 'text-muted/80 hover:text-kb-text',
                  )}
                >
                  {key}
                </button>
              );
            })}
          </div>
          <span className="font-mono text-[0.68rem] text-muted/80">{labels.fileLabel}</span>
        </div>

        <pre className="overflow-x-auto p-5 font-mono text-[0.78rem] leading-7 text-kb-text/85">
          {active.lines.join('\n')}
        </pre>

        <div className="border-t border-line px-5 py-2.5 font-mono text-[0.68rem] text-muted/80">
          <span>{labels.blockedLabel}: </span>
          <span className="text-kb-text/80">{labels.blockedItems.join(' · ')}</span>
        </div>
      </div>

      {/* Connector */}
      <div className="flex flex-col items-center gap-1">
        <div className="h-4 w-px bg-line-strong" />
        <span className="font-mono text-[0.66rem] text-muted/80">{labels.fanOutLabel}</span>
      </div>

      {/* 4 surfaces */}
      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
        {surfaceCards.map(({ icon: Icon, title, command }) => (
          <div
            key={title}
            className="flex flex-col gap-1.5 rounded-xl border border-line bg-bg/60 p-3"
          >
            <div className="flex items-center gap-1.5 text-kb-text">
              <Icon className="size-3.5 text-accent/85" />
              <span className="text-xs font-semibold">{title}</span>
            </div>
            <span className="truncate font-mono text-[0.68rem] text-kb-text/80">{command}</span>
          </div>
        ))}
      </div>

      {/* Quiet runtime tier note */}
      {labels.trustLocalLabel && labels.trustContainerLabel && (
        <p className="pt-1 text-center font-mono text-[0.68rem] text-muted/80">
          <span>{labels.trustLocalLabel}</span>
          {labels.trustLocalBadge ? ` (${labels.trustLocalBadge})` : ''}
          <span className="mx-2 text-line-strong">·</span>
          <span>{labels.trustContainerLabel}</span>
          {labels.trustContainerBadge ? ` (${labels.trustContainerBadge})` : ''}
        </p>
      )}
    </div>
  );
}
