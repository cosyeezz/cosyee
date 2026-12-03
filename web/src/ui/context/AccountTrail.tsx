// 会话详情里的「账号轨迹」：这个会话先后由哪些账号执行，每段用了多少 token、花了多少钱，
// 段与段之间标出切换方式（单次 / 固定、是否强制停止）。只有一段且没有切换记录时不显示。
import { memo } from 'react';
import { formatTokens } from './formatTokens';
import { formatUsd } from './cost';
import { Icon } from '../icons/Icon';
import './AccountTrail.css';

export interface AccountSegment {
  account: string;
  from: number;
  /** null = 仍在用 */
  to: number | null;
  tokens: number;
  cost: number;
  /** 这一段是切换过来的 */
  switch?: { mode: 'once' | 'pin'; forced: boolean };
}

export interface AccountTrailProps {
  segments: readonly AccountSegment[];
  /** 账号 id → 显示名 */
  labelOf: (id: string) => string;
  now?: number;
}

const pad = (n: number) => String(n).padStart(2, '0');

function clock(ts: number, now: number): string {
  const d = new Date(ts);
  const n = new Date(now);
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return d.toDateString() === n.toDateString() ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

export const AccountTrail = memo(function AccountTrail({ segments, labelOf, now = Date.now() }: AccountTrailProps) {
  if (segments.length === 0 || (segments.length === 1 && !segments[0]!.switch)) return null;
  const maxCost = Math.max(...segments.map((s) => s.cost), 0);
  return (
    <section className="cz-ctx__section cz-atrail" aria-label="账号轨迹">
      <div className="cz-ctx__sec-head">
        <h3 className="cz-ctx__sub">账号轨迹</h3>
      </div>
      <ol className="cz-atrail__list">
        {segments.map((s, i) => (
          <li key={`${s.account}:${s.from}`} className={`cz-atrail__seg${s.to === null ? ' is-current' : ''}`}>
            {s.switch && (
              <div className="cz-atrail__switch">
                <Icon name="swap-h" size={12} />
                <span>
                  {s.switch.forced ? '强制停止后' : '在安全点'}切换 · {s.switch.mode === 'pin' ? '固定' : '单次'}
                </span>
              </div>
            )}
            <div className="cz-atrail__row">
              <span className="cz-atrail__dot" aria-hidden="true" />
              <span className="cz-atrail__name" title={labelOf(s.account)}>{labelOf(s.account)}</span>
              <span className="cz-atrail__cost">{formatUsd(s.cost)}</span>
            </div>
            <div className="cz-atrail__meta">
              <span className="cz-atrail__time">
                {clock(s.from, now)} – {s.to === null ? '现在' : clock(s.to, now)}
              </span>
              <span className="cz-atrail__tok">{formatTokens(s.tokens)} tokens</span>
              <span className="cz-atrail__bar" aria-hidden="true">
                <i style={{ width: `${maxCost > 0 ? Math.max(2, (s.cost / maxCost) * 100) : 0}%` }} />
              </span>
            </div>
            {i < segments.length - 1 && <span className="cz-atrail__rail" aria-hidden="true" />}
          </li>
        ))}
      </ol>
    </section>
  );
});
