import { useEffect, useState, useRef, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import type { RemoteCheck, AndroidRemoteAvdItem, AndroidMirror } from '@cosyee/shared';
import { api, isRemoteHost, shouldUseLocalRemoteBridge } from '../../core/api';
import { copyText } from '../../core/browser';
import { Button, TextField, StatusDot } from '../kit';
import { Icon } from '../icons/Icon';
import AccessibilityGuide from '../tailnet/AccessibilityGuide';
import { ServerActionIcon as G } from '../icons/ServerActionIcon';
import { buildRows, groups, featsFor, type Machine, type Feat, type Server } from './serverMenuUtil';
import './ServerMenu.css';
type Client = Pick<
  typeof api,
  | 'tailnetDevices'
  | 'collabPeers'
  | 'tailnetCred'
  | 'localNetwork'
  | 'tailnetRenameDevice'
  | 'tailnetSetKeyExpiry'
  | 'tailnetDeleteDevice'
  | 'androidRemoteAvds'
  | 'androidRemoteStart'
  | 'androidLocalState'
  | 'localAndroidStart'
  | 'androidMirrors'
  | 'androidMirror'
  | 'androidStopMirror'
  | 'remoteCheck'
  | 'remoteConnect'
  | 'remoteAction'
  | 'remoteSaveCredential'
  | 'transferSend'
>;
interface Shell {
  __cosyeeServers?: string;
  __cosyeePeers?: unknown;
  __cosyeeGoServer?: (url: string) => void;
  __cosyeeOpenServerList?: () => void;
  __cosyeeLocalRemote?: {
    sendFiles?: (
      ip: string,
      name: string,
    ) => Promise<{ canceled: boolean; sent: string[]; failed: { name: string; error: string }[] }>;
  };
}
function list<T>(raw: unknown): T[] {
  try {
    const v = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}
type Open = { row: string; kind: 'info' | 'remote' | 'android'; renaming?: boolean };
const NO_BRIDGE = '需要在桌面客户端里使用';
const FEAT_LABEL = { remote: '远程连接', android: '安卓模拟器', send: '发文件' };
function CopyLine({ k, v }: { k: string; v: string }) {
  const [ok, setOk] = useState(false);
  return (
    <div className="smd-kv">
      <span className="smd-kv__k">{k}</span>
      <span className="smd-kv__v" title={v}>
        {v}
      </span>
      <button
        type="button"
        className={`smd-kv__cp${ok ? ' is-ok' : ''}`}
        aria-label={ok ? `已复制${k}` : `复制${k} ${v}`}
        title={ok ? '已复制' : `复制${k}`}
        onClick={async () => {
          setOk(await copyText(v));
          setTimeout(() => setOk(false), 1400);
        }}
      >
        <Icon name={ok ? 'check' : 'copy'} size={13} />
      </button>
    </div>
  );
}

function InfoPanel({
  m,
  renaming: r0,
  onRefresh,
  client,
  fail,
}: {
  client: Client;
  fail: (e: unknown) => void;
  m: Machine;
  renaming?: boolean;
  onRefresh: () => void;
}) {
  const [renaming, setRenaming] = useState(!!r0);
  const [name, setName] = useState(m.name);
  const [confirmDel, setConfirmDel] = useState(false);
  const keyOff = m.device?.keyExpiryDisabled;
  const tailnet = m.kind !== 'manual';
  if (renaming) {
    return (
      <form
        className="smd-sub smd-info"
        onSubmit={(e) => {
          e.preventDefault();
          void client
            .tailnetRenameDevice(m.device?.self ? 'self' : m.id, name.trim())
            .then(() => {
              onRefresh();
              setRenaming(false);
            })
            .catch(fail);
        }}
      >
        <TextField
          size="sm"
          value={name}
          onChange={(e) => setName(e.target.value)}
          aria-label="新名字"
          autoFocus
          spellCheck={false}
        />
        <p className="smd-cred__hint">
          {tailnet ? '改的是 Tailscale 机器名，域名会跟着变。' : '只改这台客户端里显示的名字。'}
        </p>
        <div className="smd-cred__acts">
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setName(m.name);
              setRenaming(false);
            }}
          >
            取消
          </Button>
          <Button size="sm" type="submit" disabled={!name.trim() || name.trim() === m.name}>
            保存
          </Button>
        </div>
      </form>
    );
  }
  return (
    <div className="smd-sub smd-info">
      {m.meta && <p className="smd-info__meta">{m.meta}</p>}
      {m.ip && <CopyLine k="IP" v={m.ip} />}
      {m.dns && <CopyLine k="域名" v={m.dns} />}
      {m.url && <CopyLine k="地址" v={m.url} />}
      {confirmDel ? (
        <div className="smd-info__acts">
          <span className="smd-info__warn">从 tailnet 删除 {m.name}？</span>
          <Button size="sm" variant="ghost" onClick={() => setConfirmDel(false)}>
            取消
          </Button>
          <Button
            size="sm"
            variant="danger"
            onClick={() => void client.tailnetDeleteDevice(m.id).then(onRefresh).catch(fail)}
          >
            删除
          </Button>
        </div>
      ) : (
        <div className="smd-info__acts">
          {m.canRename && (
            <Button size="sm" variant="ghost" onClick={() => setRenaming(true)}>
              改名
            </Button>
          )}
          {tailnet && m.managed && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => void client.tailnetSetKeyExpiry(m.id, !keyOff).then(onRefresh).catch(fail)}
            >
              {keyOff ? '恢复密钥过期' : '关闭密钥过期'}
            </Button>
          )}
          {tailnet && m.managed && !m.device?.self && (
            <Button size="sm" variant="ghost" className="smd-danger-text" onClick={() => setConfirmDel(true)}>
              删除设备
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

function AndroidList({ m, client, more }: { m: Machine; client: Client; more: () => void }) {
  const local = m.kind === 'local',
    machine = m.name.split('.')[0];
  const [items, setItems] = useState<AndroidRemoteAvdItem[]>([]),
    [mirrors, setMirrors] = useState<AndroidMirror[]>([]);
  const [busy, setBusy] = useState(''),
    [error, setError] = useState('');
  const [revision, refresh] = useState(0);
  useEffect(() => {
    let live = true,
      timer: number;
    async function load() {
      try {
        const data = local ? await client.androidLocalState() : await client.androidRemoteAvds(machine);
        const active = local || ('error' in data && data.error) ? [] : await client.androidMirrors();
        if (!live) return;
        const avds = data.avds.map((a) => ({
          ...a,
          busy: 'busy' in a ? a.busy : 'busy' in data ? data.busy[a.name] : null,
        }));
        setItems(avds);
        setMirrors(active);
        setError('error' in data ? data.error || '' : '');
        if (busy && avds.find((a) => a.name === busy)?.booted) setBusy('');
        if (busy || avds.some((a) => a.running && !a.booted)) timer = window.setTimeout(load, 2000);
      } catch (e) {
        if (live) {
          setError(String(e));
          setBusy('');
        }
      }
    }
    void load();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [local, machine, busy, revision, client]);
  async function action(a: AndroidRemoteAvdItem, mirror?: AndroidMirror) {
    try {
      if (a.booted && a.serial) {
        if (mirror) await client.androidStopMirror(mirror.id);
        else await client.androidMirror(machine, a.serial);
      } else {
        setBusy(a.name);
        if (local) await client.localAndroidStart(a.name);
        else await client.androidRemoteStart(machine, a.name);
      }
      refresh((n) => n + 1);
    } catch (e) {
      setBusy('');
      setError(String(e));
    }
  }
  return (
    <div className="smd-sub">
      {error && <p role="alert">{error}</p>}
      {items.map((a) => {
        const mirror = mirrors.find((x) => x.machine === machine && x.serial === a.serial);
        const starting = !a.booted && (busy === a.name || a.running || !!a.busy);
        return (
          <div key={a.name} className="smd-avd">
            <StatusDot tone={a.booted ? 'ok' : 'muted'} />
            <span className="smd-avd__name">{a.name}</span>
            <span className="smd-avd__state">
              {starting ? '启动中…' : mirror ? '投屏中' : a.booted ? '运行中' : '已停止'}
            </span>
            {!(local && a.booted) && (
              <Button size="sm" variant="ghost" disabled={starting || !!busy} onClick={() => void action(a, mirror)}>
                {a.booted ? (mirror ? '停止投屏' : '投屏') : '启动'}
              </Button>
            )}
          </div>
        );
      })}
      <button className="smd-more" onClick={more}>
        完整安卓面板 <Icon name="chevron-right" size={13} />
      </button>
    </div>
  );
}
function RemoteCard({
  m,
  client,
  done,
  more,
}: {
  m: Machine;
  client: Client;
  done: (message?: string) => void;
  more: () => void;
}) {
  const id = m.device!.nodeId;
  const [check, setCheck] = useState<RemoteCheck>(),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false),
    [guide, setGuide] = useState<string>();
  const [user, setUser] = useState(''),
    [pass, setPass] = useState('');
  const [revision, refresh] = useState(0);
  const finish = useRef(done);
  finish.current = done;
  useEffect(() => {
    let live = true;
    client
      .remoteCheck(id)
      .then(async (c) => {
        if (!live) return;
        if (c.ready) {
          const r = await client.remoteConnect(id);
          if (!live) return;
          if (r.guide === 'accessibility') setGuide(r.message);
          else finish.current(r.message);
        } else {
          setCheck(c);
          setUser(c.credential.savedUser || '');
          setBusy(false);
        }
      })
      .catch((e) => {
        if (live) {
          setError(String(e));
          setBusy(false);
        }
      });
    return () => {
      live = false;
    };
  }, [id, client, revision]);
  const cred = check?.credential;
  const form = cred?.needed && !cred.saved && check?.issues.every((i) => i.code === 'credential-missing');
  if (guide !== undefined)
    return (
      <div className="smd-sub smd-cred">
        <AccessibilityGuide
          nodeId={id}
          message={guide}
          remoteConnect={client.remoteConnect}
          remoteAction={client.remoteAction}
          onResolved={(message) => done(message)}
          onClose={() => done()}
        />
      </div>
    );
  return (
    <form
      className="smd-sub smd-cred"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        try {
          await client.remoteSaveCredential(id, { username: user.trim(), password: cred?.password ? pass : undefined });
          setPass('');
          refresh((n) => n + 1);
        } catch (e) {
          setError(String(e));
          setBusy(false);
        }
      }}
    >
      <p className="smd-cred__hint">{error || check?.issues.map((i) => i.text).join(' ') || '正在检查连接…'}</p>
      {form ? (
        <>
          {cred.username && (
            <TextField size="sm" placeholder="账号" value={user} onChange={(e) => setUser(e.target.value)} />
          )}
          {cred.password && (
            <TextField
              size="sm"
              type="password"
              placeholder="密码"
              value={pass}
              onChange={(e) => setPass(e.target.value)}
            />
          )}
          <div className="smd-cred__acts">
            <Button variant="ghost" size="sm" onClick={() => done()}>
              取消
            </Button>
            <Button size="sm" type="submit" disabled={busy || (cred.username && !user) || (cred.password && !pass)}>
              保存并连接
            </Button>
          </div>
        </>
      ) : (
        (error || check) && (
          <Button size="sm" onClick={more}>
            在 Tailscale 面板里处理
          </Button>
        )
      )}
    </form>
  );
}
interface Props {
  anchor?: { left: number; bottom: number; right?: number; top?: number };
  onClose: () => void;
  onAndroid: () => void;
  onTailnet: () => void;
  client?: Client;
  shell?: Shell;
  origin?: string;
  bridge?: boolean;
  remote?: boolean;
  initial?: {
    open?: Open;
    showOffline?: boolean;
    touch?: boolean;
    narrow?: boolean;
    bubble?: { row: string; feat: Feat };
  };
}
export default function ServerMenu({
  anchor,
  onClose,
  onAndroid,
  onTailnet,
  client = api,
  shell = window as Shell,
  origin = location.origin,
  bridge = shouldUseLocalRemoteBridge(),
  remote = isRemoteHost(),
  initial,
}: Props) {
  const [rows, setRows] = useState<Machine[]>([]),
    [open, setOpen] = useState<Open | null>(initial?.open ?? null);
  const [showOff, setShowOff] = useState(!!initial?.showOffline),
    [toast, setToast] = useState('');
  const [revision, refresh] = useState(0);
  const container = useRef<HTMLDivElement>(null),
    input = useRef<HTMLInputElement>(null),
    target = useRef<Machine>();
  const fail = (e: unknown) => setToast(String(e));
  useEffect(() => {
    if (toast) {
      const t = window.setTimeout(() => setToast(''), 3500);
      return () => clearTimeout(t);
    }
  }, [toast]);
  useEffect(() => {
    let live = true;
    async function load() {
      const [data, cred, network, collab] = await Promise.all([
        client.tailnetDevices(revision > 0).catch((e) => {
          if (live) fail(e);
          return { devices: [], managed: false };
        }),
        client.tailnetCred().catch(() => null),
        client.localNetwork().catch(() => null),
        client.collabPeers().catch(() => null),
      ]);
      const me = list<{ me: boolean; ips: string[] }>(shell.__cosyeePeers).find((p) => p.me);
      if (live)
        setRows(
          buildRows(
            data.devices,
            list<Server>(shell.__cosyeeServers),
            collab?.peers ?? [],
            me?.ips ?? (bridge ? [] : undefined),
            origin,
            new Map(network?.peers.map((p) => [p.id, p.path])),
            !!(cred?.configured || data.managed),
          ),
        );
    }
    const reload = () => refresh((n) => n + 1);
    void load().catch((e) => {
      if (live) fail(e);
    });
    window.addEventListener('cosyee:servers', reload);
    return () => {
      live = false;
      window.removeEventListener('cosyee:servers', reload);
    };
  }, [revision, client, shell, origin, bridge]);
  useEffect(() => {
    if (!anchor) return;
    const outside = (e: PointerEvent) => {
      // 桌面按钮位于 shadow root，document 收到的是重定向后的事件目标。
      if (
        anchor.right !== undefined &&
        anchor.top !== undefined &&
        e.clientX >= anchor.left &&
        e.clientX <= anchor.right &&
        e.clientY >= anchor.top &&
        e.clientY <= anchor.bottom
      )
        return;
      if (e.target instanceof Element && !container.current?.contains(e.target) && !e.target.closest('.smd-crumb'))
        onClose();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', key);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', key);
    };
  }, [anchor, onClose]);
  useEffect(() => {
    if (anchor && rows.length) container.current?.querySelector<HTMLButtonElement>('.smd-row__main')?.focus();
  }, [anchor, rows]);
  const { online, offline, manual } = groups(rows);
  const go = (url: string) => {
    onClose();
    if (shell.__cosyeeGoServer) shell.__cosyeeGoServer(url);
    else location.href = url;
  };
  const disabled = (m: Machine, f: Feat) => {
    if (!bridge && f === 'android' && (remote || shell.__cosyeeServers === undefined)) return NO_BRIDGE;
    if (f === 'remote') {
      if (remote && !bridge) return NO_BRIDGE;
      if (!m.device) return '缺少 Tailscale 节点信息';
    }
    if (f === 'send' && !m.ip) return '缺少 IPv4 地址';
    if (f === 'send' && bridge && !shell.__cosyeeLocalRemote?.sendFiles) return '更新桌面客户端后可用';
    return '';
  };
  const touch = initial?.touch ?? window.matchMedia('(pointer: coarse)').matches;
  const [bubble, setBubble] = useState<{ row: string; feat: Feat | 'more' } | undefined>(initial?.bubble),
    pressTimer = useRef<number>(),
    held = useRef(false);
  const pressStart = (m: Machine, f: Feat | 'more') => {
    held.current = false;
    if (touch)
      pressTimer.current = window.setTimeout(() => {
        held.current = true;
        setBubble({ row: m.id, feat: f });
      }, 450);
  };
  const pressEnd = () => {
    clearTimeout(pressTimer.current);
    if (held.current) window.setTimeout(() => setBubble(undefined), 1400);
  };
  const act = async (m: Machine, f: Feat) => {
    if (held.current) {
      held.current = false;
      return;
    }
    if (f !== 'send') {
      setOpen((o) => (o?.row === m.id && o.kind === f ? null : { row: m.id, kind: f }));
      return;
    }
    if (bridge && shell.__cosyeeLocalRemote?.sendFiles) {
      try {
        const r = await shell.__cosyeeLocalRemote.sendFiles(m.ip!, m.name);
        if (!r.canceled)
          setToast(
            '已发送 ' + r.sent.length + ' 个文件' + (r.failed.length ? '，失败 ' + r.failed.length + ' 个' : ''),
          );
      } catch (e) {
        fail(e);
      }
    } else {
      target.current = m;
      input.current?.click();
    }
  };
  async function send(files: File[], m: Machine) {
    let sent = 0,
      failed = 0;
    const via = remote
      ? '（经 ' + (rows.find((r) => r.device?.self)?.name || new URL(origin).hostname) + ' 发出）'
      : '';
    for (const file of files) {
      try {
        const record = await client.transferSend(
          file,
          file.name,
          { ip: m.ip!, name: m.name, online: true, detail: '' },
          (ratio) => setToast(file.name + ' ' + Math.round(ratio * 100) + '%' + via),
        );
        if (record.ok) sent++;
        else failed++;
      } catch {
        failed++;
      }
    }
    setToast('已发到 ' + m.name + '：' + sent + ' 个文件' + (failed ? '，失败 ' + failed + ' 个' : '') + via);
  }
  const content = (m: Machine, kind: Open['kind']) =>
    kind === 'info' ? (
      <InfoPanel client={client} fail={fail} m={m} renaming={open?.renaming} onRefresh={() => refresh((n) => n + 1)} />
    ) : kind === 'android' ? (
      <AndroidList
        client={client}
        m={m}
        more={() => {
          onClose();
          onAndroid();
        }}
      />
    ) : (
      <RemoteCard
        m={m}
        client={client}
        done={(message) => {
          setOpen(null);
          if (message) setToast(message);
        }}
        more={() => {
          onClose();
          onTailnet();
        }}
      />
    );

  const row = (m: Machine) => {
    const feats = featsFor(m);
    const cur = m.selected;
    const isOpen = open?.row === m.id;
    const lead = m.lead;
    const switchable = m.online && !!m.url && m.kind !== 'device';
    return (
      <div key={m.id} className={`smd-item${isOpen ? ' is-open' : ''}`}>
        <div
          className={`smd-row${cur ? ' is-cur' : ''}${!m.online ? ' is-off' : ''}${m.kind === 'device' ? ' is-dev' : ''}${touch ? ' is-touch' : ''}`}
        >
          <button
            type="button"
            className="smd-row__main"
            aria-current={cur || undefined}
            aria-disabled={!switchable}
            title={
              !m.online
                ? `${m.name} 离线`
                : cur
                  ? '当前服务器：功能从工具箱进'
                  : m.kind === 'device'
                    ? `${m.name} 没装 Cosyee，不能切换`
                    : `切换到 ${m.name}`
            }
            onClick={() => {
              if (switchable) {
                if (!cur && m.url) go(m.url);
              }
            }}
          >
            <span className={`smd-lead${lead === '中继' && m.online ? ' is-relay' : ''}`}>{lead}</span>
            <span className="smd-row__name">{m.name}</span>
          </button>
          {
            <span className="smd-row__acts">
              {cur && (
                <span className="smd-row__ck" aria-hidden="true">
                  <Icon name="check" size={14} />
                </span>
              )}
              {[...feats, 'more' as const].map((f) => {
                if (f === 'more') {
                  const on = isOpen && open?.kind === 'info';
                  const label = `${m.name} 的地址与设置`;
                  return (
                    <span key={f} className="smd-ib-wrap">
                      <button
                        type="button"
                        className={`smd-ib${on ? ' is-on' : ''}`}
                        aria-label={label}
                        aria-expanded={on}
                        title={label}
                        onPointerDown={() => pressStart(m, 'more')}
                        onPointerUp={pressEnd}
                        onPointerCancel={pressEnd}
                        onClick={() => {
                          if (!held.current)
                            setOpen((o) => (o?.row === m.id && o.kind === 'info' ? null : { row: m.id, kind: 'info' }));
                          held.current = false;
                        }}
                      >
                        <G name="more" size={touch ? 18 : 16} />
                      </button>
                      {bubble?.row === m.id && bubble.feat === f && (
                        <span className="smd-bubble" role="tooltip">
                          {label}
                        </span>
                      )}
                    </span>
                  );
                }
                const off = disabled(m, f);
                const on = isOpen && f === open?.kind;
                const label = off ? off : `${FEAT_LABEL[f]} · ${m.name}`;
                return (
                  <span key={f} className="smd-ib-wrap">
                    <button
                      type="button"
                      className={`smd-ib${on ? ' is-on' : ''}`}
                      aria-label={label}
                      aria-expanded={f === 'send' ? undefined : on}
                      title={label}
                      aria-disabled={!!off || undefined}
                      data-off={off || undefined}
                      onClick={() => {
                        if (!off) act(m, f);
                        else setToast(off);
                      }}
                      onPointerDown={() => pressStart(m, f)}
                      onPointerUp={pressEnd}
                      onPointerLeave={() => clearTimeout(pressTimer.current)}
                      onContextMenu={(e) => touch && e.preventDefault()}
                    >
                      <G name={f} size={touch ? 18 : 16} />
                    </button>
                    {bubble?.row === m.id && bubble.feat === f && (
                      <span className="smd-bubble" role="tooltip">
                        {label}
                      </span>
                    )}
                  </span>
                );
              })}
            </span>
          }
        </div>
        <div className={`smd-fold${isOpen ? ' is-open' : ''}`}>
          <div className="smd-fold__in">{isOpen && open && content(m, open.kind)}</div>
        </div>
      </div>
    );
  };

  const top = anchor
    ? Math.max(
        anchor.bottom,
        parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--cosyee-titlebar-h')) || 0,
      ) + 4
    : 0;
  const menu = (
    <div
      ref={container}
      className={'smd-pop' + (anchor ? ' server-menu-layer' : '') + (initial?.narrow ? ' is-narrow' : '')}
      role="dialog"
      aria-label="切换服务器"
      style={
        anchor
          ? ({
              top,
              left: Math.max(8, Math.min(anchor.left, window.innerWidth - (window.innerWidth <= 360 ? 320 : 340) - 8)),
              '--menu-top': top + 'px',
            } as CSSProperties)
          : undefined
      }
      onKeyDown={(e) => {
        if (!['ArrowDown', 'ArrowUp'].includes(e.key) || e.target instanceof HTMLInputElement) return;
        const buttons = Array.from(container.current!.querySelectorAll<HTMLButtonElement>('.smd-row__main'));
        if (!buttons.length) return;
        e.preventDefault();
        buttons[
          (buttons.indexOf(document.activeElement as HTMLButtonElement) +
            (e.key === 'ArrowDown' ? 1 : -1) +
            buttons.length) %
            buttons.length
        ].focus();
      }}
    >
      <input
        type="file"
        multiple
        hidden
        ref={input}
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = '';
          if (target.current && files.length) void send(files, target.current);
        }}
      />

      <div className="smd-list">{online.map(row)}</div>
      {offline.length > 0 && (
        <>
          <button type="button" className="smd-offtoggle" aria-expanded={showOff} onClick={() => setShowOff((x) => !x)}>
            <span>离线 {offline.length} 台</span>
            <Icon name={showOff ? 'chevron-up' : 'chevron-down'} size={12} />
          </button>
          <div className={`smd-fold${showOff ? ' is-open' : ''}`}>
            <div className="smd-fold__in">
              <div className="smd-list">{showOff && offline.map(row)}</div>
            </div>
          </div>
        </>
      )}
      {manual.length > 0 && <div className="smd-label">手动添加</div>}
      <div className="smd-list">{manual.map(row)}</div>
      {remote && !bridge && <p className="smd-note">远程连接和安卓模拟器{NO_BRIDGE}</p>}
      {shell.__cosyeeOpenServerList && shell.__cosyeeServers !== undefined && (
        <>
          <div className="smd-hr" />
          <button
            type="button"
            className="smd-foot"
            onClick={() => {
              onClose();
              shell.__cosyeeOpenServerList?.();
            }}
          >
            <Icon name="settings" size={14} />
            <span>管理服务器…</span>
            <span className="smd-kbd">Ctrl+Shift+S</span>
          </button>
        </>
      )}
      {toast && (
        <div className="smd-toast" role="status">
          {toast}
        </div>
      )}
    </div>
  );
  return anchor ? createPortal(menu, document.body) : menu;
}
