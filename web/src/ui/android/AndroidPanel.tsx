// 工具箱「安卓模拟器」：管理本机的 Android 模拟器（AVD），投屏 tailnet 上其它 Cosyee 共享的模拟器。
// - 模拟器套件没装时直接在这里安装（走本机组件 android 的安装接口，轮询组件日志显示进度）。
// - 本机设备：启动 / 关机 / 冷启动；展开后是常用操作、号码 / 运营商 / 代理设置、克隆 / 备份 / 删除。
// - 远程模拟器：独立 scrcpy 窗口投屏，不嵌入 Cosyee；底部开关决定本机模拟器能不能被别的设备投屏。
// 浮层外壳沿用 Tailscale 面板（.cz-tn-*），本面板专有样式在 AndroidPanel.css（.cz-an-*）。
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ANDROID_AVD_NAME_RE, type AndroidAvd, type AndroidMirror, type AndroidRemoteList, type AndroidSdkInfo, type AndroidState, type ComponentStatus } from '@cosyee/shared';
import { api, isRemoteHost, shouldUseLocalRemoteBridge } from '../../core/api';
import { startVisibleInterval } from '../../core/visibility';
import { Icon } from '../icons/Icon';
import { Button, TextField } from '../kit';
import { DevicePicker } from './DevicePicker';
import { MiniSwitch } from '../toolbox/MiniSwitch';
import { inertLeaving, useAlwaysPresence } from '../twofa/motion';
import { ago } from '../tailnet/TailnetPanel';
import { formatSize } from '../transfer/FilesPanel';
import '../tailnet/TailnetPanel.css';
import '../transfer/FilesPanel.css';
import './AndroidPanel.css';

export type AndroidPanelClient = Pick<
  typeof api,
  | 'tailnetDevices' | 'androidState' | 'androidLocalState' | 'androidShareGrant' | 'androidInstallLocalScrcpy' | 'androidLocalLog'
  | 'androidCreate' | 'androidStart' | 'androidStop' | 'androidRename' | 'androidClone' | 'androidBackup' | 'androidRestore'
  | 'androidSetPhone' | 'androidSetCarrier' | 'androidSetProxy' | 'androidDelete' | 'androidSms' | 'androidOpen'
  | 'androidScreenshotUrl' | 'androidInstallApk' | 'androidSetShare' | 'androidRemotes' | 'androidMirrors' | 'androidMirror'
  | 'androidStopMirror' | 'components' | 'updateComponent' | 'installComponentPart' | 'componentLog'
>;

export type AndroidPanelMode = 'local' | 'remote-bridge' | 'remote-no-bridge';

export function detectAndroidPanelMode(): AndroidPanelMode {
  if (!isRemoteHost()) return 'local';
  return shouldUseLocalRemoteBridge() ? 'remote-bridge' : 'remote-no-bridge';
}

export interface AndroidPanelProps {
  open: boolean;
  onClose: () => void;
  client?: AndroidPanelClient;
  mode?: AndroidPanelMode;
}

const defaultClient: AndroidPanelClient = api;
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const POLL_MS = 3000;
const JOB_POLL_MS = 1500;
const BOOT_POLL_MS = 2000;
const BOOT_TIMEOUT_MS = 3 * 60_000;
const LOG_KEEP = 200;

/** 设备行的副标题：机型 · Android 版本 · 状态 */
export function avdSubtitle(a: AndroidAvd, busy: string | undefined): string {
  const status = busy ? `正在${busy}…` : a.running ? (a.serial ? `运行中 · ${a.serial}` : '运行中') : '已关机';
  return [a.device, a.api ? `Android ${a.api}` : null, a.width && a.height ? `${a.width}×${a.height}` : null, status]
    .filter(Boolean)
    .join(' · ');
}

/** 对端 adb 版本和本机不一致时的提示；有一边不知道就不提示 */
export function adbMismatch(local: string | null, remote: string | null | undefined): string | null {
  if (!local || !remote || local === remote) return null;
  return `对方 platform-tools ${remote}，本机 ${local}，版本不一致时投屏可能失败，两边都更新到最新`;
}

type Confirm = { name: string; kind: 'delete' | 'wipe' };
type Form =
  | { name: string; kind: 'sms'; from: string; text: string }
  | { name: string; kind: 'clone' | 'rename'; target: string }
  | null;
type Job = { id: 'suite' | 'scrcpy'; lines: string[] };

export default function AndroidPanel({ open, onClose, client = defaultClient, mode: modeProp }: AndroidPanelProps) {
  const mode = modeProp ?? detectAndroidPanelMode();
  const panelRef = useRef<HTMLDivElement>(null);
  const apkRef = useRef<HTMLInputElement>(null);
  const apkTarget = useRef<string | null>(null);
  /** 组件日志读到的位置（日志缓冲是套件和部件共用的） */
  const logNext = useRef(0);
  /** 远程+桥模式下等待开机自动投屏的轮询（面板关闭后也继续） */
  const bootWatchers = useRef<Map<string, () => void>>(new Map());
  const { mounted, leaving } = useAlwaysPresence(open, panelRef, 130);
  const [anchorPos, setAnchorPos] = useState<{ top: number; right: number } | null>(null);
  const [state, setState] = useState<AndroidState | null>(null);
  const [stateErr, setStateErr] = useState<string | null>(null);
  const [localSdk, setLocalSdk] = useState<AndroidSdkInfo | null>(null);
  const localSdkRef = useRef<AndroidSdkInfo | null>(null);
  localSdkRef.current = localSdk;
  const [comp, setComp] = useState<ComponentStatus | null>(null);
  const [remotes, setRemotes] = useState<AndroidRemoteList | null>(null);
  const [displayName, setDisplayName] = useState('');
  useEffect(() => {
    if (!open) return;
    let active = true;
    void client.tailnetDevices().then(list => {
      if (active) setDisplayName(list.devices.find(d => d.self)?.name ?? '');
    }, () => { if (active) setDisplayName(''); });
    return () => { active = false; };
  }, [open, client]);
  const [remotesErr, setRemotesErr] = useState<string | null>(null);
  const [mirrors, setMirrors] = useState<AndroidMirror[]>([]);
  const [loading, setLoading] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [form, setForm] = useState<Form>(null);
  const [phoneDraft, setPhoneDraft] = useState<Record<string, string>>({});
  const [proxyDraft, setProxyDraft] = useState<Record<string, string>>({});
  const [creating, setCreating] = useState<{ preset: string; name: string } | null>(null);
  const [restoring, setRestoring] = useState<{ file: string; name: string } | null>(null);
  const [shot, setShot] = useState<{ name: string; url: string } | null>(null);
  const [upload, setUpload] = useState<{ name: string; file: string; ratio: number } | null>(null);
  const [job, setJob] = useState<Job | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [toast, setToast] = useState<{ text: string; bad?: boolean } | null>(null);
  const now = Date.now();

  const loadState = useCallback(async () => {
    try {
      setState(await client.androidState());
      setStateErr(null);
    } catch (e) {
      setStateErr(errText(e));
    }
  }, [client]);

  const loadComp = useCallback(async () => {
    try {
      const { list } = await client.components();
      const c = list.find((x) => x.id === 'android') ?? null;
      setComp(c);
      return c;
    } catch {
      return null;
    }
  }, [client]);

  const loadLocalSdk = useCallback(async () => {
    if (mode !== 'remote-bridge') return null;
    try {
      const s = await client.androidLocalState();
      setLocalSdk(s.sdk);
      return s.sdk;
    } catch {
      return null;
    }
  }, [client, mode]);

  const loadRemotes = useCallback(async () => {
    if (mode === 'remote-no-bridge') return;
    try {
      const [r, m] = await Promise.all([client.androidRemotes(), client.androidMirrors()]);
      setRemotes(r);
      setMirrors(m);
      setRemotesErr(null);
    } catch (e) {
      setRemotesErr(errText(e));
    }
  }, [client, mode]);

  const reload = useCallback(async () => {
    setLoading(true);
    await Promise.all([loadState(), loadComp(), loadLocalSdk(), loadRemotes()]);
    setLoading(false);
  }, [loadState, loadComp, loadLocalSdk, loadRemotes]);

  useEffect(() => {
    if (open) void reload();
  }, [open, reload]);

  useEffect(() => {
    const watchers = bootWatchers.current;
    return () => {
      for (const stop of watchers.values()) stop();
      watchers.clear();
    };
  }, []);

  const hasBootingRemoteRef = useRef(false);
  hasBootingRemoteRef.current = Boolean(
    remotes?.remotes.some(
      (r) =>
        r.machine.toLowerCase() !== state?.machine.toLowerCase() &&
        r.online &&
        r.info &&
        !r.info.disabled &&
        r.info.devices.some((d) => d.booted === false),
    ),
  );

  // 启动、关机、克隆等在后台跑，打开期间定时刷新本机状态和投屏会话；远程列表有开机中设备时一并刷新
  useEffect(() => {
    if (!open) return;
    return startVisibleInterval(() => {
      void loadState();
      if (mode !== 'remote-no-bridge') {
        if (hasBootingRemoteRef.current) void loadRemotes();
        else void client.androidMirrors().then(setMirrors, () => undefined);
      }
    }, POLL_MS);
  }, [open, loadState, loadRemotes, client, mode]);

  // 套件 / scrcpy 安装中：追组件日志，任务结束后刷新
  const jobId = job?.id ?? null;
  useEffect(() => {
    if (!open || !jobId) return;
    let stopped = false;
    const isLocalBridgeScrcpy = jobId === 'scrcpy' && mode === 'remote-bridge';
    const tick = async () => {
      try {
        if (isLocalBridgeScrcpy) {
          const log = await client.androidLocalLog(logNext.current);
          if (stopped) return;
          const lines = log.next < logNext.current ? (await client.androidLocalLog(0)).lines : log.lines;
          logNext.current = log.next;
          if (lines.length) setJob((j) => (j ? { ...j, lines: [...j.lines, ...lines].slice(-LOG_KEEP) } : j));
          const failLine = lines.find((l) => /^\[scrcpy\] 失败：/.test(l));
          if (failLine) {
            setJob(null);
            setToast({ text: `安装失败：${failLine.replace(/^\[scrcpy\] 失败：/, '')}`, bad: true });
            return;
          }
          const ls = await loadLocalSdk();
          if (stopped) return;
          if (ls?.scrcpy || lines.some((l) => /^\[scrcpy\] 已安装/.test(l))) {
            setJob(null);
            setToast({ text: '本机 scrcpy 已装好' });
          }
          return;
        }
        const log = await client.componentLog('android', logNext.current);
        if (stopped) return;
        // 新任务开始时服务端会清空日志，位置倒回来就从头读
        const lines = log.next < logNext.current ? (await client.componentLog('android', 0)).lines : log.lines;
        logNext.current = log.next;
        if (lines.length) setJob((j) => (j ? { ...j, lines: [...j.lines, ...lines].slice(-LOG_KEEP) } : j));
        const c = await loadComp();
        const running = jobId === 'suite' ? c?.job?.state === 'running' : c?.parts?.find((p) => p.id === jobId)?.job?.state === 'running';
        if (running || stopped) return;
        const failed = jobId === 'suite' ? c?.job?.error : c?.parts?.find((p) => p.id === jobId)?.job?.error;
        setJob(null);
        setToast(failed ? { text: `安装失败：${failed}`, bad: true } : { text: jobId === 'suite' ? '模拟器套件已装好' : 'scrcpy 已装好' });
        void loadState();
      } catch {
        // 服务重启等瞬时错误：下一轮再试
      }
    };
    const stop = startVisibleInterval(() => void tick(), JOB_POLL_MS);
    void tick();
    return () => {
      stopped = true;
      stop();
    };
  }, [open, jobId, client, loadComp, loadState, loadLocalSdk, mode]);

  // 打开面板时如果组件已经在安装（别处点的），接上日志
  useEffect(() => {
    if (job || !comp) return;
    logNext.current = 0;
    if (comp.job?.state === 'running') setJob({ id: 'suite', lines: [] });
    else if (mode === 'local' && comp.parts?.find((p) => p.id === 'scrcpy')?.job?.state === 'running') setJob({ id: 'scrcpy', lines: [] });
  }, [comp, job, mode]);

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

  const hasOverlay = confirm !== null || form !== null || creating !== null || restoring !== null || shot !== null;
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
      if (hasOverlay) {
        setConfirm(null);
        setForm(null);
        setCreating(null);
        setRestoring(null);
        setShot(null);
      } else onClose();
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, onClose, hasOverlay]);

  const run = useCallback(
    async (key: string, fn: () => Promise<string | void>) => {
      setBusy(key);
      try {
        const msg = await fn();
        if (msg) setToast({ text: msg });
      } catch (e) {
        setToast({ text: errText(e), bad: true });
      } finally {
        setBusy(null);
        void loadState();
      }
    },
    [loadState],
  );

  const installSuite = () =>
    void run('suite', async () => {
      await client.updateComponent('android');
      logNext.current = 0;
      setJob({ id: 'suite', lines: [] });
    });

  const installScrcpy = () =>
    void run('scrcpy', async () => {
      if (mode === 'remote-bridge') await client.androidInstallLocalScrcpy();
      else await client.installComponentPart('android', 'scrcpy');
      logNext.current = 0;
      setJob({ id: 'scrcpy', lines: [] });
    });

  /** 远程+桥：投屏服务器 B 上的一台运行中 AVD（共享未开时先临时授权 2 分钟） */
  const mirrorServerAvd = useCallback(
    async (avdName: string, serial: string, curState?: AndroidState) => {
      const st = curState ?? state;
      if (!st) throw new Error('尚未读取到模拟器状态');
      if (!st.share.enabled) await client.androidShareGrant();
      const mm = await client.androidMirror(st.machine, serial);
      setMirrors((xs) => [...xs.filter((x) => x.id !== mm.id), mm]);
      return `已打开 ${avdName} 的投屏窗口`;
    },
    [client, state],
  );

  /** 远程+桥：发起启动后后台等 sys.boot_completed=1，开机完成自动拉起投屏；面板关闭后也继续，3 分钟超时 */
  const watchBootAndMirror = useCallback(
    (name: string) => {
      if (mode !== 'remote-bridge') return;
      bootWatchers.current.get(name)?.();
      let cancelled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const stop = () => {
        cancelled = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (bootWatchers.current.get(name) === stop) bootWatchers.current.delete(name);
      };
      bootWatchers.current.set(name, stop);
      const deadline = Date.now() + BOOT_TIMEOUT_MS;

      const poll = async () => {
        if (cancelled) return;
        const s = await client.androidState().catch(() => null);
        if (cancelled) return;
        if (s) {
          setState(s);
          const a = s.avds.find((x) => x.name === name);
          if (!a) {
            stop();
            return;
          }
          if (a.running && a.serial && a.booted) {
            stop();
            const curMirrors = await client.androidMirrors().catch(() => []);
            if (curMirrors.some((m) => m.machine === s.machine && m.serial === a.serial)) return;
            let hasScrcpy = Boolean(localSdkRef.current?.scrcpy);
            if (!hasScrcpy) {
              const ls = await loadLocalSdk();
              hasScrcpy = Boolean(ls?.scrcpy);
            }
            if (!hasScrcpy) {
              setToast({ text: `${name} 已开机，但本机未安装 scrcpy，无法自动投屏`, bad: true });
              return;
            }
            try {
              await mirrorServerAvd(name, a.serial, s);
              setToast({ text: `已自动打开 ${name} 的投屏窗口` });
            } catch (e) {
              setToast({ text: `${name} 自动投屏失败：${errText(e)}`, bad: true });
            }
            return;
          }
          if (!s.busy[name] && !a.running && a.lastError) {
            stop();
            return;
          }
        }
        if (Date.now() >= deadline) {
          stop();
          setToast({ text: `${name} 等待开机超时，可稍后手动点「投屏」`, bad: true });
          return;
        }
        timer = setTimeout(() => void poll(), BOOT_POLL_MS);
      };
      timer = setTimeout(() => void poll(), BOOT_POLL_MS);
    },
    [client, mode, loadLocalSdk, mirrorServerAvd],
  );

  /** 先关机，等后台关完再按新设置启动 */
  const restart = (name: string) =>
    void run(`restart-${name}`, async () => {
      await client.androidStop(name);
      const deadline = Date.now() + 90_000;
      for (;;) {
        const s = await client.androidState();
        setState(s);
        const a = s.avds.find((x) => x.name === name);
        if (!a) throw new Error(`没有名为 ${name} 的设备`);
        if (!a.running && !s.busy[name]) {
          if (a.lastError) throw new Error(a.lastError);
          break;
        }
        if (Date.now() > deadline) throw new Error('关机超时，稍后再试');
        await new Promise((r) => setTimeout(r, 1000));
      }
      await client.androidStart(name);
      watchBootAndMirror(name);
      return `${name} 正在按新设置启动`;
    });

  const pickApk = (serial: string) => {
    apkTarget.current = serial;
    apkRef.current?.click();
  };

  const sendApk = (file: File) => {
    const serial = apkTarget.current;
    if (!serial) return;
    const avd = state?.avds.find((a) => a.serial === serial)?.name ?? serial;
    setUpload({ name: avd, file: file.name, ratio: 0 });
    client
      .androidInstallApk(serial, file, file.name, (ratio) => setUpload((u) => (u ? { ...u, ratio } : u)))
      .then(() => setToast({ text: `已在 ${avd} 上安装 ${file.name}` }))
      .catch((e) => setToast({ text: `${file.name} 安装失败：${errText(e)}`, bad: true }))
      .finally(() => setUpload(null));
  };

  if (!mounted) return null;

  const sdk = state?.sdk ?? null;
  const scrcpySdk = mode === 'remote-bridge' ? localSdk : sdk;
  const scrcpyReady = Boolean(scrcpySdk?.scrcpy);
  const suiteRunning = job?.id === 'suite';
  const subtitle = stateErr
    ?? (!sdk
      ? '读取中…'
      : sdk.installed
        ? [sdk.emulatorVersion && `emulator ${sdk.emulatorVersion}`, sdk.platformToolsVersion && `platform-tools ${sdk.platformToolsVersion}`].filter(Boolean).join(' · ') || sdk.root
        : '没装模拟器套件');
  const opBusy = busy !== null;

  const renderAvd = (a: AndroidAvd) => {
    const b = state?.busy[a.name];
    const isOpen = expanded === a.name;
    const disabled = opBusy || !!b || suiteRunning;
    const confirmHere = confirm?.name === a.name ? confirm : null;
    const formHere = form?.name === a.name ? form : null;
    const carriers = state?.carriers ?? [];
    const phone = phoneDraft[a.name] ?? a.phoneNumber ?? '';
    const proxyUrl = proxyDraft[a.name] ?? a.proxy.url;
    return (
      <li key={a.name} className={`cz-an-avd${isOpen ? ' is-open' : ''}`}>
        <div className="cz-an-avd__row">
          <button
            type="button"
            className="cz-an-avd__main"
            aria-expanded={isOpen}
            onClick={() => {
              setExpanded(isOpen ? null : a.name);
              setConfirm(null);
              setForm(null);
            }}
          >
            <span className={`cz-tn-dot${a.running ? ' is-on' : ''}`} aria-hidden="true" />
            <span className="cz-an-avd__text">
              <span className="cz-an-avd__name">{a.name}</span>
              <span className="cz-an-avd__sub">{avdSubtitle(a, b)}</span>
            </span>
            <Icon name={isOpen ? 'chevron-up' : 'chevron-down'} size={13} />
          </button>
          {b ? (
            <Icon name="refresh" size={14} className="cz-tn-spin" />
          ) : a.running ? (
            <>
              <button type="button" className="cz-tn-btn" disabled={disabled} onClick={() => void run(`stop-${a.name}`, () => client.androidStop(a.name).then(() => `${a.name} 正在关机`))}>
                关机
              </button>
            </>
          ) : (
            <>
              <button type="button" className="cz-tn-chip" disabled={disabled} title="不读快照，完整开机" onClick={() => void run(`cold-${a.name}`, async () => {
                await client.androidStart(a.name, { cold: true });
                watchBootAndMirror(a.name);
                return `${a.name} 正在冷启动`;
              })}>
                冷启动
              </button>
              <button type="button" className="cz-tn-btn is-primary" disabled={disabled || !sdk?.installed} onClick={() => void run(`start-${a.name}`, async () => {
                await client.androidStart(a.name);
                watchBootAndMirror(a.name);
                return `${a.name} 正在启动`;
              })}>
                启动
              </button>
            </>
          )}
        </div>
        {a.lastError && <div className="cz-tn-hint is-bad cz-an-avd__err">{a.lastError}</div>}

        {isOpen && (
          <div className="cz-an-detail">
            <div className="cz-an-group">
              <span className="cz-an-group__title">常用</span>
              {a.running && a.serial ? (
                <div className="cz-an-actions">
                  <button type="button" className="cz-tn-chip" onClick={() => setShot({ name: a.name, url: client.androidScreenshotUrl(a.serial!) })}>截图</button>
                  <button type="button" className="cz-tn-chip" disabled={upload !== null} onClick={() => pickApk(a.serial!)}>安装 APK</button>
                  <button type="button" className="cz-tn-chip" onClick={() => setForm({ name: a.name, kind: 'sms', from: '10086', text: '' })}>发短信</button>
                  <button type="button" className="cz-tn-chip" disabled={opBusy} onClick={() => void run(`settings-${a.name}`, () => client.androidOpen(a.serial!, 'settings').then(() => undefined))}>打开设置</button>
                  <button type="button" className="cz-tn-chip" disabled={opBusy} onClick={() => void run(`play-${a.name}`, () => client.androidOpen(a.serial!, 'play').then(() => undefined))}>Play 商店</button>
                </div>
              ) : (
                <div className="cz-tn-hint">{a.running ? '等 adb 连上设备后才能操作。' : '启动后可以截图、装 APK、发短信。'}</div>
              )}
              {upload?.name === a.name && (
                <div className="cz-an-upload">
                  <span className="cz-an-avd__sub">{`正在安装 ${upload.file} · ${Math.round(upload.ratio * 100)}%`}</span>
                  <span className="cz-ft-bar" aria-hidden="true"><span style={{ width: `${Math.round(upload.ratio * 100)}%` }} /></span>
                </div>
              )}
              {formHere?.kind === 'sms' && (
                <form
                  className="cz-an-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const { from, text } = formHere;
                    if (!from.trim() || !text.trim() || !a.serial) return;
                    void run(`sms-${a.name}`, async () => {
                      await client.androidSms(a.serial!, from.trim(), text);
                      setForm(null);
                      return '短信已发到模拟器';
                    });
                  }}
                >
                  <label className="cz-tn-field"><span>发件人</span>
                    <input autoFocus value={formHere.from} onChange={(e) => setForm({ ...formHere, from: e.target.value })} spellCheck={false} />
                  </label>
                  <label className="cz-tn-field"><span>内容</span>
                    <input value={formHere.text} onChange={(e) => setForm({ ...formHere, text: e.target.value })} placeholder="【某某】您的验证码是 123456" />
                  </label>
                  <div className="cz-an-form__btns">
                    <button type="button" className="cz-tn-btn" onClick={() => setForm(null)}>取消</button>
                    <button type="submit" className="cz-tn-btn is-primary" disabled={opBusy || !formHere.from.trim() || !formHere.text.trim()}>发送</button>
                  </div>
                </form>
              )}
              {!a.running && (
                confirmHere?.kind === 'wipe' ? (
                  <div className="cz-an-confirm">
                    <span>清除 {a.name} 的全部数据（账号、应用、文件），恢复成刚建好的样子？</span>
                    <button type="button" className="cz-tn-btn" onClick={() => setConfirm(null)}>取消</button>
                    <button
                      type="button"
                      className="cz-tn-btn is-danger-solid"
                      disabled={disabled}
                      onClick={() => void run(`wipe-${a.name}`, async () => {
                        setConfirm(null);
                        await client.androidStart(a.name, { wipe: true });
                        watchBootAndMirror(a.name);
                        return `${a.name} 正在清除数据并启动`;
                      })}
                    >
                      清除并启动
                    </button>
                  </div>
                ) : (
                  <button type="button" className="cz-tn-link cz-an-danger-link" disabled={disabled} onClick={() => setConfirm({ name: a.name, kind: 'wipe' })}>清除数据…</button>
                )
              )}
            </div>

            <div className="cz-an-group">
              <span className="cz-an-group__title">设备设置</span>
              <form
                className="cz-an-line"
                onSubmit={(e) => {
                  e.preventDefault();
                  const v = phone.replace(/[\s-]/g, '');
                  void run(`phone-${a.name}`, async () => {
                    await client.androidSetPhone(a.name, v || null);
                    setPhoneDraft(({ [a.name]: _, ...rest }) => rest);
                    return v ? '已保存本机号码' : '已恢复默认号码';
                  });
                }}
              >
                <label className="cz-an-line__label" htmlFor={`cz-an-phone-${a.name}`}>本机号码</label>
                <input
                  id={`cz-an-phone-${a.name}`}
                  className="cz-an-input"
                  value={phone}
                  onChange={(e) => setPhoneDraft((d) => ({ ...d, [a.name]: e.target.value }))}
                  placeholder="默认（含国家区号，如 8613800138000）"
                  inputMode="tel"
                  spellCheck={false}
                />
                <button type="submit" className="cz-tn-chip" disabled={opBusy || phone === (a.phoneNumber ?? '')}>保存</button>
              </form>
              <div className="cz-an-line">
                <label className="cz-an-line__label" htmlFor={`cz-an-carrier-${a.name}`}>运营商</label>
                <select
                  id={`cz-an-carrier-${a.name}`}
                  className="cz-an-input"
                  value={a.carrier ?? ''}
                  disabled={opBusy}
                  onChange={(e) => {
                    const v = e.target.value || null;
                    void run(`carrier-${a.name}`, () => client.androidSetCarrier(a.name, v).then(() => (v ? '已保存运营商' : '已恢复默认运营商')));
                  }}
                >
                  <option value="">默认</option>
                  {carriers.map((c) => <option key={c.mccmnc} value={c.mccmnc}>{c.label}</option>)}
                </select>
              </div>
              <form
                className="cz-an-line"
                onSubmit={(e) => {
                  e.preventDefault();
                  void run(`proxy-${a.name}`, async () => {
                    await client.androidSetProxy(a.name, a.proxy.enabled, proxyUrl.trim());
                    setProxyDraft(({ [a.name]: _, ...rest }) => rest);
                    return '已保存代理地址';
                  });
                }}
              >
                <span className="cz-an-line__label">走本机代理</span>
                <input
                  className="cz-an-input"
                  aria-label="代理地址"
                  value={proxyUrl}
                  onChange={(e) => setProxyDraft((d) => ({ ...d, [a.name]: e.target.value }))}
                  placeholder="默认用系统代理，如 http://127.0.0.1:7890"
                  spellCheck={false}
                />
                {proxyUrl !== a.proxy.url && <button type="submit" className="cz-tn-chip" disabled={opBusy}>保存</button>}
                <MiniSwitch
                  checked={a.proxy.enabled}
                  disabled={opBusy}
                  label="走本机代理"
                  onChange={(on) => void run(`proxy-${a.name}`, async () => {
                    await client.androidSetProxy(a.name, on, proxyUrl.trim());
                    setProxyDraft(({ [a.name]: _, ...rest }) => rest);
                  })}
                />
              </form>
              {state?.hostTun && (
                <div className={`cz-tn-hint${a.proxy.enabled ? ' is-bad' : ''}`}>
                  {a.proxy.enabled
                    ? `本机已开全局代理（${state.hostTun.procs.join('、')}，网卡 ${state.hostTun.iface}），模拟器不开代理也会走它；开着模拟器代理会让 HTTPS 网页打不开，建议关掉。`
                    : `本机已开全局代理（${state.hostTun.procs.join('、')}，网卡 ${state.hostTun.iface}），模拟器不用开代理。`}
                </div>
              )}
              {a.running && !a.startedByCosyee && (a.phoneNumber || a.carrier) && (
                <div className="cz-tn-hint">这台是在 Cosyee 外面启动的，号码和运营商要由 Cosyee 重新启动后才生效。</div>
              )}
              {a.pendingRestart && (
                <div className="cz-an-pending">
                  <span>{a.running ? '设置改过了，重启后生效。' : '设置改过了，下次启动生效。'}</span>
                  {a.running && (
                    <button type="button" className="cz-tn-btn is-primary" disabled={disabled} onClick={() => restart(a.name)}>立即重启</button>
                  )}
                </div>
              )}
            </div>

            <div className="cz-an-group">
              <span className="cz-an-group__title">副本</span>
              <div className="cz-an-actions">
                <Button disabled={disabled || a.running} onClick={() => setForm({ name: a.name, kind: 'rename', target: a.name })}>改名</Button>
                <button type="button" className="cz-tn-chip" disabled={disabled} onClick={() => setForm({ name: a.name, kind: 'clone', target: `${a.name}_copy` })}>克隆</button>
                <button type="button" className="cz-tn-chip" disabled={disabled} title={a.running ? '会先安全关机' : undefined} onClick={() => void run(`backup-${a.name}`, () => client.androidBackup(a.name).then(() => `${a.name} 正在备份`))}>备份</button>
                <button type="button" className="cz-tn-chip is-danger" disabled={disabled} onClick={() => setConfirm({ name: a.name, kind: 'delete' })}>删除</button>
              </div>
              {(formHere?.kind === 'clone' || formHere?.kind === 'rename') && (
                <form
                  className="cz-tn-rename"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const t = formHere.target.trim();
                    if (!ANDROID_AVD_NAME_RE.test(t)) return;
                    void run(`${formHere.kind}-${a.name}`, async () => {
                      if (formHere.kind === 'rename') {
                        await client.androidRename(a.name, t);
                        setExpanded(t);
                        setForm(null);
                        return `已改名为 ${t}`;
                      }
                      await client.androidClone(a.name, t);
                      setForm(null);
                      return `正在克隆成 ${t}`;
                    });
                  }}
                >
                  <TextField autoFocus aria-label="新设备名" value={formHere.target} onChange={(e) => setForm({ ...formHere, target: e.target.value })} spellCheck={false} />
                  <Button type="submit" variant="primary" disabled={disabled || (formHere.kind === 'rename' && (a.running || formHere.target.trim() === a.name)) || !ANDROID_AVD_NAME_RE.test(formHere.target.trim())}>{formHere.kind === 'rename' ? '保存名称' : '克隆'}</Button>
                  <Button type="button" onClick={() => setForm(null)}>取消</Button>
                </form>
              )}
              {confirmHere?.kind === 'delete' && (
                <div className="cz-an-confirm">
                  <span>删除 {a.name} 和它的全部数据？{a.running ? '会先关机。' : ''}备份文件不受影响。</span>
                  <button type="button" className="cz-tn-btn" onClick={() => setConfirm(null)}>取消</button>
                  <button
                    type="button"
                    className="cz-tn-btn is-danger-solid"
                    disabled={disabled}
                    onClick={() => void run(`delete-${a.name}`, async () => {
                      setConfirm(null);
                      await client.androidDelete(a.name);
                      setExpanded(null);
                      return `已删除 ${a.name}`;
                    })}
                  >
                    删除
                  </button>
                </div>
              )}
            </div>
          </div>
        )}
      </li>
    );
  };

  const presets = state?.presets ?? [];
  const backups = state?.backups ?? [];
  const localAdb = remotes?.adbVersion ?? scrcpySdk?.platformToolsVersion ?? null;
  const remoteDevices = (remotes?.remotes ?? []).flatMap(r =>
    r.machine.toLowerCase() !== state?.machine.toLowerCase() && r.online && r.info && !r.info.disabled && r.info.devices.length
      ? [{ machine: r.machine, self: r.self, devices: r.info.devices, adbVersion: r.info.adbVersion }] : []);
  if (state) {
    const devices = state.avds.flatMap(a => a.running && a.serial ? [{ avd: a.name, serial: a.serial, api: a.api, booted: a.booted }] : []);
    if (devices.length) remoteDevices.unshift({ machine: state.machine, self: mode === 'local', devices, adbVersion: state.sdk.platformToolsVersion });
  }

  for (const mirror of mirrors) {
    let group = remoteDevices.find(r => r.machine === mirror.machine);
    if (!group) {
      group = { machine: mirror.machine, self: false, devices: [], adbVersion: null };
      remoteDevices.push(group);
    }
    if (!group.devices.some(d => d.serial === mirror.serial)) {
      group.devices = [...group.devices, { avd: mirror.avd ?? mirror.serial, serial: mirror.serial, api: null }];
    }
  }

  return createPortal(
    <div
      ref={panelRef}
      className={`cz-tn-pop cz-an-pop${leaving ? ' is-leaving' : ''}`}
      role="dialog"
      aria-label="安卓模拟器"
      style={anchorPos ? { top: anchorPos.top, right: anchorPos.right } : undefined}
      {...inertLeaving(leaving)}
    >
      <div className="cz-tn-head">
        <span className="cz-tn-head__ic"><Icon name="android" size={18} /></span>
        <div className="cz-tn-head__info">
          <div className="cz-tn-head__title">安卓模拟器</div>
          <div className={`cz-tn-head__sub${stateErr ? ' is-bad' : ''}`} title={subtitle}>{subtitle}</div>
        </div>
        <button type="button" className="cz-tn-icon-btn" onClick={() => void reload()} disabled={loading} title="刷新" aria-label="刷新">
          <Icon name="refresh" size={15} className={loading ? 'cz-tn-spin' : undefined} />
        </button>
        <button type="button" className="cz-tn-icon-btn cz-tn-close-narrow" onClick={onClose} title="关闭" aria-label="关闭安卓模拟器">
          <Icon name="close" size={16} />
        </button>
      </div>

      <div className="cz-tn-body">
        {sdk && (!sdk.installed || comp?.updateAvailable || suiteRunning || sdk.accel) && (
          <section className="cz-ft-sec">
            <div className="cz-ft-sec__head">
              <span className="cz-ft-sec__title">模拟器套件</span>
              <span className="cz-tn-hint">
                {suiteRunning ? '正在安装…' : sdk.installed ? `有新版 ${comp?.latest ?? ''}` : '还没装'}
              </span>
              <span className="cz-tn-grow" />
              {!suiteRunning && (!sdk.installed || comp?.updateAvailable) && (
                <button type="button" className="cz-tn-btn is-primary" disabled={opBusy || job !== null} onClick={installSuite}>
                  {sdk.installed ? '更新' : '安装'}
                </button>
              )}
            </div>
            {!sdk.installed && !suiteRunning && (
              <div className="cz-tn-hint">
                从腾讯镜像下载 platform-tools、emulator 和 Google Play 系统镜像（约 4 GB），装到 {sdk.root}。
              </div>
            )}
            {sdk.installed && comp?.updateAvailable && !suiteRunning && (
              <div className="cz-tn-hint">有模拟器或投屏在运行时不能更新，先关掉。</div>
            )}
            {sdk.accel && <div className="cz-tn-hint is-bad">{sdk.accel}</div>}
            {comp?.job?.state === 'failed' && !suiteRunning && <div className="cz-tn-hint is-bad">上次安装失败：{comp.job.error ?? '未知错误'}</div>}
            {suiteRunning && <pre className="cz-an-log" aria-label="安装日志">{job.lines.slice(-8).join('\n') || '准备中…'}</pre>}
          </section>
        )}

        <section className="cz-ft-sec">
          <div className="cz-ft-sec__head">
            <span className="cz-ft-sec__title">{displayName || state?.machine || '读取中…'}</span>
            <span className="cz-tn-grow" />
            {sdk?.installed && !creating && (
              <button
                type="button"
                className="cz-tn-btn"
                disabled={presets.length === 0}
                onClick={() => setCreating({ preset: presets[0]?.id ?? '', name: '' })}
              >
                <Icon name="plus" size={13} /> 新建设备
              </button>
            )}
          </div>
          {stateErr && <div className="cz-tn-hint is-bad">读不到模拟器状态：{stateErr}</div>}
          {creating && (
            <form
              className="cz-an-form"
              onSubmit={(e) => {
                e.preventDefault();
                const name = creating.name.trim();
                if (!ANDROID_AVD_NAME_RE.test(name) || !creating.preset) return;
                void run('create', async () => {
                  await client.androidCreate(name, creating.preset);
                  setCreating(null);
                  setExpanded(name);
                  return `已新建 ${name}`;
                });
              }}
            >
              <DevicePicker presets={presets} value={creating.preset} onChange={(preset) => setCreating({ ...creating, preset })} />
              <label className="cz-tn-field"><span>名称（字母、数字、. _ -）</span>
                <input autoFocus value={creating.name} onChange={(e) => setCreating({ ...creating, name: e.target.value })} placeholder="Pixel8_test" spellCheck={false} />
              </label>
              <div className="cz-an-form__btns">
                <button type="button" className="cz-tn-btn" onClick={() => setCreating(null)}>取消</button>
                <button type="submit" className="cz-tn-btn is-primary" disabled={opBusy || !ANDROID_AVD_NAME_RE.test(creating.name.trim())}>新建</button>
              </div>
            </form>
          )}
          {state && state.avds.length === 0 && !creating && (
            <div className="cz-tn-hint">{sdk?.installed ? '还没有模拟器，点「新建设备」建一台。' : '装好模拟器套件后就能新建设备。'}</div>
          )}
          {state && state.avds.length > 0 && <ul className="cz-an-avds">{state.avds.map(renderAvd)}</ul>}
          {shot && (
            <figure className="cz-an-shot">
              <img src={shot.url} alt={`${shot.name} 的截图`} />
              <figcaption>
                <span>{shot.name}</span>
                <span className="cz-tn-grow" />
                <a className="cz-tn-link" href={shot.url} target="_blank" rel="noreferrer">新窗口打开</a>
                <button type="button" className="cz-tn-link" onClick={() => setShot(null)}>关闭</button>
              </figcaption>
            </figure>
          )}
          <input
            ref={apkRef}
            type="file"
            accept=".apk,application/vnd.android.package-archive"
            hidden
            aria-label="选择 APK"
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = '';
              if (f) sendApk(f);
            }}
          />
        </section>

        {backups.length > 0 && (
          <section className="cz-ft-sec">
            <div className="cz-ft-sec__head">
              <span className="cz-ft-sec__title">备份</span>
              <span className="cz-tn-hint" title={state?.backupDir}>{state?.backupDir}</span>
            </div>
            <ul className="cz-ft-recs">
              {backups.map((bk) => (
                <li key={bk.file} className="cz-ft-rec">
                  <span className="cz-ft-rec__main">
                    <span className="cz-ft-rec__name" title={bk.file}>{bk.avd}</span>
                    <span className="cz-ft-rec__sub">{`${ago(new Date(bk.at).toISOString(), now)} · ${formatSize(bk.bytes)}`}</span>
                  </span>
                  {restoring?.file !== bk.file && (
                    <button
                      type="button"
                      className="cz-tn-chip"
                      disabled={opBusy}
                      onClick={() => {
                        const taken = new Set(state?.avds.map((x) => x.name));
                        setRestoring({ file: bk.file, name: taken.has(bk.avd) ? `${bk.avd}_restored` : bk.avd });
                      }}
                    >
                      恢复
                    </button>
                  )}
                </li>
              ))}
            </ul>
            {restoring && (
              <form
                className="cz-tn-rename"
                onSubmit={(e) => {
                  e.preventDefault();
                  const name = restoring.name.trim();
                  if (!ANDROID_AVD_NAME_RE.test(name)) return;
                  void run('restore', async () => {
                    await client.androidRestore(name, restoring.file);
                    setRestoring(null);
                    return `正在恢复成 ${name}`;
                  });
                }}
              >
                <input autoFocus aria-label="恢复成的设备名" value={restoring.name} onChange={(e) => setRestoring({ ...restoring, name: e.target.value })} spellCheck={false} />
                <button type="submit" className="cz-tn-btn is-primary" disabled={opBusy || !ANDROID_AVD_NAME_RE.test(restoring.name.trim())}>恢复</button>
                <button type="button" className="cz-tn-btn" onClick={() => setRestoring(null)}>取消</button>
              </form>
            )}
          </section>
        )}

        <section className="cz-ft-sec">
          <div className="cz-ft-sec__head">
            <span className="cz-ft-sec__title">投屏</span>
            <span className="cz-tn-grow" />
            {mode !== 'remote-no-bridge' && (
              <button type="button" className="cz-tn-chip" onClick={() => void loadRemotes()}>刷新</button>
            )}
          </div>
          {mode === 'remote-no-bridge' ? (
            <div className="cz-tn-hint"><Button disabled title="投屏需要在桌面客户端里打开">投屏</Button> 投屏需要在桌面客户端里打开。</div>
          ) : (
            <>
              {scrcpySdk && !scrcpySdk.scrcpy && (
                <div className="cz-an-pending">
                  <span>
                    {job?.id === 'scrcpy'
                      ? (mode === 'remote-bridge' ? '正在本机安装 scrcpy…' : '正在安装 scrcpy…')
                      : (mode === 'remote-bridge' ? '投屏需要在本机安装 scrcpy。' : '投屏需要 scrcpy。')}
                  </span>
                  {job?.id !== 'scrcpy' && (
                    <button type="button" className="cz-tn-btn is-primary" disabled={opBusy || job !== null} onClick={installScrcpy}>安装 scrcpy</button>
                  )}
                </div>
              )}
              {job?.id === 'scrcpy' && <pre className="cz-an-log" aria-label="安装日志">{job.lines.slice(-6).join('\n') || '准备中…'}</pre>}
              {remotesErr && <div className="cz-tn-hint is-bad">读不到远程设备：{remotesErr}</div>}
              {remotes && remoteDevices.length === 0 && !remotesErr && (
                <div className="cz-tn-hint">没有可投屏的运行中模拟器。</div>
              )}
              {remoteDevices.length > 0 && (
                <ul className="cz-an-remotes">
                  {remoteDevices.map((r) => {
                    const mismatch = adbMismatch(localAdb, r.adbVersion);
                    return (
                      <li key={r.machine} className="cz-an-remote">
                        <div className="cz-an-remote__head">
                          <span className="cz-tn-dot is-on" aria-hidden="true" />
                          <span className="cz-an-avd__name">{r.machine === state?.machine ? displayName || r.machine : r.machine}</span>
                          {r.self && <span className="cz-tn-badge">本机</span>}
                        </div>
                        {mismatch && <div className="cz-tn-hint is-bad">{mismatch}</div>}
                        {r.devices.map((d) => {
                          const m = mirrors.find((x) => x.machine === r.machine && x.serial === d.serial);
                          const booting = d.booted === false;
                          return (
                            <div key={d.serial} className="cz-an-remote__dev">
                              <span className="cz-an-avd__text">
                                <span className="cz-an-avd__name">{d.avd}</span>
                                <span className="cz-an-avd__sub">{[d.api ? `Android ${d.api}` : null, d.serial, booting ? '开机中' : null, m ? `投屏中 · ${ago(new Date(m.startedAt).toISOString(), now)}` : null].filter(Boolean).join(' · ')}</span>
                              </span>
                              {m ? (
                                <button type="button" className="cz-tn-btn" disabled={opBusy} onClick={() => void run(`unmirror-${m.id}`, async () => {
                                  await client.androidStopMirror(m.id);
                                  setMirrors(await client.androidMirrors());
                                })}>
                                  停止投屏
                                </button>
                              ) : (
                                <button type="button" className="cz-tn-btn is-primary" disabled={opBusy || !scrcpyReady || booting} title={booting ? '模拟器正在开机' : undefined} onClick={() => void run(`mirror-${r.machine}-${d.serial}`, async () => {
                                  if (r.machine === state?.machine) return mirrorServerAvd(d.avd, d.serial);
                                  const mm = await client.androidMirror(r.machine, d.serial);
                                  setMirrors((xs) => [...xs.filter((x) => x.id !== mm.id), mm]);
                                  return `已打开 ${d.avd} 的投屏窗口`;
                                })}>
                                  投屏
                                </button>
                              )}
                            </div>
                          );
                        })}
                      </li>
                    );
                  })}
                </ul>
              )}
              <div className="cz-tn-hint">投屏在单独的 scrcpy 窗口里。画面卡顿多半是 Tailscale 走了中继（DERP），到 Tailscale 面板排查直连。</div>
            </>
          )}
        </section>

        {state && (
          <section className="cz-ft-sec">
            <div className="cz-ft-sec__head">
              <span className="cz-ft-sec__title">共享</span>
              <span className="cz-an-share__label">允许其他设备投屏本机模拟器</span>
              <span className="cz-tn-grow" />
              <MiniSwitch
                checked={state.share.enabled}
                disabled={opBusy}
                label="允许其他设备投屏本机模拟器"
                onChange={(on) => void run('share', () => client.androidSetShare(on).then(() => (on ? '已允许其他设备投屏' : '已关闭共享')))}
              />
            </div>
            <div className={`cz-tn-hint${state.share.enabled && !state.share.reachable ? ' is-bad' : ''}`}>
              {state.share.enabled && !state.share.reachable
                ? '服务没在 Tailscale 模式下运行，其他设备连不上。'
                : '打开后，同一 tailnet 上的 Cosyee 能看到并操作这里运行中的模拟器。'}
            </div>
          </section>
        )}
      </div>

      {toast && <div className={`cz-tn-toast${toast.bad ? ' is-bad' : ''}`} role="status">{toast.text}</div>}
    </div>,
    document.body,
  );
}
