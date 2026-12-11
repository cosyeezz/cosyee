// 输入框上方「纪要」横条的调试页：http://127.0.0.1:5173/?dev=decisions-strip&theme=dark|light
// 数据直接写进 core/decisions 缓存（不发请求），可切换条数、长结论与展开态，并试用「纠正」引用。
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Decision, SessionConfig } from '@cosyee/shared';
import '../styles/tokens.css';
import './decisions-strip.css';
import { setDecisions } from '../core/decisions';
import { addQuote, type QuoteReply } from '../core/quote';
import { DecisionStrip } from '../ui/composer/DecisionStrip';
import { Composer, type ComposerHandle } from '../ui/composer/Composer';
import { MOCK_SKILLS, MOCK_SLASH_COMMANDS, mockPick, mockPreviewInfo, mockPreviewRawUrl, mockUpload } from '../mock/composer';

const SID = 'dev-decisions';

const SHORT: Decision[] = [
  { at: Date.now() - 3600_000, text: '纪要改为每会话一个 Markdown 列表文件，不再分编号、来源、理由或取代链。' },
  { at: Date.now() - 1800_000, text: '点开用锚定气泡展示全文，底部提供「纠正」按钮把该条放进输入框引用。' },
  { at: Date.now() - 600_000, text: '仓库有 package-lock.json，统一用 npm，不用 pnpm。' },
];

const LONG: Decision[] = [
  {
    at: Date.now() - 300_000,
    text: '## 数据层统一走 store\n\n横条读取 `core/decisions` 的按会话 LRU 缓存（最多 12 条）：\n\n- 内容不变不换引用，不触发重渲染\n- 压缩前由模型用 `record_decision(all=...)` 整份整理写回\n\n```ts\nsetDecisions(id, items)\n```',
  },
  { at: Date.now() - 120_000, text: '横条不提供编辑与删除。删除记录不等于模型忘记，改为点击「纠正」在对话里说明。' },
  { at: Date.now() - 60_000, text: '气泡上方优先，空间不足翻到下方，最大高度内部滚动。' },
];

const MANY: Decision[] = Array.from({ length: 14 }, (_, i) => ({
  at: Date.now() - i * 60_000,
  text: `第 ${i + 1} 条：把输入框上方的纪要做成可扫读的胶囊，点开看全文并可纠正。`,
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
  const [quotes, setQuotes] = useState<readonly QuoteReply[]>([]);
  const composerRef = useRef<ComposerHandle>(null);

  useEffect(() => {
    const items = mode === 'short' ? SHORT : mode === 'long' ? LONG : mode === 'many' ? MANY : [];
    setDecisions(sid, items);
  }, [mode, sid]);

  const onCorrect = useCallback((text: string) => {
    setQuotes((list) => addQuote(list, `纪要：${text}`, ''));
    composerRef.current?.appendText('');
  }, []);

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
        <DecisionStrip sessionId={sid} onCorrect={onCorrect} />
      </div>
      <Composer
        ref={composerRef}
        quotes={quotes}
        onRemoveQuote={(idx) => setQuotes((q) => q.filter((_, i) => i !== idx))}
        onClearQuotes={() => setQuotes([])}
        onSend={() => setQuotes([])}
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
