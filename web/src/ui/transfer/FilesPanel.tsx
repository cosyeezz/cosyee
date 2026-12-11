// 工具箱「文件传输」：用本机 Tailscale 的 Taildrop 在同一账号的设备之间发文件。
// - 发送：本机页面上传、桌面桥原生选文件，或浏览选中服务器的文件并由服务器按路径发送。
// - 接收：服务后台常驻接收进程，文件存到接收目录；这里显示状态、改目录、开关自动接收（仅本机）。
// - 记录：收发历史，收到的文件可在本机打开所在位置。
// 浮层外壳沿用 Tailscale 面板（.cz-tn-*，右上角锚定，≤600px 全屏），本面板专有样式在 FilesPanel.css（.cz-ft-*）。
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { TransferRecord, TransferState, TransferTarget } from '@cosyee/shared';
import { api, reqRemote, socket, shouldUseLocalRemoteBridge } from '../../core/api';
import { SegmentedControl } from '../kit/SegmentedControl';
import { PickerDialog } from '../files/PickerDialog';
import { Icon } from '../icons/Icon';
import { MiniSwitch } from '../toolbox/MiniSwitch';
import { inertLeaving, useAlwaysPresence } from '../twofa/motion';
import { ago } from '../tailnet/TailnetPanel';
import '../tailnet/TailnetPanel.css';
import './FilesPanel.css';

export interface FilesPanelProps {
  open: boolean;
  onClose: () => void;
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function formatSize(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

/** 接收状态的一句话说明 */
export function receiverText(s: TransferState): string {
  if (s.receiver === 'running') return '自动接收中';
  if (s.receiver === 'off') return '未开启自动接收';
  if (s.receiver === 'unavailable') return s.receiverError ?? '本机不能接收';
  return `接收出错：${s.receiverError ?? '未知错误'}`;
}

interface Job {
  id: number;
  name: string;
  size: number;
  target: string;
  ratio: number;
  ctrl: AbortController;
}

let jobSeq = 0;

interface Machine { name: string; ips: string[] }
type FileBridge = { sendFiles?(ip: string, name: string): Promise<{ sent: string[]; canceled: boolean; failed: { name: string; error: string }[] }> };

function desktopMachine(): Machine | undefined {
  try {
    const raw = (window as Window & { __cosyeePeers?: unknown }).__cosyeePeers;
    return (typeof raw === 'string' ? JSON.parse(raw) : raw)?.find((p: Machine & { me: boolean }) => p.me && p.ips?.length);
  } catch { return undefined; }
}

export function receiverOptions(peers: TransferTarget[], sender?: Machine) {
  return peers.filter(t => !sender?.ips.includes(t.ip));
}

export default function FilesPanel({ open, onClose }: FilesPanelProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const { mounted, leaving } = useAlwaysPresence(open, panelRef, 130);
  const [anchorPos, setAnchorPos] = useState<{ top: number; right: number } | null>(null);
  const [state, setState] = useState<TransferState | null>(null);
  const [stateErr, setStateErr] = useState<string | null>(null);
  const [peers, setTargets] = useState<TransferTarget[] | null>(null);
  const [server, setServer] = useState<Machine>();
  const [sender, setSender] = useState<'A' | 'B'>('B');
  const [picker, setPicker] = useState<TransferTarget | null>(null);
  const desktop = desktopMachine();
  const bridge = window.__cosyeeLocalRemote as FileBridge | undefined;
  const same = !!desktop && !!server && server.ips.some(ip => desktop.ips.includes(ip));
  const remote = !same && (!!state && !state.local || shouldUseLocalRemoteBridge());
  const canSwitch = remote && !!bridge?.sendFiles;
  const fromDesktop = canSwitch && sender === 'A';
  const senderName = fromDesktop ? desktop?.name || '本机' : server?.name || (remote ? location.hostname : '本机');
  const targets = peers && receiverOptions(peers, fromDesktop ? desktop : server);
  const [targetsErr, setTargetsErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [picked, setPicked] = useState<string | null>(null);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const [editDir, setEditDir] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [toast, setToast] = useState<{ text: string; bad?: boolean } | null>(null);
  const now = Date.now();

  const loadState = useCallback(async () => {
    try {
      setState(await api.transferState());
      setStateErr(null);
    } catch (e) {
      setStateErr(errText(e));
    }
  }, []);

  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!open) return;
    let live = true;
    setTargets(null);
    setTargetsErr(null);
    const request = fromDesktop ? reqRemote<TransferTarget[]>('GET', '/api/transfer/targets') : api.transferTargets();
    request.then(list => {
      if (!live) return;
      setTargets(list);
      setTargetsErr(null);
      setPicked((p) => (p && list.some((t) => t.ip === p) ? p : (list.find((t) => t.online) ?? list[0])?.ip ?? null));
    }).catch(e => {
      if (!live) return;
      setTargets([]);
      setTargetsErr(errText(e));
    });
    return () => { live = false; };
  }, [open, fromDesktop, revision]);

  const reload = useCallback(async () => {
    setLoading(true);
    setRevision(n => n + 1);
    await Promise.all([loadState(), api.tailnetDevices().then(({ devices }) => {
      const self = devices?.find(d => d.self);
      setServer(self && { name: self.name, ips: self.addresses });
    }).catch(() => setServer(undefined))]);
    setLoading(false);
  }, [loadState]);

  useEffect(() => {
    if (open) void reload();
  }, [open, reload]);

  // 收发记录、接收状态变化时服务端广播 transfer.changed；断线重连后也刷新一次
  useEffect(() => {
    if (!open) return;
    const off = socket.on((m) => {
      if ((m as { t?: string }).t === 'transfer.changed') void loadState();
    });
    const offRe = socket.onReconnect(() => void loadState());
    return () => {
      off();
      offRe();
    };
  }, [open, loadState]);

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
      if (picker || !t || panelRef.current?.contains(t)) return;
      if (t.closest('[data-toolbox-trigger]') || t.closest('cosyee-titlebar') || t.closest('.cz-shell__expand') || t.closest('.cz-ft-notice')) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (picker || e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      if (editDir !== null) setEditDir(null);
      else onClose();
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, onClose, editDir, picker]);

  const run = useCallback(async (key: string, fn: () => Promise<string | void>) => {
    setBusy(key);
    try {
      const msg = await fn();
      if (msg) setToast({ text: msg });
    } catch (e) {
      setToast({ text: errText(e), bad: true });
    } finally {
      setBusy(null);
    }
  }, []);

  const target = targets?.find((t) => t.ip === picked) ?? targets?.find(t => t.online) ?? targets?.[0];

  const choose = () => {
    if (!target || !state || busy) return;
    if (fromDesktop) {
      void run('native', async () => {
        const result = await bridge!.sendFiles!(target.ip, target.name);
        if (result.failed.length) throw new Error(result.failed.map(f => f.name + '：' + f.error).join('；'));
        if (!result.canceled) return `已发送 ${result.sent.length} 个文件到 ${target.name}`;
      });
    } else if (remote) setPicker(target);
    else inputRef.current?.click();
  };

  const sendPath = async (path: string, dest: TransferTarget) => {
    const name = path.split(/[\\/]/).pop()!;
    const job = { id: ++jobSeq, name, size: 0, target: dest.name, ratio: 0, ctrl: new AbortController() };
    setJobs(js => [...js, job]);
    try {
      await api.transferSendPath(path, dest.ip, (sent, size) => {
        setJobs(js => js.map(j => j.id === job.id ? { ...j, size, ratio: size ? sent / size : 0 } : j));
      }, job.ctrl.signal);
      setToast({ text: `已发送 ${name} 到 ${dest.name}` });
    } catch (e) {
      if (!job.ctrl.signal.aborted) setToast({ text: `${name}：${errText(e)}`, bad: true });
    } finally {
      setJobs(js => js.filter(j => j.id !== job.id));
      void loadState();
    }
  };

  const sendFiles = useCallback(
    (files: File[]) => {
      if (!target) {
        setToast({ text: '先选一台要发送到的设备', bad: true });
        return;
      }
      for (const file of files) {
        const job: Job = { id: ++jobSeq, name: file.name, size: file.size, target: target.name, ratio: 0, ctrl: new AbortController() };
        setJobs((js) => [...js, job]);
        const update = (ratio: number) => setJobs((js) => js.map((j) => (j.id === job.id ? { ...j, ratio } : j)));
        api
          .transferSend(file, file.name, target, update, job.ctrl.signal)
          .then(() => setToast({ text: `已发送 ${file.name} 到 ${target.name}` }))
          .catch((e) => {
            if (!job.ctrl.signal.aborted) setToast({ text: `${file.name} 发送失败：${errText(e)}`, bad: true });
          })
          .finally(() => {
            setJobs((js) => js.filter((j) => j.id !== job.id));
            void loadState();
          });
      }
    },
    [target, loadState],
  );

  const onDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    if (remote || !state) return;
    const files = [...e.dataTransfer.files];
    if (files.length) sendFiles(files);
  };

  const saveDir = () => {
    if (editDir === null) return;
    const dir = editDir.trim();
    if (!dir) return;
    void run('dir', async () => {
      setState(await api.transferSettings({ receiveDir: dir }));
      setEditDir(null);
      return '已修改接收目录';
    });
  };

  if (!mounted) return null;

  const local = state?.local ?? false;
  const subtitle = stateErr ?? (state ? `${receiverText(state)} · ${state.receiveDir}` : '读取中…');
  const subBad = !!stateErr || state?.receiver === 'error';

  const renderRecord = (r: TransferRecord) => {
    const sub = [
      r.dir === 'in' ? '收到' : `发给 ${r.peer ?? '未知设备'}`,
      formatSize(r.size),
      ago(r.at, now),
    ].filter(Boolean).join(' · ');
    return (
      <li key={r.id} className={`cz-ft-rec${r.ok ? '' : ' is-bad'}`}>
        <span className={`cz-ft-rec__ic is-${r.dir}`} aria-hidden="true">
          <Icon name={r.dir === 'in' ? 'arrow-down' : 'arrow-up'} size={13} />
        </span>
        <span className="cz-ft-rec__main">
          <span className="cz-ft-rec__name" title={r.path ?? r.name}>{r.name}</span>
          <span className="cz-ft-rec__sub" title={r.ok ? undefined : r.error}>{r.ok ? sub : `${sub} · ${r.error ?? '失败'}`}</span>
        </span>
        {local && r.dir === 'in' && r.path && (
          <button type="button" className="cz-tn-chip" onClick={() => void run(`open-${r.id}`, () => api.transferOpen(r.id).then(() => undefined))}>
            打开
          </button>
        )}
      </li>
    );
  };

  return createPortal(
    <div
      ref={panelRef}
      className={`cz-tn-pop cz-ft-pop${leaving ? ' is-leaving' : ''}`}
      role="dialog"
      aria-label="文件传输"
      style={anchorPos ? { top: anchorPos.top, right: anchorPos.right } : undefined}
      {...inertLeaving(leaving)}
    >
      <div className="cz-tn-head">
        <span className="cz-tn-head__ic"><Icon name="transfer" size={18} /></span>
        <div className="cz-tn-head__info">
          <div className="cz-tn-head__title">文件传输</div>
          <div className={`cz-tn-head__sub${subBad ? ' is-bad' : ''}`} title={subtitle}>{subtitle}</div>
        </div>
        <button type="button" className="cz-tn-icon-btn" onClick={() => void reload()} disabled={loading} title="刷新" aria-label="刷新">
          <Icon name="refresh" size={15} className={loading ? 'cz-tn-spin' : undefined} />
        </button>
        <button type="button" className="cz-tn-icon-btn cz-tn-close-narrow" onClick={onClose} title="关闭" aria-label="关闭文件传输">
          <Icon name="close" size={16} />
        </button>
      </div>

      <div className="cz-tn-body">
        <section className="cz-ft-sec">
          <div className="cz-ft-sec__head">
            <span className="cz-ft-sec__title">发送方</span>
            {canSwitch ? <SegmentedControl aria-label="发送方" value={sender} onChange={setSender}
              items={[{ value: 'B', label: server?.name || location.hostname }, { value: 'A', label: desktop?.name || '本机' }]} /> : senderName}
          </div>
          <div className="cz-ft-sec__head">
            <span className="cz-ft-sec__title">发送到</span>
          </div>
          {targetsErr && <div className="cz-tn-hint is-bad">读不到可发送的设备：{targetsErr}</div>}
          {targets && !targetsErr && targets.length === 0 && (
            <div className="cz-tn-hint">同一账号下没有可以接收文件的设备。</div>
          )}
          {targets && targets.length > 0 && (
            <div className="cz-ft-targets" role="radiogroup" aria-label="接收设备">
              {targets.map((t) => (
                <button
                  key={t.ip}
                  type="button"
                  role="radio"
                  aria-checked={target?.ip === t.ip}
                  className={`cz-ft-target${target?.ip === t.ip ? ' is-on' : ''}`}
                  onClick={() => setPicked(t.ip)}
                  title={[t.ip, !t.online && (t.detail ? `离线 · ${t.detail}` : '离线')].filter(Boolean).join(' · ')}
                >
                  <span className={`cz-tn-dot${t.online ? ' is-on' : ''}`} aria-hidden="true" />
                  <span className="cz-ft-target__name">{t.name}</span>
                </button>
              ))}
            </div>
          )}
          <div
            onClick={choose}
            className={`cz-ft-drop${dragOver ? ' is-over' : ''}${target ? '' : ' is-disabled'}`}
            onDragOver={(e) => {
              e.preventDefault();
              e.dataTransfer.dropEffect = target && !remote && state ? 'copy' : 'none';
              setDragOver(!remote && !!state);
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={onDrop}
          >
            <Icon name="upload" size={18} />
            <span>
              {target ? remote ? fromDesktop ? `从本机 ${senderName} 发送到 ${target.name}，请点` : `选择 ${senderName} 上的文件发送到 ${target.name}：` : `拖入文件从 ${senderName} 发送到 ${target.name}，或` : '请先选择接收设备'}
              <button type="button" className="cz-tn-link" disabled={!state || !target || !!busy}>选择文件</button>
            </span>
            {target && !target.online && <span className="cz-tn-hint">这台设备离线，可能发不过去</span>}
            <input
              ref={inputRef}
              type="file"
              multiple
              hidden
              onClick={e => e.stopPropagation()}
              aria-label="选择要发送的文件"
              onChange={(e) => {
                const files = [...(e.target.files ?? [])];
                e.target.value = '';
                if (!remote && state && files.length) sendFiles(files);
              }}
            />
          </div>
          {jobs.length > 0 && (
            <ul className="cz-ft-jobs">
              {jobs.map((j) => (
                <li key={j.id} className="cz-ft-job">
                  <span className="cz-ft-job__main">
                    <span className="cz-ft-rec__name" title={j.name}>{j.name}</span>
                    <span className="cz-ft-bar" aria-hidden="true"><span style={{ width: `${Math.round(j.ratio * 100)}%` }} /></span>
                    <span className="cz-ft-rec__sub">
                      {`发给 ${j.target} · ${formatSize(Math.round(j.size * j.ratio))} / ${formatSize(j.size)}`}
                    </span>
                  </span>
                  <button type="button" className="cz-tn-chip" onClick={() => j.ctrl.abort()}>取消</button>
                </li>
              ))}
            </ul>
          )}
        </section>

        {state && (
          <section className="cz-ft-sec">
            <div className="cz-ft-sec__head">
              <span className="cz-ft-sec__title">接收</span>
              <span className={`cz-tn-hint${state.receiver === 'error' ? ' is-bad' : ''}`}>{receiverText(state)}</span>
              <span className="cz-tn-grow" />
              {local && (
                <MiniSwitch
                  checked={state.autoReceive}
                  disabled={busy !== null}
                  label="自动接收"
                  onChange={(on) => void run('auto', async () => {
                    setState(await api.transferSettings({ autoReceive: on }));
                  })}
                />
              )}
            </div>
            {editDir !== null ? (
              <form
                className="cz-tn-rename"
                onSubmit={(e) => {
                  e.preventDefault();
                  saveDir();
                }}
              >
                <input autoFocus value={editDir} onChange={(e) => setEditDir(e.target.value)} spellCheck={false} aria-label="接收目录" />
                <button type="submit" className="cz-tn-btn is-primary" disabled={busy !== null}>保存</button>
                <button type="button" className="cz-tn-btn" onClick={() => setEditDir(null)}>取消</button>
              </form>
            ) : (
              <div className="cz-ft-dir">
                <span className="cz-ft-dir__path" title={state.receiveDir}>{state.receiveDir}</span>
                {local && (
                  <>
                    <button type="button" className="cz-tn-chip" onClick={() => void run('open-dir', () => api.transferOpen().then(() => undefined))}>打开</button>
                    <button type="button" className="cz-tn-chip" onClick={() => setEditDir(state.receiveDir)}>修改</button>
                  </>
                )}
              </div>
            )}
            {!local && <div className="cz-tn-hint">接收目录在运行服务的那台机器上，只能在那台机器上修改。</div>}
          </section>
        )}

        {state && (
          <section className="cz-ft-sec">
            <div className="cz-ft-sec__head">
              <span className="cz-ft-sec__title">记录</span>
              <span className="cz-tn-grow" />
              {state.history.length > 0 && (
                <button type="button" className="cz-tn-btn" disabled={busy !== null} onClick={() => void run('clear', () => api.transferClear().then(() => undefined))}>
                  清空
                </button>
              )}
            </div>
            {state.history.length === 0 ? (
              <div className="cz-tn-hint">还没有收发过文件。</div>
            ) : (
              <ul className="cz-ft-recs">{state.history.map(renderRecord)}</ul>
            )}
          </section>
        )}
      </div>

      {picker && open && <PickerDialog mode="files" title={`选择 ${senderName} 上的文件`} onDone={paths => {
        setPicker(null);
        paths.forEach(path => void sendPath(path, picker));
      }} />}
      {toast && <div className={`cz-tn-toast${toast.bad ? ' is-bad' : ''}`} role="status">{toast.text}</div>}
    </div>,
    document.body,
  );
}
