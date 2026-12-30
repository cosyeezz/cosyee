import { useEffect, useState } from 'react';
import type { CompressionProgress } from '@cosyee/shared';
import { formatDuration } from './format';

const triggers = {
  manual: '手动压缩', threshold: '达到压缩阈值', idle: '闲置预压缩',
  presend: '发送前压缩', request: '模型请求压缩', native: '引擎自动压缩', quota: '换号前压缩',
};
const phases = {
  waiting: '等待主会话到达安全点', check: '正在做压缩前检查', compact: '正在压缩上下文',
  restore: '正在恢复上下文', inject: '正在带回纪要', done: '压缩完成', failed: '压缩未完成',
};

function CompressionElapsed({ startedAt }: { startedAt: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return <span role="timer">已等待 {formatDuration(now - startedAt)}</span>;
}

export function CompressionStatus({ progress, waiting = 0 }: { progress: CompressionProgress; waiting?: number }) {
  const { origin, phase, startedAt, attempt, before, after, afterEstimated, error } = progress;
  const active = phase !== 'done' && phase !== 'failed';
  const post = after == null ? null : `${afterEstimated === false ? '' : '约 '}${after.toLocaleString('zh-CN')}`;
  const pre = before?.toLocaleString('zh-CN');
  const result = post != null ? `${pre ? `${pre} → ` : '压缩后 '}${post} tokens` : pre ? `压缩前 ${pre} tokens` : null;
  return (
    <div className="cz-flow__divider cz-flow__compression" data-phase={phase}>
      <span className="cz-flow__compression-origin">
        {active && <i className="cz-flow__compact-dot" aria-hidden="true" />}
        {triggers[origin]}
      </span>
      <span role="status" aria-atomic="true">
        <strong>{phases[phase]}</strong>
        {attempt != null && attempt > 1 && ` · 第 ${attempt} 次尝试`}
        {active && waiting > 0 && ` · ${waiting} 条消息等待发送`}
        {!active && (error || result) && ` · ${error || result}`}
      </span>
      {active && Number.isFinite(startedAt) && startedAt > 0 && <CompressionElapsed key={startedAt} startedAt={startedAt} />}
      {active && <span className="cz-flow__compression-hint">“停止”会请求中断当前任务，不保证取消压缩</span>}
    </div>
  );
}
