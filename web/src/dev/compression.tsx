import '../styles/tokens.css';
import '../ui/flow/flow.css';
import { CompressionStatus } from '../ui/flow/CompressionStatus';

export default function CompressionPreview() {
  return (
    <main style={{ display: 'grid', gap: 30, padding: 24, background: 'var(--bg)', minHeight: '100vh', alignContent: 'start' }}>
      {(['waiting', 'check', 'compact', 'restore', 'inject', 'done', 'failed'] as const).map(phase => (
        <CompressionStatus key={phase} waiting={2} progress={{
          startedAt: 1, origin: phase === 'waiting' ? 'manual' : 'presend', phase,
          before: 142000, after: 18600, error: phase === 'failed' ? '压缩已中断' : undefined,
        }} />
      ))}
    </main>
  );
}
