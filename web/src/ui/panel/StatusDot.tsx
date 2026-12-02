import type { CSSProperties } from 'react';

export interface StatusDotProps {
  className?: string;
  color?: string;
  title?: string;
  style?: CSSProperties;
}

export function StatusDot({ className = 'cz-ctx__fold-dot', color, title, style }: StatusDotProps) {
  const merged = color ? { ...style, background: color } : style;
  return <span className={className} style={merged} title={title} aria-hidden="true" />;
}
