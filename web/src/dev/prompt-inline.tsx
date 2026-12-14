// 意图确认 / 计划审批「进会话流」预览页：http://127.0.0.1:5273/?dev=prompt-inline&theme=dark|light&kind=intent|plan|stale&w=1280|768|390
// 直接使用正式组件 PromptBlock + PromptBar + Composer；倒计时在本页本地模拟。
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import type { SessionConfig } from '@cosyee/shared';
import '../styles/tokens.css';
import '../ui/flow/flow.css';
import { Markdown } from '../ui/flow/Markdown';
import { Composer } from '../ui/composer/Composer';
import { PromptBar, type InlinePrompt } from '../ui/prompt/PromptBar';
import { PROMPT_BLOCK_STATUS_LABEL, PromptBlock, type PromptBlockStatus } from '../ui/prompt/PromptBlock';
import type { PlanAccountMenu } from '../ui/prompt/PromptPanel';
import { MOCK_SKILLS, MOCK_SLASH_COMMANDS, mockPick, mockPreviewInfo, mockPreviewRawUrl, mockUpload } from '../mock/composer';
import './prompt-inline.css';

type Kind = 'intent' | 'plan' | 'stale';

const INTENT_TEXT = `**目标**：把意图确认和计划审批从输入框上方的弹窗，改成会话流里的一块正文。

**展示**
- 内容在会话流里用正常正文字号显示，不再限高
- 用围绕内容的流动边框标出范围，处理完停止流动

**倒计时**
- 倒计时条移到输入框上方，带暂停 / 继续
- 在输入框打字不再暂停倒计时`;

const PLAN_TEXT = `## 目标
待确认的理解 / 计划作为会话流里的一块正文出现，输入框上方只留一条「倒计时 + 暂停 + 确认」的操作条。

## 改动清单

| 改什么 | 为什么 | 代价 |
|---|---|---|
| 流内块 PromptBlock | 内容进流、正文可读 | TurnView 小改 |
| 操作条 PromptBar | 倒计时上移、手动暂停 | 账号 / 新会话逻辑搬家 |
| 去掉打字暂停 | 用户要求 | 一处逻辑 |

## 细节
1. 块挂在对应工具步骤处，待处理时边框流光。
2. 操作条顶沿一条细进度线，暂停时停住。
3. 输入框发送仍作为纠正 / 修改意见。

\`\`\`ts
holdPrompt(id: string, hold: boolean, manual?: boolean): boolean
\`\`\`

## 验证
- 打字不暂停；手动暂停刷新后仍暂停
- 超时自动确认后块显示「超时自动确认」`;

const SECONDS: Record<Kind, number> = { intent: 60, plan: 180, stale: 0 };

const MOCK_ACCOUNTS: PlanAccountMenu = {
  from: { id: 'default', label: '个人 Pro' },
  targets: [
    { id: 'team', label: '团队 Pro', quota: null, disabled: false },
    { id: 'api', label: '备用 API', quota: null, disabled: false },
  ],
  onOpen: () => {},
};

export default function PromptInlineDev() {
  const params = new URLSearchParams(location.search);
  const [kind, setKind] = useState<Kind>((params.get('kind') as Kind) || 'intent');
  const [width, setWidth] = useState<number>(Number(params.get('w')) || 1280);
  const [theme, setTheme] = useState<'dark' | 'light'>(params.get('theme') === 'light' ? 'light' : 'dark');
  const [reduce, setReduce] = useState(params.get('motion') === 'reduce');
  const [history, setHistory] = useState(true);
  const [status, setStatus] = useState<PromptBlockStatus>(kind === 'stale' ? 'stale' : 'pending');
  const [note, setNote] = useState('');
  const [left, setLeft] = useState(SECONDS[kind]);
  const [paused, setPaused] = useState(false);
  const [cardHeld, setCardHeld] = useState(false);
  const [spans, setSpans] = useState<Record<Kind, number>>(SECONDS);
  const [histFolded, setHistFolded] = useState(true);
  const [config, setConfig] = useState<SessionConfig>({ model: 'sonnet', effort: 'medium' });
  const blockRef = useRef<HTMLElement | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => { document.documentElement.dataset.theme = theme; }, [theme]);
  useLayoutEffect(() => {
    if (reduce) document.documentElement.dataset.motion = 'reduce';
    else delete document.documentElement.dataset.motion;
  }, [reduce]);

  const reset = useCallback((k: Kind) => {
    setKind(k);
    setStatus(k === 'stale' ? 'stale' : 'pending');
    setNote('');
    setLeft(spans[k]);
    setPaused(false);
    setCardHeld(false);
  }, [spans]);

  const pending = status === 'pending' || status === 'stale';
  const total = spans[kind];
  // 本地模拟服务端倒计时：手动暂停或卡内 hold 均停表，继续从剩余时间接着走；到点按原内容执行
  useEffect(() => {
    if (!pending || paused || cardHeld || total <= 0) return;
    const t = setInterval(() => setLeft((s) => Math.max(0, s - 1)), 1000);
    return () => clearInterval(t);
  }, [pending, paused, cardHeld, total]);
  useEffect(() => {
    if (pending && total > 0 && left === 0) setStatus(kind === 'intent' ? 'timeout' : 'auto');
  }, [left, pending, total, kind]);

  // 新内容出现 / 处理完：贴到底部
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [kind, status]);

  const onSend = (text: string) => {
    if (!pending) return undefined;
    const t = text.trim();
    if (!t) return undefined;
    setNote(t);
    setStatus(kind === 'intent' ? 'corrected' : 'revised');
    return undefined;
  };

  const locate = () => blockRef.current?.scrollIntoView({ block: 'start', behavior: reduce ? 'auto' : 'smooth' });
  const isIntent = kind === 'intent';
  const resultChoices: PromptBlockStatus[] = isIntent ? ['confirmed', 'timeout', 'corrected'] : ['approved', 'auto', 'revised', 'handoff'];

  const barPrompt = useMemo<InlinePrompt>(() => {
    const held = paused || cardHeld;
    const deadline = total > 0 && !held ? Date.now() + left * 1000 : null;
    const remainingMs = held && total > 0 ? left * 1000 : undefined;
    if (isIntent) {
      return {
        kind: 'intent',
        id: 'dev-intent',
        understanding: INTENT_TEXT,
        at: Date.now(),
        seconds: total,
        deadline,
        held,
        paused,
        remainingMs,
      };
    }
    return {
      kind: 'plan',
      id: `dev-${kind}`,
      plan: PLAN_TEXT,
      planFilePath: '~/.claude/plans/valiant-twirling-hoare.md',
      at: Date.now(),
      stale: kind === 'stale' ? true : undefined,
      seconds: total > 0 ? total : undefined,
      deadline: total > 0 ? deadline : undefined,
      held: total > 0 ? held : undefined,
      paused: total > 0 ? paused : undefined,
      remainingMs,
    };
  }, [isIntent, kind, total, left, paused, cardHeld]);

  return (
    <div className="pi-page">
      <div className="pi-ctl">
        <span className="pi-ctl__group">
          {(['intent', 'plan', 'stale'] as Kind[]).map((k) => (
            <button key={k} type="button" className={kind === k ? 'is-on' : ''} onClick={() => reset(k)}>
              {k === 'intent' ? '意图确认' : k === 'plan' ? '计划审批' : '重启前计划'}
            </button>
          ))}
        </span>
        <span className="pi-ctl__group">
          <button type="button" className={pending ? 'is-on' : ''} onClick={() => reset(kind)}>待处理（重来）</button>
          {resultChoices.map((s) => (
            <button
              key={s}
              type="button"
              className={status === s ? 'is-on' : ''}
              onClick={() => {
                setStatus(s);
                setNote(s === 'corrected' ? '第二点不对：倒计时条不要进度线，只要数字' : s === 'revised' ? '先只做任务 A，弹窗统一另起计划' : '');
              }}
            >
              {PROMPT_BLOCK_STATUS_LABEL[s].text}
            </button>
          ))}
        </span>
        <span className="pi-ctl__group">
          {[1280, 768, 390].map((w) => (
            <button key={w} type="button" className={width === w ? 'is-on' : ''} onClick={() => setWidth(w)}>{w}</button>
          ))}
          <button type="button" onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}>{theme === 'dark' ? '深色' : '浅色'}</button>
          <button type="button" className={reduce ? 'is-on' : ''} onClick={() => setReduce(!reduce)}>减少动效</button>
          <button type="button" className={history ? 'is-on' : ''} onClick={() => setHistory(!history)}>历史块</button>
        </span>
      </div>

      <div className="pi-stage" style={{ '--pi-w': `${width}px` } as CSSProperties}>
        <div className="pi-scroll" ref={scrollRef}>
          <div className="cz-flow__column pi-column">
            {history && (
              <>
                <div className="cz-flow__user"><div className="cz-flow__bubble">上次那个邮件设置页的问题顺手修一下</div></div>
                <PromptBlock
                  kind="intent"
                  status="confirmed"
                  folded={histFolded}
                  onToggle={() => setHistFolded(!histFolded)}
                  text={'**目标**：修复邮件设置页保存后不刷新的问题。\n\n- 保存成功后重新拉取设置\n- 失败时在按钮旁提示原因'}
                />
                <Markdown text="已修好，保存后会重新拉取设置；失败时按钮旁显示原因。" />
              </>
            )}
            <div className="cz-flow__user">
              <div className="cz-flow__bubble">意图确认和计划审批别再弹窗了，放进会话流里，倒计时挪到输入框上面，要能手动暂停</div>
            </div>
            <Markdown text={isIntent ? '请确认以下意图识别结果：' : '调研完了，计划如下：'} />
            <PromptBlock
              key={kind}
              kind={isIntent ? 'intent' : 'plan'}
              status={status}
              text={isIntent ? INTENT_TEXT : PLAN_TEXT}
              note={note || undefined}
              planFilePath={!isIntent ? '~/.claude/plans/valiant-twirling-hoare.md' : undefined}
              blockRef={blockRef}
            />
            {!pending && (
              <Markdown
                text={
                  status === 'corrected' || status === 'revised'
                    ? '收到，按你的意见调整。'
                    : status === 'handoff'
                      ? '已在新会话里按计划执行，当前会话保留。'
                      : '好的，开始执行。'
                }
              />
            )}
          </div>
        </div>

        <div className="pi-input">
          {pending && (
            <PromptBar
              prompt={barPrompt}
              more={kind === 'plan' ? 1 : 0}
              onPauseToggle={(_id, next) => setPaused(next)}
              onReply={() => setStatus(isIntent ? 'confirmed' : 'approved')}
              onHandoff={async () => setStatus('handoff')}
              onSwitchApprove={async () => setStatus('approved')}
              accountMenu={!isIntent ? MOCK_ACCOUNTS : undefined}
              onCardHold={setCardHeld}
              onRetime={(_p, sec) => { setSpans((m) => ({ ...m, [kind]: sec })); setLeft(sec); setPaused(false); }}
              onLocate={locate}
            />
          )}
          <Composer
            onSend={onSend}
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
            placeholder={
              pending
                ? isIntent
                  ? '纠正理解：直接说哪里不对（Enter 发送）'
                  : '继续完善：说说计划哪里要改（Enter 发送）'
                : undefined
            }
          />
        </div>
      </div>
    </div>
  );
}
