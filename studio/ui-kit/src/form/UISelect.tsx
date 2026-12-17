/**
 * UISelect component - Dropdown select with icon support
 *
 * Wraps Ant Design Select with enhanced options.
 * NO hardcoded colors, uses Ant Design theme.
  * @demoArgs {"options":[{"label":"Development","value":"dev"},{"label":"Production","value":"prod"}],"defaultValue":"dev","placeholder":"Select environment","allowClear":true,"showSearch":true,"size":"middle"}
 */

import * as React from 'react';
import { Select as AntSelect } from 'antd';
import type { SelectProps as AntSelectProps } from 'antd';
import { UIFlex } from '../primitives/UIFlex';
import { toAntSize } from '../core/UISize';
import type { UICompatibleSize } from '../core/UISize';
import styles from './UISelect.module.css';

export interface UISelectOption {
  /** Option label */
  label: string;
  /** Option value */
  value: string | number;
  /** Optional icon */
  icon?: React.ReactNode;
  /** Disabled option */
  disabled?: boolean;
  /** Option description */
  description?: string;
}

export interface UISelectProps extends Omit<AntSelectProps, 'options' | 'onChange' | 'size'> {
  /** Select options */
  options: UISelectOption[];
  /** Wrap long selected labels and options within the control and popup. */
  wrapLabels?: boolean;
  /** Fill the available width of the containing column. */
  fullWidth?: boolean;
  /** Selected value */
  value?: string | number | (string | number)[];
  /** Default value */
  defaultValue?: string | number | (string | number)[];
  /** Placeholder */
  placeholder?: string;
  /** Disabled state */
  disabled?: boolean;
  /** Loading state */
  loading?: boolean;
  /** Allow clear */
  allowClear?: boolean;
  /** Enable search */
  showSearch?: boolean;
  /** Multiple selection */
  mode?: 'multiple' | 'tags';
  /** Change handler (returns value, not event) */
  onChange?: (value: string | number | (string | number)[]) => void;
  /** Shared size scale. Ant Design values remain accepted as aliases. */
  size?: UICompatibleSize;
}

/**
 * UISelect - Dropdown select
 *
 * @example
 * ```tsx
 * <UISelect
 *   options={[
 *     { label: 'Option 1', value: 1 },
 *     { label: 'Option 2', value: 2, icon: <Icon /> },
 *   ]}
 *   placeholder="Select option"
 * />
 *
 * <UISelect
 *   mode="multiple"
 *   options={options}
 *   showSearch
 *   allowClear
 * />
 * ```
 */
export function UISelect({
  options = [],
  fullWidth = false,
  wrapLabels = false,
  className,
  classNames,
  virtual,
  value,
  defaultValue,
  placeholder,
  disabled,
  loading,
  allowClear,
  showSearch,
  mode,
  size,
  onChange,
  style,
  ...rest
}: UISelectProps) {
  // Transform options to support icon + description
  const transformedOptions = options.map((opt) => ({
    label: opt.icon || opt.description ? (
      <UIFlex align="center" gap={2} style={{ width: '100%' }}>
        {opt.icon && <span>{opt.icon}</span>}
        <span style={{ flex: 1 }}>{opt.label}</span>
        {opt.description && (
          <span style={{ fontSize: '0.85em', opacity: 0.7 }}>
            {opt.description}
          </span>
        )}
      </UIFlex>
    ) : opt.label,
    value: opt.value,
    disabled: opt.disabled,
  }));

  return (
    <AntSelect
      className={[className, wrapLabels && styles.wrapLabels].filter(Boolean).join(' ')}
      classNames={wrapLabels ? {
        ...classNames,
        popup: { ...classNames?.popup, root: [classNames?.popup?.root, styles.wrapPopup].filter(Boolean).join(' ') },
      } : classNames}
      virtual={wrapLabels ? false : virtual}
      style={{ ...(fullWidth ? { width: '100%' } : {}), ...style }}
      options={transformedOptions}
      value={value}
      defaultValue={defaultValue}
      placeholder={placeholder}
      disabled={disabled}
      loading={loading}
      allowClear={allowClear}
      showSearch={showSearch}
      mode={mode}
      size={toAntSize(size)}
      onChange={onChange}
      {...rest}
    />
  );
}
