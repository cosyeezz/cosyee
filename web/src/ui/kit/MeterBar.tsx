import { forwardRef, type CSSProperties, type HTMLAttributes } from 'react';

export interface MeterSegment {
  key: string;
  pct: number;
  color?: string;
  title?: string;
}

export interface MeterBarProps extends HTMLAttributes<HTMLDivElement> {
  segments: readonly MeterSegment[];
  hot?: string | null;
  onHot?: (key: string | null) => void;
  ariaLabel?: string;
  segClassName?: string;
}

export const MeterBar = forwardRef<HTMLDivElement, MeterBarProps>(function MeterBar(
  {
    segments,
    hot = null,
    onHot,
    ariaLabel,
    className,
    segClassName,
    role = 'img',
    ...rest
  },
  ref,
) {
  const hasHot = hot !== null && segments.some((s) => s.key === hot);
  const rootClasses = ['ui-meter', hasHot ? 'has-hot' : '', className ?? '']
    .filter(Boolean)
    .join(' ');

  return (
    <div
      ref={ref}
      className={rootClasses}
      role={role}
      aria-label={ariaLabel ?? rest['aria-label']}
      {...rest}
    >
      {segments.map((s) => {
        const segClasses = [
          'ui-meter__seg',
          s.key === hot ? 'is-hot' : '',
          segClassName ?? '',
        ]
          .filter(Boolean)
          .join(' ');
        const segStyle = {
          '--seg-w': `${s.pct}%`,
          ...(s.color ? { '--seg-bg': s.color } : {}),
        } as CSSProperties;
        return (
          <span
            key={s.key}
            className={segClasses}
            style={segStyle}
            title={s.title}
            onMouseEnter={onHot ? () => onHot(s.key) : undefined}
            onMouseLeave={onHot ? () => onHot(null) : undefined}
          />
        );
      })}
    </div>
  );
});
