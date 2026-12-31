import type { CompressionProgress } from '@cosyee/shared';

const phases = {
  waiting: '等待压缩', check: '压缩前检查', compact: '压缩中',
  restore: '恢复上下文', inject: '带回纪要', failed: '压缩未完成',
};

/** 本地压缩轮和引擎进度共用同一条状态行。 */
export function CompressionHeading({ label, active = true }: { label: string; active?: boolean }) {
  return (
    <div className="cz-flow__compression-heading" role="status" aria-atomic="true" data-active={active || undefined}>
      <i className="cz-flow__compression-rail" aria-hidden="true" />
      <span>{label}</span>
      <i className="cz-flow__compression-rail" aria-hidden="true" />
    </div>
  );
}

export function CompressionStatus({ progress }: { progress: CompressionProgress }) {
  const { phase, error } = progress;
  if (phase === 'done') return null;
  return (
    <div className="cz-flow__compression" data-phase={phase} title={phase === 'failed' ? error : undefined}>
      <CompressionHeading label={phases[phase]} active={phase !== 'failed'} />
    </div>
  );
}
