import type { SessionMeta, Turn } from '@cosyee/shared';
import '../styles/tokens.css';
import '../ui/flow/flow.css';
import { CompressionStatus } from '../ui/flow/CompressionStatus';
import { ConversationView } from '../ui/flow/ConversationView';

const startedAt = Date.now() - 90_000;
const turn: Turn = {
  id: 'example', userText: '帮我检查页面布局。', attachments: [], status: 'done', statusText: '',
  startedAt, endedAt: startedAt + 80_000, answer: '已检查桌面和窄屏布局。', subagents: [],
  steps: ['桌面布局', '窄屏布局'].map((summary, index) => ({
    kind: 'tool', id: String(index), name: 'Read', input: {}, summary,
  })),
};
const meta: SessionMeta = {
  cache: turn.steps.map((_, index) => ({
    id: `m${index}`, turn: 0, input: 100, create: 0, read: 0, rate: 0, tools: [String(index)],
  })),
  compactions: [{ id: 'compact', turn: 0, trigger: 'auto', pre: 171292, post: 3747, durationMs: 66372, after: 'm0', at: startedAt + 70_000 }],
};

export default function CompressionPreview() {
  if (new URLSearchParams(location.search).has('history')) {
    return <ConversationView turns={[turn]} meta={meta} compression={{
      startedAt, origin: 'native', phase: 'done', before: 171292, after: 3747,
    }} />;
  }
  return (
    <main className="cz-flow cz-flow__column">
      {(['waiting', 'check', 'compact', 'restore', 'inject', 'done', 'failed'] as const).map(phase => (
        <CompressionStatus key={phase} progress={{
          startedAt, origin: 'native', phase, error: phase === 'failed' ? '压缩已中断' : undefined,
        }} />
      ))}
    </main>
  );
}
