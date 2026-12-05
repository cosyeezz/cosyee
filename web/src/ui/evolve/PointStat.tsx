// Skill 页与自成长页共用的小件：KPI 卡、比例细条、上报点统计行。
import type { ReactNode } from 'react';
import type { EvolvePointStat } from '@cosyee/shared';
import { MeterBar, Surface, Text } from '../kit';

export const pctText = (rate: number | null): string => (rate === null || !Number.isFinite(rate) ? '—' : `${Math.round(rate * 100)}%`);

/** 细条：pct 为 0~1；tone 决定颜色 */
export function Meter({ ratio, tone = 'accent', label }: { ratio: number; tone?: 'accent' | 'ok' | 'danger'; label: string }) {
  const v = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0));
  return (
    <MeterBar
      className="cz-evolve-meter"
      ariaLabel={label}
      segments={[{ key: 'v', pct: v * 100, color: tone === 'danger' ? 'var(--danger)' : tone === 'ok' ? 'var(--ok)' : 'var(--accent)' }]}
    />
  );
}

export function Kpi({ label, value, sub, danger }: { label: string; value: ReactNode; sub?: ReactNode; danger?: boolean }) {
  return (
    <Surface variant="glass" pad="3" className={`cz-evolve-kpi${danger ? ' is-danger' : ''}`}>
      <Text variant="caption" tone="muted">{label}</Text>
      <div className="cz-evolve-kpi__v">
        <span className="cz-evolve-kpi__n">{value}</span>
        {sub !== undefined && <span className="cz-evolve-kpi__sub">{sub}</span>}
      </div>
    </Surface>
  );
}

/** 一个上报点：点 id、trigger（单行截断）、30 天命中 / 使用、命中率 */
export function PointStatRow({ stat, week }: { stat: EvolvePointStat; week?: boolean }) {
  return (
    <div className="cz-evolve-point">
      <code className="cz-evolve-point__id" title={stat.point}>{stat.point}</code>
      <span className="cz-evolve-point__trigger" title={stat.trigger}>{stat.trigger}</span>
      <span className="cz-evolve-point__num">
        30 天 命中 {stat.hits30} / 使用 {stat.uses30}
        {week && <em>7 天 {stat.hits7} / {stat.uses7}</em>}
      </span>
      <span className="cz-evolve-point__rate">
        {stat.usesFrom === 'none' ? (
          <span className="cz-evolve-dim">无使用记录来源</span>
        ) : (
          <>
            <Meter ratio={stat.rate30 ?? 0} tone="ok" label={`30 天命中率 ${pctText(stat.rate30)}`} />
            <span className="cz-evolve-point__pct">{pctText(stat.rate30)}</span>
          </>
        )}
      </span>
    </div>
  );
}
