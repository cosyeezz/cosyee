// 会话行的操作菜单：行尾一个「⋯」按钮（悬停 / 聚焦时出现），右键整行也能打开。
// 菜单项：置顶 / 取消置顶、切换账号（打开切换框）、交给新会话（打开交接框）、定位执行会话 / 定位计划来源（有计划互链时）、复制标题（有标题时）、复制会话 ID、删除会话（二次确认）。
import type { SessionSummary } from '@cosyee/shared';
import { copyText } from '../../core/browser';
import type { MenuEntry } from '../menus/Menu';
import { relatedDeleteText } from './sidebarUtil';

/** 会话行账号相关的数据与回调（MainApp 提供，所有行共用一份） */
export interface RowAccountMenu {
  /** 全局默认账号 id（会话没带 account 时当作它） */
  active: string | null;
  /** 账号 id → 显示名（找不到时返回 id 本身之外的兜底名） */
  labelOf: (id: string) => string;
  /** 打开该会话的切换账号框；没有可切换的账号时不传（行里也不显示账号名） */
  onSwitch?: (s: SessionSummary) => void;
  /** 打开该会话的「交给新会话」框 */
  onHandoff?: (s: SessionSummary) => void;
}

/** 行标题下小字里的账号部分：有换号入口时显示所用账号；切换中显示目标 */
export function rowAccountText(s: SessionSummary, acct: RowAccountMenu | undefined): string | null {
  if (!acct?.onSwitch) return null;
  if (s.accountSwitching) return `切换中 → ${acct.labelOf(s.accountSwitching.to)}`;
  const id = s.account ?? acct.active;
  return id ? acct.labelOf(id) : null;
}

export function sessionRowMenu({
  s,
  running,
  account,
  armDelete,
  relatedDeleteCount = 0,
  deleteNotice,
  onArmDelete,
  onTogglePin,
  onDelete,
  onLocate,
}: {
  s: SessionSummary;
  running: boolean;
  account?: RowAccountMenu;
  armDelete: boolean;
  relatedDeleteCount?: number;
  deleteNotice?: string;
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
  if (account?.onSwitch) {
    const onSwitch = account.onSwitch;
    items.push({ key: 'account', icon: 'users', label: '切换账号', badge: s.accountSwitching ? '切换中' : undefined, onSelect: () => onSwitch(s) });
  }
  if (account?.onHandoff) {
    const onHandoff = account.onHandoff;
    items.push({ key: 'handoff', icon: 'arrow-right', label: '交给新会话…', onSelect: () => onHandoff(s) });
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
  } else if (armDelete && deleteNotice) {
    items.push({ key: 'delete', icon: 'trash', label: '确认删除', note: deleteNotice, disabled: true });
  } else if (armDelete) {
    items.push({ key: 'delete', icon: 'trash', label: '确认删除', note: relatedDeleteCount ? relatedDeleteText(relatedDeleteCount) + '，可以在「已删除」里恢复' : '可以在「已删除」里恢复', danger: true, onSelect: onDelete });
  } else {
    items.push({ key: 'delete', icon: 'trash', label: '删除会话', danger: true, keepOpen: true, onSelect: onArmDelete });
  }
  return items;
}
