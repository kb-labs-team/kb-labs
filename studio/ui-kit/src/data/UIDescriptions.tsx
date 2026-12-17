/**
 * UIDescriptions component - Description list
 *
 * Wraps Ant Design Descriptions for displaying key-value pairs.
 */

import * as React from 'react';
import { Descriptions as AntDescriptions, type DescriptionsProps as AntDescriptionsProps } from 'antd';

export interface UIDescriptionsProps extends AntDescriptionsProps {
  /** Wrap long unbroken values inside the description table. */
  wrapValues?: boolean;
}

export function UIDescriptions({ wrapValues = false, styles, ...props }: UIDescriptionsProps) {
  return <AntDescriptions {...props} styles={wrapValues
    ? { ...styles, content: { overflowWrap: 'anywhere', ...styles?.content } } : styles} />;
}

export function UIDescriptionsItem(props: React.ComponentProps<typeof AntDescriptions.Item>) {
  return <AntDescriptions.Item {...props} />;
}
