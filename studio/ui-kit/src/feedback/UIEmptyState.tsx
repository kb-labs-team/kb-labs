/**
 * UIEmptyState component - Empty state placeholder
 *
 * Displays empty state with icon, title, description, and optional action.
 * NO hardcoded colors, uses Ant Design theme.
  * @demoArgs {"title":"No services yet","description":"Add a service to see its health and recent activity.","useDefaultImage":true}
 */

import * as React from 'react';
import { Empty as AntEmpty, theme } from 'antd';
import { UIBox } from '../primitives/UIBox';
import { UIText } from '../primitives/UIText';
import { UIFlex } from '../primitives/UIFlex';
import { spacing } from '@kb-labs/studio-ui-core';

const { useToken } = theme;

export interface UIEmptyStateProps {
  /** Empty state icon */
  icon?: React.ReactNode;
  /** Empty state title */
  title?: string;
  /** Empty state description */
  description?: string;
  /** Action button */
  action?: React.ReactNode;
  /** Children rendered below description/action (alias for action) */
  children?: React.ReactNode;
  /** Use default Ant Design empty image */
  useDefaultImage?: boolean;
  /** Additional CSS class */
  className?: string;
  /** Additional styles */
  style?: React.CSSProperties;
  /** Compact layout for inset panels and dashboard widgets */
  compact?: boolean;
  /** Ant Design image prop (e.g. Empty.PRESENTED_IMAGE_SIMPLE) */
  image?: React.ReactNode;
}

/**
 * UIEmptyState - Empty state placeholder
 *
 * @example
 * ```tsx
 * <UIEmptyState
 *   title="No workflows"
 *   description="Get started by creating your first workflow"
 *   action={<UIButton variant="primary">Create Workflow</UIButton>}
 * />
 *
 * <UIEmptyState
 *   icon={<SearchIcon />}
 *   title="No results found"
 *   description="Try adjusting your search criteria"
 * />
 *
 * <UIEmptyState useDefaultImage />
 * ```
 */
export function UIEmptyState({
  icon,
  title,
  description,
  action,
  children,
  useDefaultImage,
  image,
  compact = false,
  className,
  style: customStyle,
}: UIEmptyStateProps) {
  const { token } = useToken();

  const content = children ?? action;

  if (useDefaultImage || image !== undefined) {
    return (
      <AntEmpty
        description={description}
        image={image}
        className={className}
        style={customStyle}
      >
        {content}
      </AntEmpty>
    );
  }

  const style: React.CSSProperties = {
    padding: compact ? spacing[5] : spacing[8],
    textAlign: 'center',
    ...customStyle,
  };

  return (
    <UIBox className={className} style={style}>
      <UIFlex direction="column" align="center" gap={compact ? 2 : 3}>
        {icon && (
          <UIBox
            style={{
              width: compact ? 36 : 44,
              height: compact ? 36 : 44,
              borderRadius: 'var(--radius-lg, 10px)',
              background: 'var(--bg-tertiary)',
              color: compact ? 'var(--text-tertiary)' : token.colorTextSecondary,
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              fontSize: compact ? 16 : 20,
            }}
          >
            {icon}
          </UIBox>
        )}

        {title && (
          <UIText size={compact ? 'base' : 'lg'} weight="semibold">
            {title}
          </UIText>
        )}

        {description && (
          <UIText size={compact ? 'sm' : 'base'} color="secondary">
            {description}
          </UIText>
        )}

        {content && <UIBox mt={compact ? 1 : 2}>{content}</UIBox>}
      </UIFlex>
    </UIBox>
  );
}

UIEmptyState.PRESENTED_IMAGE_SIMPLE = AntEmpty.PRESENTED_IMAGE_SIMPLE;
UIEmptyState.PRESENTED_IMAGE_DEFAULT = AntEmpty.PRESENTED_IMAGE_DEFAULT;
