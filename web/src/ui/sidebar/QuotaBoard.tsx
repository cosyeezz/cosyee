// 账号弹层的只读额度看板：标题栏「额度 · N 分钟前更新 · 刷新」→ 按服务商分组（组标题右侧写口径「剩余」）→ 每个账号一块。
// 第一行：名字 + 套餐（没有不显示）……右端异常标签；下面每个窗口一条「5h ━━━ 4h56m 35%」（Claude / Codex 两条，Antigravity 只看 Gemini）——
// 侧栏弹层只有 ~300px 宽，名字独占第一行；读取中 / 失败 / 金额（DeepSeek）仍是「细条 + 右侧大号数字」。
// 悬停仍弹出账号详情卡。数据整理在 quotaBoardData.ts。
import { memo, type CSSProperties, type PointerEvent, type ReactNode } from 'react';
import { BrandIcon } from '../icons/BrandIcon';
import { Icon } from '../icons/Icon';
import { IconButton } from '../kit/IconButton';
import { StatusDot, type StatusDotTone } from '../kit/StatusDot';
const tones = { normal: 'ok', warning: 'warn', critical: 'danger' } as const;
import { formatAbsoluteTime, formatRelativeTime } from './formatTime';
import { ActiveMark, planChip } from './accountParts';
import type { BoardGroup, BoardLine, BoardRow } from './quotaBoardData';

type CardBind = (key: string) => Record<string, unknown>;

/** 悬停聚光：把指针位置写进 CSS 变量 */
const spot = (e: PointerEvent<HTMLElement>) => {
  const r = e.currentTarget.getBoundingClientRect();
  e.currentTarget.style.setProperty('--qb-x', `${e.clientX - r.left}px`);
  e.currentTarget.style.setProperty('--qb-y', `${e.clientY - r.top}px`);
};

function Bar({ row }: { row: BoardRow }) {
  if (row.money) return <span className="cz-qb-bar" data-tone={row.low ? 'danger' : 'ok'} data-money=""><span className="cz-qb-bar__fill" style={{ '--qb-w': '100%' } as CSSProperties} /></span>;
  if (row.left === null) return <span className={`cz-qb-bar${row.fail ? '' : ' is-loading'}`} data-testid={row.fail ? undefined : 'quota-skeleton'} />;
  return (
    <span className="cz-qb-bar" data-tone={tones[row.severity ?? 'normal']} role="progressbar" aria-label={`${row.name} 剩余`} aria-valuenow={row.left} aria-valuemin={0} aria-valuemax={100}>
      <span className="cz-qb-bar__fill" style={{ '--qb-w': `${row.left}%` } as CSSProperties} />
    </span>
  );
}

function Big({ row }: { row: BoardRow }) {
  if (row.money) return <div className="cz-qb-wallets">
    {row.money.map((amount, i) => <span key={i} className="cz-qb-pct is-money" data-tone={row.low ? 'danger' : 'ok'}>{amount}</span>)}
  </div>;
  if (row.fail) return <span className="cz-qb-pct is-fail" title={row.issue ?? '额度读取失败'}>—</span>;
  if (row.left === null) return <span className="cz-qb-pct is-loading"><span className="cz-qb-skel" /></span>;
  return (
    <span className="cz-qb-pct" data-tone={tones[row.severity ?? 'normal']} title={`剩余 ${row.left}%`}>
      {row.left}<small>%</small>
    </span>
  );
}

/** 一个窗口一条：短名 · 细条 · 倒计时 · 剩余百分比 */
function Line({ row, line }: { row: BoardRow; line: BoardLine }) {
  if (line.left === null) return <div className="cz-qb-line" data-win={line.label}>
    <span className="cz-qb-line__win">{line.label}</span><span />
    <span className="cz-qb-reset">{line.reset}</span><span className="cz-qb-pct is-line">未知</span>
  </div>;
  const tone = tones[line.severity];
  return (
    <div className="cz-qb-line" data-win={line.label}>
      <span className="cz-qb-line__win">{line.label}</span>
      <span className="cz-qb-bar" data-tone={tone} role="progressbar" aria-label={`${row.name} ${line.label}剩余`} aria-valuenow={line.left} aria-valuemin={0} aria-valuemax={100}>
        <span className="cz-qb-bar__fill" style={{ '--qb-w': `${line.left}%` } as CSSProperties} />
      </span>
      <span className="cz-qb-reset">{line.reset}</span>
      <span className="cz-qb-pct is-line" data-tone={tone} title={`${line.label} 剩余 ${line.left}%`}>
        {line.left}<small>%</small>
      </span>
    </div>
  );
}

const Row = memo(function Row({ row, binding }: { row: BoardRow; binding: ReturnType<CardBind> }) {
  const issue = row.issue ?? (row.fail && row.left === null ? '查询失败' : null);
  const lines = row.lines?.length ? row.lines : null;
  return (
    <div className={`cz-qb-row${row.active ? ' is-active' : ''}${lines ? ' has-lines' : ''}`} tabIndex={0} onPointerMove={spot} data-account={row.key} data-tone={row.severity && tones[row.severity]} title={row.fetchedAt != null ? `采样于 ${formatAbsoluteTime(row.fetchedAt)}` : undefined} {...binding}>
      <div className="cz-qb-row__main">
        <div className="cz-qb-row__top">
          <span className="cz-qb-name" title={row.name}>{row.name}</span>
          {row.plan && planChip(row.plan) && <span className="cz-qb-plan" title={row.plan}>{planChip(row.plan)}</span>}
          {row.active && <span className="cz-qb-active" title="新会话默认账号"><ActiveMark /></span>}
          {issue && <span className={`cz-qb-issue${row.issue ? '' : ' is-muted'}`}>{row.issue && <i />}{issue}</span>}
        </div>
        {lines ? (
          lines.map((l) => <Line key={l.key} row={row} line={l} />)
        ) : (
          <div className="cz-qb-row__meter">
            {row.noWindow ? <span className="cz-qb-issue is-muted">暂无额度信息</span> : <Bar row={row} />}
          </div>
        )}
      </div>
      {!lines && !row.noWindow && <Big row={row} />}
    </div>
  );
}, (prev, next) => !!prev.row.source && prev.row.source === next.row.source && prev.row.at === next.row.at
  && prev.row.issue === next.row.issue && prev.binding['aria-describedby'] === next.binding['aria-describedby']);

export function QuotaBoard({
  groups, loading, updatedAt, now, refreshing, onRefresh, card, empty, notice, footer,
}: {
  groups: BoardGroup[];
  /** 账号列表还没读回来 */
  loading: boolean;
  updatedAt: number | null;
  now: number;
  refreshing?: boolean;
  onRefresh: () => void;
  card: CardBind;
  /** 没有任何可显示账号时的内容（还没登录任何账号 / 没勾选） */
  empty: ReactNode;
  notice?: ReactNode;
  footer: ReactNode;
}) {
  const ago = updatedAt ? formatRelativeTime(updatedAt, now) : null;
  return (
    <div className="cz-qb">
      <header className="cz-qb-head">
        <span className="cz-qb-head__title">额度</span>
        <span className="cz-qb-head__time" title={updatedAt ? `更新于 ${formatAbsoluteTime(updatedAt)}` : undefined}>
          {ago ? (ago === '刚刚' ? '刚刚更新' : `${ago}更新`) : ''}
        </span>
        <IconButton size="sm" className={`cz-qb-refresh${refreshing ? ' is-spinning' : ''}`} aria-label="刷新额度" title="刷新面板中的账号" disabled={loading || refreshing} onClick={onRefresh}>
          <Icon name="refresh" size={14} />
        </IconButton>
      </header>
      {loading ? (
        <div className="cz-acct-pick-empty">正在读取…</div>
      ) : groups.length === 0 ? (
        empty
      ) : (
        <div className="cz-qb-list">
          {groups.map((g) => (
            <section key={g.kind} className="cz-qb-grp" role="group" aria-label={g.title}>
              <div className="cz-qb-grp__label">
                <BrandIcon kind={g.kind} size={13} />
                <span>{g.title}</span>
                <span className="cz-qb-grp__unit">{g.unit}</span>
              </div>
              {g.rows.map((r) => <Row key={r.key} row={r} binding={card(r.key)} />)}
            </section>
          ))}
        </div>
      )}
      {notice}
      {footer}
    </div>
  );
}

/** 底部「管理账号 ›」 */
export function QuotaBoardFoot({ onClick }: { onClick: () => void }) {
  return (
    <button type="button" aria-label="管理账号、代理节点和虚拟机" className="cz-qb-foot cz-acct-manage" onPointerMove={spot} onClick={onClick}>
      <Icon name="users" size={15} />
      <span>管理账号</span>
      <Icon name="chevron-right" size={14} />
    </button>
  );
}

/** 底部「保险箱」行：右侧一个状态点 + 短状态，点开保险箱对话框 */
export function VaultBoardFoot({ tone, state, onClick }: { tone: StatusDotTone; state: string; onClick: () => void }) {
  return (
    <button type="button" className="cz-qb-foot cz-qb-foot--vault" onPointerMove={spot} onClick={onClick}>
      <Icon name="lock" size={15} />
      <span>隐私</span>
      <em className="cz-qb-foot__state">
        <StatusDot tone={tone} />
        {state}
      </em>
      <Icon name="chevron-right" size={14} />
    </button>
  );
}
