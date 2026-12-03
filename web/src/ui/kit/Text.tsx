import { forwardRef, type HTMLAttributes } from 'react';

export type TextVariant = 'body' | 'title' | 'heading' | 'caption';
export type TextTone = 'default' | 'muted';

export interface TextProps extends HTMLAttributes<HTMLDivElement> {
  variant?: TextVariant;
  tone?: TextTone;
  truncate?: boolean;
}

export const Text = forwardRef<HTMLDivElement, TextProps>(function Text(
  { variant = 'body', tone = 'default', truncate = false, className, ...rest },
  ref,
) {
  const classes = [
    'ui-text',
    `ui-text--${variant}`,
    tone === 'muted' ? 'ui-text--muted' : '',
    truncate ? 'ui-text--truncate' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  return <div ref={ref} className={classes} {...rest} />;
});
