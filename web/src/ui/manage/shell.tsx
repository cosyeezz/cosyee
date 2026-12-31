// 管理中心公共骨架：左侧一级页签、统一页头、列表加详情两栏。外框尺寸固定，滚动只发生在栏内。
import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { Icon, type IconName } from '../icons/Icon';
import { nextChoiceIndex } from './logic';
import type { ManageTab } from './types';

export const MANAGE_TABS: readonly { value: ManageTab; label: string; icon: IconName }[] = [
  { value: 'user', label: '用户', icon: 'person' },
  { value: 'nodes', label: '代理节点', icon: 'globe' },
  { value: 'vm', label: '虚拟机', icon: 'vm' },
  { value: 'models', label: '模型配置', icon: 'puzzle' },
  { value: 'accounts', label: '账号', icon: 'users' },
  { value: 'usage', label: '用量', icon: 'chart' },
];

export function ManageNav({ value, onChange, footer }: { value: ManageTab; onChange: (tab: ManageTab) => void; footer?: ReactNode }) {
  const list = useRef<HTMLDivElement>(null);
  return (
    <aside className="cz-mc-nav">
      <h2 className="cz-mc-nav__title">管理</h2>
      <div ref={list} className="cz-mc-nav__list" role="tablist" aria-label="配置分类" aria-orientation="vertical">
        {MANAGE_TABS.map((tab, index) => (
          <button
            key={tab.value}
            id={`cz-mc-tab-${tab.value}`}
            type="button"
            role="tab"
            className="cz-mc-item"
            aria-label={tab.label}
            title={tab.label}
            aria-selected={tab.value === value}
            aria-controls="cz-mc-panel"
            tabIndex={tab.value === value ? 0 : -1}
            onClick={() => onChange(tab.value)}
            onKeyDown={(e) => {
              const next = nextChoiceIndex(e.key, index, MANAGE_TABS.length);
              if (next === undefined) return;
              e.preventDefault();
              onChange(MANAGE_TABS[next]!.value);
              list.current?.querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus();
            }}
          >
            <Icon name={tab.icon} size={16} />
            <span>{tab.label}</span>
          </button>
        ))}
      </div>
      {footer && <div className="cz-mc-nav__foot">{footer}</div>}
    </aside>
  );
}

/** 页头高度固定。二级内容传 onBack，左侧出现返回。操作按钮放 children，统一用 size="sm" 的 Button 或 IconButton。 */
export function PageHead({ title, meta, onBack, children }: { title: ReactNode; meta?: ReactNode; onBack?: () => void; children?: ReactNode }) {
  return (
    <header className="cz-mc-head">
      {onBack && (
        <button type="button" data-manage-back className="cz-mc-head__back" aria-label="返回" title="返回" onClick={onBack}>
          <Icon name="chevron-left" size={16} />
        </button>
      )}
      <h3 className="cz-mc-head__title">{title}</h3>
      {meta && <span className="cz-mc-head__meta">{meta}</span>}
      <div className="cz-mc-head__acts">{children}</div>
    </header>
  );
}

/** 二级列表加详情。窄屏只显示其中一栏，由 showDetail 决定。 */
export function ListDetail({ label, list, detail, showDetail = false }: { label: string; list: ReactNode; detail: ReactNode; showDetail?: boolean }) {
  const root = useRef<HTMLDivElement>(null);
  // 窄屏进入详情后列表隐藏，焦点跟到返回键；宽屏两栏都在，焦点不动。
  useLayoutEffect(() => {
    const list = root.current?.querySelector<HTMLElement>('.cz-mc-split__list');
    if (showDetail && list?.contains(document.activeElement) && !list.getClientRects().length)
      root.current?.querySelector<HTMLElement>('[data-manage-back]')?.focus();
  }, [showDetail]);
  return (
    <div ref={root} className="cz-mc-split" data-detail={showDetail || undefined} onClickCapture={event => {
      if (!(event.target instanceof Element) || !event.target.closest('[data-manage-back]')) return;
      const split = event.currentTarget;
      requestAnimationFrame(() => split.querySelector<HTMLElement>('.cz-mc-split__list [aria-current]')?.focus());
    }}>
      <nav className="cz-mc-split__list" aria-label={label}>{list}</nav>
      <div className="cz-mc-split__detail">{detail}</div>
    </div>
  );
}

export function ListItem({ icon, label, meta, selected, onClick, disabled }: {
  icon?: ReactNode; label: ReactNode; meta?: ReactNode; selected: boolean; onClick: () => void; disabled?: boolean;
}) {
  return (
    <button type="button" className="cz-mc-item" aria-current={selected || undefined} disabled={disabled} onClick={onClick}>
      {icon}
      <span>{label}</span>
      {meta != null && <small>{meta}</small>}
    </button>
  );
}
