import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { VaultAutoLock } from '@cosyee/shared';
import { ApiError } from '../../../core/api';
import { Icon, type IconName } from '../../icons/Icon';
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
  listShown: boolean;
  closeDrawer: () => void;
  panes: (list: ReactNode, detail: ReactNode) => ReactNode;
}

export interface VaultHubProps {
  open: boolean;
  mode: 'dock' | 'window';
  target?: HubTarget;
  onClose: () => void;
  handoffCode?: string;
  onTabChange?: (tab: HubTab) => void;
  onPopout?: () => void;
  renderTab?: (tab: HubTab, ctx: HubTabContext) => ReactNode;
}

const primary: Record<HubTab, { icon: IconName; label: string }> = {
  account: { icon: 'plus', label: '新建账号' },
  note: { icon: 'plus', label: '新建备忘' },
  otp: { icon: 'plus', label: '添加动态码' },
  sessions: { icon: 'plus', label: '添加登录态' },
  mail: { icon: 'refresh', label: '收信' },
};

export function VaultHub(props: VaultHubProps) {
  return props.open ? <Panel {...props} /> : null;
}

function Panel({ mode, target, onClose, onPopout, onTabChange, handoffCode, renderTab = renderVaultTab }: VaultHubProps) {
  const gate = useVaultGate(handoffCode);
  const hub = useVaultHub(target);
  const { tab, actions, collapsed, setCollapsed } = hub;
  const { locked } = gate;
  const unread = actions.unread ?? 0;
  const panel = useRef<HTMLElement>(null);
  const [narrow, setNarrow] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const listShown = narrow ? drawer : !collapsed;
  const closeDrawer = () => setDrawer(false);
  const toggleList = () => narrow ? setDrawer(!drawer) : setCollapsed(!collapsed);
  useFocusTrap(panel);
  useDismiss(true, panel, narrow && drawer ? closeDrawer : onClose, { escOnly: true });
  useLayoutEffect(() => {
    const box = panel.current!;
    const measure = () => setNarrow(box.getBoundingClientRect().width < 760);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => setDrawer(false), [tab, target?.seq, locked, narrow]);

  const panes = (list: ReactNode, detail: ReactNode) => (
    <div className={`vh-body${tab === 'mail' ? ' vh-body--mail' : ''}${listShown ? '' : ' is-collapsed'}`}>
      {narrow && drawer && <button type="button" className="vh-scrim" aria-label="收起列表" onClick={closeDrawer} />}
      <aside className={`vh-list${tab === 'mail' ? ' vh-list--mail' : ''}${narrow ? ' is-drawer' : ''}${listShown ? ' is-open' : ''}`} ref={(node: HTMLElement | null) => { if (node) node.inert = !listShown; }} hidden={!listShown}>
        {list}
      </aside>
      <main className="vh-detail">{detail}</main>
    </div>
  );

  const dialog = (
    <section ref={panel} role="dialog" aria-modal={mode === 'dock'} aria-label="保险箱"
      className={`vh${mode === 'window' ? ' vh--window' : ''}${narrow ? ' is-narrow' : ''}`}>
      <header className="vh-head">
        <div className="vh-head__start">
          {!locked && (
            <IconButton size="sm" aria-label={listShown ? '收起列表' : '展开列表'} onClick={toggleList}>
              <Icon name={listShown ? 'sidebar-collapse' : 'sidebar-expand'} size={16} />
            </IconButton>
          )}
          <span className="vh-head__title"><Icon name="shield" size={16} /><span>保险箱</span></span>
        </div>
        {locked ? <span /> : (
          <SegmentedControl
            className="vh-tabs"
            size="md"
            value={tab}
            onChange={next => { hub.setTab(next); onTabChange?.(next); }}
            items={TABS.map((t) => ({
              value: t.value,
              label: t.value === 'mail' && unread > 0 ? <span className="vh-tabs__mail">{t.label}<i aria-label={`${unread} 封未读`} /></span> : t.label,
            }))}
          />
        )}
        <div className="vh-head__end">
          {!locked && (
            <>
              <IconButton size="sm" ref={hub.primaryRef} aria-label={primary[tab].label} disabled={!actions.primary} onClick={actions.primary}><Icon name={primary[tab].icon} size={16} /></IconButton>
              <span className="vh-head__sep" />
              <IconButton size="sm" aria-label={mode === 'window' ? '停靠回主窗口' : '弹出为独立窗口'} disabled={!onPopout} onClick={onPopout}>
                <Icon name={mode === 'window' ? 'dock-in' : 'pop-out'} size={16} />
              </IconButton>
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
      </header>
      {gate.loading ? <div className="vh-lock">正在读取保险箱…</div> : gate.unavailable ? (
        <div className="vh-lock"><div className="vh-lock__card">保险箱暂不可用<Button onClick={gate.refresh}>重试</Button></div></div>
      ) : locked ? <LockScreen key={gate.autoLock.unit + gate.autoLock.value} {...gate} /> : (
        <ActiveTab key={tab + gate.generation} render={renderTab} ctx={{ ...hub, gate, narrow, listShown, closeDrawer, panes }} />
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
        <span className="vh-lock__badge"><Icon name="shield" size={26} /></span>
        <h2 className="vh-lock__title">保险箱已上锁</h2>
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
