// 意图确认「进会话流」预览页：http://127.0.0.1:5273/?dev=prompt-inline&theme=dark|light&w=1280|768|390
// 直接使用正式组件 PromptBlock + PromptBar + Composer；倒计时在本页本地模拟。
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import type { SessionConfig } from '@cosyee/shared';
import '../styles/tokens.css';
import '../ui/flow/flow.css';
import { Markdown } from '../ui/flow/Markdown';
import { Composer } from '../ui/composer/Composer';
import { PromptBar, type InlinePrompt } from '../ui/prompt/PromptBar';
import { PROMPT_BLOCK_STATUS_LABEL, PromptBlock, type PromptBlockStatus } from '../ui/prompt/PromptBlock';
import { MOCK_SKILLS, MOCK_SLASH_COMMANDS, mockPick, mockPreviewInfo, mockPreviewRawUrl, mockUpload } from '../mock/composer';
import './prompt-inline.css';

const INTENT_TEXT = `**目标**：把意图确认从输入框上方的弹窗，改成会话流里的一块正文。

**展示**
- 内容在会话流里用正常正文字号显示，不再限高
- 用围绕内容的流动边框标出范围，处理完停止流动

**倒计时**
- 倒计时条移到输入框上方，带暂停 / 继续
- 在输入框打字不再暂停倒计时`;


export default function PromptInlineDev() {
  const params = new URLSearchParams(location.search);
  const [width, setWidth] = useState<number>(Number(params.get('w')) || 1280);
  const [theme, setTheme] = useState<'dark' | 'light'>(params.get('theme') === 'light' ? 'light' : 'dark');
  const [reduce, setReduce] = useState(params.get('motion') === 'reduce');
  const [history, setHistory] = useState(true);
  const [status, setStatus] = useState<PromptBlockStatus>('pending');
  const [note, setNote] = useState('');
  const [left, setLeft] = useState(60);
  const [paused, setPaused] = useState(false);
  const [total, setTotal] = useState(60);
  const [histFolded, setHistFolded] = useState(true);
  const [config, setConfig] = useState<SessionConfig>({ model: 'sonnet', effort: 'medium' });
  const blockRef = useRef<HTMLElement | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => { document.documentElement.dataset.theme = theme; }, [theme]);
  useLayoutEffect(() => {
    if (reduce) document.documentElement.dataset.motion = 'reduce';
    else delete document.documentElement.dataset.motion;
  }, [reduce]);

  const reset = useCallback(() => {
    setStatus('pending');
    setNote('');
    setLeft(total);
    setPaused(false);
  }, [total]);

  const pending = status === 'pending';
  // 只模拟意图确认倒计时。
  useEffect(() => {
    if (!pending || paused || total <= 0) return;
    const t = setInterval(() => setLeft((s) => Math.max(0, s - 1)), 1000);
    return () => clearInterval(t);
  }, [pending, paused, total]);
  useEffect(() => {
    if (pending && total > 0 && left === 0) setStatus('timeout');
  }, [left, pending, total]);

  // 新内容出现 / 处理完：贴到底部
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [status]);

  const onSend = (text: string) => {
    if (!pending) return undefined;
    const t = text.trim();
    if (!t) return undefined;
    setNote(t);
    setStatus('corrected');
    return undefined;
  };

  const locate = () => blockRef.current?.scrollIntoView({ block: 'start', behavior: reduce ? 'auto' : 'smooth' });
  const resultChoices: PromptBlockStatus[] = ['confirmed', 'timeout', 'corrected'];

  const barPrompt = useMemo<InlinePrompt | null>(() => {
    const held = paused;
    const deadline = total > 0 && !held ? Date.now() + left * 1000 : null;
    const remainingMs = held && total > 0 ? left * 1000 : undefined;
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
  }, [total, left, paused]);

  return (
    <div className="pi-page">
      <div className="pi-ctl">
        <span className="pi-ctl__group">
          <button type="button" className={pending ? 'is-on' : ''} onClick={reset}>待处理（重来）</button>
          {resultChoices.map((s) => (
            <button
              key={s}
              type="button"
              className={status === s ? 'is-on' : ''}
              onClick={() => {
                setStatus(s);
                setNote(s === 'corrected' ? '第二点不对：倒计时条不要进度线，只要数字' : '');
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
              <div className="cz-flow__bubble">意图确认别再弹窗了，放进会话流里，倒计时挪到输入框上面，要能手动暂停</div>
            </div>
            <Markdown text="请确认以下意图识别结果：" />
            <PromptBlock
              kind="intent"
              status={status}
              text={INTENT_TEXT}
              note={note || undefined}
              blockRef={blockRef}
            />
            {status !== 'pending' && (
              <Markdown
                text={
                  status === 'corrected'
                    ? '收到，按你的意见调整。'
                    : '好的，开始执行。'
                }
              />
            )}
          </div>
        </div>

        <div className="pi-input">
          {pending && barPrompt && (
            <PromptBar
              prompt={barPrompt}
              onPauseToggle={(_id, next) => setPaused(next)}
              onReply={() => setStatus('confirmed')}
              onRetime={(_p, sec) => { setTotal(sec); setLeft(sec); setPaused(false); }}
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
            placeholder={pending ? '纠正理解：直接说哪里不对（Enter 发送）' : undefined}
          />
        </div>
      </div>
    </div>
  );
}
