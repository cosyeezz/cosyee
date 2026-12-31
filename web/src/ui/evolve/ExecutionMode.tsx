import { useEffect, useRef, useState } from 'react';
import { isRemoteHost, reqRemote } from '../../core/api';
import { Button, SegmentedControl } from '../kit';

const modes = [{ value: 'standard', label: 'Standard' }, { value: 'ultra', label: 'Ultra' }] as const;
const choices = [{ value: 'inherit', label: '继承' }, ...modes] as const;
type Mode = typeof modes[number]['value'];
type Choice = typeof choices[number]['value'];
type Snapshot = { global: Mode; override: Mode | null; effective: Mode };
type Props = { sessionId?: string | null; onSaved: () => void };

async function request(id?: string | null, mode?: Choice) {
  const url = '/api/execution-mode' + (id ? `?sessionId=${encodeURIComponent(id)}` : '');
  const result = await reqRemote<Snapshot>(mode ? 'POST' : 'GET', url, mode ? { mode } : undefined);
  const valid = (value: unknown) => modes.some((item) => item.value === value);
  if (!valid(result?.global) || (result.override !== null && !valid(result.override))
    || result.effective !== (result.override ?? result.global)) throw new Error('执行模式数据格式不对');
  return result;
}

export function ExecutionMode(props: Props) {
  if (isRemoteHost()) return null;
  return <ModePicker key={props.sessionId ?? ''} {...props} />;
}

function ModePicker({ sessionId, onSaved }: Props) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [status, setStatus] = useState<'idle' | 'saving' | 'saved'>('idle');
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const alive = useRef(false);
  useEffect(() => {
    alive.current = true;
    let current = true;
    request(sessionId).then(
      (data) => { if (current) setSnapshot(data); },
      (e) => { if (current) setError(`读取失败：${e instanceof Error ? e.message : String(e)}`); },
    );
    return () => { current = false; alive.current = false; };
  }, [sessionId, retry]);

  const saving = status === 'saving';
  const save = async (id: string | undefined, mode: Choice) => {
    if (!snapshot || saving || (!id && mode === 'inherit')) return;
    setError('');
    setStatus('saving');
    try {
      const data = await request(id, mode);
      if (!alive.current) return;
      // 全局写入的响应不含当前会话的覆盖值。
      setSnapshot(id ? data : { ...data, override: snapshot.override, effective: snapshot.override ?? data.global });
      setStatus('saved');
      onSaved();
    } catch (e) {
      if (!alive.current) return;
      setStatus('idle');
      setError(`保存失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };

  return (
    <section aria-label="执行模式" aria-busy={saving}>
      <div className="cz-pp-pick">
        <b>执行模式</b>
        {snapshot && <>
          <div className="cz-pp-pick__f">全局
            <SegmentedControl size="sm" aria-label="全局执行模式" items={modes} value={snapshot.global}
              disabled={saving} onChange={(mode) => void save(undefined, mode)} />
          </div>
          {sessionId && <div className="cz-pp-pick__f">当前会话
            <SegmentedControl size="sm" aria-label="当前会话执行模式" items={choices} value={snapshot.override ?? 'inherit'}
              disabled={saving} onChange={(mode) => void save(sessionId, mode)} />
          </div>}
        </>}
        {error && <span role="alert">{error}</span>}
        {error && !snapshot && <Button size="sm" variant="ghost" onClick={() => { setError(''); setRetry((n) => n + 1); }}>重试</Button>}
      </div>
      <p className="cz-pp-lead" role="status">
        {!snapshot ? !error && '读取中…' : <span>
          {saving ? '保存中…' : status === 'saved' ? '已保存。' : ''}
          保存不会打断当前轮，下次重建时生效：<b>{snapshot.effective === 'ultra' ? 'Ultra' : 'Standard'}</b>。
        </span>}
      </p>
    </section>
  );
}
