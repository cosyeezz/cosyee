import '../styles/tokens.css';
import '../ui/flow/flow.css';
import { CompressionStatus } from '../ui/flow/CompressionStatus';

const startedAt = Date.now() - 18_000;

export default function CompressionPreview() {
  return (
    <main className="cz-flow cz-flow__column">
      {(['waiting', 'check', 'compact', 'restore', 'inject', 'done', 'failed'] as const).map(phase => (
        <CompressionStatus key={phase} waiting={phase === 'waiting' ? 2 : 0} progress={{
          startedAt, origin: phase === 'waiting' ? 'manual' : phase === 'compact' ? 'native' : 'presend', phase,
          attempt: phase === 'check' ? 2 : 1,
          before: 142000, after: 18600, error: phase === 'failed' ? '压缩已中断' : undefined,
        }} />
      ))}
    </main>
  );
}
