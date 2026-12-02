export interface MeterSegment {
  key: string;
  pct: number;
  color?: string;
  title?: string;
}

export interface MeterBarProps {
  segments: readonly MeterSegment[];
  hot?: string | null;
  onHot?: (key: string | null) => void;
  ariaLabel?: string;
  className?: string;
  segClassName?: string;
}

export function MeterBar({
  segments,
  hot = null,
  onHot,
  ariaLabel,
  className = 'cz-ctx__bar',
  segClassName = 'cz-ctx__seg',
}: MeterBarProps) {
  const hasHot = hot !== null && segments.some((s) => s.key === hot);
  return (
    <div className={`${className}${hasHot ? ' has-hot' : ''}`} role="img" aria-label={ariaLabel}>
      {segments.map((s) => (
        <span
          key={s.key}
          className={`${segClassName}${s.key === hot ? ' is-hot' : ''}`}
          style={{ width: `${s.pct}%`, ...(s.color ? { background: s.color } : {}) }}
          title={s.title}
          onMouseEnter={onHot ? () => onHot(s.key) : undefined}
          onMouseLeave={onHot ? () => onHot(null) : undefined}
        />
      ))}
    </div>
  );
}
