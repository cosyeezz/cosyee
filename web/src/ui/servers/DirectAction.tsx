import { useCallback, useEffect, useRef, useState } from 'react';
import type { DirectJob } from '@cosyee/shared';
import type { DirectRequest } from '../../core/direct';
import { startVisibleInterval } from '../../core/visibility';
import { Button } from '../kit';

const labels = {
  check: '检查链路', probe: '双端探测', apply: '尝试直连', ai: 'AI 已接手', verify: '验证直连',
  done: '已恢复直连', failed: '仍在中继', cancelled: '已取消',
};

function Steps({ job }: { job: DirectJob }) {
  return job.steps.length ? <details><summary>操作详情</summary>{job.steps.map((step, i) => <div key={i}>{step}</div>)}</details> : null;
}

export function DirectResult({ job }: { job: DirectJob }) {
  return <>
    <strong className="smd-direct__row" role="status">
      已恢复直连{job.beforeMs != null && job.afterMs != null && ` · ${job.beforeMs} ms → ${job.afterMs} ms`}
    </strong>
    {job.saved && <span>已保存到我的直连经验</span>}
    <Steps job={job} />
  </>;
}

export function DirectAction({ peer, request, onDone }: { peer: string; request: DirectRequest; onDone: (job: DirectJob) => void }) {
  const [job, setJob] = useState<DirectJob | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(true);
  const seq = useRef(0);
  const observed = useRef(false);
  const run = useCallback(async (action?: 'start' | 'cancel', id?: string) => {
    const token = ++seq.current;
    if (action) setBusy(true);
    try {
      const result = await request(peer, action, id);
      if (token !== seq.current) return;
      if (!result || !('job' in result) || (result.job && result.job.peer !== peer)) throw new Error('无法确认本机任务状态');
      if (action || (result.job && result.job.phase !== 'done')) observed.current = true;
      if (result.job?.phase === 'done' && observed.current) onDone(result.job);
      setJob(result.job);
      setError('');
    } catch (e) {
      if (token === seq.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (token === seq.current) setBusy(false);
    }
  }, [peer, request, onDone]);

  useEffect(() => {
    void run();
    return () => { ++seq.current; }; // 折叠只停止观察，不取消任务
  }, [run]);
  const running = job && !['done', 'failed', 'cancelled'].includes(job.phase);
  useEffect(() => {
    if (!running || busy || error) return;
    let pending = false;
    return startVisibleInterval(() => {
      if (pending) return;
      pending = true;
      void run().finally(() => { pending = false; });
    }, 1500);
  }, [running, busy, error, run]);

  const done = job?.phase === 'done';
  return (
    <div className="smd-direct">
      <div className="smd-direct__row">
        <strong role="status">
          {done ? '上次已恢复直连' : job ? labels[job.phase] : busy ? '检查任务中…' : '本机与此设备'}
        </strong>
        {error ? <Button size="sm" onClick={() => void run()}>刷新状态</Button>
          : running ? <Button size="sm" disabled={busy} onClick={() => void run('cancel', job.id)}>取消</Button>
          : !busy && <Button size="sm" onClick={() => void run('start')}>{job && !done ? '重试' : '优化直连'}</Button>}
      </div>
      {error && <span role="alert">{error}</span>}
      {job && !done && job.message !== labels[job.phase] && <span>{job.message}</span>}
      {done && job.saved && <span>已保存到我的直连经验</span>}
      {job && <Steps job={job} />}
      {!running && !error && !busy && <span>先自动尝试，未恢复时由 AI 接手；必要时网络会短暂重连。</span>}
    </div>
  );
}
