/**
 * UIDropdown component - Dropdown menu
 *
 * Wraps Ant Design Dropdown.
 * @demoArgs {"menu":{"items":[{"key":"settings","label":"Settings"},{"key":"disable","label":"Disable"}]},"trigger":["click"],"children":"Actions"}
 */

import * as React from 'react';
import { Dropdown as AntDropdown, type DropdownProps as AntDropdownProps } from 'antd';
import clsx from 'clsx';
import styles from './UIDropdown.module.css';

export interface UIDropdownProps extends AntDropdownProps {}

export function UIDropdown({ overlayClassName, ...props }: UIDropdownProps) {
  return (
    <AntDropdown
      {...props}
      overlayClassName={clsx(styles.menu, overlayClassName)}
    />
  );
}

export function UIDropdownButton({
  overlayClassName,
  ...props
}: React.ComponentProps<typeof AntDropdown.Button>) {
  return (
    <AntDropdown.Button
      {...props}
      overlayClassName={clsx(styles.menu, overlayClassName)}
    />
  );
}
