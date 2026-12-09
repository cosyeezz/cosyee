// 细进度条（阈值进度 / 字数预算），mark 是出厂字数的刻度线
import type { CSSProperties } from 'react';
import type { EvolveTargetSummary } from '@cosyee/shared';

export function Bar({ p, tone, mark, title }: { p: number; tone?: 'accent' | 'warn' | 'danger' | 'dim'; mark?: number; title?: string }) {
  const v = Math.max(0, Math.min(1, Number.isFinite(p) ? p : 0));
  return (
    <span className={`cz-evolve-bar${tone ? ` is-${tone}` : ''}`} title={title}>
      <span className="cz-evolve-bar__fill" style={{ '--p': v } as CSSProperties} />
      {mark !== undefined && mark > 0 && mark < 1 && <span className="cz-evolve-bar__mark" style={{ left: `${mark * 100}%` }} />}
    </span>
  );
}

export function charsTone(c: NonNullable<EvolveTargetSummary['chars']>) {
  return c.current > c.limit ? 'danger' : c.current > c.factory ? 'accent' : 'dim';
}
