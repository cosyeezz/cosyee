// 内置浏览器：服务端上的真实 Chrome（每个身份一个，登录状态长期保存），AI 经服务端中转操作它。
// 两种界面：
// - 本机窄栏（服务端就在这台电脑上、有桌面）：Chrome 是普通窗口，平时在后台，主界面保留悬浮控制按钮（BrowserStrip），
//   点一下把 Chrome 调到前台，用户直接在真实窗口里操作；
// - 远程画面（别的电脑 / 手机 / 网页，或无界面主机）：推流画面 + 工具条，宽屏停靠在右侧、能拖宽、最大化、弹出独立窗口；
//   手机上地址栏在顶、操作栏在底。网页弹出的提示框、下拉框、登录框、选文件由 RemoteOverlays 在画面上接管。
// 接管与继续由会话里的浏览器卡片触发，面板显示暂停状态。
// 抓取元素：远程在画面上点选；本机在 Chrome 里点选，结果都插进输入框。
import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import type { BrowserHistoryItem, BrowserPickResult, BrowserStatus } from '@cosyee/shared';
import { api } from '../../core/api';
import { Icon } from '../icons/Icon';
import { NARROW_QUERY, useMediaQuery } from '../layout/useMediaQuery';
import { BrowserStrip } from './BrowserStrip';
import { BrowserTabs, useBrowserMarks } from './BrowserTabs';
import { statusText } from './tabGroups';
import { BrowserView } from './BrowserView';
import type { BrowserFocus } from './popout';
import type { BrowserLink } from './links';
import { ProfileMenu } from './ProfileMenu';
import { RemoteOverlays } from './RemoteOverlays';
import { useBrowserStream } from './useBrowserStream';
import './BrowserPanel.css';

const WIDTH_KEY = 'cosyee.browser.width';
/** 上次用的身份 */
const PROFILE_KEY = 'cosyee.browser.profile';
const DEFAULT_PROFILE = 'default';
const MIN_W = 360;
/** 主界面至少留这么宽 */
const MIN_REST = 420;
const MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
const MAC_TOGGLE = MAC ? '⇧⌘P' : 'Ctrl+Shift+P';
/** 地址栏停止输入多久后查历史 */
const HISTORY_DEBOUNCE_MS = 120;
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

function clampWidth(w: number): number {
  const max = Math.max(MIN_W, window.innerWidth - MIN_REST);
  return Math.round(Math.min(max, Math.max(MIN_W, w)));
}

function readWidth(): number {
  const v = Number(localStorage.getItem(WIDTH_KEY));
  return clampWidth(Number.isFinite(v) && v > 0 ? v : window.innerWidth * 0.5);
}

export interface BrowserPanelProps {
  /** 'panel'：主窗口里的面板；'window'：独立窗口（popout.ts），铺满整个窗口，没有最大化 / 关闭按钮（用系统标题栏关） */
  mode?: 'panel' | 'window';
  onClose?: () => void;
  /** 抓到元素：插进输入框；输入框当前不可用时返回 false（独立窗口里要等主窗口回复，所以可以是 Promise） */
  onPick: (r: BrowserPickResult) => boolean | Promise<boolean>;
  /** 应用里点的链接：在当前身份的活动页里打开（seq 变了才打开） */
  focus?: BrowserFocus;
  link?: BrowserLink | null;
  /** 面板模式：弹出成独立窗口（桌面端才有） */
  onPopout?: () => void;
  /** 独立窗口模式：停靠回主窗口；主窗口没有响应时返回 false */
  onDock?: () => Promise<boolean>;
  /** 当前页面连的是别的机器（bootstrap.remote）：浏览器跑在那台机器上，只能看推流画面，安装也只能在那台机器上做；null 表示远程状态还没确认 */
  remote?: boolean | null;
  sessionId?: string | null;
  /** 顶栏地球按钮在面板已打开时又按了一次（值变了才算）：本机按前后台切换，远程直接关闭 */
  toggleSeq?: number;
}

const REMOTE_ONLY = '浏览器装在这个页面所连的机器上，只能在那台机器上安装';

export function BrowserPanel({ mode = 'panel', onClose, onPick, focus, link, onPopout, onDock, remote = false, toggleSeq, sessionId }: BrowserPanelProps) {
  const isWindow = mode === 'window';
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const imeRef = useRef<HTMLTextAreaElement>(null);
  const narrow = useMediaQuery(NARROW_QUERY) && !isWindow;
  const [status, setStatus] = useState<BrowserStatus | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [installing, setInstalling] = useState(false);
  const [capture, setCapture] = useState(false);
  const [maximized, setMaximized] = useState(false);
  const [width, setWidth] = useState(readWidth);
  const [url, setUrl] = useState('');
  const [editing, setEditing] = useState(false);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error: boolean } | null>(null);
  // 远程连接默认只连状态流，点「查看实时画面」才开推流（见下方 wantFull）
  const [liveView, setLiveView] = useState(false);
  const [profile, setProfileState] = useState(() => focus?.profile || link?.profile || localStorage.getItem(PROFILE_KEY) || DEFAULT_PROFILE);
  const setProfile = useCallback((id: string) => {
    setProfileState(id);
    localStorage.setItem(PROFILE_KEY, id);
  }, []);

  // 只认最后一次请求的结果：先发的慢响应不能盖掉新列表（否则刚建的身份会被当成「已删除」退回默认）
  const statusSeq = useRef(0);
  const loadStatus = useCallback(() => {
    const seq = ++statusSeq.current;
    setStatusError(null);
    api.browserStatus().then(
      (s) => seq === statusSeq.current && setStatus(s),
      (e: unknown) => seq === statusSeq.current && setStatusError(msg(e)),
    );
  }, []);
  const [choosing, setChoosing] = useState(false);
  // 从登录框点来的链接可能指向刚出现的登录身份，先读到它才能切过去
  useEffect(loadStatus, [loadStatus, focus, link]);
  const installed = status?.installed === true;
  // 本机窄栏：服务端就在这台电脑上且有桌面（状态没读到时先按窄栏，无界面主机读到后再换成画面）
  const strip = !isWindow && !remote && !status?.headless;
  // 需要画面：本机无界面 / 独立窗口，或远程已点开实时画面；本机窄栏、远程和远程状态未确认时默认只连状态流
  const wantFull = !strip && (remote === false || (remote === true && liveView));
  const streamView: 'full' | 'state' = wantFull ? 'full' : 'state';
  // 记住的身份已被删掉（比如在别的窗口里删的）：退回默认身份
  const profiles = status?.profiles;
  useEffect(() => {
    if (profiles && !profiles.some((p) => p.id === profile)) setProfile(DEFAULT_PROFILE);
  }, [profiles, profile, setProfile]);
  const profileStatus = profiles?.find((p) => p.id === profile) ?? null;
  // 换身份：地址栏换成那个身份的当前地址，退出抓取模式和实时画面
  const profileUrlRef = useRef(profileStatus?.url ?? null);
  profileUrlRef.current = profileStatus?.url ?? null;
  useEffect(() => {
    const u = profileUrlRef.current;
    setUrl(u && u !== 'about:blank' ? u : '');
    setEditing(false);
    setCapture(false);
    setLiveView(false);
  }, [profile]);

  const say = useCallback((text: string, error = false) => setNotice({ text, error }), []);
  useEffect(() => {
    if (!notice) return;
    const t = window.setTimeout(() => setNotice(null), notice.error ? 5000 : 2500);
    return () => window.clearTimeout(t);
  }, [notice]);
  const onError = useCallback((m: string) => say(m, true), [say]);

  const onPicked = useCallback(
    (r: BrowserPickResult) => {
      const tag = r.element.tag.toLowerCase();
      void Promise.resolve(onPick(r)).then(
        (ok) => (ok ? say(`已加入${isWindow ? '主窗口的' : ''}输入框：<${tag}>`) : say(isWindow ? '主窗口的输入框当前不可用（或主窗口已关闭），元素没有加入' : '输入框当前不可用，元素没有加入', true)),
        () => say('元素没有加入输入框', true),
      );
    },
    [onPick, say, isWindow],
  );

  const stream = useBrowserStream(canvasRef, profile, installed, { view: streamView, onPicked, sessionId });
  const { tab } = stream;
  const [marks, setMarks] = useBrowserMarks(profile, installed && !strip);
  const urlRef = useRef<HTMLInputElement>(null);
  const focusUrl = useCallback(() => urlRef.current?.focus(), []);

  const mine = stream.status ? stream.status.paused : (profileStatus?.owner === 'user');
  const display = stream.status?.display ?? profileStatus?.display ?? null;
  const front = display === 'front';

  // 地址栏跟随活动页（正在编辑时不动）
  useEffect(() => {
    if (!editing && tab) setUrl(tab.url === 'about:blank' ? '' : tab.url);
  }, [tab, editing]);

  const act = useCallback(
    async (fn: () => Promise<unknown>) => {
      setBusy(true);
      try {
        await fn();
      } catch (e) {
        say(msg(e), true);
      } finally {
        setBusy(false);
      }
    },
    [say],
  );
  const showChrome = useCallback(
    (targetId?: string) => void act(async () => { await api.browserDisplay(profile, 'front', targetId); loadStatus(); }),
    [act, profile, loadStatus],
  );
  const hideChrome = useCallback(
    () => void act(async () => { await api.browserDisplay(profile, 'hide'); loadStatus(); }),
    [act, profile, loadStatus],
  );

  // 本机：浏览器打开（或切换身份）时将当前身份的 Chrome 调到前台；已调出的其他身份窗口保持显示以支持多账号并排操作，仅在手动点「收起」时隐藏
  const focusSeq = useRef(0);
  const stripReady = strip && installed && !!profileStatus;
  useEffect(() => {
    if (!stripReady || (focus && focus.seq !== focusSeq.current && focus.profile !== profile)) return;
    api.browserDisplay(profile, 'front', focus?.profile === profile && focus.seq !== focusSeq.current ? focus.targetId || undefined : undefined)
      .then(loadStatus, (e: unknown) => say(msg(e), true));
  }, [stripReady, profile, focus, loadStatus, say]);

  // 快捷键保留显示和关闭控制的行为。
  const seenSeq = useRef(toggleSeq);
  const frontRef = useRef(front);
  frontRef.current = front;
  useEffect(() => {
    if (toggleSeq === seenSeq.current) return;
    seenSeq.current = toggleSeq;
    if (stripReady && !frontRef.current) showChrome();
    else onClose?.();
  }, [toggleSeq, stripReady, showChrome, onClose]);

  // 一键安装：发起组件安装，轮询到装好（或失败）为止
  const install = useCallback(async () => {
    setInstalling(true);
    try {
      let c = await api.updateComponent('browser');
      while (c.job?.state === 'running') {
        await new Promise((r) => window.setTimeout(r, 1000));
        c = (await api.components()).list.find((x) => x.id === 'browser') ?? c;
      }
      if (c.job?.state === 'failed') throw new Error(`安装失败：${c.job.error ?? '未知错误'}`);
      loadStatus();
    } catch (e) {
      say(msg(e), true);
    } finally {
      setInstalling(false);
    }
  }, [loadStatus, say]);

  // 停靠：主界面右边让出面板宽度（独立窗口里没有主界面，铺满）
  const docked = !strip && !isWindow && !narrow && !maximized;
  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle('cz-browser-docked', docked);
    root.style.setProperty('--cz-browser-w', `${width}px`);
    return () => {
      root.classList.remove('cz-browser-docked');
      root.style.removeProperty('--cz-browser-w');
    };
  }, [docked, width]);
  useEffect(() => {
    const onResize = () => setWidth((w) => clampWidth(w));
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // 左边缘拖动调宽
  const onResizeDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = width;
    let w = startW;
    const move = (ev: PointerEvent) => {
      w = clampWidth(startW + (startX - ev.clientX));
      setWidth(w);
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      document.body.classList.remove('cz-br-resizing');
      localStorage.setItem(WIDTH_KEY, String(w));
    };
    document.body.classList.add('cz-br-resizing');
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  const open = useCallback(
    async (u: string) => {
      setEditing(false);
      setLoading(true);
      try {
        const r = await api.browserOpen(profile, u);
        if (r.url) setUrl(r.url);
      } catch (e) {
        say(msg(e), true);
      } finally {
        setLoading(false);
      }
    },
    [profile, say],
  );
  const go = () => {
    const u = url.trim();
    if (u) void open(u);
  };

  // 地址栏历史联想：只在用户打字时查（聚焦时框里是当前网址，不弹）；只认最后一次请求的结果
  const [typed, setTyped] = useState(false);
  const [suggest, setSuggest] = useState<BrowserHistoryItem[]>([]);
  const [active, setActive] = useState(-1);
  const suggestSeq = useRef(0);
  useEffect(() => {
    const seq = ++suggestSeq.current;
    const q = url.trim();
    if (!editing || !typed || !q) {
      setSuggest([]);
      setActive(-1);
      return;
    }
    const t = window.setTimeout(() => {
      api.browserHistory(profile, q).then(
        (r) => {
          if (seq !== suggestSeq.current) return;
          setSuggest(r.items);
          setActive(-1);
        },
        () => seq === suggestSeq.current && setSuggest([]),
      );
    }, HISTORY_DEBOUNCE_MS);
    return () => window.clearTimeout(t);
  }, [url, editing, typed, profile]);
  const showSuggest = editing && typed && suggest.length > 0;
  const pickSuggest = (item: BrowserHistoryItem) => {
    setTyped(false);
    setUrl(item.url);
    void open(item.url);
  };
  // 等目标身份的推流连上，再切到卡片对应的页签。

  useEffect(() => {
    if (!focus || !installed || focus.seq === focusSeq.current) return;
    if (!profiles?.some((p) => p.id === focus.profile)) return;
    if (profile !== focus.profile) {
      setProfile(focus.profile);
      return;
    }
    if (!profileStatus || (!strip && stream.state !== 'open')) return;
    localStorage.setItem(PROFILE_KEY, profile);
    focusSeq.current = focus.seq;
    if (!strip && focus.targetId) void act(() => api.browserTab(profile, 'switch', focus.targetId));
  }, [focus, installed, profiles, profile, setProfile, profileStatus, stream.state, act, strip]);

  // 应用里点的链接：浏览器装好、身份确认存在后再打开；每次点击只打开一次（本机顺带调到前台）
  const linkSeq = useRef(0);
  useEffect(() => {
    if (!link || !installed || !profileStatus || link.seq === linkSeq.current) return;
    if (link.profile && profile !== link.profile) {
      if (profiles?.some((p) => p.id === link.profile)) setProfile(link.profile);
      return;
    }
    linkSeq.current = link.seq;
    setUrl(link.url);
    void open(link.url);
    if (strip) showChrome();
  }, [link, installed, profile, profiles, setProfile, profileStatus, open, strip, showChrome]);
  const nav = (action: 'back' | 'forward' | 'reload') => {
    api.browserNav(profile, action).catch((e: unknown) => say(msg(e), true));
  };

  const [docking, setDocking] = useState(false);
  const dock = useCallback(async () => {
    if (!onDock) return;
    setDocking(true);
    try {
      if (!(await onDock())) say('主窗口没有响应（可能已关闭），没能停靠回去', true);
    } finally {
      setDocking(false);
    }
  }, [onDock, say]);
  const cancelCapture = useCallback(() => setCapture(false), []);
  const collapseLive = useCallback(() => {
    setCapture(false);
    setLiveView(false);
  }, []);

  const profileMenu = installed && status ? (
    <>
      <button className="cz-br__btn cz-brp__trigger" type="button" onClick={() => setChoosing(true)}>
        <Icon name="globe" size={15} /><span className="cz-brp__name">{profileStatus?.name ?? '浏览器身份'}</span>
      </button>
      {choosing && <ProfileMenu onClose={() => setChoosing(false)} onSelect={async (id, target) => {
        if (target) await api.browserTab(id, 'switch', target);
        loadStatus();
        setProfile(id);
      }} />}
    </>
  ) : null;
  const toast = notice && (
    <div className={`cz-br__toast${notice.error ? ' is-error' : ''}`} role="status">
      {notice.text}
    </div>
  );

  // ── 本机窄栏 ──
  if (strip) {
    const bar = statusError ? (
      <span className="cz-brs__msg">
        读取浏览器状态失败：{statusError}
        <button type="button" className="cz-br__action" onClick={loadStatus}>重试</button>
      </span>
    ) : !status ? (
      <span className="cz-brs__msg">正在加载内置浏览器…</span>
    ) : !installed ? (
      <span className="cz-brs__msg">
        <Icon name="globe" size={15} />
        内置浏览器还没有安装（专用的 Chrome，登录状态会一直保存）。
        <button type="button" className="cz-br__action is-primary" disabled={installing} onClick={() => void install()}>
          {installing ? '正在安装…' : '安装'}
        </button>
      </span>
    ) : undefined;
    return (
      <>
        <BrowserStrip
          state={stream.status}
          display={display}
          busy={busy}
          notice={bar}
          onFront={showChrome}
          onHide={hideChrome}
          onTogglePick={() => void act(() => api.browserPickMode(profile, !stream.status?.picking))}
          onClose={() => onClose?.()}
        />
        {toast && <div className="cz-brs__toast-wrap">{toast}</div>}
      </>
    );
  }

  // ── 远程画面 ──
  const live = installed && stream.state === 'open' && wantFull;
  const collapseLiveBtn = remote && installed && liveView ? (
    <button type="button" className="cz-br__btn" title="收起实时画面" aria-label="收起实时画面" onClick={collapseLive}>
      <Icon name="eye-off" size={15} />
    </button>
  ) : null;
  const aiText = statusText(stream.status)?.text ?? (mine ? '你在操作这个页签' : null);
  const aiBadge = aiText && (
    <span className={`cz-br__ai${mine ? ' is-paused' : ' is-busy'}`} role="status" title={aiText}>
      <span className="cz-brs__dot" aria-hidden="true" />
      <span className="cz-br__txt">{aiText}</span>
    </span>
  );
  const pickBtn = (
    <button
      type="button"
      className={`cz-br__btn cz-br__pick${capture ? ' is-on' : ''}`}
      title={capture ? '退出抓取模式（Esc）' : '抓取模式：点击网页元素加入输入框'}
      aria-label="抓取模式"
      aria-pressed={capture}
      disabled={!live}
      onClick={() => setCapture((c) => !c)}
    >
      <Icon name="pick" size={15} />
      <span className="cz-br__txt">抓取</span>
    </button>
  );
  const navBtns = (
    <>
      <button type="button" className="cz-br__btn" title="后退" aria-label="后退" disabled={!installed} onClick={() => nav('back')}>
        <Icon name="arrow-left" size={15} />
      </button>
      <button type="button" className="cz-br__btn" title="前进" aria-label="前进" disabled={!installed} onClick={() => nav('forward')}>
        <Icon name="arrow-right" size={15} />
      </button>
      <button type="button" className="cz-br__btn" title="刷新" aria-label="刷新" disabled={!installed} onClick={() => nav('reload')}>
        <Icon name="refresh" size={15} />
      </button>
    </>
  );
  const closeBtn = (
    <button type="button" className="cz-br__btn" title={`关闭（${MAC_TOGGLE}）`} aria-label="关闭浏览器" onClick={onClose}>
      <Icon name="close" size={15} />
    </button>
  );
  const urlForm = (
    <form
      className="cz-br__url"
      onSubmit={(e) => {
        e.preventDefault();
        setTyped(false);
        go();
        if (narrow) urlRef.current?.blur();
      }}
    >
      <input
        ref={urlRef}
        value={url}
        disabled={!installed}
        placeholder="输入网址或搜索"
        aria-label="地址"
        spellCheck={false}
        autoComplete="off"
        autoCapitalize="off"
        enterKeyHint="go"
        role="combobox"
        aria-expanded={showSuggest}
        aria-controls="cz-br-suggest"
        aria-activedescendant={showSuggest && active >= 0 ? `cz-br-suggest-${active}` : undefined}
        onChange={(e) => {
          setTyped(true);
          setUrl(e.target.value);
        }}
        onFocus={(e) => {
          setEditing(true);
          e.currentTarget.select();
        }}
        onBlur={() => {
          setEditing(false);
          setTyped(false);
        }}
        onKeyDown={(e) => {
          if (showSuggest && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
            e.preventDefault();
            const n = suggest.length;
            setActive((i) => (e.key === 'ArrowDown' ? (i + 1 >= n ? -1 : i + 1) : i <= -1 ? n - 1 : i - 1));
            return;
          }
          if (showSuggest && e.key === 'Enter' && active >= 0 && suggest[active]) {
            e.preventDefault();
            pickSuggest(suggest[active]);
            return;
          }
          if (showSuggest && e.key === 'Escape') {
            setTyped(false);
            return;
          }
          if (e.key === 'Escape') {
            setEditing(false);
            setUrl(tab && tab.url !== 'about:blank' ? tab.url : '');
            e.currentTarget.blur();
          }
        }}
      />
      {loading && <span className="cz-br__spin" aria-label="正在打开" />}
      {showSuggest && (
        <ul className="cz-br__suggest" id="cz-br-suggest" role="listbox" aria-label="收藏和历史记录">
          {suggest.map((item, i) => (
            <li
              key={item.url}
              id={`cz-br-suggest-${i}`}
              role="option"
              aria-selected={i === active}
              className={i === active ? 'is-on' : undefined}
              // 按下时不让输入框失焦（失焦会收起列表），松开再打开
              onMouseDown={(e) => e.preventDefault()}
              onMouseEnter={() => setActive(i)}
              onClick={() => pickSuggest(item)}
            >
              <span className="cz-br__suggest-title">
                {item.bookmark && <Icon name="star-on" size={11} className="cz-br__suggest-star" title="收藏" />}
                {item.title || item.url}
              </span>
              {item.title && <span className="cz-br__suggest-url">{item.url}</span>}
            </li>
          ))}
        </ul>
      )}
    </form>
  );

  const cls = `cz-br${docked ? ' is-docked' : ' is-full'}${isWindow ? ' is-window' : ''}${narrow ? ' is-narrow' : ''}`;
  return (
    <section className={cls} style={docked ? { width } : undefined} aria-label="内置浏览器">
      {docked && <div className="cz-br__resize" onPointerDown={onResizeDown} aria-hidden="true" />}
      {narrow ? (
        <header className="cz-br__bar">
          {urlForm}
          {collapseLiveBtn}
          {closeBtn}
        </header>
      ) : null}
      {installed && (
        <BrowserTabs profile={profile} tabs={stream.tabs} marks={marks} onMarks={setMarks} sessionId={sessionId} disabled={!live} onError={onError} onNewBlank={focusUrl} />
      )}
      {!narrow && (
        <header className="cz-br__bar">
          {navBtns}
          {urlForm}
          {aiBadge}
          {pickBtn}
          {collapseLiveBtn}
          {profileMenu}
          {isWindow ? (
            onDock && (
              <button type="button" className="cz-br__btn" title="停靠回主窗口" aria-label="停靠回主窗口" disabled={docking} onClick={() => void dock()}>
                <Icon name="dock-in" size={15} />
              </button>
            )
          ) : (
            <>
              {onPopout && (
                <button type="button" className="cz-br__btn" title="在独立窗口中打开（可以拖到别的屏幕）" aria-label="在独立窗口中打开" onClick={onPopout}>
                  <Icon name="pop-out" size={15} />
                </button>
              )}
              <button type="button" className="cz-br__btn" title={maximized ? '还原' : '最大化'} aria-label={maximized ? '还原' : '最大化'} onClick={() => setMaximized((m) => !m)}>
                <Icon name={maximized ? 'window-restore' : 'maximize'} size={15} />
              </button>
              {closeBtn}
            </>
          )}
        </header>
      )}
      {capture && <div className="cz-br__hint">抓取模式：{narrow ? '点一下元素' : '移到元素上查看范围，点击'}加入输入框 · {narrow ? '再点「抓取」' : 'Esc'} 退出</div>}
      {narrow && aiText && <div className={`cz-br__hint cz-br__aihint${mine ? ' is-paused' : ''}`}>{aiBadge}</div>}
      <div className="cz-br__body">
        {statusError ? (
          <div className="cz-br__empty">
            <p>读取浏览器状态失败：{statusError}</p>
            <button type="button" className="cz-br__action" onClick={loadStatus}>重试</button>
          </div>
        ) : !status ? (
          <div className="cz-br__empty"><p>正在加载…</p></div>
        ) : !installed ? (
          <div className="cz-br__empty">
            <Icon name="globe" size={28} />
            <p>内置浏览器还没有安装（专用的 Chrome，登录状态会一直保存）。</p>
            {remote && <p className="cz-br__note">{REMOTE_ONLY}。</p>}
            <button type="button" className="cz-br__action is-primary" disabled={remote || installing} title={remote ? REMOTE_ONLY : undefined} onClick={() => void install()}>
              {installing ? '正在安装…' : '安装'}
            </button>
          </div>
        ) : remote === null ? (
          <div className="cz-br__empty"><p>正在加载…</p></div>
        ) : !wantFull ? (
          <div className="cz-br__empty">
            <Icon name="globe" size={28} />
            <p>实时画面默认关闭，需要时再开启。</p>
            <button type="button" className="cz-br__action is-primary" onClick={() => setLiveView(true)}>
              查看实时画面
            </button>
          </div>
        ) : (
          <>
            <BrowserView
              profile={profile}
              canvasRef={canvasRef}
              imeRef={imeRef}
              stream={stream}
              capture={capture}
              touchFit={narrow}
              onCancelCapture={cancelCapture}
              onPicked={onPicked}
              onError={onError}
              overlays={(anchor) => <RemoteOverlays profile={profile} stream={stream} anchor={anchor} onError={onError} />}
            />
            {stream.state === 'reconnecting' ? (
              <div className="cz-br__overlay">
                <p>{stream.error ?? '与浏览器的连接断开了'}，{stream.retryIn ? `${stream.retryIn} 秒后` : '正在'}重新连接…</p>
                <button type="button" className="cz-br__action" onClick={stream.reconnect}>立即重连</button>
              </div>
            ) : stream.status?.progress ? (
              <div className="cz-br__overlay" role="status"><p>{stream.status.progress}</p></div>
            ) : (
              stream.state === 'connecting' && !stream.page && <div className="cz-br__overlay">正在启动浏览器…</div>
            )}
          </>
        )}
        {toast}
      </div>
      {narrow && (
        <nav className="cz-br__dock" aria-label="浏览器操作">
          {navBtns}
          <button
            type="button"
            className="cz-br__btn"
            title="键盘"
            aria-label="打开键盘"
            disabled={!live}
            // 必须在这次点击里同步 focus，手机才会弹键盘
            onClick={() => imeRef.current?.focus()}
          >
            <Icon name="keyboard" size={18} />
          </button>
          {pickBtn}
          {profileMenu}
        </nav>
      )}
    </section>
  );
}
