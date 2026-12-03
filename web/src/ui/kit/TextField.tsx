import { forwardRef, type InputHTMLAttributes, type ReactNode } from 'react';

export type TextFieldSize = 'sm' | 'md';

export interface TextFieldProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'size' | 'prefix'> {
  size?: TextFieldSize;
  invalid?: boolean;
  prefix?: ReactNode;
  suffix?: ReactNode;
}

export const TextField = forwardRef<HTMLInputElement, TextFieldProps>(function TextField(
  { size = 'md', invalid = false, prefix, suffix, disabled, className, ...rest },
  ref,
) {
  if (prefix !== undefined || suffix !== undefined) {
    const wrapClasses = [
      'ui-input-wrap',
      size === 'sm' ? 'ui-input-wrap--sm' : '',
      invalid ? 'is-invalid' : '',
      disabled ? 'is-disabled' : '',
      className ?? '',
    ]
      .filter(Boolean)
      .join(' ');

    return (
      <div className={wrapClasses}>
        {prefix !== undefined && <span className="ui-input-wrap__prefix">{prefix}</span>}
        <input
          ref={ref}
          className="ui-input-wrap__input"
          disabled={disabled}
          aria-invalid={invalid || undefined}
          {...rest}
        />
        {suffix !== undefined && <span className="ui-input-wrap__suffix">{suffix}</span>}
      </div>
    );
  }

  const classes = [
    'ui-input',
    size === 'sm' ? 'ui-input--sm' : '',
    invalid ? 'is-invalid' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <input
      ref={ref}
      className={classes}
      disabled={disabled}
      aria-invalid={invalid || undefined}
      {...rest}
    />
  );
});
