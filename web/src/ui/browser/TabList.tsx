// 全部页签列表（下拉）：本机窄栏和远程页签栏放不下时共用。按归属分组，同页签栏的分组规则。
import { Fragment, useState, type KeyboardEvent } from 'react';
import { Popover, PopoverContent, PopoverTrigger } from '../kit';
import { Icon } from '../icons/Icon';
import { TabIcon, tabLabel, useTabActions } from './BrowserTabs';
import { groupTabs } from './tabGroups';
import { TabMenu, type TabMenuState } from './TabMenu';
import type { StreamTab } from './useBrowserStream';

export const host = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
};

/** 页签列表：分组同页签栏，选中即切换（本机窄栏再调出那个窗口）；行右键或尾部「更多」打开页签菜单 */
export function TabList({ profile, tabs, sessionId, onError, onPicked, className = 'cz-br__btn cz-brs__more', align = 'start' }: {
  profile: string;
  tabs: StreamTab[];
  sessionId?: string | null;
  onError: (m: string) => void;
  /** 切换完成后（本机窄栏：调出该页签所在窗口） */
  onPicked?: (t: StreamTab) => void;
  /** 触发按钮的样式类 */
  className?: string;
  align?: 'start' | 'end';
}) {
  const [open, setOpen] = useState(false);
  const [menu, setMenu] = useState<TabMenuState | null>(null);
  const ops = useTabActions(profile, onError);
  const { groups } = groupTabs(tabs, [], sessionId);
  const pick = (t: StreamTab) => {
    setOpen(false);
    void ops.switchTo(t).then(() => onPicked?.(t));
  };
  const openMenu = (t: StreamTab, x: number, y: number) => {
    setOpen(false);
    setMenu({ x, y, tab: t, pin: null });
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const rows = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('.cz-brl__row')];
    const i = rows.indexOf(document.activeElement as HTMLButtonElement);
    rows[(i + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length]?.focus();
  };
  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button type="button" className={className} title="全部页签" aria-label="全部页签" aria-haspopup="listbox">
            <Icon name="chevron-down" size={14} />
          </button>
        </PopoverTrigger>
        <PopoverContent
          align={align}
          className="cz-brl"
          onKeyDown={onKeyDown}
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            (e.currentTarget as HTMLElement | null)?.querySelector<HTMLButtonElement>('.cz-brl__row.is-active, .cz-brl__row')?.focus();
          }}
        >
          <div className="cz-brl__scroll" role="listbox" aria-label="全部页签">
            {groups.map((g, gi) => (
              <Fragment key={g.key}>
                {(g.label || gi > 0) && (
                  <div className="cz-brl__group" title={g.full}>
                    {g.ai && <span className="cz-brt__dot" role="img" aria-label="AI 正在操作" />}
                    {g.label || '你'}
                  </div>
                )}
                {g.tabs.map((t) => {
                  const h = host(t.url);
                  return (
                    <div key={t.targetId} className="cz-brl__item">
                      <button
                        type="button"
                        role="option"
                        aria-selected={t.active}
                        className={`cz-brl__row${t.active ? ' is-active' : ''}`}
                        title={tabLabel(t)}
                        onClick={() => pick(t)}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          openMenu(t, e.clientX, e.clientY);
                        }}
                      >
                        <TabIcon url={t.url} title={t.title} favicon={t.favicon} loading={t.loading} size={16} />
                        <span className="cz-brl__title">{tabLabel(t)}</span>
                        {h && <span className="cz-brl__host">{h}</span>}
                        <span className="cz-brl__state">
                          {t.paused ? (
                            <Icon name="hand" size={12} className="cz-brt__hand" title="你已暂停这个页签" />
                          ) : t.ai ? (
                            <span className="cz-brt__dot" role="img" aria-label="AI 正在操作" />
                          ) : t.active ? (
                            <Icon name="check" size={13} title="当前页签" />
                          ) : null}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="cz-brl__more"
                        aria-label={`更多：${tabLabel(t)}`}
                        title="更多"
                        onClick={(e) => {
                          const r = e.currentTarget.getBoundingClientRect();
                          openMenu(t, r.left, r.bottom);
                        }}
                      >
                        <Icon name="more" size={14} />
                      </button>
                    </div>
                  );
                })}
              </Fragment>
            ))}
          </div>
        </PopoverContent>
      </Popover>
      {menu && <TabMenu menu={menu} canPin={false} sessionId={sessionId} onClose={() => setMenu(null)} onPin={() => {}} onUnpin={() => {}} onGive={ops.give} onCloseTab={ops.close} />}
    </>
  );
}
