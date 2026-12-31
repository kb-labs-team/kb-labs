/**
 * UIPopconfirm component - Confirmation popover
 *
 * Wraps Ant Design Popconfirm for inline confirmations.
 * @demoArgs {"title":"Disable gateway?","description":"Incoming requests will be rejected.","okText":"Disable","cancelText":"Keep enabled","children":"Disable"}
 */

import * as React from 'react';
import { Popconfirm as AntPopconfirm, type PopconfirmProps as AntPopconfirmProps } from 'antd';
import clsx from 'clsx';
import styles from './UIOverlay.module.css';

export interface UIPopconfirmProps extends AntPopconfirmProps {}

export function UIPopconfirm({ classNames, ...props }: UIPopconfirmProps) {
  return (
    <AntPopconfirm
      {...props}
      classNames={{
        ...classNames,
        root: clsx(styles.popconfirm, classNames?.root),
      }}
    />
  );
}
