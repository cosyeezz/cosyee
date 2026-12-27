import { useEffect, useState } from 'react';
import type { AccountKind, ComponentId, ComponentStatus } from '@cosyee/shared';
import { api, ApiError } from '../../core/api';
import { Button } from '../kit/Button';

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
  // 中文开头的名称前不加空格
  const name = /^[A-Za-z]/.test(label) ? ` ${label}` : label;
  return (
    <div className="cz-am-install">
      <span role="status">{state === 'done' ? `${label} 已安装` : busy ? `正在安装${name}…` : `没有安装${name}`}</span>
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
  codex: { id: 'codex', label: '本机 Codex CLI' },
  codebuddy: { id: 'codebuddy', label: 'CodeBuddy Code' },
  dsh: { id: 'dsh', label: 'DeepSeek Harness' },
  pi: { id: 'pi', label: 'Pi' },
};
