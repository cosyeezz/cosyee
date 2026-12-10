// 五阶段条（B 质感）：玻璃分段 + WAAPI 液态滑动胶囊 + 底部进度细线 + 状态点 + 依赖锁。
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { SkillStageKey, SkillStageView } from '@cosyee/shared';
import { Icon } from '../../icons/Icon';
import { fmtStageTime, isReducedMotion, RECHECK_TEXT, spot, ST_TEXT, STAGE_LIST, vars } from './types';

export interface StageRailProps {
  skillKey: string;
  views: Record<SkillStageKey, SkillStageView>;
  stageAt: Record<SkillStageKey, number | null>;
  staleBy?: Partial<Record<SkillStageKey, SkillStageKey>>;
  locks: Partial<Record<SkillStageKey, string>>;
  stage: number;
  onSelect: (index: number) => void;
}

export function StageRail({ skillKey, views, stageAt, staleBy, locks, stage, onSelect }: StageRailProps) {
  const ref = useRef<HTMLDivElement>(null);
  const pillRef = useRef<HTMLSpanElement>(null);
  const prevX = useRef<number | null>(null);
  const [, bump] = useState(0);

  // 液态胶囊：只动 transform；切换时沿移动方向拉长到 ≤1.4× 再回弹落位；容器尺寸变化直接对齐不播动画
  useLayoutEffect(() => {
    const box = ref.current;
    const pill = pillRef.current;
    const el = box?.querySelectorAll<HTMLElement>('.so-step')[stage];
    if (!box || !el || !pill) return;
    const x = el.offsetLeft;
    pill.style.width = `${el.offsetWidth}px`;
    pill.style.transform = `translateX(${x}px)`;
    const from = prevX.current;
    prevX.current = x;
    if (from === null || from === x || isReducedMotion() || typeof pill.animate !== 'function') return;
    const d = Math.abs(x - from);
    const s = Math.min(1.4, 1 + d / Math.max(1, el.offsetWidth) / 4);
    if (typeof pill.getAnimations === 'function') pill.getAnimations().forEach((a) => a.cancel());
    pill.animate(
      [
        { transform: `translateX(${from}px) scaleX(1)` },
        { transform: `translateX(${(from + x) / 2}px) scaleX(${s})`, offset: 0.42 },
        { transform: `translateX(${x + (x > from ? 3 : -3)}px) scaleX(.97)`, offset: 0.78 },
        { transform: `translateX(${x}px) scaleX(1)` },
      ],
      { duration: 440, easing: 'cubic-bezier(.3,.7,.2,1)' },
    );
  }, [stage, skillKey]);

  useEffect(() => {
    const f = () => {
      prevX.current = null;
      bump((n) => n + 1);
    };
    window.addEventListener('resize', f);
    return () => window.removeEventListener('resize', f);
  }, []);

  const recheck = STAGE_LIST.filter((s) => views[s.key] === 'stale' && !!staleBy?.[s.key]).length;
  const done = STAGE_LIST.filter(
    (s) => views[s.key] === 'pass' || views[s.key] === 'skip' || (views[s.key] === 'stale' && !!staleBy?.[s.key]),
  ).length;
  const progressText = recheck > 0 ? `已完成 ${done}/5，${recheck} 个待复评` : `已完成 ${done}/5`;

  return (
    <div className="so-rail-wrap">
      <div className="so-rail__progress">
        <span>{progressText}</span>
      </div>
      <div ref={ref} className="so-rail" role="tablist" aria-label={`优化阶段，${progressText}`}>
        <span ref={pillRef} className="so-rail__pill" aria-hidden="true" />
        {STAGE_LIST.map((s, i) => {
          const st = views[s.key];
          const isRecheck = st === 'stale' && !!staleBy?.[s.key];
          const cls = isRecheck ? 'recheck' : st;
          const at = fmtStageTime(stageAt[s.key]);
          const lock = st === 'todo' ? locks[s.key] ?? null : null;
          const stLabel = isRecheck ? RECHECK_TEXT : st === 'todo' ? '未做' : st === 'run' ? '进行中…' : ST_TEXT[st];
          return (
            <button
              key={s.key}
              type="button"
              role="tab"
              aria-selected={i === stage}
              style={vars({ '--i': i })}
              className={`so-step cz-spot is-${cls}${i === stage ? ' is-cur' : ''}${lock ? ' is-locked' : ''}`}
              onClick={() => onSelect(i)}
              onPointerMove={spot}
            >
              {st === 'run' && <span className="cz-beam is-on so-step__beam" aria-hidden="true" />}
              <span className="so-step__top">
                <i className={`so-step__dot is-${cls}`} aria-hidden="true">
                  {st === 'pass' && <Icon name="check" size={9} />}
                  {st === 'issue' && '!'}
                  {lock && <Icon name="lock" size={8} />}
                </i>
                <span className="so-step__label">{s.label}</span>
              </span>
              <span className="so-step__meta" title={lock ?? (st === 'todo' ? '未做' : st === 'run' ? '进行中…' : `${stLabel}${at && st !== 'skip' ? ` · ${at}` : ''}`)}>
                <span className="so-step__st">
                  {lock ?? stLabel}
                </span>
                {!lock && at && st !== 'todo' && st !== 'run' && st !== 'skip' && (
                  <span className="so-step__at"> · {at}</span>
                )}
              </span>
              <span className={`so-step__bar is-${cls}`} aria-hidden="true"><i /></span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
