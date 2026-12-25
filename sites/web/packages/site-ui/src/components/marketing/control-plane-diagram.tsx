import * as React from 'react';
import { Server, ArrowDown } from 'lucide-react';
import { cn } from '../../lib/utils';

export interface ControlPlaneDiagramLabels {
  controlPlane: {
    eyebrow: string;
    title: string;
    items: string[];
  };
  gateway: {
    eyebrow: string;
    title: string;
    items: string[];
  };
  executeLabel: string;
  localNode: {
    badge: string;
    title: string;
    description: string;
  };
  remoteNode: {
    badge: string;
    title: string;
    description: string;
  };
}

export interface ControlPlaneDiagramProps {
  labels: ControlPlaneDiagramLabels;
  className?: string;
}

export function ControlPlaneDiagram({ labels, className }: ControlPlaneDiagramProps) {
  return (
    <div className={cn('w-full select-none space-y-3', className)}>
      {/* Layer 1: Thin Control Plane */}
      <div className="rounded-2xl border border-line bg-surface p-5">
        <div className="mb-3.5 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Server className="size-4 text-accent/80" />
            <span className="text-sm font-semibold text-kb-text">{labels.controlPlane.title}</span>
          </div>
          <span className="font-mono text-[0.66rem] text-muted/80">
            {labels.controlPlane.eyebrow}
          </span>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {labels.controlPlane.items.map((item) => (
            <span
              key={item}
              className="rounded-md bg-bg px-2.5 py-1 font-mono text-[0.7rem] text-kb-text/80"
            >
              {item}
            </span>
          ))}
        </div>
      </div>

      {/* Connector */}
      <div className="flex justify-center">
        <div className="h-3 w-px bg-line-strong" />
      </div>

      {/* Layer 2: Gateway & platform-client */}
      <div className="rounded-2xl border border-line bg-bg/60 p-4">
        <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
          <span className="font-mono text-xs font-semibold text-kb-text">
            {labels.gateway.title}
          </span>
          <span className="font-mono text-[0.64rem] text-muted/80">
            {labels.gateway.eyebrow}
          </span>
        </div>
        <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 sm:grid-cols-4">
          {labels.gateway.items.map((item) => (
            <span key={item} className="font-mono text-[0.68rem] text-kb-text/80">
              {item}
            </span>
          ))}
        </div>
      </div>

      {/* Connector with backend.execute pill */}
      <div className="flex flex-col items-center">
        <div className="h-2.5 w-px bg-line-strong" />
        <span className="inline-flex items-center gap-1 rounded-full border border-accent/25 bg-accent/10 px-3 py-0.5 font-mono text-[0.66rem] font-medium text-accent">
          <ArrowDown className="size-3" />
          {labels.executeLabel}
        </span>
        <div className="h-2.5 w-px bg-line-strong" />
      </div>

      {/* Layer 3: Pluggable Execution Backends */}
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="rounded-2xl border border-line bg-surface p-5">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
            <span className="flex items-center gap-2 text-sm font-semibold text-kb-text">
              <span className="size-2 shrink-0 rounded-full bg-emerald-500" aria-hidden="true" />
              <span>{labels.localNode.title}</span>
            </span>
            <span className="shrink-0 whitespace-nowrap font-mono text-[0.62rem] text-muted/80">
              {labels.localNode.badge}
            </span>
          </div>
          <p className="text-xs leading-relaxed text-muted/90">{labels.localNode.description}</p>
        </div>

        <div className="rounded-2xl border border-line bg-surface p-5">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
            <span className="flex items-center gap-2 text-sm font-semibold text-kb-text">
              <span className="size-2 shrink-0 rounded-full bg-accent/80" aria-hidden="true" />
              <span>{labels.remoteNode.title}</span>
            </span>
            <span className="shrink-0 whitespace-nowrap font-mono text-[0.62rem] text-muted/80">
              {labels.remoteNode.badge}
            </span>
          </div>
          <p className="text-xs leading-relaxed text-muted/90">{labels.remoteNode.description}</p>
        </div>
      </div>
    </div>
  );
}
