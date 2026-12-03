// 工具箱「Tailscale」面板：使用官方 OAuth API v2 管理 tailnet 设备、凭据、清理离线设备与生成授权密钥。
// 未配置凭据时仍显示本地 tailscale status 设备列表（仅允许本机改名与复制地址），顶部提供填入 OAuth 客户端入口。
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import QRCode from 'qrcode';
import type {
  TailnetAuthKey,
  TailnetAuthKeyInput,
  TailnetCredInfo,
  TailnetCredInput,
  TailnetDevice,
  TailnetDeviceList,
  TailnetPruneResult,
} from '@cosyee/shared';
import { api } from '../../core/api';
import { copyText } from '../../core/browser';
import { startVisibleInterval } from '../../core/visibility';
import { Icon } from '../icons/Icon';
import { inertLeaving, useAlwaysPresence } from '../twofa/motion';
import './TailnetPanel.css';

export interface TailnetPanelClient {
  tailnetCred: () => Promise<TailnetCredInfo>;
  tailnetSaveCred: (input: TailnetCredInput) => Promise<TailnetCredInfo>;
  tailnetClearCred: () => Promise<{ ok: true }>;
  tailnetDevices: (force?: boolean) => Promise<TailnetDeviceList>;
  tailnetDeleteDevice: (id: string) => Promise<{ ok: true }>;
  tailnetRenameDevice: (id: string, name: string) => Promise<{ ok: true }>;
  tailnetSetKeyExpiry: (id: string, disabled: boolean) => Promise<{ ok: true }>;
  tailnetPruneDevices: (days: number) => Promise<TailnetPruneResult>;
  tailnetCreateAuthKey: (input?: TailnetAuthKeyInput) => Promise<TailnetAuthKey>;
}

export interface TailnetPanelProps {
  open: boolean;
  onClose: () => void;
  /** 新开会话并发送提示词（用于「让 AI 配置」；内联预览等无回调场景不显示按钮） */
  onStartInNewSession?: (text: string) => void;
  /** 内联模式（供 dev 预览页并排展示，不走 fixed Portal） */
  inline?: boolean;
  /** 自定义数据源（测试 / dev 预览用），默认走 api */
  client?: TailnetPanelClient;
  /** 未配置态是否默认展开凭据表单（dev 预览用） */
  defaultCredFormOpen?: boolean;
}

export type TailnetFilter = 'all' | 'off' | 'up' | 'exp';

const HOSTNAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const DAY = 86_400_000;
const EXPIRY_WARN_DAYS = 14;
const PRUNE_DAYS = 30;
const CRED_POLL_MS = 4_000;
const AI_SETUP_PROMPT =
  '/cosyee:toolkit 配置 Tailscale OAuth 凭据：用内置浏览器在 Tailscale 后台创建并保存（devices:core + auth_keys，tag:cosyee）';

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function expiringLabel(d: TailnetDevice, now: number): string | null {
  if (d.expired) return '已过期';
  if (d.keyExpiryDisabled || !d.keyExpiry) return null;
  const ms = Date.parse(d.keyExpiry) - now;
  if (!Number.isFinite(ms) || ms >= EXPIRY_WARN_DAYS * DAY) return null;
  if (ms <= 0) return '已过期';
  const days = Math.max(1, Math.ceil(ms / DAY));
  return `${days} 天后过期`;
}

export function isDeviceExpiring(d: TailnetDevice, now: number): boolean {
  return expiringLabel(d, now) !== null;
}

export function staleDevices(devices: TailnetDevice[], days: number, now: number): TailnetDevice[] {
  return devices.filter((d) => !d.self && !d.online && !!d.lastSeen && now - Date.parse(d.lastSeen) > days * DAY);
}

export function filterDevices(devices: TailnetDevice[], filter: TailnetFilter, now: number): TailnetDevice[] {
  if (filter === 'all') return devices;
  if (filter === 'off') return devices.filter((d) => !d.online);
  if (filter === 'up') return devices.filter((d) => d.updateAvailable === true);
  return devices.filter((d) => isDeviceExpiring(d, now));
}

export function ago(iso: string | null, now: number): string {
  if (!iso) return '';
  const ms = now - Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  if (ms < 60_000) return '刚刚';
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)} 分钟前`;
  if (ms < DAY) return `${Math.floor(ms / 3_600_000)} 小时前`;
  return `${Math.floor(ms / DAY)} 天前`;
}

export function offlineText(iso: string | null, now: number): string {
  if (!iso) return '离线';
  const ms = now - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 60_000) return '刚刚离线';
  if (ms < 3_600_000) return `离线 ${Math.floor(ms / 60_000)} 分钟`;
  if (ms < DAY) return `离线 ${Math.floor(ms / 3_600_000)} 小时`;
  return `离线 ${Math.floor(ms / DAY)} 天`;
}

export function formatVersion(v: string): string {
  if (!v) return '';
  return `v${v.replace(/^v/, '').split('-')[0]}`;
}

export function parseTags(raw: string): string[] {
  return raw
    .split(/[\s,，]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => (s.startsWith('tag:') ? s : `tag:${s}`));
}

const defaultClient: TailnetPanelClient = api;

export default function TailnetPanel({
  open,
  onClose,
  onStartInNewSession,
  inline = false,
  client = defaultClient,
  defaultCredFormOpen = false,
}: TailnetPanelProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const { mounted, leaving } = useAlwaysPresence(inline || open, panelRef, 130);
  const [anchorPos, setAnchorPos] = useState<{ top: number; right: number } | null>(null);

  const [cred, setCred] = useState<TailnetCredInfo | null>(null);
  const [data, setData] = useState<TailnetDeviceList | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const [filter, setFilter] = useState<TailnetFilter>('all');
  const [menuId, setMenuId] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<{ id: string; value: string } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<TailnetDevice | null>(null);

  // OAuth 凭据表单（未配置时默认收起为一行入口，或由 defaultCredFormOpen 展开；已配置时可更换/清除）
  const [credFormOpen, setCredFormOpen] = useState(defaultCredFormOpen);
  const [credManageOpen, setCredManageOpen] = useState(false);
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [credTags, setCredTags] = useState('tag:cosyee');

  // 添加设备（生成授权密钥）
  const [addOpen, setAddOpen] = useState(false);
  const [authTags, setAuthTags] = useState('tag:cosyee');
  const [authReusable, setAuthReusable] = useState(false);
  const [authPreauth, setAuthPreauth] = useState(true);
  const [authKey, setAuthKey] = useState<TailnetAuthKey | null>(null);
  const [qrSvgUrl, setQrSvgUrl] = useState<string | null>(null);

  const now = Date.now();
  const seq = useRef(0);

  const load = useCallback(
    async (force: boolean) => {
      const my = ++seq.current;
      setLoading(true);
      try {
        const [c, d] = await Promise.all([client.tailnetCred(), client.tailnetDevices(force)]);
        if (my !== seq.current) return;
        setCred(c);
        setData(d);
        setError(d.error || null);
        const tagStr = c.tags.length ? c.tags.join(', ') : 'tag:cosyee';
        setCredTags((prev) => (prev === 'tag:cosyee' ? tagStr : prev));
        setAuthTags((prev) => (prev === 'tag:cosyee' ? tagStr : prev));
      } catch (e) {
        if (my !== seq.current) return;
        setError(errText(e));
      } finally {
        if (my === seq.current) setLoading(false);
      }
    },
    [client],
  );

  const managed = Boolean(cred?.configured || data?.managed);

  useEffect(() => {
    if (inline || open) void load(false);
  }, [inline, open, load]);

  // 面板可见且尚未配置凭据时，定期轮询凭据状态；AI 在会话中写入凭据后自动刷新并停止轮询
  useEffect(() => {
    if (!(inline || open) || managed) return;
    let cancelled = false;
    let inFlight = false;
    const stop = startVisibleInterval(() => {
      if (cancelled || inFlight) return;
      inFlight = true;
      void client
        .tailnetCred()
        .then((info) => {
          if (cancelled || !info.configured) return;
          stop();
          setCred(info);
          setCredFormOpen(false);
          void load(true);
        })
        .catch(() => {
          // 轮询静默忽略偶发错误
        })
        .finally(() => {
          inFlight = false;
        });
    }, CRED_POLL_MS);
    return () => {
      cancelled = true;
      stop();
    };
  }, [inline, open, managed, client, load]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 2600);
    return () => clearTimeout(t);
  }, [toast]);

  // 为授权命令生成矢量二维码（使用项目已有 qrcode 依赖，不依赖 canvas）
  useEffect(() => {
    if (!authKey?.command) {
      setQrSvgUrl(null);
      return;
    }
    let cancelled = false;
    void QRCode.toString(authKey.command, { type: 'svg', margin: 1, width: 148 })
      .then((svg) => {
        if (!cancelled) setQrSvgUrl(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`);
      })
      .catch(() => {
        if (!cancelled) setQrSvgUrl(null);
      });
    return () => {
      cancelled = true;
    };
  }, [authKey]);

  useLayoutEffect(() => {
    if (inline || !open || window.matchMedia?.('(max-width: 600px)').matches) {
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
  }, [inline, open]);

  useEffect(() => {
    if (!open && !inline) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as HTMLElement | null;
      if (!t) return;
      if (menuId && !t.closest('.cz-tn-menu') && !t.closest('.cz-tn-more-btn')) {
        setMenuId(null);
      }
      if (inline) return;
      if (panelRef.current?.contains(t)) return;
      if (t.closest('[data-toolbox-trigger]') || t.closest('cosyee-titlebar') || t.closest('.cz-shell__expand')) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      if (confirmDelete) setConfirmDelete(null);
      else if (menuId) setMenuId(null);
      else if (renaming) setRenaming(null);
      else if (addOpen) setAddOpen(false);
      else if (credManageOpen) setCredManageOpen(false);
      else if (!inline) onClose();
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, inline, onClose, confirmDelete, menuId, renaming, addOpen, credManageOpen]);

  const run = useCallback(async (key: string, fn: () => Promise<string | void>, after?: () => Promise<void>) => {
    setBusy(key);
    setError(null);
    try {
      const msg = await fn();
      if (msg) setToast(msg);
      await after?.();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(null);
    }
  }, []);

  const copy = (text: string, what: string) => {
    void copyText(text).then((ok) => {
      if (ok) setToast(`已复制${what}`);
      else setError(`复制${what}失败`);
    });
  };

  const devices = data?.devices ?? [];
  const onlineCount = useMemo(() => devices.filter((d) => d.online).length, [devices]);
  const totalCount = devices.length;
  const counts = useMemo(
    () => ({
      all: totalCount,
      off: devices.filter((d) => !d.online).length,
      up: devices.filter((d) => d.updateAvailable === true).length,
      exp: devices.filter((d) => isDeviceExpiring(d, now)).length,
    }),
    [devices, totalCount, now],
  );
  const filtered = useMemo(() => filterDevices(devices, filter, now), [devices, filter, now]);
  const stale = useMemo(() => staleDevices(devices, PRUNE_DAYS, now), [devices, now]);

  const saveCred = (e: React.FormEvent) => {
    e.preventDefault();
    const id = clientId.trim();
    const secret = clientSecret.trim();
    if (!id || !secret) {
      setError('请填写 Client ID 和 Client Secret');
      return;
    }
    const tags = parseTags(credTags);
    void run(
      'save-cred',
      async () => {
        const info = await client.tailnetSaveCred({
          clientId: id,
          clientSecret: secret,
          tags: tags.length ? tags : undefined,
        });
        setCred(info);
        setClientId('');
        setClientSecret('');
        setCredFormOpen(false);
        setCredManageOpen(false);
        setAuthTags(info.tags.length ? info.tags.join(', ') : 'tag:cosyee');
        return 'OAuth 凭据已验证并保存';
      },
      () => load(true),
    );
  };

  const clearCred = () => {
    void run(
      'clear-cred',
      async () => {
        await client.tailnetClearCred();
        setCred({ configured: false, clientIdHint: '', tags: ['tag:cosyee'] });
        setCredManageOpen(false);
        setAddOpen(false);
        setAuthKey(null);
        return '已清除 OAuth 凭据';
      },
      () => load(true),
    );
  };

  const saveRename = (device: TailnetDevice) => {
    if (!renaming) return;
    const name = renaming.value.trim();
    if (!HOSTNAME_RE.test(name)) {
      setError('名称只能用字母、数字和 -，1 到 63 位，首尾不能是 -');
      return;
    }
    const targetId = device.self ? 'self' : device.id;
    void run(
      `rename-${device.id}`,
      async () => {
        await client.tailnetRenameDevice(targetId, name);
        setRenaming(null);
        return '已改名';
      },
      () => load(true),
    );
  };

  const toggleKeyExpiry = (device: TailnetDevice) => {
    setMenuId(null);
    const nextDisabled = !device.keyExpiryDisabled;
    void run(
      `expiry-${device.id}`,
      async () => {
        await client.tailnetSetKeyExpiry(device.id, nextDisabled);
        return nextDisabled ? '已关闭密钥过期' : '已恢复密钥过期';
      },
      () => load(true),
    );
  };

  const doDelete = (device: TailnetDevice) => {
    void run(
      'delete',
      async () => {
        await client.tailnetDeleteDevice(device.id);
        setConfirmDelete(null);
        return `已删除 ${device.name}`;
      },
      () => load(true),
    );
  };

  const doPrune = () => {
    void run(
      'prune',
      async () => {
        const r = await client.tailnetPruneDevices(PRUNE_DAYS);
        if (r.failed.length > 0) {
          const detail = r.failed.map((f) => `${f.name}：${f.error}`).join('；');
          throw new Error(`已清理 ${r.deleted.length} 台，${r.failed.length} 台失败（${detail}）`);
        }
        if (r.deleted.length === 0) return `没有离线超过 ${PRUNE_DAYS} 天的设备`;
        return `已清理 ${r.deleted.length} 台离线设备`;
      },
      () => load(true),
    );
  };

  const createAuthKey = (e: React.FormEvent) => {
    e.preventDefault();
    const tags = parseTags(authTags);
    void run('auth-key', async () => {
      const res = await client.tailnetCreateAuthKey({
        tags: tags.length ? tags : undefined,
        reusable: authReusable,
        preauthorized: authPreauth,
      });
      setAuthKey(res);
      return '已生成授权密钥';
    });
  };

  if (!mounted) return null;

  const onlinePct = totalCount > 0 ? (onlineCount / totalCount) * 100 : 0;
  const offlinePct = totalCount > 0 ? ((totalCount - onlineCount) / totalCount) * 100 : 0;
  const tailnetName = data?.tailnet || (loading ? '读取中…' : 'Tailscale');

  const panelContent = (
    <div
      ref={panelRef}
      className={`cz-tn-pop cz-tn-v2${inline ? ' is-inline' : ''}${leaving ? ' is-leaving' : ''}`}
      role={inline ? 'region' : 'dialog'}
      aria-label="Tailscale"
      style={!inline && anchorPos ? { top: anchorPos.top, right: anchorPos.right } : undefined}
      {...inertLeaving(leaving)}
    >
      {/* 头部：30px 等宽大数字 + tailnet 名 + 添加设备 + 刷新 */}
      <div className="cz-tn-phead">
        <div className="cz-tn-phead__stat">
          <div className="cz-tn-big">
            {data ? onlineCount : '—'}
            <small> / {data ? totalCount : '—'} 在线</small>
          </div>
          <div className="cz-tn-sub" title={tailnetName}>
            {tailnetName}
          </div>
        </div>
        <div className="cz-tn-phead__acts">
          {managed && (
            <button
              type="button"
              className="cz-tn-btn is-accent"
              onClick={() => {
                setAddOpen((v) => !v);
                setCredManageOpen(false);
                setMenuId(null);
              }}
              aria-expanded={addOpen}
            >
              <Icon name="plus" size={14} />
              <span>添加设备</span>
            </button>
          )}
          <button
            type="button"
            className="cz-tn-icon-btn"
            onClick={() => void load(true)}
            disabled={loading}
            title="刷新"
            aria-label="刷新"
          >
            <Icon name="refresh" size={15} className={loading ? 'cz-tn-spin' : undefined} />
          </button>
          {!inline && (
            <button
              type="button"
              className="cz-tn-icon-btn cz-tn-close-narrow"
              onClick={onClose}
              title="关闭"
              aria-label="关闭 Tailscale"
            >
              <Icon name="close" size={16} />
            </button>
          )}
        </div>
      </div>

      {/* 在线占比细条 */}
      <div className="cz-tn-bar" aria-hidden="true">
        <i className="is-ok" style={{ width: `${onlinePct}%` }} />
        <i className="is-off" style={{ width: `${offlinePct}%` }} />
      </div>

      {/* 统一错误行：全面板错误只在顶部一行显示 */}
      {error && (
        <div className="cz-tn-err" role="alert">
          <Icon name="alert" size={14} className="cz-tn-err__ic" />
          <span className="cz-tn-err__text" title={error}>
            {error}
          </span>
          <button type="button" className="cz-tn-err__close" onClick={() => setError(null)} aria-label="关闭错误提示">
            <Icon name="close" size={12} />
          </button>
        </div>
      )}

      <div className="cz-tn-body cz-tn-v2__body">
        {/* 未配置凭据：顶部一行「填入 OAuth 客户端」，可展开表单；有会话回调时右侧提供「让 AI 配置」 */}
        {!managed && (
          <section className="cz-tn-cred-wrap">
            <div className="cz-tn-cred-row">
              <button
                type="button"
                className={`cz-tn-cred-bar${credFormOpen ? ' is-open' : ''}`}
                onClick={() => setCredFormOpen((v) => !v)}
                aria-expanded={credFormOpen}
              >
                <Icon name="key" size={14} className="cz-tn-cred-bar__ic" />
                <span className="cz-tn-cred-bar__title">填入 OAuth 客户端</span>
                <span className="cz-tn-cred-bar__sub">devices:core · auth_keys</span>
                <Icon name="chevron-right" size={14} className="cz-tn-cred-bar__chev" />
              </button>
              {onStartInNewSession && (
                <button
                  type="button"
                  className="cz-tn-btn is-accent cz-tn-cred-ai"
                  onClick={() => {
                    onStartInNewSession(AI_SETUP_PROMPT);
                    onClose();
                  }}
                >
                  让 AI 配置
                </button>
              )}
            </div>
            {credFormOpen && (
              <form className="cz-tn-cred" onSubmit={saveCred}>
                <div className="cz-tn-cred__title">连接管理权限</div>
                <div className="cz-tn-cred__hint">
                  填入 Tailscale OAuth 客户端后，可在这里改名、删除、生成授权密钥。所需权限：
                  <code>devices:core</code>、<code>auth_keys</code>。凭据只保存在本机。
                  {onStartInNewSession && '也可以点「让 AI 配置」，登录 Tailscale 后自动创建并填好。'}
                </div>
                <label className="cz-tn-field">
                  <span>Client ID</span>
                  <input
                    value={clientId}
                    onChange={(e) => setClientId(e.target.value)}
                    placeholder="k123ABC…"
                    autoComplete="off"
                    spellCheck={false}
                  />
                </label>
                <label className="cz-tn-field">
                  <span>Client Secret</span>
                  <input
                    type="password"
                    value={clientSecret}
                    onChange={(e) => setClientSecret(e.target.value)}
                    placeholder="tskey-client-…"
                    autoComplete="off"
                    spellCheck={false}
                  />
                </label>
                <label className="cz-tn-field">
                  <span>默认标签（可选）</span>
                  <input
                    value={credTags}
                    onChange={(e) => setCredTags(e.target.value)}
                    placeholder="tag:cosyee"
                    autoComplete="off"
                    spellCheck={false}
                  />
                </label>
                <div className="cz-tn-cred__acts">
                  <button type="submit" className="cz-tn-btn is-accent" disabled={busy === 'save-cred'}>
                    {busy === 'save-cred' ? '验证中…' : '保存并验证'}
                  </button>
                  <button type="button" className="cz-tn-btn is-ghost" onClick={() => setCredFormOpen(false)}>
                    收起
                  </button>
                </div>
              </form>
            )}
          </section>
        )}

        {/* 已配置时：更换 / 清除凭据面板 */}
        {managed && credManageOpen && (
          <section className="cz-tn-cred">
            <div className="cz-tn-cred__head">
              <span className="cz-tn-cred__title">OAuth 凭据</span>
              <button
                type="button"
                className="cz-tn-icon-btn"
                onClick={() => {
                  setCredManageOpen(false);
                  setCredFormOpen(false);
                }}
                aria-label="收起凭据管理"
              >
                <Icon name="close" size={13} />
              </button>
            </div>
            <div className="cz-tn-cred__hint">
              已配置客户端 <code>{cred?.clientIdHint || '已保存'}</code> · 默认标签{' '}
              <code>{(cred?.tags.length ? cred.tags : ['tag:cosyee']).join(', ')}</code>
            </div>
            {!credFormOpen ? (
              <div className="cz-tn-cred__acts">
                <button type="button" className="cz-tn-btn" onClick={() => setCredFormOpen(true)}>
                  更换凭据
                </button>
                <button
                  type="button"
                  className="cz-tn-btn is-danger"
                  disabled={busy !== null}
                  onClick={clearCred}
                >
                  {busy === 'clear-cred' ? '清除中…' : '清除凭据'}
                </button>
              </div>
            ) : (
              <form onSubmit={saveCred}>
                <label className="cz-tn-field">
                  <span>新 Client ID</span>
                  <input
                    value={clientId}
                    onChange={(e) => setClientId(e.target.value)}
                    placeholder="k123ABC…"
                    autoComplete="off"
                    spellCheck={false}
                  />
                </label>
                <label className="cz-tn-field">
                  <span>新 Client Secret</span>
                  <input
                    type="password"
                    value={clientSecret}
                    onChange={(e) => setClientSecret(e.target.value)}
                    placeholder="tskey-client-…"
                    autoComplete="off"
                    spellCheck={false}
                  />
                </label>
                <label className="cz-tn-field">
                  <span>默认标签（可选）</span>
                  <input
                    value={credTags}
                    onChange={(e) => setCredTags(e.target.value)}
                    placeholder="tag:cosyee"
                    autoComplete="off"
                    spellCheck={false}
                  />
                </label>
                <div className="cz-tn-cred__acts">
                  <button type="submit" className="cz-tn-btn is-accent" disabled={busy === 'save-cred'}>
                    {busy === 'save-cred' ? '验证中…' : '保存并验证'}
                  </button>
                  <button type="button" className="cz-tn-btn is-ghost" onClick={() => setCredFormOpen(false)}>
                    取消
                  </button>
                </div>
              </form>
            )}
          </section>
        )}

        {/* 添加设备（生成授权密钥） */}
        {managed && addOpen && (
          <section className="cz-tn-cred cz-tn-add">
            <div className="cz-tn-cred__head">
              <span className="cz-tn-cred__title">添加设备 · 生成授权密钥</span>
              <button
                type="button"
                className="cz-tn-icon-btn"
                onClick={() => setAddOpen(false)}
                aria-label="关闭添加设备"
              >
                <Icon name="close" size={13} />
              </button>
            </div>
            <div className="cz-tn-cred__hint">
              通过 OAuth 生成的密钥必须带标签，加入的设备会归属标签（而非个人账号）。
            </div>
            <form onSubmit={createAuthKey}>
              <label className="cz-tn-field">
                <span>设备标签</span>
                <input
                  value={authTags}
                  onChange={(e) => setAuthTags(e.target.value)}
                  placeholder="tag:cosyee"
                  autoComplete="off"
                  spellCheck={false}
                />
              </label>
              <div className="cz-tn-checks">
                <label className="cz-tn-check">
                  <input
                    type="checkbox"
                    checked={authPreauth}
                    onChange={(e) => setAuthPreauth(e.target.checked)}
                  />
                  <span>预授权</span>
                </label>
                <label className="cz-tn-check">
                  <input
                    type="checkbox"
                    checked={authReusable}
                    onChange={(e) => setAuthReusable(e.target.checked)}
                  />
                  <span>可多次使用</span>
                </label>
              </div>
              <div className="cz-tn-cred__acts">
                <button type="submit" className="cz-tn-btn is-accent" disabled={busy === 'auth-key'}>
                  {busy === 'auth-key' ? '生成中…' : '生成授权密钥'}
                </button>
              </div>
            </form>
            {authKey && (
              <div className="cz-tn-auth-res">
                <div className="cz-tn-cmd">
                  <code>{authKey.command}</code>
                </div>
                <div className="cz-tn-cred__acts">
                  <button type="button" className="cz-tn-btn is-accent" onClick={() => copy(authKey.command, '加入命令')}>
                    <Icon name="copy" size={13} />
                    <span>复制命令</span>
                  </button>
                  <button type="button" className="cz-tn-btn" onClick={() => copy(authKey.key, '授权密钥')}>
                    复制密钥
                  </button>
                </div>
                {qrSvgUrl && (
                  <div className="cz-tn-qr">
                    <img src={qrSvgUrl} alt="加入命令二维码" width={132} height={132} />
                  </div>
                )}
              </div>
            )}
          </section>
        )}

        {/* 筛选芯片：全部 / 离线 / 可升级 / 即将过期 */}
        <div className="cz-tn-filters" role="group" aria-label="设备筛选">
          {(
            [
              ['all', '全部', counts.all],
              ['off', '离线', counts.off],
              ['up', '可升级', counts.up],
              ['exp', '即将过期', counts.exp],
            ] as const
          ).map(([k, label, c]) => (
            <button
              key={k}
              type="button"
              className={`cz-tn-fchip${filter === k ? ' is-on' : ''}${c === 0 ? ' is-dash' : ''}${k === 'up' && c > 0 ? ' is-warn' : ''}`}
              aria-pressed={filter === k}
              onClick={() => {
                setFilter(k);
                setMenuId(null);
              }}
            >
              <span>{label}</span>
              <span className="cz-tn-num">{c}</span>
            </button>
          ))}
        </div>

        {/* 设备列表 */}
        {filtered.length > 0 ? (
          <ul className="cz-tn-devs">
            {filtered.map((d, idx) => {
              const ip = d.addresses[0] ?? '';
              const exp = expiringLabel(d, now);
              const ver = formatVersion(d.clientVersion);
              const meta = [d.os, ip, d.online ? ver : offlineText(d.lastSeen, now)].filter(Boolean).join(' · ');
              const isRenaming = renaming?.id === d.id;
              const isMenuOpen = menuId === d.id;
              const flipUp = filtered.length >= 3 && idx >= filtered.length - 2;
              const canRename = managed || d.self;

              return (
                <li key={d.id} className={`cz-tn-dev${d.online ? '' : ' is-off'}${isMenuOpen ? ' is-menu-open' : ''}`}>
                  {isRenaming ? (
                    <form
                      className="cz-tn-rename cz-tn-dev__rename"
                      onSubmit={(e) => {
                        e.preventDefault();
                        saveRename(d);
                      }}
                    >
                      <input
                        autoFocus
                        value={renaming.value}
                        onChange={(e) => setRenaming({ id: d.id, value: e.target.value })}
                        maxLength={63}
                        spellCheck={false}
                        aria-label="新名称"
                      />
                      <button type="submit" className="cz-tn-btn is-accent" disabled={busy !== null}>
                        保存
                      </button>
                      <button type="button" className="cz-tn-btn" onClick={() => setRenaming(null)}>
                        取消
                      </button>
                    </form>
                  ) : (
                    <>
                      <span className={`cz-tn-sdot${d.online ? ' is-ok' : ' is-off'}`} aria-hidden="true" />
                      <div className="cz-tn-dev__info">
                        <div className="cz-tn-dev__name">
                          <span className="cz-tn-dev__title" title={d.name}>
                            {d.name}
                          </span>
                          {d.self && <span className="cz-tn-badge">本机</span>}
                          {exp && <span className="cz-tn-fchip is-warn is-mini">{exp}</span>}
                        </div>
                        <div className="cz-tn-dev__meta" title={meta}>
                          {meta}
                        </div>
                      </div>
                      {d.updateAvailable === true && <span className="cz-tn-fchip is-warn is-mini">有新版</span>}
                      <button
                        type="button"
                        className="cz-tn-icon-btn cz-tn-more-btn"
                        aria-label={`更多操作：${d.name}`}
                        aria-expanded={isMenuOpen}
                        onClick={() => setMenuId(isMenuOpen ? null : d.id)}
                      >
                        <Icon name="more" size={15} />
                      </button>
                      {isMenuOpen && (
                        <div className={`cz-tn-menu${flipUp ? ' is-up' : ''}`} role="menu">
                          {canRename && (
                            <button
                              type="button"
                              role="menuitem"
                              onClick={() => {
                                setMenuId(null);
                                setRenaming({ id: d.id, value: d.hostName || d.name });
                              }}
                            >
                              改名
                            </button>
                          )}
                          <button
                            type="button"
                            role="menuitem"
                            disabled={!ip}
                            onClick={() => {
                              setMenuId(null);
                              copy(ip, ' IP');
                            }}
                          >
                            复制 IP
                          </button>
                          <button
                            type="button"
                            role="menuitem"
                            disabled={!d.dnsName}
                            onClick={() => {
                              setMenuId(null);
                              copy(d.dnsName, ' MagicDNS 名');
                            }}
                          >
                            复制 MagicDNS 名
                          </button>
                          {managed && (
                            <>
                              <button
                                type="button"
                                role="menuitem"
                                disabled={busy !== null}
                                onClick={() => toggleKeyExpiry(d)}
                              >
                                {d.keyExpiryDisabled ? '恢复密钥过期' : '关闭密钥过期'}
                              </button>
                              {!d.self && (
                                <>
                                  <div className="cz-tn-menu__sep" />
                                  <button
                                    type="button"
                                    role="menuitem"
                                    className="is-danger"
                                    disabled={busy !== null}
                                    onClick={() => {
                                      setMenuId(null);
                                      setConfirmDelete(d);
                                    }}
                                  >
                                    删除设备
                                  </button>
                                </>
                              )}
                            </>
                          )}
                        </div>
                      )}
                    </>
                  )}
                </li>
              );
            })}
          </ul>
        ) : (
          !loading && <div className="cz-tn-empty">{totalCount === 0 ? '暂无设备' : '没有符合条件的设备'}</div>
        )}
      </div>

      {/* 底部：离线超过 30 天清理 + 凭据管理 */}
      {managed && (
        <div className="cz-tn-foot">
          <span className="cz-tn-foot__stat">
            离线超过 {PRUNE_DAYS} 天：<span className="cz-tn-num">{stale.length}</span> 台
          </span>
          <div className="cz-tn-foot__acts">
            <button
              type="button"
              className="cz-tn-btn is-ghost"
              disabled={stale.length === 0 || busy !== null}
              onClick={doPrune}
            >
              {busy === 'prune' ? '清理中…' : '清理'}
            </button>
            <button
              type="button"
              className="cz-tn-btn is-ghost"
              onClick={() => {
                setCredManageOpen((v) => !v);
                setCredFormOpen(false);
                setAddOpen(false);
                setMenuId(null);
              }}
            >
              凭据
            </button>
          </div>
        </div>
      )}

      {/* 删除设备二次确认 */}
      {confirmDelete && (
        <div className="cz-tn-confirm" role="alertdialog" aria-label={`删除 ${confirmDelete.name}`}>
          <div className="cz-tn-confirm__title">删除设备「{confirmDelete.name}」</div>
          <div className="cz-tn-hint">
            该设备会从 tailnet 中移除，需要重新登录才能加入。
            {[confirmDelete.os, confirmDelete.addresses[0]].filter(Boolean).join(' · ')}
          </div>
          <div className="cz-tn-confirm__btns">
            <button
              type="button"
              className="cz-tn-btn"
              onClick={() => setConfirmDelete(null)}
              disabled={busy === 'delete'}
            >
              取消
            </button>
            <button
              type="button"
              className="cz-tn-btn is-danger-solid"
              onClick={() => doDelete(confirmDelete)}
              disabled={busy === 'delete'}
            >
              {busy === 'delete' ? '删除中…' : '确认删除'}
            </button>
          </div>
        </div>
      )}

      {toast && (
        <div className="cz-tn-toast" role="status">
          {toast}
        </div>
      )}
    </div>
  );

  return inline ? panelContent : createPortal(panelContent, document.body);
}
