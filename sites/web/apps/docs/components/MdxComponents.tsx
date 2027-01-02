import React, { type ComponentPropsWithoutRef } from 'react';
import { slugifyHeading } from '@/lib/slugify.mjs';
import { AgentTask } from './AgentTask';
import { C4Diagram } from './C4Diagram';
import { CodeBlock } from './CodeBlock';
import { ContextPassport, Details } from './ContextPassport';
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
  const v = calloutVars[type];
  return (
    <div
      style={{
        border: '1px solid var(--line)',
        borderLeft: `2px solid var(${v}-border)`,
        background: `var(${v}-bg)`,
        color: `var(${v}-fg)`,
        borderRadius: 8,
        padding: '0.8rem 0.95rem',
        margin: '1.15rem 0',
        fontSize: '0.86rem',
        lineHeight: 1.62,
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
    <div style={{ display: 'grid', gridTemplateColumns: '1.75rem 1fr', gap: '0.8rem', alignItems: 'start' }}>
      <div style={{
        width: 24,
        height: 24,
        borderRadius: 6,
        border: '1px solid var(--line-strong)',
        background: 'var(--surface-subtle)',
        color: 'var(--fg)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        fontSize: '0.72rem',
        fontWeight: 600,
        fontVariantNumeric: 'tabular-nums',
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
type PrettyCodeFigureProps = ComponentPropsWithoutRef<'figure'> & {
  'data-rehype-pretty-code-figure'?: string;
};

function CodeFigure(props: PrettyCodeFigureProps) {
  if (!('data-rehype-pretty-code-figure' in props)) {
    return <figure {...props} />;
  }
  let title: string | undefined;
  const bodyChildren: React.ReactNode[] = [];
  React.Children.forEach(props.children, (child) => {
    if (
      React.isValidElement<Record<string, unknown> & { children?: React.ReactNode }>(child)
      && 'data-rehype-pretty-code-title' in child.props
    ) {
      title = extractNodeText(child.props.children).trim() || undefined;
      return;
    }
    bodyChildren.push(child);
  });
  if (!title) {
    return <figure {...props} />;
  }
  return (
    <figure {...props}>
      {bodyChildren.map((child, idx) => {
        if (
          React.isValidElement<Record<string, unknown>>(child)
          && (child.type === CodeBlock || child.type === 'pre' || 'data-language' in child.props)
        ) {
          return React.cloneElement(child as React.ReactElement<{ title?: string }>, {
            key: child.key ?? idx,
            title,
          });
        }
        return child;
      })}
    </figure>
  );
}

export const MdxComponents = {
  h2: ({ children, ...props }: HeadingProps) => {
    const id = slugifyHeading(extractNodeText(children));
    return <h2 id={id} {...props}>{children}</h2>;
  },
  h3: ({ children, ...props }: HeadingProps) => {
    const id = slugifyHeading(extractNodeText(children));
    return <h3 id={id} {...props}>{children}</h3>;
  },
  figure: CodeFigure,
  pre: CodeBlock,
  img: DocsImage,
  AgentTask,
  C4Diagram,
  Callout,
  ContextPassport,
  Details,
  Steps,
  Step,
  StudioScreen,
  Tab,
  Tabs,
  UiKitCatalog,
  UiKitCategories,
  UiKitPreview,
} as const;
