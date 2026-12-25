/**
 * UICheckbox component - Checkbox input
 *
 * Wraps Ant Design Checkbox with unified light/dark monochrome styling,
 * optional description line, read-only display state, and group support.
 * NO hardcoded colors, uses semantic CSS variables.
 * @demoArgs {"children":"Enable gateway authentication","defaultChecked":true,"disabled":false}
 */

import * as React from 'react';
import { Checkbox as AntCheckbox } from 'antd';
import { UIBox, type UIBoxSpacingValue } from '../primitives/UIBox';
import styles from './UICheckbox.module.css';

export interface UICheckboxOption {
  /** Option label */
  label: string;
  /** Option value */
  value: string | number;
  /** Disabled option */
  disabled?: boolean;
  /** Option description */
  description?: string;
}

export interface UICheckboxProps {
  /** Checkbox label */
  children?: React.ReactNode;
  /** Optional secondary description rendered directly underneath the label */
  description?: React.ReactNode;
  /** Checked state */
  checked?: boolean;
  /** Default checked state */
  defaultChecked?: boolean;
  /** Disabled state (muted, unavailable) */
  disabled?: boolean;
  /** Read-only state (crisp, non-interactive display) */
  readOnly?: boolean;
  /** Indeterminate state */
  indeterminate?: boolean;
  /** Additional CSS class */
  className?: string;
  /** Change handler (returns checked boolean) */
  onChange?: (checked: boolean) => void;
}

export interface UICheckboxGroupProps {
  /** Checkbox options */
  options: UICheckboxOption[];
  /** Selected values */
  value?: (string | number)[];
  /** Default selected values */
  defaultValue?: (string | number)[];
  /** Disabled state */
  disabled?: boolean;
  /** Gap between checkboxes (spacing token) */
  gap?: UIBoxSpacingValue;
  /** Change handler (returns array of values) */
  onChange?: (values: (string | number)[]) => void;
}

/**
 * UICheckbox - Single checkbox
 *
 * @example
 * ```tsx
 * <UICheckbox checked onChange={(checked) => console.log(checked)}>
 *   Accept terms
 * </UICheckbox>
 *
 * <UICheckbox checked readOnly description="projects:read">
 *   Read projects
 * </UICheckbox>
 *
 * <UICheckbox indeterminate>Select all</UICheckbox>
 * ```
 */
export function UICheckbox({
  children,
  description,
  checked,
  defaultChecked,
  disabled,
  readOnly,
  indeterminate,
  className,
  onChange,
  ...rest
}: UICheckboxProps) {
  const isLocked = Boolean(disabled || readOnly);
  const isChecked = checked ?? defaultChecked ?? false;

  const handleChange = (e: { target: { checked: boolean } }) => {
    if (isLocked) {
      return;
    }
    onChange?.(e.target.checked);
  };

  const wrapperClassName = [
    styles.wrapper,
    readOnly && styles.readOnly,
    readOnly && isChecked && styles.readOnlyChecked,
    disabled && !readOnly && styles.disabled,
    className,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <AntCheckbox
      className={wrapperClassName}
      checked={checked}
      defaultChecked={defaultChecked}
      disabled={isLocked}
      indeterminate={indeterminate}
      aria-readonly={readOnly ? 'true' : undefined}
      data-readonly={readOnly ? 'true' : undefined}
      onChange={handleChange}
      {...rest}
    >
      {(children !== undefined || description !== undefined) && (
        <>
          {children !== undefined && <span className={styles.label}>{children}</span>}
          {description !== undefined && <span className={styles.description}>{description}</span>}
        </>
      )}
    </AntCheckbox>
  );
}

/**
 * UICheckboxGroup - Checkbox group
 *
 * @example
 * ```tsx
 * <UICheckboxGroup
 *   options={[
 *     { label: 'Option 1', value: 1 },
 *     { label: 'Option 2', value: 2, description: 'With description' },
 *   ]}
 *   gap={3}
 *   onChange={(values) => console.log(values)}
 * />
 * ```
 */
export function UICheckboxGroup({
  options,
  value,
  defaultValue,
  disabled,
  gap = 2,
  onChange,
}: UICheckboxGroupProps) {
  return (
    <AntCheckbox.Group value={value} defaultValue={defaultValue} disabled={disabled} onChange={onChange}>
      <UIBox>
        {options.map((option, index) => {
          const isDisabled = Boolean(disabled || option.disabled);
          const wrapperClassName = [
            styles.wrapper,
            isDisabled && styles.disabled,
          ]
            .filter(Boolean)
            .join(' ');
          return (
            <UIBox key={option.value} mb={index < options.length - 1 ? gap : 0}>
              <AntCheckbox
                className={wrapperClassName}
                value={option.value}
                disabled={option.disabled}
              >
                <span className={styles.label}>{option.label}</span>
                {option.description && (
                  <span className={styles.description}>{option.description}</span>
                )}
              </AntCheckbox>
            </UIBox>
          );
        })}
      </UIBox>
    </AntCheckbox.Group>
  );
}
