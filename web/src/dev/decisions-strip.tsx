// 输入框上方「讨论定稿」横条的调试页：http://127.0.0.1:5173/?dev=decisions-strip&theme=dark|light
// 数据直接写进 core/decisions 缓存（不发请求），可切换条数、长结论、多来源与展开态。
import { useEffect, useLayoutEffect, useState } from 'react';
import type { SessionConfig } from '@cosyee/shared';
import type { Decision } from '@cosyee/shared';
import '../styles/tokens.css';
import './decisions-strip.css';
import { setDecisions } from '../core/decisions';
import { DecisionStrip } from '../ui/composer/DecisionStrip';
import { Composer } from '../ui/composer/Composer';
import { MOCK_SKILLS, MOCK_SLASH_COMMANDS, mockPick, mockPreviewInfo, mockPreviewRawUrl, mockUpload } from '../mock/composer';

const SID = 'dev-decisions';

const SHORT: Decision[] = [
  { n: 1, at: Date.now() - 3600_000, decision: '横条只列仍然有效的定稿，被取代的只在右侧面板淡显。', reason: '已作废的结论留在面板查阅即可，横条要清爽。', source: 'model' },
  { n: 2, at: Date.now() - 1800_000, decision: '点开用锚定气泡，不挤压输入框。', reason: '输入框上方空间窄，就地展开会把输入框整个顶上去。', source: 'correction' },
  { n: 3, at: Date.now() - 600_000, decision: '修改、删除留在右侧面板「讨论定稿」。', reason: '', source: 'user' },
];

const LONG: Decision[] = [
  {
    n: 4,
    at: Date.now() - 300_000,
    decision: '## 数据层统一走 store\n\n右侧面板与横条共用 `core/decisions` 的一份缓存：\n\n- 按会话 LRU，最多 12 条\n- 内容不变不换引用，不触发重渲染\n- 写操作返回整份快照直接覆盖\n\n```ts\nsetDecisions(id, items)\n```\n',
    reason: '两处同时显示同一份数据，避免重复请求与状态不一致。',
    source: 'model',
    edited: true,
  },
  { n: 5, at: Date.now() - 120_000, decision: '取代第一版方案：横条不提供编辑与删除。', reason: '输入框上方空间紧，误操作代价高。', source: 'model', replaces: 2 },
  { n: 6, at: Date.now() - 60_000, decision: '气泡上方优先，空间不足翻到下方，最大高度内部滚动。', reason: '', source: 'model' },
];

const MANY: Decision[] = Array.from({ length: 14 }, (_, i) => ({
  n: 10 + i,
  at: Date.now() - i * 60_000,
  decision: `第 ${10 + i} 条：把输入框上方的定稿做成可扫读的胶囊，点开看全文。`,
  reason: '',
  source: (['model', 'correction', 'user'] as const)[i % 3],
}));

function useTheme() {
  useLayoutEffect(() => {
    const t = new URLSearchParams(location.search).get('theme');
    if (t === 'dark' || t === 'light') document.documentElement.dataset.theme = t;
  }, []);
}

export default function DecisionsStripDev() {
  useTheme();
  const [mode, setMode] = useState<'short' | 'long' | 'many' | 'empty'>('short');
  const [sid, setSid] = useState(SID);
  const [config, setConfig] = useState<SessionConfig>({ model: 'sonnet', effort: 'medium' });

  useEffect(() => {
    const items = mode === 'short' ? SHORT : mode === 'long' ? LONG : mode === 'many' ? MANY : [];
    setDecisions(sid, items);
  }, [mode, sid]);

  return (
    <div className="dev-page" style={{ display: 'flex', flexDirection: 'column', height: '100vh', maxWidth: 820, margin: '0 auto', padding: 16, gap: 12 }}>
      <div className="dev-tools" style={{ display: 'flex', gap: 12, alignItems: 'center', fontSize: 13, flexWrap: 'wrap' }}>
        <button data-mode="short" onClick={() => setMode('short')}>三条短结论</button>
        <button data-mode="long" onClick={() => setMode('long')}>长结论 + Markdown</button>
        <button data-mode="many" onClick={() => setMode('many')}>十四条（折叠）</button>
        <button data-mode="empty" onClick={() => setMode('empty')}>空</button>
        <button onClick={() => setSid(sid === SID ? `${SID}-2` : SID)}>切换会话</button>
        <span style={{ color: 'var(--text-3)' }}>{mode} · {sid}</span>
      </div>
      <div style={{ flex: 1 }} />
      <div className={`dev-pad is-${mode}`}>
        <DecisionStrip sessionId={sid} />
      </div>
      <Composer
        onSend={() => {}}
        onInterrupt={() => {}}
        running={false}
        supportsMixed={false}
        config={config}
        onConfigChange={setConfig}
        pick={mockPick}
        upload={mockUpload}
        previewInfo={mockPreviewInfo}
        previewRawUrl={mockPreviewRawUrl}
        slashCommands={MOCK_SLASH_COMMANDS}
        skills={MOCK_SKILLS}
      />
    </div>
  );
}
