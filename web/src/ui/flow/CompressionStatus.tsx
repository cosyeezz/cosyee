import type { CompressionProgress } from '@cosyee/shared';

const triggers = {
  manual: '手动压缩', threshold: '达到压缩阈值', idle: '闲置预压缩',
  presend: '发送前压缩', request: '模型请求压缩', native: '引擎自动压缩', quota: '换号前压缩',
};
const phases = {
  waiting: '等待当前回合结束', check: '正在整理纪要', compact: '正在生成摘要',
  restore: '正在恢复上下文', inject: '正在带回纪要', done: '压缩完成', failed: '压缩未完成',
};

export function CompressionStatus({ progress, waiting = 0 }: { progress: CompressionProgress; waiting?: number }) {
  const { origin, phase, before, after, error } = progress;
  const active = phase !== 'done' && phase !== 'failed';
  const tokens = before && after != null ? [before, after].map(n => n.toLocaleString('zh-CN')).join(' → ') + ' tokens' : before ? '压缩前 ' + before.toLocaleString('zh-CN') + ' tokens' : null;
  return (
    <div className="cz-flow__divider cz-flow__compression" data-phase={phase} role="status" aria-atomic="true">
      <span className="cz-flow__compression-origin">
        {active && <i className="cz-flow__compact-dot" aria-hidden="true" />}
        {triggers[origin]}
      </span>
      <strong>{phases[phase]}</strong>
      <span>{active ? (waiting > 0 ? waiting + ' 条消息等待发送' : '') : error ?? tokens}</span>
    </div>
  );
}
