import React, { type ComponentPropsWithoutRef } from 'react';
import { slugifyHeading } from '@/lib/slugify.mjs';
import { AgentTask } from './AgentTask';
import { C4Diagram } from './C4Diagram';
import { CodeBlock } from './CodeBlock';
import { DocsImage } from './DocsImage';
import { Tab, Tabs } from './DocsTabs';
import { StudioScreen } from './StudioScreen';
import { UiKitCatalog, UiKitCategories } from './UiKitCatalog';
import { UiKitPreview } from './UiKitPreview';

function extractNodeText(node: React.ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractNodeText).join('');
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    return extractNodeText(node.props.children);
  }
  return '';
}

const calloutVars: Record<string, string> = {
  info: '--callout-info',
  warning: '--callout-warning',
  tip: '--callout-tip',
  danger: '--callout-danger',
};

function Callout({
  type = 'info',
  children,
}: {
  type?: 'info' | 'warning' | 'tip' | 'danger';
  children: React.ReactNode;
}) {
  const isNeutral = type === 'info';
  const v = calloutVars[type];
  return (
    <div
      style={{
        border: isNeutral ? '1px solid var(--line)' : `1px solid color-mix(in oklab, var(${v}-border) 35%, var(--line))`,
        borderLeft: isNeutral ? '1px solid var(--line-strong)' : `2px solid var(${v}-border)`,
        background: isNeutral ? 'var(--surface)' : `color-mix(in oklab, var(${v}-border) 6%, var(--surface))`,
        color: isNeutral ? 'var(--fg-muted)' : `var(${v}-fg)`,
        borderRadius: 8,
        padding: '0.875rem 1rem',
        margin: '1.25rem 0',
        fontSize: '0.875rem',
        lineHeight: 1.65,
      }}
      className="callout"
    >
      {children}
    </div>
  );
}

function Steps({ children }: { children: React.ReactNode }) {
  let index = 0;
  const numbered = React.Children.map(children, (child) => {
    if (!React.isValidElement<{ stepNumber?: number }>(child)) return child;
    index += 1;
    return React.cloneElement(child, { stepNumber: index });
  });
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem', margin: '1.5rem 0' }}>
      {numbered}
    </div>
  );
}

function Step({
  title,
  stepNumber,
  children,
}: {
  title: string;
  stepNumber?: number;
  children: React.ReactNode;
}) {
  return (
    <div style={{ display: 'grid', gridTemplateColumns: '1.875rem 1fr', gap: '0.875rem', alignItems: 'start' }}>
      <div style={{
        width: 26,
        height: 26,
        borderRadius: '50%',
        border: '1px solid var(--line-strong)',
        background: 'var(--surface)',
        color: 'var(--fg)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        fontSize: '0.75rem',
        fontWeight: 600,
        flexShrink: 0,
        marginTop: 1,
      }}>
        {stepNumber ?? '•'}
      </div>
      <div style={{ minWidth: 0 }}>
        {title && <strong style={{ display: 'block', marginBottom: '0.3rem', fontSize: '0.9375rem', color: 'var(--fg)' }}>{title}</strong>}
        <div style={{ color: 'var(--fg-muted)', fontSize: '0.9rem', lineHeight: 1.65 }}>{children}</div>
      </div>
    </div>
  );
}

type HeadingProps = ComponentPropsWithoutRef<'h2'> & { children?: React.ReactNode };

export const MdxComponents = {
  h2: ({ children, ...props }: HeadingProps) => {
    const id = slugifyHeading(extractNodeText(children));
    return <h2 id={id} {...props}>{children}</h2>;
  },
  h3: ({ children, ...props }: HeadingProps) => {
    const id = slugifyHeading(extractNodeText(children));
    return <h3 id={id} {...props}>{children}</h3>;
  },
  pre: CodeBlock,
  img: DocsImage,
  AgentTask,
  C4Diagram,
  Callout,
  Steps,
  Step,
  StudioScreen,
  Tab,
  Tabs,
  UiKitCatalog,
  UiKitCategories,
  UiKitPreview,
} as const;
