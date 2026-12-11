// 本机窄栏：服务端就在这台电脑上时，内置浏览器是一个真实的 Chrome 窗口（平时藏在后台），
// 面板只剩标题栏下面的一条窄栏：当前网页（点一下把 Chrome 调到前台）、页签列表（按归属分组，选中即切过去并调出那个窗口）、
// AI 状态、抓取元素、身份、我来操作、显示 / 收起、关闭。
// 主界面通过 html.cz-browser-strip 让出这一行的高度（见 BrowserPanel.css），不改 AppShell。
// 状态（前后台、谁在操作、AI 是否在动、抓取中）来自推流 view=state 的 cosyee_state，不传画面。
import { useEffect, type ReactNode } from 'react';
import type { BrowserDisplay, BrowserStateMsg } from '@cosyee/shared';
import { Icon } from '../icons/Icon';
import { TabIcon } from './BrowserTabs';
import { statusText } from './tabGroups';
import { host, TabList } from './TabList';
import type { StreamTab } from './useBrowserStream';

export interface BrowserStripProps {
  profile: string;
  /** 活动标签页；还没有时为 null */
  tab: StreamTab | null;
  /** 全部页签（多于一个时显示页签列表按钮） */
  tabs: StreamTab[];
  /** 面板所在会话 */
  sessionId?: string | null;
  onError: (message: string) => void;
  /** cosyee_state；推流还没连上时为 null */
  state: Omit<BrowserStateMsg, 'type'> | null;
  /** 推流没连上时从状态接口读到的显示状态 */
  display: BrowserDisplay | null;
  /** 正在切换前后台 / 操作权（按钮置灰防连点） */
  busy: boolean;
  /** 身份切换下拉（BrowserPanel 里建好传进来） */
  profileMenu: ReactNode;
  /** 没装 / 读状态失败 / 加载中：整条栏换成这段说明和按钮 */
  notice?: ReactNode;
  /** 调出 Chrome；带 targetId 时调出那个页签所在的窗口 */
  onFront: (targetId?: string) => void;
  onHide: () => void;
  onToggleOwner: () => void;
  onTogglePick: () => void;
  onClose: () => void;
}


export function BrowserStrip({ profile, tab, tabs, sessionId, onError, state, display, busy, profileMenu, notice, onFront, onHide, onToggleOwner, onTogglePick, onClose }: BrowserStripProps) {
  // 窄栏占一行：主界面整体下移
  useEffect(() => {
    const root = document.documentElement;
    root.classList.add('cz-browser-strip');
    return () => root.classList.remove('cz-browser-strip');
  }, []);
  const shown = (state?.display ?? display) === 'front';
  const mine = Boolean(state?.paused);
  const picking = !!state?.picking;
  const st = statusText(state);
  const ai = st && { tone: st.tone === 'paused' ? 'is-paused' : 'is-busy', text: st.text };
  const url = tab?.url ?? '';
  const blank = !url || url === 'about:blank';
  const title = blank ? '新标签页' : tab?.title || host(url) || url;

  return (
    <div className="cz-brs" role="toolbar" aria-label="内置浏览器">
      <div className="cz-brs__in">
        {notice ?? (
          <>
            <button type="button" className="cz-brs__page" title={shown ? `${title}（Chrome 已在前台）` : `${title} · 点击显示 Chrome`} onClick={() => onFront()}>
              <TabIcon url={url} title={tab?.title ?? ''} favicon={tab?.favicon} loading={tab?.loading} size={16} />
              <span className="cz-brs__title">{title}</span>
              {!blank && <span className="cz-brs__host">{host(url)}</span>}
            </button>
            {tabs.length > 1 && <TabList profile={profile} tabs={tabs} sessionId={sessionId} onError={onError} onPicked={(t) => onFront(t.targetId)} />}
            {ai && (
              <span className={`cz-brs__ai ${ai.tone}`} role="status" title={ai.text}>
                <span className="cz-brs__dot" aria-hidden="true" />
                <span className="cz-brs__label">{ai.text}</span>
              </span>
            )}
            <span className="cz-brs__gap" />
            <button
              type="button"
              className={`cz-br__btn cz-brs__btn${picking ? ' is-on' : ''}`}
              title={picking ? '退出抓取（在 Chrome 里按 Esc 也可以）' : '抓取元素：在 Chrome 里点一个元素，加入输入框'}
              aria-pressed={picking}
              onClick={onTogglePick}
            >
              <Icon name="pick" size={15} />
              <span className="cz-brs__label">抓取元素</span>
            </button>
            {profileMenu}
            <button
              type="button"
              className={`cz-br__btn cz-brs__btn${mine ? ' is-on' : ''}`}
              title={mine ? '把这个页签交还给 AI' : '我来操作：这个页签上 AI 的点击和按键先暂停，用完点「交还」'}
              aria-pressed={mine}
              disabled={busy}
              onClick={onToggleOwner}
            >
              <Icon name="hand" size={15} />
              <span className="cz-brs__label">{mine ? '交还' : '我来操作'}</span>
            </button>
            <button type="button" className="cz-br__btn cz-brs__btn" title={shown ? '收起 Chrome（窄栏保留）' : '显示 Chrome'} disabled={busy} onClick={shown ? onHide : () => onFront()}>
              <Icon name={shown ? 'window-restore' : 'maximize'} size={15} />
              <span className="cz-brs__label">{shown ? '收起' : '显示'}</span>
            </button>
          </>
        )}
        <button type="button" className="cz-br__btn" title="关闭（Chrome 转到后台继续运行，登录状态保留）" aria-label="关闭浏览器栏" onClick={onClose}>
          <Icon name="close" size={15} />
        </button>
      </div>
    </div>
  );
}
