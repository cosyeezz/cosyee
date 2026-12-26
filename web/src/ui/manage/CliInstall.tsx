import { useEffect, useState } from 'react';
import type { AccountKind, ComponentId, ComponentStatus } from '@cosyee/shared';
import { api, ApiError } from '../../core/api';
import { Button } from '../kit/Button';

const shortCommit = (c: string) => (/^[0-9a-f]{40}$/i.test(c) ? c.slice(0, 7) : c);

const SERVICE_TEXT: Record<NonNullable<ComponentStatus['service']>['state'], string> = {
  stopped: '已停止',
  starting: '启动中',
  ready: '运行中',
  failed: '启动失败',
};

/**
 * Kiro 分组底下组件的一行状态：kiro.rs 是版本 · 服务状态 · 可用账号数；Kiro CLI 是版本 · 能否用作子代理。
 * 没装时给「安装」按钮，安装中每秒读一次状态。更新、启停在桌面客户端的组件页
 */
export function KiroEngines({ inspectNow = false }: { inspectNow?: boolean }) {
  const [items, setItems] = useState<ComponentStatus[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const inspect = async () => {
    setLoading(true);
    try {
      setItems((await api.kiroComponents()).list);
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => {
    if (inspectNow) void inspect();
    // 只在带着安装请求打开时读一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return items ? <>
    <KiroEngineNote initial={items.find(c => c.id === 'kiro')} />
    <KiroEngineNote initial={items.find(c => c.id === 'kirocli')} id="kirocli" label="Kiro CLI" idle="已登录的 Kiro 账号可直接用作子代理" />
  </> : <Button size="sm" variant="ghost" disabled={loading} onClick={inspect}>
    {loading ? '正在读取…' : failed ? '读取失败，重试' : '查看 kiro.rs / Kiro CLI 状态'}
  </Button>;
}

function KiroEngineNote({ initial, id = 'kiro', label = 'kiro.rs', idle }: { initial?: ComponentStatus; id?: 'kiro' | 'kirocli'; label?: string; idle?: string }) {
  const [comp, setComp] = useState<ComponentStatus | null>(initial ?? null);
  const [installing, setInstalling] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  const load = () => api.kiroComponents().then((l) => l.list.find((c) => c.id === id) ?? null);

  const running = comp?.job?.state === 'running';
  useEffect(() => {
    if (!running) return;
    let alive = true;
    const t = window.setTimeout(() => {
      load().then(
        (c) => {
          if (!alive) return;
          setComp(c);
          if (c?.job?.state === 'running') setTick((n) => n + 1);
        },
        () => alive && setTick((n) => n + 1),
      );
    }, 1000);
    return () => {
      alive = false;
      window.clearTimeout(t);
    };
  }, [running, tick]);

  const install = async () => {
    setInstalling(true);
    setErr(null);
    try {
      setComp(await api.updateComponent(id));
    } catch {
      setErr('安装失败，请稍后重试。');
    } finally {
      setInstalling(false);
    }
  };

  if (!comp) return null;
  const svc = comp.service;
  const parts: string[] = [];
  if (svc) {
    parts.push(svc.state === 'stopped' && !svc.enabled ? '已手动停止' : SERVICE_TEXT[svc.state]);
    if (svc.state === 'ready' && (svc.accounts?.total ?? 0) > 0) parts.push(`${svc.accounts?.usable ?? 0}/${svc.accounts?.total ?? 0} 账号可用`);
    if (svc.outdated) parts.push('重启后用新版');
  } else if (comp.installed) {
    if (comp.updateAvailable && comp.latest) parts.push(`可更新到 ${comp.latest}`);
    else if (idle) parts.push(idle);
  }
  const quiet = !svc && !comp.updateAvailable;
  const short = svc && svc.state === 'ready' && (svc.accounts?.usable ?? 0) < (svc.accounts?.total ?? 0);
  return (
    <div className="cz-acct-mgr__note cz-kiro-eng">
      <div className="cz-kiro-eng__line">
        <span className="cz-kiro-eng__ver">{label}{comp.version ? ` ${shortCommit(comp.version)}` : ''}</span>
        {!comp.installed ? (
          running ? (
            <span className="cz-kiro-eng__step" role="status">正在安装…</span>
          ) : (
            <span className="cz-kiro-eng__acts">
              <span className="cz-kiro-eng__badge">未安装</span>
              <button type="button" className="cz-acct-mgr__btn is-primary" disabled={installing} onClick={() => void install()}>
                {installing ? '安装中…' : '安装'}
              </button>
            </span>
          )
        ) : (
          parts.length > 0 && (
            <span className={`cz-kiro-eng__step${short ? ' is-warn' : ''}${quiet ? ' is-quiet' : ''}`} role="status">
              {parts.join(' · ')}
            </span>
          )
        )}
      </div>
      {svc?.state === 'failed' && svc.error && <div className="cz-kiro-eng__err" role="alert">服务启动失败，请检查组件状态。</div>}
      {comp.job?.state === 'failed' && comp.job.error && <div className="cz-kiro-eng__err" role="alert">组件安装失败，请稍后重试。</div>}
      {err && <div className="cz-kiro-eng__err" role="alert">{err}</div>}
    </div>
  );
}

/** 分组里直接安装对应的 CLI；安装请求返回后每秒读一次状态，读不到就继续等 */
export function CliInstall({ id, label }: { id: ComponentId; label: string }) {
  const [state, setState] = useState<'idle' | 'starting' | 'running' | 'done' | 'failed'>('idle');
  const busy = state === 'starting' || state === 'running';
  const [err, setErr] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const settle = (c: ComponentStatus | undefined) => {
    if (c?.job?.state === 'running') {
      setState('running');
      return false;
    }
    setState(c?.installed ? 'done' : 'failed');
    if (!c?.installed) setErr(c?.job?.error ? `${label} 安装失败：${c.job.error}` : `${label} 安装失败，请稍后重试。`);
    return true;
  };
  useEffect(() => {
    if (state !== 'running') return;
    let alive = true;
    const t = window.setTimeout(() => {
      api.components().then(
        (l) => { if (alive && !settle(l.list.find((c) => c.id === id))) setTick((n) => n + 1); },
        () => alive && setTick((n) => n + 1),
      );
    }, 1000);
    return () => { alive = false; window.clearTimeout(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, tick]);
  const install = async () => {
    setState('starting');
    setErr(null);
    try {
      settle(await api.updateComponent(id));
    } catch (e) {
      setState('failed');
      setErr(e instanceof ApiError && e.status === 403 ? '远程连接时不能安装，请在运行 Cosyee 的电脑上操作。' : `${label} 安装失败，请稍后重试。`);
    }
  };
  return (
    <div className="cz-am-install">
      <span role="status">{state === 'done' ? `${label} 已安装` : busy ? `正在安装 ${label}…` : `没有安装 ${label}`}</span>
      {state !== 'done' && (
        <Button size="sm" disabled={busy} onClick={() => void install()}>{busy ? '安装中…' : state === 'failed' ? '重试' : '安装'}</Button>
      )}
      {err && <span className="cz-am-install__err" role="alert">{err}</span>}
    </div>
  );
}
/** 分组对应的 CLI；Kiro 有自己的组件状态，不在这里 */
export const CLI_OF: Record<Exclude<AccountKind, 'kiro'>, { id: ComponentId; label: string }> = {
  claude: { id: 'claude', label: 'Claude CLI' },
  api: { id: 'claude', label: 'Claude CLI' },
  agy: { id: 'agy', label: 'Antigravity CLI' },
  codex: { id: 'codex', label: 'Codex CLI' },
  codebuddy: { id: 'codebuddy', label: 'CodeBuddy Code' },
  dsh: { id: 'dsh', label: 'DeepSeek Harness' },
  pi: { id: 'pi', label: 'Pi' },
};
