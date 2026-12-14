// 会话流末尾「纪要」活动面板调试页：http://127.0.0.1:5273/?dev=decisions-strip&theme=dark|light
// 数据直接写进 core/decisions 缓存（不发请求），在真实 ConversationView + SessionDock 末尾布局中预览折叠、活动轮自动展开、全文展开与「纠正」引用。
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Decision, SessionConfig, SubagentRun, Turn } from '@cosyee/shared';
import '../styles/tokens.css';
import './decisions-strip.css';
import { setDecisions } from '../core/decisions';
import { addQuote, type QuoteReply } from '../core/quote';
import { Composer, type ComposerHandle } from '../ui/composer/Composer';
import { ConversationView } from '../ui/flow/ConversationView';
import { SessionDock } from '../ui/flow/SessionDock';
import { MOCK_SKILLS, MOCK_SLASH_COMMANDS, mockPick, mockPreviewInfo, mockPreviewRawUrl, mockUpload } from '../mock/composer';

const SID = 'dev-decisions';
const BASE_AT = 1_765_700_000_000;

const SHORT: Decision[] = [
  { at: BASE_AT - 3600_000, text: '纪要改为每会话一个 Markdown 列表文件，不再分编号、来源、理由或取代链。' },
  { at: BASE_AT - 1800_000, text: '纪要和子代理一样接到会话流最后，跟随当前活动自动开合，不固定在输入框上方。' },
  { at: BASE_AT - 600_000, text: '仓库有 package-lock.json，统一用 npm，不用 pnpm。' },
];

const LONG: Decision[] = [
  {
    at: BASE_AT - 300_000,
    text: '## 数据层统一走 store\n\n面板读取 `core/decisions` 的按会话 LRU 缓存（最多 12 条）：\n\n- 内容不变不换引用，不触发重渲染\n- 压缩前由模型用 `record_decision(all=...)` 整份整理写回\n\n```ts\nsetDecisions(id, items)\n```',
  },
  { at: BASE_AT - 120_000, text: '面板不提供编辑与删除。删除记录不等于模型忘记，改为点击「纠正」在对话里说明。' },
  { at: BASE_AT - 60_000, text: '展开详情嵌在列表行下方，随会话流一起滚动，不遮挡输入框。' },
];

const MANY: Decision[] = Array.from({ length: 21 }, (_, i) => ({
  at: BASE_AT - (21 - i) * 60_000,
  text: i === 0
    ? '用户要求对比 agy/pi/codex 与 CC 主代理四项能力差异并逐项补齐。'
    : i === 1
      ? '用户截图报告：新建会话选 agy 模型后纪要不应固定占满输入框上方。'
      : `第 ${i + 1} 条：纪要并入会话流末尾活动区，当前轮更新时展开、结束后收起为一行标题。`,
}));

function makeSubTurn(id: string, running: boolean, answer: string): Turn {
  return {
    id,
    userText: '',
    attachments: [],
    status: running ? 'running' : 'done',
    statusText: '',
    steps: [],
    answer,
    subagents: [],
    skills: [],
    startedAt: BASE_AT - 170_000,
    endedAt: running ? undefined : BASE_AT - 130_000,
  };
}

function makeTurns(liveMode: 'idle' | 'live' | 'busy'): Turn[] {
  const active = liveMode !== 'idle';
  const subagents: SubagentRun[] = [
    {
      toolUseId: 'sub-1',
      title: '查纪要与子代理挂载位置',
      subagentType: 'research',
      delegate: true,
      status: 'done',
      turn: makeSubTurn('sub-t1', false, '已定位 SessionDock 与 DecisionStrip。'),
    },
    {
      toolUseId: 'sub-2',
      title: '并入会话流末尾活动区',
      subagentType: 'implement',
      delegate: true,
      status: active ? 'running' : 'done',
      turn: makeSubTurn('sub-t2', active, active ? '' : '已完成迁移。'),
    },
  ];
  return [
    {
      id: 't1',
      userText: '把纪要和子代理一样接到会话流最后，跟随活动开合，不要固定在输入框上方。',
      attachments: [],
      status: active ? 'running' : 'done',
      statusText: '',
      startedAt: BASE_AT - 179_000,
      endedAt: active ? undefined : BASE_AT - 120_000,
      steps: active
        ? [
            {
              kind: 'tool',
              id: 'step-dec-1',
              name: 'mcp__cosyee__record_decision',
              input: { text: '纪要并入会话流末尾 SessionDock' },
              summary: 'record_decision: 纪要并入会话流末尾 SessionDock',
              streaming: liveMode === 'busy',
              result: liveMode === 'busy' ? undefined : { content: '已记录 1 条。', isError: false },
            },
          ]
        : [],
      subagents,
      skills: [],
      answer: active ? '正在更新会话流末尾活动区…' : '已将纪要移至会话流末尾活动区，当前轮更新纪要时自动展开，轮次结束后收起成一行标题。',
    },
  ];
}

function useTheme() {
  useLayoutEffect(() => {
    const p = new URLSearchParams(location.search);
    const t = p.get('theme');
    if (t === 'dark' || t === 'light') document.documentElement.dataset.theme = t;
  }, []);
}

export default function DecisionsStripDev() {
  useTheme();
  const initMode = useMemo(() => {
    const m = new URLSearchParams(location.search).get('mode');
    return m === 'long' || m === 'many' || m === 'empty' || m === 'live' || m === 'busy' || m === 'short' ? m : 'many';
  }, []);
  const [mode, setMode] = useState<'short' | 'long' | 'many' | 'live' | 'busy' | 'empty'>(initMode);
  const [sid, setSid] = useState(SID);
  const [config, setConfig] = useState<SessionConfig>({ model: 'sonnet', effort: 'medium' });
  const [quotes, setQuotes] = useState<readonly QuoteReply[]>([]);
  const composerRef = useRef<ComposerHandle>(null);

  useEffect(() => {
    const items = mode === 'short' ? SHORT : mode === 'long' ? LONG : mode === 'empty' ? [] : MANY;
    setDecisions(sid, items);
  }, [mode, sid]);

  const turns = useMemo(
    () => makeTurns(mode === 'busy' ? 'busy' : mode === 'live' ? 'live' : 'idle'),
    [mode],
  );

  const onCorrect = useCallback((text: string) => {
    setQuotes((list) => addQuote(list, `纪要：${text}`, ''));
    composerRef.current?.appendText('');
  }, []);

  return (
    <div className="dev-page" style={{ display: 'flex', flexDirection: 'column', height: '100vh', maxWidth: 820, margin: '0 auto', padding: '12px 0 16px', gap: 8, boxSizing: 'border-box' }}>
      <div className="dev-tools" style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 13, flexWrap: 'wrap', padding: '0 16px' }}>
        <button data-mode="many" onClick={() => setMode('many')}>21 条（已完成折叠）</button>
        <button data-mode="live" onClick={() => setMode('live')}>活动轮展开</button>
        <button data-mode="busy" onClick={() => setMode('busy')}>记录中流光</button>
        <button data-mode="short" onClick={() => setMode('short')}>三条短结论</button>
        <button data-mode="long" onClick={() => setMode('long')}>长结论 + Markdown</button>
        <button data-mode="empty" onClick={() => setMode('empty')}>无纪要</button>
        <button onClick={() => setSid(sid === SID ? `${SID}-2` : SID)}>切换会话</button>
      </div>
      <div style={{ flex: 1, minHeight: 0 }}>
        <ConversationView
          key={sid}
          turns={turns}
          meta={{}}
          sessionKey={sid}
          footer={
            <SessionDock
              turns={turns}
              sessionKey={sid}
              onCorrectDecision={onCorrect}
            />
          }
        />
      </div>
      <div style={{ padding: '0 16px' }}>
        <Composer
          ref={composerRef}
          quotes={quotes}
          onRemoveQuote={(idx) => setQuotes((q) => q.filter((_, i) => i !== idx))}
          onClearQuotes={() => setQuotes([])}
          onSend={() => setQuotes([])}
          onInterrupt={() => {}}
          running={mode === 'live' || mode === 'busy'}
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
    </div>
  );
}
