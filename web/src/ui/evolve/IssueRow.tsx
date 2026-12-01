// 问题行：折叠态一行（严重圆点、标题、类型、×N、时间、层级），展开显示证据 / 建议 / 操作。
import { useEffect, useId, useRef } from 'react';
import type { EvolveIssue, IssueLayer, IssueStatus } from '@cosyee/shared';
import { Icon } from '../icons/Icon';
import { canAnimate, reducedMotion } from '../motion/reduced';
import { Chevron, Reveal } from '../context/Fold';
import { formatAbsoluteTime, formatRelativeTime } from '../sidebar/formatTime';
import { fmtMs, KIND_LABEL, LAYER_LABEL, LAYER_ORDER } from './model';

/** 次数：变化时（首次挂载除外）轻轻跳一下 1 → 1.15 → 1 */
export function Count({ value, className }: { value: number; className?: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const prev = useRef(value);
  useEffect(() => {
    const el = ref.current;
    if (prev.current === value) return;
    prev.current = value;
    if (el && canAnimate(el) && !reducedMotion()) {
      el.animate([{ transform: 'scale(1)' }, { transform: 'scale(1.15)', offset: 0.4 }, { transform: 'scale(1)' }], {
        duration: 360,
        easing: 'cubic-bezier(.16, 1, .3, 1)',
      });
    }
  }, [value]);
  return <span ref={ref} className={className}>{value}</span>;
}

export interface IssueRowProps {
  issue: EvolveIssue;
  expanded: boolean;
  onToggle: () => void;
  /** 新出现的问题：淡入上移 */
  fresh?: boolean;
  /** 刚被忽略 / 解决：收起淡出（保留在列表里直到动画结束） */
  leaving?: boolean;
  busy?: boolean;
  onStatus: (status: IssueStatus) => void;
  onLayer: (layer: IssueLayer) => void;
  onJump: (sessionId: string) => void;
  onCopyTask: () => void;
}

export function IssueRow({ issue, expanded, onToggle, fresh, leaving, busy, onStatus, onLayer, onJump, onCopyTask }: IssueRowProps) {
  const bodyId = useId();
  const now = Date.now();
  const closed = issue.status === 'ignored' || issue.status === 'resolved';
  return (
    <div
      className={`cz-evolve-issue${expanded ? ' is-open' : ''}${fresh ? ' is-fresh' : ''}${leaving ? ' is-leaving' : ''}${issue.severe ? ' is-severe' : ''}`}
      {...(leaving ? { inert: '', 'aria-hidden': true } : {})}
    >
      <div className="cz-evolve-issue__in"><div className="cz-evolve-issue__card">
        <div className="cz-evolve-issue__line">
          <button
            type="button"
            className="cz-evolve-issue__head"
            onClick={onToggle}
            aria-expanded={expanded}
            aria-controls={expanded ? bodyId : undefined}
          >
            <Chevron open={expanded} size={13} />
            <span className={`cz-evolve-dot${issue.severe ? ' is-severe' : ''}`} title={issue.severe ? '严重问题' : '一般问题'} />
            <span className="cz-evolve-issue__main">
              <span className="cz-evolve-issue__title" title={issue.title}>{issue.title}</span>
              <span className="cz-evolve-issue__meta">
                <span className="cz-evolve-tag">{KIND_LABEL[issue.kind] ?? issue.kind}</span>
                <span className="cz-evolve-tag is-layer">{LAYER_LABEL[issue.layer] ?? issue.layer}</span>
                <span title={formatAbsoluteTime(issue.lastAt)}>{formatRelativeTime(issue.lastAt, now)}</span>
              </span>
            </span>
            <span className="cz-evolve-issue__count" title={`出现 ${issue.count} 次`}>
              ×<Count value={issue.count} />
            </span>
          </button>
          {issue.layer === 'code' && (
            <button type="button" className="cz-evolve-btn is-small" onClick={onCopyTask} title="复制一段任务描述，交给开发者或另开会话处理源码">
              <Icon name="copy" size={12} />
              复制为任务
            </button>
          )}
        </div>
        <Reveal open={expanded} id={bodyId}>
          <div className="cz-evolve-issue__body">
            {issue.suggestion && (
              <div className="cz-evolve-block">
                <div className="cz-evolve-block__k">建议</div>
                <div className="cz-evolve-block__v">{issue.suggestion}</div>
              </div>
            )}
            <div className="cz-evolve-block">
              <div className="cz-evolve-block__k">证据（最近 {issue.evidence.length} 条）</div>
              {issue.evidence.length === 0 && <div className="cz-evolve-block__v is-dim">没有记录到具体调用</div>}
              {issue.evidence.map((e, i) => (
                <div className="cz-evolve-ev" key={`${e.at}-${i}`}>
                  <div className="cz-evolve-ev__head">
                    <span title={formatAbsoluteTime(e.at)}>{formatAbsoluteTime(e.at)}</span>
                    {e.jobId && <span className="cz-evolve-ev__job" title="委派任务">{e.jobId}</span>}
                    <button type="button" className="cz-evolve-link" onClick={() => onJump(e.sessionId)} title={e.sessionId}>
                      <Icon name="open" size={12} />
                      跳转到会话
                    </button>
                  </div>
                  {e.note && <div className="cz-evolve-ev__note">{e.note}</div>}
                  {e.calls?.map((c, k) => (
                    <div className={`cz-evolve-call is-${c.status}`} key={k}>
                      <span className="cz-evolve-call__tool">{c.tool}</span>
                      <span className="cz-evolve-call__sum" title={c.summary}>{c.summary}</span>
                      <span className="cz-evolve-call__dur">{c.status === 'ok' ? fmtMs(c.durationMs) : `${statusText(c.status)} ${fmtMs(c.durationMs)}`.trim()}</span>
                    </div>
                  ))}
                </div>
              ))}
            </div>
            <div className="cz-evolve-actions">
              {closed ? (
                <button type="button" className="cz-evolve-btn" disabled={busy} onClick={() => onStatus('open')}>
                  <Icon name="undo" size={12} />
                  重新打开
                </button>
              ) : (
                <>
                  <button type="button" className="cz-evolve-btn" disabled={busy} onClick={() => onStatus('ignored')}>忽略</button>
                  <button type="button" className="cz-evolve-btn" disabled={busy} onClick={() => onStatus('resolved')}>
                    <Icon name="check" size={12} />
                    标为已解决
                  </button>
                </>
              )}
              <span className="cz-evolve-actions__sp" />
              <span className="cz-evolve-actions__k">改层级</span>
              <span className="cz-evolve-chips" role="group" aria-label="问题层级">
                {LAYER_ORDER.map((l) => (
                  <button
                    key={l}
                    type="button"
                    className={`cz-evolve-chip${issue.layer === l ? ' is-on' : ''}`}
                    aria-pressed={issue.layer === l}
                    disabled={busy || issue.layer === l}
                    onClick={() => onLayer(l)}
                  >
                    {LAYER_LABEL[l]}
                  </button>
                ))}
              </span>
            </div>
          </div>
        </Reveal>
      </div></div>
    </div>
  );
}

function statusText(s: string): string {
  switch (s) {
    case 'error': return '报错';
    case 'running': return '运行中';
    case 'cancelled': return '已取消';
    case 'backgrounded': return '转后台';
    default: return s;
  }
}
