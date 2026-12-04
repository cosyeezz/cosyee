// 会话行的操作菜单：行尾一个「⋯」按钮（悬停 / 聚焦时出现），右键整行也能打开。
// 菜单项：置顶 / 取消置顶、切换账号 ›（各账号剩余额度）、定位执行会话 / 定位计划来源（有计划互链时）、复制标题（有标题时）、复制会话 ID、删除会话（二次确认）。
import type { SessionSummary } from '@cosyee/shared';
import { copyText } from '../../core/browser';
import type { MenuEntry } from '../menus/Menu';
import './SessionRowMenu.css';

/** 会话行「切换账号」子菜单所需的数据与回调（MainApp 提供，所有行共用一份） */
export interface RowAccountMenu {
  /** 并行模式：每个会话各自绑定账号，行上常显账号名 */
  parallel: boolean;
  /** 全局当前账号 id（会话没带 account 时当作它） */
  active: string | null;
  options: RowAccountOption[];
  /** 账号 id → 显示名（找不到时返回 id 本身之外的兜底名） */
  labelOf: (id: string) => string;
  /** 菜单打开时调用（刷新各账号额度） */
  onOpen?: () => void;
  onPick: (s: SessionSummary, account: string) => void;
  onUnpin: (s: SessionSummary) => void;
}
export interface RowAccountOption {
  id: string;
  label: string;
  /** 剩余额度百分比（取最紧的窗口）；未知为 null */
  remainPct?: number | null;
  disabled?: boolean;
  note?: string;
}

/** 剩余额度：名字 · 细条 · 百分比（越少越红） */
export function QuotaLabel({ label, pct }: { label: string; pct: number | null | undefined }) {
  const known = typeof pct === 'number' && Number.isFinite(pct);
  const v = known ? Math.max(0, Math.min(100, Math.round(pct))) : 0;
  const tone = !known ? '' : v < 5 ? ' is-danger' : v < 20 ? ' is-warn' : '';
  return (
    <span className={`cz-acctopt${tone}`}>
      <span className="cz-acctopt__name">{label}</span>
      <span className="cz-acctopt__bar" aria-hidden="true">
        {known && <i style={{ width: `${v}%` }} />}
      </span>
      <span className="cz-acctopt__pct">{known ? `余 ${v}%` : '—'}</span>
    </span>
  );
}

/** 行标题下小字里的账号部分：并行模式或单独指定了账号才显示；切换中显示目标 */
export function rowAccountText(s: SessionSummary, acct: RowAccountMenu | undefined): string | null {
  if (!acct) return null;
  if (s.accountSwitching) return `切换中 → ${acct.labelOf(s.accountSwitching.to)}`;
  if (!s.account || !(acct.parallel || s.accountPin)) return null;
  const kind = !acct.parallel && s.accountPin ? (s.accountPin === 'pin' ? ' · 固定' : ' · 单次') : '';
  return `${acct.labelOf(s.account)}${kind}`;
}

export function sessionRowMenu({
  s,
  running,
  account,
  armDelete,
  onArmDelete,
  onTogglePin,
  onDelete,
  onLocate,
}: {
  s: SessionSummary;
  running: boolean;
  account?: RowAccountMenu;
  armDelete: boolean;
  onArmDelete: () => void;
  onTogglePin: () => void;
  onDelete: () => void;
  /** 跳到某个会话（可带要高亮的工具行 id）；不传则不出现计划互链菜单项 */
  onLocate?: (sessionId: string, toolUseId?: string) => void;
}): MenuEntry[] {
  const pinned = s.pinned !== null;
  const items: MenuEntry[] = [
    { key: 'pin', icon: pinned ? 'bookmark-on' : 'bookmark', label: pinned ? '取消置顶' : '置顶', onSelect: onTogglePin },
  ];
  if (account) {
    const current = s.account ?? account.active;
    const sub: MenuEntry[] = account.options.map((o) => ({
      key: `acct:${o.id}`,
      label: <QuotaLabel label={o.label} pct={o.remainPct} />,
      note: o.note,
      checked: o.id === current,
      disabled: o.disabled,
      onSelect: () => { if (o.id !== current) account.onPick(s, o.id); },
    }));
    if (!sub.length) sub.push({ kind: 'text', key: 'acct:none', text: '没有可用的账号' });
    if (!account.parallel && s.accountPin) {
      sub.push({ kind: 'sep', key: 'acct:sep' }, { key: 'acct:unpin', icon: 'undo', label: '改回跟随全局', onSelect: () => account.onUnpin(s) });
    }
    items.push({ key: 'account', icon: 'users', label: '切换账号', submenu: sub, badge: s.accountSwitching ? '切换中' : undefined });
  }
  if (onLocate) {
    const to = s.plan?.status === 'handoff' ? s.plan.handoffTo : undefined;
    if (to) items.push({ key: 'plan:to', icon: 'plan', label: '定位执行会话', onSelect: () => onLocate(to) });
    if (s.planFrom) {
      const from = s.planFrom;
      items.push({ key: 'plan:from', icon: 'plan', label: '定位计划来源', onSelect: () => onLocate(from.sessionId, from.toolUseId) });
    }
  }
  // 复制标题（新会话还没有标题时不出现）
  const title = s.title.trim();
  if (title) items.push({ key: 'copy-title', icon: 'copy', label: '复制标题', onSelect: () => { void copyText(title); } });
  // 复制会话 ID（给 session_send 等需要 sessionId 的场合）
  items.push({ key: 'copy-id', icon: 'copy', label: '复制会话 ID', onSelect: () => { void copyText(s.id); } });
  items.push({ kind: 'sep', key: 'sep:del' });
  if (running) {
    items.push({ key: 'delete', icon: 'trash', label: '删除会话', note: '正在执行，不能删除', disabled: true });
  } else if (armDelete) {
    items.push({ key: 'delete', icon: 'trash', label: '确认删除', note: '可以在「已删除」里恢复', danger: true, onSelect: onDelete });
  } else {
    items.push({ key: 'delete', icon: 'trash', label: '删除会话', danger: true, keepOpen: true, onSelect: onArmDelete });
  }
  return items;
}
