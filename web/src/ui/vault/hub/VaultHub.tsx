import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { VaultAutoLock } from '@cosyee/shared';
import { ApiError } from '../../../core/api';
import { Icon, type IconName } from '../../icons/Icon';
import { ProfileList } from './ProfileList';
import { Button, IconButton, SegmentedControl, Select, TextField } from '../../kit';
import { useDismiss } from '../../sidebar/useDismiss';
import { useFocusTrap } from '../../sidebar/useFocusTrap';
import { useVaultGate, type VaultGate } from './useVaultGate';
import { useVaultHub } from './useVaultHub';
import { TABS, type HubTab, type HubTarget } from './types';
import { renderVaultTab } from './tabs';
import './VaultHub.css';

export interface HubTabContext extends ReturnType<typeof useVaultHub> {
  gate: VaultGate;
  narrow: boolean;
  mobile: boolean;
  listShown: boolean;
  closeDrawer: () => void;
  backToList: () => void;
  panes: (list: ReactNode, detail: ReactNode) => ReactNode;
}

export interface VaultHubProps {
  open: boolean;
  mode: 'dock' | 'window';
  target?: HubTarget;
  onClose: () => void;
  handoffCode?: string;
  onTabChange?: (tab: HubTab) => void;
  renderTab?: (tab: HubTab, ctx: HubTabContext) => ReactNode;
}

const primary: Record<HubTab, { icon: IconName; label: string }> = {
  account: { icon: 'plus', label: '新建账号' },
  note: { icon: 'plus', label: '新建备忘' },
  otp: { icon: 'plus', label: '添加动态码' },
  sessions: { icon: 'plus', label: '添加登录态' },
  mail: { icon: 'refresh', label: '收信' },
};

function hasTargetDetail(target?: HubTarget): boolean {
  if (!target) return false;
  if ('itemId' in target && target.itemId) return true;
  if ('loginId' in target && target.loginId) return true;
  if ('messageId' in target && target.messageId) return true;
  if ('digestId' in target && target.digestId) return true;
  return false;
}

export function VaultHub(props: VaultHubProps) {
  return props.open ? <Panel {...props} /> : null;
}

function Panel({ mode, target, onClose, onTabChange, handoffCode, renderTab = renderVaultTab }: VaultHubProps) {
  const gate = useVaultGate(handoffCode);
  const hub = useVaultHub(target);
  const { tab, actions, collapsed, setCollapsed } = hub;
  const { locked } = gate;
  const unread = actions.unread ?? 0;
  const tabs = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLElement>(null);
  const [narrow, setNarrow] = useState(false);
  const [mobile, setMobile] = useState(false);
  const [browserPage, setBrowserPage] = useState<'login' | 'profiles'>('login');
  const profiles = tab === 'sessions' && browserPage === 'profiles';
  useLayoutEffect(() => setBrowserPage('login'), [tab, target?.seq, locked]);
  const [drawer, setDrawer] = useState(false);
  const [mobileDetail, setMobileDetail] = useState(() => hasTargetDetail(target));
  const listShown = mobile ? !mobileDetail : narrow ? drawer : !collapsed;
  const closeDrawer = () => {
    if (mobile) setMobileDetail(true);
    else setDrawer(false);
  };
  useLayoutEffect(() => {
    if (mode !== 'window' || locked) return;
    const jump = (event: Event) => {
      const id = (event as CustomEvent<{ id?: string }>).detail?.id;
      if (!id) return;
      hub.openLogin(id);
      setBrowserPage('login');
      setMobileDetail(true);
      setDrawer(false);
    };
    window.addEventListener('cosyee:login', jump);
    return () => window.removeEventListener('cosyee:login', jump);
  }, [hub.openLogin, mode, locked]);
  const backToList = () => setMobileDetail(false);
  const handleMobileBack = () => {
    if (actions.onBack?.() === true) return;
    setMobileDetail(false);
  };
  const toggleList = () => narrow ? setDrawer(!drawer) : setCollapsed(!collapsed);
  useFocusTrap(panel);
  useDismiss(
    true,
    panel,
    mobile && !locked && mobileDetail ? handleMobileBack : narrow && !mobile && drawer ? closeDrawer : onClose,
    { escOnly: true },
  );
  useLayoutEffect(() => {
    const box = panel.current!;
    const measure = () => {
      const w = box.getBoundingClientRect().width || window.innerWidth;
      setNarrow(w < 760);
      setMobile(w < 600);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => setDrawer(false), [tab, target?.seq, locked, narrow]);
  useLayoutEffect(() => {
    setMobileDetail(hasTargetDetail(hub.target));
  }, [tab, target?.seq, locked]);

  useLayoutEffect(() => {
    const bar = tabs.current;
    const selected = bar?.querySelector('[data-state=on]');
    if (!bar || !selected) return;
    const reveal = () => selected.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    reveal();
    // 未读标记异步出现、同一断点内缩放都可能改变可见范围。
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(reveal);
    observer.observe(bar);
    observer.observe(selected);
    return () => observer.disconnect();
  }, [tab, narrow, mobile, mobileDetail, locked]);

  const panes = (list: ReactNode, detail: ReactNode) => {
    const drawerMode = narrow && !mobile;
    const hideList = mobile ? !listShown : drawerMode && !listShown;
    const hideDetail = mobile && listShown;
    return (
      <div className={`vh-body${tab === 'mail' ? ' vh-body--mail' : ''}${listShown ? '' : ' is-collapsed'}`}>
        {drawerMode && drawer && <button type="button" className="vh-scrim" aria-label="收起列表" onClick={closeDrawer} />}
        <aside
          className={`vh-list${tab === 'mail' ? ' vh-list--mail' : ''}${drawerMode ? ' is-drawer' : ''}${listShown ? ' is-open' : ''}`}
          ref={(node: HTMLElement | null) => { if (node) node.inert = !listShown; }}
          hidden={hideList}
        >
          {list}
        </aside>
        <main
          className="vh-detail"
          ref={(node: HTMLElement | null) => { if (node) node.inert = hideDetail; }}
          hidden={hideDetail}
        >
          {detail}
        </main>
      </div>
    );
  };

  const tabLabel = TABS.find((t) => t.value === tab)?.label ?? '列表';
  const showMobileBack = mobile && !locked && mobileDetail;
  const showTabs = !locked && (!mobile || !mobileDetail);

  const dialog = (
    <section ref={panel} role="dialog" aria-modal={mode === 'dock'} aria-label="隐私"
      className={`vh${mode === 'window' ? ' vh--window' : ''}${narrow ? ' is-narrow' : ''}${mobile ? ' is-mobile' : ''}${showMobileBack ? ' is-mobile-detail' : ''}`}>
      <header className="vh-head">
        <div className="vh-head__start">
          {showMobileBack ? (
            <Button size="sm" variant="ghost" className="vh-back" aria-label="返回列表" onClick={handleMobileBack}>
              <Icon name="chevron-left" size={15} />
              <span>{tabLabel}</span>
            </Button>
          ) : (
            <>
              {!locked && !mobile && !profiles && (
                <IconButton size="sm" aria-label={listShown ? '收起列表' : '展开列表'} onClick={toggleList}>
                  <Icon name={listShown ? 'sidebar-collapse' : 'sidebar-expand'} size={16} />
                </IconButton>
              )}
              <span className="vh-head__title"><Icon name="folder-lock" size={16} /><span>隐私</span></span>
            </>
          )}
        </div>
        {showTabs ? (
          <SegmentedControl
            ref={tabs}
            className="vh-tabs"
            size={mobile ? 'sm' : 'md'}
            value={tab}
            onChange={next => { hub.setTab(next); setMobileDetail(false); onTabChange?.(next); }}
            items={TABS.map((t) => ({
              value: t.value,
              label: t.value === 'mail' && unread > 0 ? <span className="vh-tabs__mail">{t.label}<i aria-label={`${unread} 封未读`} /></span> : t.label,
            }))}
          />
        ) : <span className="vh-head__mid-empty" />}
        <div className="vh-head__end">
          {!locked && (
            <>
              {!profiles && <IconButton size="sm" ref={hub.primaryRef} aria-label={primary[tab].label} disabled={!actions.primary} onClick={actions.primary}><Icon name={primary[tab].icon} size={16} /></IconButton>}
              <span className="vh-head__sep" />
              {gate.masterSet && (
                <IconButton size="sm" aria-label="立即上锁" onClick={() => void gate.lockNow().catch(() => gate.refresh())}>
                  <Icon name="lock" size={16} />
                </IconButton>
              )}
              <IconButton size="sm" aria-label="设置" ref={hub.settingsRef} aria-pressed={actions.settingsOpen} disabled={!actions.settings} onClick={actions.settings}>
                <Icon name="settings" size={16} />
              </IconButton>
            </>
          )}
          <IconButton size="sm" aria-label="关闭" onClick={onClose}><Icon name="close" size={16} /></IconButton>
        </div>
        {showTabs && tab === 'sessions' && (
          <SegmentedControl className="vh-browser-nav" size="sm" aria-label="内置浏览器功能"
            value={browserPage} items={[{ value: 'login', label: '登录态' }, { value: 'profiles', label: '浏览器身份' }]}
            onChange={next => { setDrawer(false); setBrowserPage(next); }} />
        )}
      </header>
      {gate.loading ? <div className="vh-lock">正在读取隐私…</div> : gate.unavailable ? (
        <div className="vh-lock"><div className="vh-lock__card">隐私暂不可用<Button onClick={gate.refresh}>重试</Button></div></div>
      ) : locked ? <LockScreen key={gate.autoLock.unit + gate.autoLock.value} {...gate} /> : profiles ? <ProfileList onLogin={id => {
        hub.openLogin(id);
        setBrowserPage('login');
        closeDrawer();
      }} /> : (
        <ActiveTab key={tab + gate.generation} render={renderTab} ctx={{ ...hub, gate, narrow, mobile, listShown, closeDrawer, backToList, panes }} />
      )}
    </section>
  );
  return mode === 'window' ? dialog : createPortal(
    <div className="vh-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>{dialog}</div>,
    document.body,
  );
}

function ActiveTab({ render, ctx }: { render: NonNullable<VaultHubProps['renderTab']>; ctx: HubTabContext }) {
  return render(ctx.tab, ctx);
}

type Unit = VaultAutoLock['unit'];

function LockScreen({ autoLock, unlock }: VaultGate) {
  const [busy, setBusy] = useState(false);
  const [pw, setPw] = useState('');
  const [bad, setBad] = useState('');
  const [shake, setShake] = useState(0);
  const [num, setNum] = useState(String(autoLock.value));
  const [unit, setUnit] = useState<Unit>(autoLock.unit);

  const n = Number(num);
  const rangeOk = Number.isInteger(n) && n >= 1 && (unit === 'minute' ? n <= 1440 : n <= 24);

  const submit = async () => {
    if (!rangeOk || busy || !pw) return;
    setBusy(true);
    try {
      await unlock(pw, { value: n, unit });
    } catch (error) {
      setBad(error instanceof ApiError && error.status === 403 ? '主密码不对，再试一次' : '解锁失败，请重试');
      setShake(s => s + 1);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="vh-lock">
      <form className="vh-lock__card" onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <span className="vh-lock__badge"><Icon name="folder-lock" size={26} /></span>
        <h2 className="vh-lock__title">隐私已上锁</h2>
        <p className="vh-lock__sub">输入主密码查看账号、备忘、动态码、登录态和邮件</p>
        <div key={shake} className={`vh-lock__row${shake ? ' is-shake' : ''}`}>
          <TextField
            autoFocus
            type="password"
            placeholder="主密码"
            aria-label="主密码"
            value={pw}
            invalid={!!bad}
            onChange={(e) => { setPw(e.target.value); setBad(''); }}
            autoComplete="current-password"
          />
          <Button type="submit" variant="neutral" disabled={busy || !pw || !rangeOk}>解锁</Button>
        </div>
        <p className={`vh-lock__err${bad ? ' is-on' : ''}`} role="alert">{bad || ' '}</p>
        <div className="vh-lock__auto">
          <label htmlFor="vh-autolock">自动上锁</label>
          <TextField
            id="vh-autolock"
            className="vh-lock__num"
            size="sm"
            inputMode="numeric"
            value={num}
            invalid={!rangeOk}
            onChange={(e) => setNum(e.target.value.replace(/[^\d]/g, '').slice(0, 4))}
            aria-describedby="vh-autolock-cap"
          />
          <Select<Unit>
            size="sm"
            className="vh-lock__unit"
            value={unit}
            onValueChange={setUnit}
            options={[{ value: 'minute', label: '分钟' }, { value: 'hour', label: '小时' }]}
          />
          <span>后</span>
        </div>
        <p id="vh-autolock-cap" className={`vh-lock__cap${rangeOk ? '' : ' is-bad'}`}>
          {rangeOk ? '输对主密码后保存，所有窗口一起生效' : '可设 1 分钟到 24 小时'}
        </p>
      </form>
    </div>
  );
}
