// 账号行内容：名字 +「当前」「推荐」标记 + 右侧可用性结论，下面一行是各额度窗口的剩余（统一显示剩余 %）。
// 切换框的单选行和交接框的账号下拉共用；compact 时只有一行（下拉按钮里用）。

import { worstQuotaSeverity } from '@cosyee/shared';
import { resetShort } from '../usage/format';
import { Badge } from '../kit';
import { availText, type AccountAvail } from './accountAvail';
import './AccountAvailRow.css';

export interface AccountAvailRowProps {
  label: string;
  avail: AccountAvail;
  /** 不可选的原因（未登录等） */
  note?: string;
  current?: boolean;
  recommended?: boolean;
  compact?: boolean;
  now?: number;
}

const toneClass = { critical: 'out', warning: 'low', normal: 'ok' };

export function AccountAvailRow({ label, avail, note, current, recommended, compact, now = Date.now() }: AccountAvailRowProps) {
  const text = availText(avail, note, now);
  const severity = avail.state === 'out' ? 'critical' : avail.windows.length ? worstQuotaSeverity(avail.windows) : null;
  return (
    <span className={`cz-avail is-${severity ? toneClass[severity] : avail.state}${compact ? ' cz-avail--compact' : ''}`}>
      <span className="cz-avail__top">
        <span className="cz-avail__name">{label}</span>
        {current && <Badge className="cz-avail__tag">当前</Badge>}
        {recommended && <Badge variant="ok" className="cz-avail__tag">推荐</Badge>}
        {avail.state === 'loading' ? (
          <span className="cz-avail__skel" role="img" aria-label="正在读取额度" />
        ) : (
          <span className="cz-avail__status">{text}</span>
        )}
      </span>
      {!compact && avail.windows.length > 0 && (
        <span className="cz-avail__wins">
          {avail.windows.map((w) => {
            const r = resetShort(w.resetsAt, now);
            return (
              <span key={w.key} className={`cz-avail__win is-${toneClass[w.severity ?? 'normal']}`} title={`${w.label}剩余 ${w.remain}%${r ? ` · ${r}` : ''}`}>
                <span className="cz-avail__wl">{w.label}</span>
                <span className="cz-avail__bar" aria-hidden="true"><i style={{ width: `${w.remain}%` }} /></span>
                <span className="cz-avail__wp">{w.remain}%</span>
              </span>
            );
          })}
        </span>
      )}
    </span>
  );
}
