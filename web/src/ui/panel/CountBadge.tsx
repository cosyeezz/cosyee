import type { ReactNode } from 'react';

export interface CountBadgeProps {
  children: ReactNode;
  className?: string;
  title?: string;
}

export function CountBadge({ children, className = 'cz-ctx__fold-count', title }: CountBadgeProps) {
  return (
    <span className={className} title={title}>
      {children}
    </span>
  );
}
