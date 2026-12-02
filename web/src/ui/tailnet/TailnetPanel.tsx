// 工具箱「Tailscale」：本机与全部节点的状态，复制地址，改名 / 重连 / 对端中继（经对方 7879），
// 以及通过内置浏览器里的后台网页会话删除节点、关闭 key 过期、批量清理离线节点。
// 删除与批量操作先列清单，用户确认后才执行。浮层外壳与每日签到一致（右上角锚定，≤600px 全屏）。
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { TailnetAdminMachine, TailnetAdminState, TailnetNode, TailnetOverview } from '@cosyee/shared';
import { api } from '../../core/api';
import { copyText } from '../../core/browser';
import { BROWSER_OPEN_EVENT, type BrowserOpenDetail } from '../browser/links';
import { Icon } from '../icons/Icon';
import { MiniSwitch } from '../toolbox/MiniSwitch';
import { inertLeaving, useAlwaysPresence } from '../twofa/motion';
import './TailnetPanel.css';

export interface TailnetPanelProps {
  open: boolean;
  onClose: () => void;
}

const HOSTNAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const CLEAN_DAYS = [7, 30, 90] as const;
const DAY = 86_400_000;

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function ago(iso: string | null, now: number): string {
  if (!iso) return '';
  const ms = now - Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  if (ms < 60_000) return '刚刚';
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)} 分钟前`;
  if (ms < DAY) return `${Math.floor(ms / 3_600_000)} 小时前`;
  return `${Math.floor(ms / DAY)} 天前`;
}

/** 后台机器与 tailscaled 节点对应：优先节点 ID，其次 Tailscale IP */
export function matchMachine(node: TailnetNode, machines: TailnetAdminMachine[]): TailnetAdminMachine | undefined {
  return machines.find((m) => m.nodeId && m.nodeId === node.id) ?? machines.find((m) => node.ip && m.addresses.includes(node.ip));
}

/** 离线超过 days 天的后台机器（没有最后在线时间的不算） */
export function staleMachines(machines: TailnetAdminMachine[], days: number, now: number): TailnetAdminMachine[] {
  return machines.filter((m) => !m.online && m.lastSeen && now - Date.parse(m.lastSeen) > days * DAY);
}

type Confirm = { title: string; items: TailnetAdminMachine[] };

export default function TailnetPanel({ open, onClose }: TailnetPanelProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const { mounted, leaving } = useAlwaysPresence(open, panelRef, 130);
  const [anchorPos, setAnchorPos] = useState<{ top: number; right: number } | null>(null);
  const [data, setData] = useState<TailnetOverview | null>(null);
  const [loading, setLoading] = useState(false);
  const [admin, setAdmin] = useState<TailnetAdminState | null>(null);
  const [adminLoading, setAdminLoading] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<{ key: string; value: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [toast, setToast] = useState<{ text: string; bad?: boolean } | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [cleanDays, setCleanDays] = useState<number>(30);
  const now = Date.now();
  const seq = useRef(0);

  const load = useCallback(async (force: boolean) => {
    const my = ++seq.current;
    setLoading(true);
    try {
      const d = await api.tailnetStatus(force);
      if (my === seq.current) setData(d);
    } catch (e) {
      if (my === seq.current) setData({ backendState: '', version: '', tailnet: '', self: null, peers: [], error: errText(e) });
    } finally {
      if (my === seq.current) setLoading(false);
    }
  }, []);

  const loadAdmin = useCallback(async () => {
    setAdminLoading(true);
    try {
      setAdmin(await api.tailnetAdmin());
    } catch (e) {
      setAdmin({ loggedIn: true, machines: [], consoleUrl: 'https://login.tailscale.com/admin/machines', error: errText(e) });
    } finally {
      setAdminLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open) void load(false);
  }, [open, load]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), toast.bad ? 6000 : 2500);
    return () => clearTimeout(t);
  }, [toast]);

  useLayoutEffect(() => {
    if (!open || window.matchMedia?.('(max-width: 600px)').matches) {
      setAnchorPos(null);
      return;
    }
    const trigger = document.querySelector<HTMLElement>('[data-toolbox-trigger]');
    const r = trigger?.getBoundingClientRect();
    if (!r || (r.width === 0 && r.height === 0)) {
      setAnchorPos(null);
      return;
    }
    setAnchorPos({ top: Math.round(r.bottom + 6), right: Math.max(12, Math.round(window.innerWidth - r.right)) });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as HTMLElement | null;
      if (!t || panelRef.current?.contains(t)) return;
      if (t.closest('[data-toolbox-trigger]') || t.closest('cosyee-titlebar') || t.closest('.cz-shell__expand')) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      if (confirm) setConfirm(null);
      else if (renaming) setRenaming(null);
      else onClose();
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, onClose, confirm, renaming]);

  const run = useCallback(
    async (key: string, fn: () => Promise<string | void>, after?: () => Promise<void>) => {
      setBusy(key);
      try {
        const msg = await fn();
        if (msg) setToast({ text: msg });
        await after?.();
      } catch (e) {
        setToast({ text: errText(e), bad: true });
      } finally {
        setBusy(null);
      }
    },
    [],
  );

  const copy = (text: string, what: string) => {
    void copyText(text).then((ok) => setToast(ok ? { text: `已复制${what}` } : { text: '复制失败', bad: true }));
  };

  const openConsole = () => {
    const url = admin?.consoleUrl ?? 'https://login.tailscale.com/admin/machines';
    const ev = new CustomEvent<BrowserOpenDetail>(BROWSER_OPEN_EVENT, { detail: { url }, cancelable: true });
    if (window.dispatchEvent(ev)) window.open(url, '_blank', 'noopener');
  };

  const machines = admin?.loggedIn ? admin.machines : [];
  const stale = useMemo(() => staleMachines(machines, cleanDays, now), [machines, cleanDays, now]);
  const nodes = data ? [...(data.self ? [data.self] : []), ...data.peers] : [];

  const doDelete = (items: TailnetAdminMachine[]) =>
    run('admin-delete', async () => {
      const r = await api.tailnetAdminDelete(items.map((m) => m.id));
      setConfirm(null);
      if (r.failed) {
        const name = items.find((m) => m.id === r.failed!.id)?.name ?? r.failed.id;
        throw new Error(`已删除 ${r.done.length} 台；${name} 删除失败：${r.failed.error}`);
      }
      return `已删除 ${r.done.length} 台机器`;
    }, async () => {
      await loadAdmin();
      await load(true);
    });

  const saveRename = (node: TailnetNode, machine: TailnetAdminMachine | undefined) => {
    if (!renaming) return;
    const name = renaming.value.trim();
    if (!HOSTNAME_RE.test(name)) {
      setToast({ text: '名称只能用字母、数字和 -，1 到 63 位，首尾不能是 -', bad: true });
      return;
    }
    const target = node.self ? 'self' : node.ip;
    void run(`rename-${node.id}`, async () => {
      if (node.self || node.cosyee) await api.tailnetRename(target, name);
      else if (machine) await api.tailnetAdminRename(machine.id, name);
      else throw new Error('这台机器没有装 Cosyee，需要先连接后台才能改名');
      setRenaming(null);
      return '已改名，几秒后生效';
    }, () => load(true));
  };

  const renderNode = (node: TailnetNode) => {
    const key = node.id;
    const isOpen = expanded === key;
    const machine = matchMachine(node, machines);
    const target = node.self ? 'self' : node.ip;
    const remote = node.self || !!node.cosyee;
    const relayOn = node.cosyee?.relayPort != null && node.cosyee.relayPort > 0;
    const sub = [
      node.self ? '本机' : node.online ? '在线' : `离线${node.lastSeen ? ` · ${ago(node.lastSeen, now)}` : ''}`,
      node.os,
      node.ip,
    ].filter(Boolean).join(' · ');
    const expiry = node.expired
      ? 'key 已过期'
      : !machine?.keyExpiryDisabled && node.keyExpiry && Date.parse(node.keyExpiry) - now < 14 * DAY
        ? 'key 快到期'
        : '';
    return (
      <li key={key} className={`cz-tn-node${isOpen ? ' is-open' : ''}`}>
        <button type="button" className="cz-tn-node__row" onClick={() => setExpanded(isOpen ? null : key)} aria-expanded={isOpen}>
          <span className={`cz-tn-dot${node.online ? ' is-on' : ''}`} aria-hidden="true" />
          <span className="cz-tn-node__main">
            <span className="cz-tn-node__name">
              {node.name}
              {node.cosyee && <span className="cz-tn-tag">Cosyee</span>}
              {relayOn && <span className="cz-tn-tag is-accent">中继</span>}
            </span>
            <span className="cz-tn-node__sub">{sub}</span>
          </span>
          {expiry && <span className="cz-tn-warn">{expiry}</span>}
          <Icon name="chevron-down" size={14} className="cz-tn-node__chev" />
        </button>
        {isOpen && (
          <div className="cz-tn-node__actions">
            {renaming?.key === key ? (
              <form
                className="cz-tn-rename"
                onSubmit={(e) => {
                  e.preventDefault();
                  saveRename(node, machine);
                }}
              >
                <input
                  autoFocus
                  value={renaming.value}
                  onChange={(e) => setRenaming({ key, value: e.target.value })}
                  maxLength={63}
                  spellCheck={false}
                  aria-label="新名称"
                />
                <button type="submit" className="cz-tn-btn is-primary" disabled={busy !== null}>保存</button>
                <button type="button" className="cz-tn-btn" onClick={() => setRenaming(null)}>取消</button>
              </form>
            ) : (
              <>
                <div className="cz-tn-chips">
                  <button type="button" className="cz-tn-chip" onClick={() => copy(node.ip, ' IP')} disabled={!node.ip}>复制 IP</button>
                  <button type="button" className="cz-tn-chip" onClick={() => copy(node.dns, ' MagicDNS 名')} disabled={!node.dns}>复制域名</button>
                  <button type="button" className="cz-tn-chip" onClick={() => copy(`ssh ${node.dns || node.ip}`, ' ssh 命令')}>复制 ssh</button>
                </div>
                <div className="cz-tn-chips">
                  {(remote || machine) && (
                    <button type="button" className="cz-tn-chip" onClick={() => setRenaming({ key, value: node.hostName || node.name })}>改名</button>
                  )}
                  {remote && (
                    <button
                      type="button"
                      className="cz-tn-chip"
                      disabled={busy !== null}
                      onClick={() => run(`restart-${key}`, async () => {
                        await api.tailnetRestart(target);
                        return node.self ? '正在重连，连接会断开几秒' : '已让对方重连';
                      }, () => new Promise((r) => setTimeout(r, 4000)).then(() => load(true)))}
                    >
                      {busy === `restart-${key}` ? '重连中…' : '重连'}
                    </button>
                  )}
                  {machine && (
                    <button
                      type="button"
                      className="cz-tn-chip"
                      disabled={busy !== null}
                      onClick={() => run(`expiry-${key}`, async () => {
                        await api.tailnetAdminKeyExpiry(machine.id, !machine.keyExpiryDisabled);
                        return machine.keyExpiryDisabled ? '已恢复 key 过期' : '已关闭 key 过期';
                      }, loadAdmin)}
                    >
                      {machine.keyExpiryDisabled ? '恢复 key 过期' : '关闭 key 过期'}
                    </button>
                  )}
                  {machine && !node.self && (
                    <button type="button" className="cz-tn-chip is-danger" disabled={busy !== null} onClick={() => setConfirm({ title: '删除这台机器', items: [machine] })}>删除</button>
                  )}
                </div>
                {remote && (
                  <div className="cz-tn-relay">
                    <span>
                      设为对端中继
                      <span className="cz-tn-hint">其他节点打洞失败时经这台中转（UDP 41642），并在访问策略里加 grant</span>
                    </span>
                    <MiniSwitch
                      checked={relayOn}
                      disabled={busy !== null}
                      onChange={(on) => run(`relay-${key}`, async () => {
                        const r = await api.tailnetRelay(target, on);
                        if (r.grant && !r.grant.ok) throw new Error(`节点已${on ? '开启' : '关闭'}中继，访问策略没改成：${r.grant.error ?? ''}`);
                        if (!r.grant) return `节点已${on ? '开启' : '关闭'}中继；连接后台后可自动修改访问策略`;
                        return on ? '已设为对端中继' : '已取消对端中继';
                      }, () => load(true))}
                      label="设为对端中继"
                    />
                  </div>
                )}
                {!remote && !node.self && node.online && (
                  <div className="cz-tn-hint">这台机器没有装 Cosyee 客户端，只能复制地址{machine ? '或在后台管理' : ''}。</div>
                )}
              </>
            )}
          </div>
        )}
      </li>
    );
  };

  if (!mounted) return null;

  const subtitle = data?.error
    ? data.error
    : data
      ? [data.tailnet, data.backendState === 'Running' ? `${data.peers.length + (data.self ? 1 : 0)} 台机器` : data.backendState, data.version && `v${data.version.split('-')[0]}`].filter(Boolean).join(' · ')
      : '读取中…';

  return createPortal(
    <div
      ref={panelRef}
      className={`cz-tn-pop${leaving ? ' is-leaving' : ''}`}
      role="dialog"
      aria-label="Tailscale"
      style={anchorPos ? { top: anchorPos.top, right: anchorPos.right } : undefined}
      {...inertLeaving(leaving)}
    >
      <div className="cz-tn-head">
        <span className="cz-tn-head__ic"><Icon name="tailnet" size={18} /></span>
        <div className="cz-tn-head__info">
          <div className="cz-tn-head__title">Tailscale</div>
          <div className={`cz-tn-head__sub${data?.error ? ' is-bad' : ''}`} title={subtitle}>{subtitle}</div>
        </div>
        <button type="button" className="cz-tn-icon-btn" onClick={() => void load(true)} disabled={loading} title="刷新" aria-label="刷新">
          <Icon name="refresh" size={15} className={loading ? 'cz-tn-spin' : undefined} />
        </button>
        <button type="button" className="cz-tn-icon-btn cz-tn-close-narrow" onClick={onClose} title="关闭" aria-label="关闭 Tailscale">
          <Icon name="close" size={16} />
        </button>
      </div>

      <div className="cz-tn-body">
        {data?.error && <div className="cz-tn-empty">读不到本机的 Tailscale。先在客户端的「Tailscale」组件里安装并登录系统级 Tailscale。</div>}
        {nodes.length > 0 && <ul className="cz-tn-list">{nodes.map(renderNode)}</ul>}

        <section className="cz-tn-admin">
          <div className="cz-tn-admin__head">
            <span className="cz-tn-admin__title">后台管理</span>
            {admin?.loggedIn && !admin.error && <span className="cz-tn-hint">已连接 · {admin.machines.length} 台</span>}
            <span className="cz-tn-grow" />
            <button type="button" className="cz-tn-btn" onClick={() => void loadAdmin()} disabled={adminLoading}>
              {adminLoading ? '连接中…' : admin ? '重新读取' : '连接后台'}
            </button>
          </div>
          {!admin && <div className="cz-tn-hint">删除机器、关闭 key 过期、清理离线节点要用内置浏览器里已登录的 Tailscale 后台。</div>}
          {admin && !admin.loggedIn && (
            <div className="cz-tn-hint">
              内置浏览器里还没有登录 Tailscale 后台。
              <button type="button" className="cz-tn-link" onClick={openConsole}>在内置浏览器里登录</button>，登录后点「重新读取」。
            </div>
          )}
          {admin?.error && (
            <div className="cz-tn-hint is-bad">
              后台请求失败：{admin.error}。可以 <button type="button" className="cz-tn-link" onClick={openConsole}>打开后台页</button> 手动处理。
            </div>
          )}
          {admin?.loggedIn && !admin.error && (
            <div className="cz-tn-clean">
              <span>清理离线超过</span>
              <select value={cleanDays} onChange={(e) => setCleanDays(Number(e.target.value))} aria-label="离线天数">
                {CLEAN_DAYS.map((d) => <option key={d} value={d}>{d} 天</option>)}
              </select>
              <span>的机器</span>
              <span className="cz-tn-grow" />
              <button
                type="button"
                className="cz-tn-btn is-danger"
                disabled={stale.length === 0 || busy !== null}
                onClick={() => setConfirm({ title: `删除离线超过 ${cleanDays} 天的机器`, items: stale })}
              >
                {stale.length ? `查看 ${stale.length} 台` : '没有'}
              </button>
            </div>
          )}
        </section>
      </div>

      {confirm && (
        <div className="cz-tn-confirm" role="alertdialog" aria-label={confirm.title}>
          <div className="cz-tn-confirm__title">{confirm.title}</div>
          <div className="cz-tn-hint">以下机器会从 tailnet 里移除，需要重新登录才能再加入：</div>
          <ul className="cz-tn-confirm__list">
            {confirm.items.map((m) => (
              <li key={m.id}>
                <span>{m.name}</span>
                <span className="cz-tn-hint">{[m.os, m.addresses[0], m.lastSeen && `最后在线 ${ago(m.lastSeen, now)}`].filter(Boolean).join(' · ')}</span>
              </li>
            ))}
          </ul>
          <div className="cz-tn-confirm__btns">
            <button type="button" className="cz-tn-btn" onClick={() => setConfirm(null)} disabled={busy === 'admin-delete'}>取消</button>
            <button type="button" className="cz-tn-btn is-danger-solid" onClick={() => void doDelete(confirm.items)} disabled={busy === 'admin-delete'}>
              {busy === 'admin-delete' ? '删除中…' : `删除 ${confirm.items.length} 台`}
            </button>
          </div>
        </div>
      )}

      {toast && <div className={`cz-tn-toast${toast.bad ? ' is-bad' : ''}`} role="status">{toast.text}</div>}
    </div>,
    document.body,
  );
}
