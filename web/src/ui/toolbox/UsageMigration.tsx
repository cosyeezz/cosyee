// 旧用量的后台导入状态。导完或没有旧用量时不显示；失败可在这里重试。
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Text } from '../kit';
import './ServiceTools.css';

const POLL_MS = 3000;
type State = 'running' | 'failed' | 'done';

async function read(response: Response): Promise<State> {
  if (!response.ok) throw new Error();
  const { adoption } = await response.json();
  return adoption?.running ? 'running' : adoption?.error ? 'failed' : 'done';
}

export function UsageMigration({ onDone }: { /** 看着它导完时调用一次，用来刷新统计 */ onDone?: () => void }) {
  const [state, setState] = useState<State>();
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const seen = useRef(false);
  const done = useRef(onDone);
  done.current = onDone;

  const apply = useCallback((next: State) => {
    setState(next);
    if (next === 'running') seen.current = true;
    else if (seen.current) {
      seen.current = false;
      done.current?.();
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    async function check() {
      let next: State | undefined;
      try { next = await fetch('/api/usage-v2/status', { signal, cache: 'no-store' }).then(read); }
      catch { /* 读不到就保持原样，正在导入时下次再查 */ }
      if (signal.aborted) return;
      if (next) apply(next);
      if (next === 'running' || (!next && seen.current)) timer = window.setTimeout(check, POLL_MS);
    }
    void check();
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [attempt, apply]);

  async function retry() {
    setError(false);
    setState('running');
    seen.current = true;
    try {
      const response = await fetch('/api/usage-v2/migrate', { method: 'POST' });
      // 409：别的窗口已经重试或已经导完，重新读状态即可
      if (!response.ok && response.status !== 409) throw new Error();
      setAttempt((n) => n + 1);
    } catch {
      seen.current = false;
      setState('failed');
      setError(true);
    }
  }

  if (!state || state === 'done') return null;
  return (
    <div className="cz-usage-migration" role={state === 'failed' ? 'alert' : 'status'}>
      <Text variant="caption">
        {state === 'running' ? '正在导入旧用量，导完前统计不全。'
          : error ? '重试失败，请检查服务是否在运行。' : '旧用量没有全部导入，统计不全。原来的用量文件没有改动。'}
      </Text>
      {state === 'failed' && <Button size="sm" onClick={retry}>重新导入</Button>}
    </div>
  );
}
