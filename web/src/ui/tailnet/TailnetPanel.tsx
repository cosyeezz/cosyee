// 工具箱「Tailscale」面板：使用官方 OAuth API v2 管理 tailnet 设备、凭据、清理离线设备与生成授权密钥。
// 未配置凭据时仍显示本地 tailscale status 设备列表（仅允许本机改名与复制地址），顶部提供填入 OAuth 客户端入口。
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import QRCode from 'qrcode';
import type {
  RemoteAction,
  RemoteCheck,
  RemoteCredentialInput,
  RemoteResult,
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
import AccessibilityGuide from './AccessibilityGuide';
import { inertLeaving, useAlwaysPresence } from '../twofa/motion';
import './TailnetPanel.css';

export type TailnetControllerState = 'stopped' | 'starting' | 'running' | 'needs_login' | 'error';

export interface TailnetControllerStatus {
  state: TailnetControllerState;
  connectingSecs: number | null;
  authUrl: string | null;
  error: string | null;
}

export type TailnetDeviceListWithController = TailnetDeviceList & {
  controller?: TailnetControllerStatus | null;
};

export interface TailnetPanelClient {
  tailnetCred: () => Promise<TailnetCredInfo>;
  tailnetSaveCred: (input: TailnetCredInput) => Promise<TailnetCredInfo>;
  tailnetClearCred: () => Promise<{ ok: true }>;
  tailnetDevices: (force?: boolean) => Promise<TailnetDeviceListWithController>;
  tailnetDeleteDevice: (id: string) => Promise<{ ok: true }>;
  tailnetRenameDevice: (id: string, name: string) => Promise<{ ok: true }>;
  tailnetSetKeyExpiry: (id: string, disabled: boolean) => Promise<{ ok: true }>;
  tailnetPruneDevices: (days: number) => Promise<TailnetPruneResult>;
  tailnetCreateAuthKey: (input?: TailnetAuthKeyInput) => Promise<TailnetAuthKey>;
  remoteCheck?: (nodeId: string) => Promise<RemoteCheck>;
  remoteSaveCredential?: (nodeId: string, input: RemoteCredentialInput) => Promise<RemoteResult>;
  remoteForgetCredential?: (nodeId: string) => Promise<RemoteResult>;
  remoteConnect?: (nodeId: string) => Promise<RemoteResult>;
  remoteAction?: (nodeId: string, action: RemoteAction) => Promise<RemoteResult>;
  remoteRdpUrl?: (nodeId: string) => string;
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
  /** 服务器下拉的远程连接图标转过来的请求：换一个对象就打开对应机器的远程连接卡片（有 guide 时直接显示授权引导） */
  remoteRequest?: { nodeId: string; name: string; guide?: string } | null;
}

export type TailnetFilter = 'all' | 'off' | 'up' | 'exp' | 'stale';

type BatchDeleteState = {
  devices: { id: string; name: string; ip: string }[];
  phase: 'ask' | 'run' | 'done';
  status: Record<string, 'wait' | 'ok' | 'fail'>;
  errors: Record<string, string>;
};

function Check({ on, part, dis }: { on?: boolean; part?: boolean; dis?: boolean }) {
  return (
    <span className={`cz-tn-ck${on ? ' is-on' : ''}${part ? ' is-part' : ''}${dis ? ' is-dis' : ''}`} aria-hidden="true">
      {!part && (
        <svg
          width="10"
          height="10"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M3.5 8.5l3 3 6-7" />
        </svg>
      )}
    </span>
  );
}

const HOSTNAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const DAY = 86_400_000;
const EXPIRY_WARN_DAYS = 14;
const PRUNE_DAYS = 30;
const CRED_POLL_MS = 4_000;
const REMOTE_JOB_POLL_MS = 2_000;
const CONTROLLER_LOGIN_AFTER_SECS = 10;
const AI_SETUP_PROMPT =
  '/cosyee:toolkit 配置 Tailscale OAuth 凭据：用内置浏览器在 Tailscale 后台创建并保存（devices:core + auth_keys，tag:cosyee）';

export function controllerAuthUrl(controller: TailnetControllerStatus | null | undefined): string | null {
  if (!controller) return null;
  const url = typeof controller.authUrl === 'string' ? controller.authUrl.trim() : '';
  if (!url || !/^https?:\/\//i.test(url)) return null;
  if (controller.state === 'needs_login') return url;
  if (
    controller.state === 'starting' &&
    typeof controller.connectingSecs === 'number' &&
    controller.connectingSecs >= CONTROLLER_LOGIN_AFTER_SECS
  ) {
    return url;
  }
  return null;
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

function remoteActionLabel(action: RemoteAction, clientName?: string | null): string {
  const name = clientName || '客户端';
  if (action === 'install-client') return `安装 ${name}`;
  if (action === 'update-client') return `更新 ${name}`;
  if (action === 'setup-ssh-key') return '配置密钥登录';
  if (action === 'tune-host') return '开启流畅度优化';
  return '安装 RustDesk';
}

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
  if (filter === 'stale') return staleDevices(devices, PRUNE_DAYS, now);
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
  remoteRequest = null,
}: TailnetPanelProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const { mounted, leaving } = useAlwaysPresence(inline || open, panelRef, 130);
  const [anchorPos, setAnchorPos] = useState<{ top: number; right: number } | null>(null);

  const [cred, setCred] = useState<TailnetCredInfo | null>(null);
  const [data, setData] = useState<TailnetDeviceListWithController | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const [filter, setFilter] = useState<TailnetFilter>('all');
  const [menuId, setMenuId] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<{ id: string; value: string } | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const [sel, setSel] = useState<Set<string>>(() => new Set());
  const [batch, setBatch] = useState<BatchDeleteState | null>(null);
  const cancelDeleteRef = useRef<HTMLButtonElement>(null);
  const batchFocusRef = useRef<HTMLButtonElement>(null);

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

  // 远程连接
  const [remoteTarget, setRemoteTarget] = useState<{ nodeId: string; name: string } | null>(null);
  const [remoteOpen, setRemoteOpen] = useState(false);
  /** connect 返回 guide=accessibility 时显示授权引导（值是服务端 message） */
  const [remoteGuide, setRemoteGuide] = useState<string | null>(null);
  const [remoteChecking, setRemoteChecking] = useState(false);
  const [remoteCheck, setRemoteCheck] = useState<RemoteCheck | null>(null);
  const [remoteUser, setRemoteUser] = useState('');
  const [remotePass, setRemotePass] = useState('');
  const [remoteCredEdit, setRemoteCredEdit] = useState(false);
  const remoteSeq = useRef(0);
  const remoteLastJobAt = useRef<number | null>(null);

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
    if (confirmDeleteId) {
      cancelDeleteRef.current?.focus({ preventScroll: true });
    }
  }, [confirmDeleteId]);

  useEffect(() => {
    if (batch && (batch.phase === 'ask' || batch.phase === 'done')) {
      batchFocusRef.current?.focus({ preventScroll: true });
    }
  }, [batch?.phase]);

  const exitPick = useCallback(() => {
    setPicking(false);
    setSel(new Set());
  }, []);

  const closeRemote = useCallback(() => {
    remoteSeq.current += 1;
    setRemoteOpen(false);
    setRemoteGuide(null);
    setRemoteTarget(null);
    setRemoteCheck(null);
    setRemoteChecking(false);
    setRemoteCredEdit(false);
    setRemoteUser('');
    setRemotePass('');
    remoteLastJobAt.current = null;
  }, []);

  const applyRemoteJobNotice = useCallback((res: RemoteCheck) => {
    const job = res.job;
    if (!job || job.state === 'running') return;
    if (remoteLastJobAt.current === job.at) return;
    remoteLastJobAt.current = job.at;
    if (job.state === 'done') setToast(job.message);
    else if (job.state === 'failed') setError(job.message);
  }, []);

  const refreshRemoteCheck = useCallback(
    async (nodeId: string, opts?: { initForm?: boolean; silent?: boolean }): Promise<RemoteCheck | null> => {
      if (!client.remoteCheck) return null;
      const my = ++remoteSeq.current;
      if (!opts?.silent) setRemoteChecking(true);
      try {
        const res = await client.remoteCheck(nodeId);
        if (my !== remoteSeq.current) return null;
        setRemoteCheck(res);
        if (opts?.initForm) {
          setRemoteUser(res.credential.savedUser ?? '');
          setRemotePass('');
          setRemoteCredEdit(false);
        }
        applyRemoteJobNotice(res);
        return res;
      } catch (e) {
        if (my !== remoteSeq.current) return null;
        setError(errText(e));
        return null;
      } finally {
        if (my === remoteSeq.current && !opts?.silent) setRemoteChecking(false);
      }
    },
    [client, applyRemoteJobNotice],
  );

  // 远程连接后台任务运行中时每 2 秒轮询一次，直到结束或卡片关闭
  useEffect(() => {
    if (!(inline || open) || !remoteOpen || !remoteTarget || remoteCheck?.job?.state !== 'running') return;
    if (!client.remoteCheck) return;
    const nodeId = remoteTarget.nodeId;
    let cancelled = false;
    const t = setTimeout(() => {
      if (cancelled) return;
      void refreshRemoteCheck(nodeId, { silent: true });
    }, REMOTE_JOB_POLL_MS);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [inline, open, remoteOpen, remoteTarget, remoteCheck, client, refreshRemoteCheck]);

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
      if (batch) {
        if (batch.phase !== 'run') setBatch(null);
      } else if (confirmDeleteId) {
        if (busy !== 'delete') setConfirmDeleteId(null);
      } else if (menuId) {
        setMenuId(null);
      } else if (renaming) {
        setRenaming(null);
      } else if (addOpen) {
        setAddOpen(false);
      } else if (credManageOpen) {
        setCredManageOpen(false);
      } else if (remoteOpen) {
        closeRemote();
      } else if (picking) {
        exitPick();
      } else if (!inline) {
        onClose();
      }
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, inline, onClose, batch, confirmDeleteId, busy, menuId, renaming, addOpen, credManageOpen, remoteOpen, closeRemote, picking, exitPick]);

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
  const pickable = useMemo(() => filtered.filter((d) => !d.self), [filtered]);
  const selInView = useMemo(() => pickable.filter((d) => sel.has(d.id)).length, [pickable, sel]);
  const selected = useMemo(() => devices.filter((d) => sel.has(d.id)), [devices, sel]);
  const allNoExpiry = selected.length > 0 && selected.every((d) => d.keyExpiryDisabled === true);

  const toggleSel = (id: string) => {
    setSel((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  };

  const toggleAll = () => {
    setSel((s) => {
      const n = new Set(s);
      if (selInView === pickable.length) pickable.forEach((d) => n.delete(d.id));
      else pickable.forEach((d) => n.add(d.id));
      return n;
    });
  };

  const pickStale = () => {
    setFilter('stale');
    setPicking(true);
    setConfirmDeleteId(null);
    setMenuId(null);
    setRenaming(null);
    setAddOpen(false);
    setCredManageOpen(false);
    setSel(new Set(stale.map((d) => d.id)));
  };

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
        exitPick();
        setConfirmDeleteId(null);
        setBatch(null);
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
        setConfirmDeleteId(null);
        return `已删除 ${device.name}`;
      },
      () => load(true),
    );
  };

  const batchCopyIps = () => {
    const ips = selected.map((d) => d.addresses[0]).filter((x): x is string => Boolean(x));
    if (ips.length === 0) {
      setError('所选设备没有可复制的 IP');
      return;
    }
    void copyText(ips.join('\n')).then((ok) => {
      if (ok) setToast(`已复制 ${ips.length} 个 IP`);
      else setError('复制 IP 失败');
    });
  };

  const batchExpiry = () => {
    const targets = selected;
    if (targets.length === 0) return;
    const nextDisabled = !allNoExpiry;
    void run(
      'batch-expiry',
      async () => {
        const failed: string[] = [];
        for (const d of targets) {
          try {
            await client.tailnetSetKeyExpiry(d.id, nextDisabled);
          } catch (e) {
            failed.push(`${d.name}：${errText(e)}`);
          }
        }
        if (failed.length > 0) {
          await load(true);
          throw new Error(`${failed.length} 台失败（${failed.join('；')}）`);
        }
        return `${nextDisabled ? '已关闭' : '已恢复'} ${targets.length} 台的密钥过期`;
      },
      () => load(true),
    );
  };

  const openBatchDelete = () => {
    if (selected.length === 0) return;
    setBatch({
      devices: selected.map((d) => ({ id: d.id, name: d.name, ip: d.addresses[0] ?? '' })),
      phase: 'ask',
      status: Object.fromEntries(selected.map((d) => [d.id, 'wait' as const])),
      errors: {},
    });
  };

  const runBatchDelete = async () => {
    if (!batch || batch.phase !== 'ask') return;
    const targets = batch.devices;
    setBatch((b) => (b ? { ...b, phase: 'run' } : null));
    const failedIds: string[] = [];
    let okCount = 0;
    for (const d of targets) {
      try {
        await client.tailnetDeleteDevice(d.id);
        okCount += 1;
        setBatch((b) => (b ? { ...b, status: { ...b.status, [d.id]: 'ok' } } : null));
      } catch (e) {
        const msg = errText(e);
        failedIds.push(d.id);
        setBatch((b) =>
          b ? { ...b, status: { ...b.status, [d.id]: 'fail' }, errors: { ...b.errors, [d.id]: msg } } : null,
        );
      }
    }
    if (failedIds.length === 0) {
      setBatch(null);
      exitPick();
      setToast(`已删除 ${okCount} 台设备`);
      void load(true);
    } else {
      setSel(new Set(failedIds));
      setBatch((b) => (b ? { ...b, phase: 'done' } : null));
      void load(true);
    }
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

  const startRemote = (d: Pick<TailnetDevice, 'nodeId' | 'name'>) => {
    if (!client.remoteCheck) return;
    setMenuId(null);
    setConfirmDeleteId(null);
    setRenaming(null);
    setAddOpen(false);
    setCredManageOpen(false);
    remoteLastJobAt.current = null;
    const my = ++remoteSeq.current;
    setRemoteTarget({ nodeId: d.nodeId, name: d.name });
    setRemoteOpen(false);
    setRemoteGuide(null);
    setRemoteCheck(null);
    setRemoteCredEdit(false);
    setRemoteUser('');
    setRemotePass('');
    void run(`remote-check-${d.nodeId}`, async () => {
      setRemoteChecking(true);
      try {
        const res = await client.remoteCheck!(d.nodeId);
        if (my !== remoteSeq.current) return;
        if (res.ready && client.remoteConnect) {
          const conn = await client.remoteConnect(d.nodeId);
          if (my !== remoteSeq.current) return;
          if (conn.guide === 'accessibility') setRemoteGuide(conn.message);
          else setRemoteTarget(null);
          return conn.message;
        }
        setRemoteCheck(res);
        setRemoteUser(res.credential.savedUser ?? '');
        setRemotePass('');
        setRemoteOpen(true);
        applyRemoteJobNotice(res);
      } finally {
        if (my === remoteSeq.current) setRemoteChecking(false);
      }
    });
  };

  const startRemoteRef = useRef(startRemote);
  startRemoteRef.current = startRemote;
  useEffect(() => {
    if (!remoteRequest) return;
    if (remoteRequest.guide === undefined) {
      startRemoteRef.current(remoteRequest);
      return;
    }
    ++remoteSeq.current;
    setRemoteTarget({ nodeId: remoteRequest.nodeId, name: remoteRequest.name });
    setRemoteOpen(false);
    setRemoteCheck(null);
    setRemoteGuide(remoteRequest.guide);
  }, [remoteRequest]);

  const doRemoteConnect = () => {
    if (!remoteTarget || !client.remoteConnect) return;
    const nodeId = remoteTarget.nodeId;
    void run('remote-connect', async () => {
      const res = await client.remoteConnect!(nodeId);
      if (res.guide === 'accessibility') setRemoteGuide(res.message);
      return res.message;
    });
  };

  const doRemoteAction = (action: RemoteAction) => {
    if (!remoteTarget || !client.remoteAction) return;
    const nodeId = remoteTarget.nodeId;
    void run(
      `remote-action-${action}`,
      async () => {
        const res = await client.remoteAction!(nodeId, action);
        return res.message;
      },
      async () => {
        await refreshRemoteCheck(nodeId);
      },
    );
  };

  const saveRemoteCred = (e: React.FormEvent) => {
    e.preventDefault();
    if (!remoteTarget || !remoteCheck || !client.remoteSaveCredential) return;
    const { username: needUser, password: needPass } = remoteCheck.credential;
    const user = remoteUser.trim();
    if (needUser && !user) {
      setError('请填写账号');
      return;
    }
    const nodeId = remoteTarget.nodeId;
    void run('remote-save-cred', async () => {
      await client.remoteSaveCredential!(nodeId, {
        username: user,
        ...(needPass ? { password: remotePass } : {}),
      });
      setRemotePass('');
      setRemoteCredEdit(false);
      const next = await refreshRemoteCheck(nodeId);
      if (next?.ready && client.remoteConnect) {
        const conn = await client.remoteConnect(nodeId);
        if (conn.guide === 'accessibility') setRemoteGuide(conn.message);
        else closeRemote();
        return conn.message;
      }
    });
  };

  const forgetRemoteCred = () => {
    if (!remoteTarget || !client.remoteForgetCredential) return;
    const nodeId = remoteTarget.nodeId;
    void run(
      'remote-forget-cred',
      async () => {
        const res = await client.remoteForgetCredential!(nodeId);
        return res.message;
      },
      async () => {
        await refreshRemoteCheck(nodeId, { initForm: true });
      },
    );
  };

  if (!mounted) return null;

  const onlinePct = totalCount > 0 ? (onlineCount / totalCount) * 100 : 0;
  const offlinePct = totalCount > 0 ? ((totalCount - onlineCount) / totalCount) * 100 : 0;
  const tailnetName = data?.tailnet || (loading ? '读取中…' : 'Tailscale');
  const loginUrl = controllerAuthUrl(data?.controller);

  const batchDoneOk = batch ? batch.devices.filter((d) => batch.status[d.id] === 'ok').length : 0;
  const batchDoneFail = batch ? batch.devices.filter((d) => batch.status[d.id] === 'fail').length : 0;

  const panelContent = (
    <div
      ref={panelRef}
      className={`cz-tn-pop cz-tn-v2${inline ? ' is-inline' : ''}${leaving ? ' is-leaving' : ''}${picking ? ' is-picking' : ''}`}
      role={inline ? 'region' : 'dialog'}
      aria-label="Tailscale"
      style={!inline && anchorPos ? { top: anchorPos.top, right: anchorPos.right } : undefined}
      {...inertLeaving(leaving)}
    >
      {/* 头部：30px 等宽大数字 + tailnet 名 + 添加设备 + 选择 + 刷新 */}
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
          {managed && !picking && (
            <button
              type="button"
              className="cz-tn-btn is-accent"
              onClick={() => {
                setAddOpen((v) => !v);
                setCredManageOpen(false);
                setMenuId(null);
                setConfirmDeleteId(null);
              }}
              aria-expanded={addOpen}
            >
              <Icon name="plus" size={14} />
              <span>添加设备</span>
            </button>
          )}
          {managed && (
            <button
              type="button"
              className={`cz-tn-btn${picking ? ' is-accent' : ' is-ghost'}`}
              aria-pressed={picking}
              onClick={() => {
                if (picking) {
                  exitPick();
                } else {
                  setPicking(true);
                  setConfirmDeleteId(null);
                  setMenuId(null);
                  setRenaming(null);
                  setAddOpen(false);
                  setCredManageOpen(false);
                }
              }}
            >
              {picking ? '完成' : '选择'}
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

      <div className={`cz-tn-body cz-tn-v2__body${picking ? ' has-bar' : ''}`}>
        {loginUrl && (
          <section className="cz-tn-cred" aria-label="Tailscale 登录">
            <div className="cz-tn-cred__title">
              {data?.controller?.state === 'starting'
                ? `Tailscale 正在连接（已超过 ${data.controller.connectingSecs ?? CONTROLLER_LOGIN_AFTER_SECS} 秒）`
                : 'Tailscale 需要登录'}
            </div>
            <div className="cz-tn-cred__hint">请在浏览器打开下方链接完成登录，连接成功后链接会自动消失。</div>
            <div className="cz-tn-auth-res">
              <div className="cz-tn-cmd">
                <code>{loginUrl}</code>
              </div>
              <div className="cz-tn-cred__acts">
                <a className="cz-tn-btn is-accent" href={loginUrl} target="_blank" rel="noopener noreferrer">
                  打开登录
                </a>
              </div>
            </div>
          </section>
        )}

        {/* Mac 辅助功能授权引导：connect 返回 guide 时显示，不自动关闭 */}
        {remoteGuide !== null && remoteTarget && client.remoteConnect && client.remoteAction && (
          <section className="cz-tn-cred" aria-label={`辅助功能授权 ${remoteTarget.name}`}>
            <AccessibilityGuide
              nodeId={remoteTarget.nodeId}
              message={remoteGuide}
              remoteConnect={client.remoteConnect}
              remoteAction={client.remoteAction}
              onResolved={(m) => {
                closeRemote();
                setToast(m);
              }}
              onClose={closeRemote}
            />
          </section>
        )}

        {/* 远程连接卡片 */}
        {remoteOpen && remoteTarget && remoteGuide === null && (
          <section className="cz-tn-cred" aria-label={`远程连接 ${remoteTarget.name}`}>
            <div className="cz-tn-cred__head">
              <span className="cz-tn-cred__title">远程连接 · {remoteTarget.name}</span>
              <button
                type="button"
                className="cz-tn-icon-btn"
                onClick={closeRemote}
                aria-label="关闭远程连接"
              >
                <Icon name="close" size={13} />
              </button>
            </div>

            {(remoteChecking || !remoteCheck) && <div className="cz-tn-cred__hint">检测中…</div>}

            {remoteCheck && (
              <>
                {remoteCheck.hostStatus && (
                  <>
                    <div className="cz-tn-cred__hint">
                      {remoteCheck.hostStatus.native.name}：
                      {remoteCheck.hostStatus.native.enabled ? '已开启' : '未开启'}（端口{' '}
                      {remoteCheck.hostStatus.native.port}）
                    </div>
                    {remoteCheck.hostStatus.rustdesk !== null && (
                      <div className="cz-tn-cred__hint">
                        {remoteCheck.hostStatus.rustdesk.installed
                          ? `RustDesk：已安装${remoteCheck.hostStatus.rustdesk.version ? ` ${remoteCheck.hostStatus.rustdesk.version}` : ''}，直连 ${remoteCheck.hostStatus.rustdesk.directPort ? '已开启' : '未开启'}`
                          : 'RustDesk：未安装'}
                      </div>
                    )}
                    {remoteCheck.hostStatus.tuning && (
                      <div className="cz-tn-tune" aria-label="远程桌面流畅度优化">
                        <span className="cz-tn-tune__k">流畅度优化</span>
                        {remoteCheck.hostStatus.tuning.items.map((t) => (
                          <span
                            key={t.key}
                            className={`ui-badge${t.ok ? ' ui-badge--ok' : ''}`}
                            title={`${t.key}：当前 ${t.value ?? '未设置'}，推荐 ${t.want}`}
                          >
                            {t.label}
                          </span>
                        ))}
                      </div>
                    )}
                  </>
                )}

                {remoteCheck.job?.state === 'running' && (
                  <div className="cz-tn-cred__hint">{remoteCheck.job.message}</div>
                )}

                {remoteCheck.issues.map((issue, i) => (
                  <div key={`${issue.code}-${i}`}>
                    <div className="cz-tn-cred__hint">{issue.text}</div>
                    {remoteCheck.local && issue.action && client.remoteAction && (
                      <div className="cz-tn-cred__acts">
                        <button
                          type="button"
                          className="cz-tn-btn"
                          disabled={busy !== null || remoteCheck.job?.state === 'running'}
                          onClick={() => doRemoteAction(issue.action!)}
                        >
                          {remoteActionLabel(issue.action, remoteCheck.client?.name)}
                        </button>
                      </div>
                    )}
                    {remoteCheck.local && issue.command && (
                      <div className="cz-tn-auth-res">
                        <div className="cz-tn-cmd">
                          <code>{issue.command}</code>
                        </div>
                        <div className="cz-tn-cred__acts">
                          <button type="button" className="cz-tn-btn" onClick={() => copy(issue.command!, '命令')}>
                            <Icon name="copy" size={13} />
                            <span>复制命令</span>
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                ))}

                {remoteCheck.local && remoteCheck.credential.needed && (
                  !remoteCheck.credential.saved || remoteCredEdit ? (
                    <form onSubmit={saveRemoteCred}>
                      {remoteCheck.credential.username && (
                        <label className="cz-tn-field">
                          <span>账号</span>
                          <input
                            value={remoteUser}
                            onChange={(e) => setRemoteUser(e.target.value)}
                            autoComplete="username"
                            spellCheck={false}
                          />
                        </label>
                      )}
                      {remoteCheck.credential.password && (
                        <label className="cz-tn-field">
                          <span>密码</span>
                          <input
                            type="password"
                            value={remotePass}
                            onChange={(e) => setRemotePass(e.target.value)}
                            autoComplete="new-password"
                            spellCheck={false}
                          />
                        </label>
                      )}
                      <div className="cz-tn-cred__acts">
                        <button type="submit" className="cz-tn-btn is-accent" disabled={busy !== null}>
                          {busy === 'remote-save-cred' ? '保存中…' : '保存并连接'}
                        </button>
                        {remoteCheck.credential.saved && (
                          <button
                            type="button"
                            className="cz-tn-btn is-ghost"
                            onClick={() => {
                              setRemoteCredEdit(false);
                              setRemotePass('');
                            }}
                          >
                            取消
                          </button>
                        )}
                      </div>
                    </form>
                  ) : (
                    <>
                      <div className="cz-tn-cred__hint">
                        {remoteCheck.credential.savedUser
                          ? `已保存账号 ${remoteCheck.credential.savedUser}`
                          : '已保存'}
                      </div>
                      <div className="cz-tn-cred__acts">
                        <button
                          type="button"
                          className="cz-tn-btn"
                          disabled={busy !== null}
                          onClick={() => {
                            setRemoteUser(remoteCheck.credential.savedUser ?? '');
                            setRemotePass('');
                            setRemoteCredEdit(true);
                          }}
                        >
                          更换
                        </button>
                        {client.remoteForgetCredential && (
                          <button
                            type="button"
                            className="cz-tn-btn is-ghost"
                            disabled={busy !== null}
                            onClick={forgetRemoteCred}
                          >
                            忘记
                          </button>
                        )}
                      </div>
                    </>
                  )
                )}

                <div className="cz-tn-cred__acts">
                  {remoteCheck.local && remoteCheck.method && client.remoteConnect && (
                    <button
                      type="button"
                      className="cz-tn-btn is-accent"
                      disabled={busy !== null || !remoteCheck.online || !remoteCheck.client?.installed}
                      onClick={doRemoteConnect}
                    >
                      连接
                    </button>
                  )}
                  <button
                    type="button"
                    className="cz-tn-btn"
                    disabled={!remoteCheck.host}
                    onClick={() => copy(remoteCheck.host, '地址')}
                  >
                    复制地址
                  </button>
                  {remoteCheck.rdpDownload && client.remoteRdpUrl && (
                    <a className="cz-tn-btn" href={client.remoteRdpUrl(remoteCheck.nodeId)} download>
                      下载 .rdp
                    </a>
                  )}
                </div>

                {remoteCheck.notes.map((note, i) => (
                  <div key={i} className="cz-tn-cred__hint">
                    {note}
                  </div>
                ))}
              </>
            )}
          </section>
        )}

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
                setConfirmDeleteId(null);
              }}
            >
              <span>{label}</span>
              <span className="cz-tn-num">{c}</span>
            </button>
          ))}
          {filter === 'stale' && (
            <span className="cz-tn-fchip is-on">
              <span>离线 &gt;{PRUNE_DAYS} 天</span>
              <span className="cz-tn-num">{stale.length}</span>
              <button
                type="button"
                className="cz-tn-fchip__x"
                aria-label={`退出离线 >${PRUNE_DAYS} 天筛选`}
                onClick={() => {
                  setFilter('all');
                  setMenuId(null);
                  setConfirmDeleteId(null);
                }}
              >
                <Icon name="close" size={10} />
              </button>
            </span>
          )}
        </div>

        {picking && pickable.length > 0 && (
          <div className="cz-tn-ftop">
            <button type="button" className="cz-tn-selall" onClick={toggleAll}>
              <Check on={selInView === pickable.length} part={selInView > 0 && selInView < pickable.length} />
              <span>{selInView === pickable.length ? '取消全选' : `全选当前 ${pickable.length} 台`}</span>
            </button>
          </div>
        )}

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
              const isConfirming = confirmDeleteId === d.id;
              const flipUp = filtered.length >= 3 && idx >= filtered.length - 2;
              const canRename = managed || d.self;
              const picked = sel.has(d.id);
              const canPick = picking && !d.self;

              if (isConfirming) {
                return (
                  <li key={d.id} className="cz-tn-dev is-confirm" role="alertdialog" aria-label={`删除 ${d.name}`}>
                    <div className="cz-tn-rowc">
                      <div className="cz-tn-rowc__txt">
                        <div>
                          删除 <b>{d.name}</b>？
                        </div>
                        <small>移出 tailnet，需重新登录才能加入</small>
                      </div>
                      <button
                        ref={cancelDeleteRef}
                        type="button"
                        className="cz-tn-btn is-ghost"
                        disabled={busy === 'delete'}
                        onClick={() => setConfirmDeleteId(null)}
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        className="cz-tn-rowc__go"
                        disabled={busy === 'delete'}
                        onClick={() => doDelete(d)}
                      >
                        {busy === 'delete' ? '删除中…' : '删除'}
                      </button>
                    </div>
                  </li>
                );
              }

              return (
                <li
                  key={d.id}
                  className={`cz-tn-dev${d.online ? '' : ' is-off'}${isMenuOpen ? ' is-menu-open' : ''}${picking ? ' is-pick' : ''}${picking && picked ? ' is-picked' : ''}${d.self ? ' is-self' : ''}`}
                  onClick={canPick ? () => toggleSel(d.id) : undefined}
                  onKeyDown={
                    canPick
                      ? (e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            toggleSel(d.id);
                          }
                        }
                      : undefined
                  }
                  tabIndex={canPick ? 0 : undefined}
                  aria-selected={picking ? picked : undefined}
                  aria-disabled={picking && d.self ? true : undefined}
                >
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
                      <span className="cz-tn-lead">
                        {picking ? (
                          <Check on={picked} dis={d.self} />
                        ) : (
                          <span className={`cz-tn-sdot${d.online ? ' is-ok' : ' is-off'}`} aria-hidden="true" />
                        )}
                      </span>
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
                      {!picking && (
                        <button
                          type="button"
                          className="cz-tn-icon-btn cz-tn-more-btn"
                          aria-label={`更多操作：${d.name}`}
                          aria-expanded={isMenuOpen}
                          onClick={() => {
                            setMenuId(isMenuOpen ? null : d.id);
                            setConfirmDeleteId(null);
                          }}
                        >
                          <Icon name="more" size={15} />
                        </button>
                      )}
                      {!picking && isMenuOpen && (
                        <div className={`cz-tn-menu${flipUp ? ' is-up' : ''}`} role="menu">
                          {client.remoteCheck && (
                            <button
                              type="button"
                              role="menuitem"
                              disabled={!d.nodeId || busy !== null}
                              onClick={() => startRemote(d)}
                            >
                              远程连接
                            </button>
                          )}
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
                                      setConfirmDeleteId(d.id);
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

      {/* 底部：选择模式为悬浮玻璃操作栏，常规模式为离线统计 + 选中清理 + 凭据管理 */}
      {managed &&
        (picking ? (
          <div className="cz-tn-batch-bar" role="toolbar" aria-label="批量操作">
            <span>
              已选 <span className="cz-tn-batch-bar__n">{selected.length}</span> 台
            </span>
            <span className="cz-tn-batch-bar__grow" />
            <button
              type="button"
              className="cz-tn-btn is-ghost"
              disabled={selected.length === 0 || busy !== null}
              onClick={batchCopyIps}
            >
              <Icon name="copy" size={13} />
              <span>复制 IP</span>
            </button>
            <button
              type="button"
              className="cz-tn-btn is-ghost"
              disabled={selected.length === 0 || busy !== null}
              onClick={batchExpiry}
            >
              {allNoExpiry ? '恢复过期' : '关闭过期'}
            </button>
            <button
              type="button"
              className="cz-tn-btn is-danger-solid"
              disabled={selected.length === 0 || busy !== null}
              onClick={openBatchDelete}
            >
              <Icon name="trash" size={13} />
              <span>删除{selected.length ? ` ${selected.length} 台` : ''}</span>
            </button>
          </div>
        ) : (
          <div className="cz-tn-foot">
            <span className="cz-tn-foot__stat">
              离线超过 {PRUNE_DAYS} 天：<span className="cz-tn-num">{stale.length}</span> 台
            </span>
            <div className="cz-tn-foot__acts">
              <button
                type="button"
                className="cz-tn-btn is-ghost"
                disabled={stale.length === 0 || busy !== null}
                onClick={pickStale}
              >
                选中清理
              </button>
              <button
                type="button"
                className="cz-tn-btn is-ghost"
                onClick={() => {
                  setCredManageOpen((v) => !v);
                  setCredFormOpen(false);
                  setAddOpen(false);
                  setMenuId(null);
                  setConfirmDeleteId(null);
                }}
              >
                凭据
              </button>
            </div>
          </div>
        ))}

      {/* 批量删除确认卡 */}
      {batch && (
        <div
          className="cz-tn-scrim"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && batch.phase !== 'run') setBatch(null);
          }}
        >
          <div className="cz-tn-card" role="alertdialog" aria-modal="true" aria-label="批量删除设备">
            <span className="cz-tn-card__ic">
              <Icon name={batch.phase === 'done' ? 'alert' : 'trash'} size={17} />
            </span>
            <div className="cz-tn-card__title">
              {batch.phase === 'done'
                ? `已删除 ${batchDoneOk} 台，${batchDoneFail} 台失败`
                : batch.phase === 'run'
                  ? `正在删除 ${batchDoneOk + batchDoneFail} / ${batch.devices.length}`
                  : `删除 ${batch.devices.length} 台设备？`}
            </div>
            <div className="cz-tn-card__hint">
              {batch.phase === 'done'
                ? '失败的设备仍保持选中，可稍后重试。'
                : '这些设备会移出 tailnet，需要重新登录才能加入。此操作不可撤销。'}
            </div>
            <div className="cz-tn-chips">
              {batch.devices.map((d) => {
                const st = batch.status[d.id];
                return (
                  <span
                    key={d.id}
                    className={st === 'ok' ? 'is-done' : st === 'fail' ? 'is-fail' : undefined}
                    title={st === 'fail' ? batch.errors[d.id] || '删除失败' : d.ip || undefined}
                  >
                    {d.name}
                  </span>
                );
              })}
            </div>
            {batch.phase !== 'ask' && (
              <div className="cz-tn-card__prog">
                <i style={{ width: `${((batchDoneOk + batchDoneFail) / batch.devices.length) * 100}%` }} />
              </div>
            )}
            <div className="cz-tn-card__btns">
              {batch.phase === 'done' ? (
                <button ref={batchFocusRef} type="button" className="cz-tn-btn" onClick={() => setBatch(null)}>
                  知道了
                </button>
              ) : (
                <>
                  <button
                    ref={batchFocusRef}
                    type="button"
                    className="cz-tn-btn"
                    disabled={batch.phase === 'run'}
                    onClick={() => setBatch(null)}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className="cz-tn-btn is-danger-solid"
                    disabled={batch.phase === 'run'}
                    onClick={() => void runBatchDelete()}
                  >
                    {batch.phase === 'run' ? '删除中…' : `删除 ${batch.devices.length} 台`}
                  </button>
                </>
              )}
            </div>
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
