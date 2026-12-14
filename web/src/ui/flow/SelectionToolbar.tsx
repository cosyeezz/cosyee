// 选中回复：在助手答复里选中文字后，选区附近弹出「复制 | 翻译 | 回复」浮条；点「回复」变成带引用的小输入框，
// 点「翻译」关闭浮条，由上层把译文内嵌到选区最后一行所在块的下方。
// 位置用 position: fixed + range 的视口坐标，滚动时关闭（回复输入中不关，避免流式自动滚动丢掉已输入的内容）。
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '../icons/Icon';
import { copyText } from './Markdown';
import { ANSWER_SELECTOR, answerContext, inTranslationHost } from './replyAnchor';
import './selection.css';

const CONTEXT_LEN = 32;
const GAP = 8;
/** 触屏：系统选区手柄画在选区下方，浮条再往下让开 */
const TOUCH_GAP = 30;
const EDGE = 8;
/** 触屏选区（长按、拖手柄）没有 mouseup，选区停止变化这么久后再弹浮条 */
const TOUCH_SETTLE_MS = 350;

/** 选区所在答复的原始定位信息（turnId 随后由上层按 turns 换算成 msgId） */
export interface SelectionSource {
  turnId: string;
  toolUseId?: string;
  exact: string;
  prefix?: string;
  suffix?: string;
}

interface Anchor {
  text: string;
  source?: SelectionSource;
  /** 视口坐标：选区水平中心、首行顶部、末行底部 */
  cx: number;
  top: number;
  bottom: number;
}

type Mode = 'bar' | 'copied' | 'reply';
interface State { mode: Mode; anchor: Anchor }

/** 默认：答复所在会话项的 data-turn-id（合并组取最后一个） */
function defaultTurnId(answer: Element): string {
  const item = answer.closest('.cz-flow__item');
  const turnIds = item?.getAttribute('data-turn-id')?.trim().split(/\s+/).filter(Boolean) ?? [];
  return turnIds[turnIds.length - 1] ?? '';
}

/** 读取当前选区；不在同一个答复容器内、折叠或全是空白时返回 null */
function readAnchor(root: HTMLElement, selector: string, turnIdOf: (answer: Element) => string): Anchor | null {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
  const range = sel.getRangeAt(0);
  const node = range.commonAncestorContainer;
  const el = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  const answer = el?.closest(selector);
  if (!answer || !root.contains(answer)) return null;
  // 选区碰到内嵌译文块（在译文里选，或跨过译文）不弹浮条
  if (inTranslationHost(range.startContainer) || inTranslationHost(range.endContainer)) return null;
  if (Array.from(answer.querySelectorAll('[data-cz-translation]')).some((host) => range.intersectsNode(host))) return null;
  const text = sel.toString().replace(/\r\n?/g, '\n').trim();
  if (!text) return null;
  const turnId = turnIdOf(answer);
  let source: SelectionSource | undefined;
  if (turnId) {
    let prefix = '';
    let suffix = '';
    try {
      ({ prefix, suffix } = answerContext(answer, range, CONTEXT_LEN));
    } catch {
      /* 兜底忽略 */
    }
    const toolUseId = answer.matches('[data-prompt-block] .cz-prompt-block__md')
      ? answer.closest('[data-tool-use-id]')?.getAttribute('data-tool-use-id') : null;
    source = {
      turnId,
      ...(toolUseId ? { toolUseId } : {}),
      exact: text,
      ...(prefix ? { prefix } : {}),
      ...(suffix ? { suffix } : {}),
    };
  }
  const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0 || r.height > 0);
  const box = range.getBoundingClientRect();
  const first = rects[0] ?? box;
  const last = rects[rects.length - 1] ?? box;
  return { text, source, cx: box.left + box.width / 2, top: first.top, bottom: last.bottom };
}

export interface SelectionToolbarProps {
  /** 会话流的滚动容器：选区必须在它里面，它滚动时关闭浮条 */
  scrollRef: RefObject<HTMLElement>;
  /** 变化时关闭（切换会话） */
  resetKey?: string | null;
  /** 确认回复：quote 是选中的文字，reply 是弹层里输入的内容（可为空），source 是原文定位；不传则不显示「回复」（如子代理浮层） */
  onReplyOpenChange?: (open: boolean) => void;
  onReply?: (quote: string, reply: string, source?: SelectionSource) => void;
  /** 翻译选中文字（不传则不显示「翻译」）；没有原文定位（source）时不显示 */
  onTranslate?: (source: SelectionSource) => void;
  /** 哪些元素算可选的「答复」（默认会话流的助手答复）；选区必须落在同一个里面 */
  answerSelector?: string;
  /** 由答复元素得到定位用的 turnId（默认取所在会话项的 data-turn-id） */
  turnIdOf?: (answer: Element) => string;
}

export function SelectionToolbar({ scrollRef, resetKey, onReplyOpenChange, onReply, onTranslate, answerSelector = ANSWER_SELECTOR, turnIdOf = defaultTurnId }: SelectionToolbarProps) {
  const [st, setSt] = useState<State | null>(null);
  const stRef = useRef(st);
  stRef.current = st;
  const boxRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setSt(null), []);
  const pickRef = useRef({ answerSelector, turnIdOf });
  pickRef.current = { answerSelector, turnIdOf };
  const read = useCallback((root: HTMLElement) => readAnchor(root, pickRef.current.answerSelector, pickRef.current.turnIdOf), []);
  /** 最近一次按下是不是触屏（手机长按选字） */
  const touchRef = useRef(false);
  /** 视口变化（手机键盘弹出）时重新定位回复框 */
  const [layoutTick, setLayoutTick] = useState(0);

  // 切换会话时关闭
  useEffect(() => { setSt(null); }, [resetKey]);

  // 选区结束（鼠标抬起 / 键盘选择 / 触屏选区停止变化）后计算位置；回复输入中不再响应选区变化
  useEffect(() => {
    let settleTimer = 0;
    const evaluate = () => {
      const root = scrollRef.current;
      if (!root || stRef.current?.mode === 'reply') return;
      const anchor = read(root);
      setSt(anchor ? { mode: 'bar', anchor } : null);
    };
    const inBox = (t: EventTarget | null) => !!t && boxRef.current?.contains(t as Node);
    const onMouseUp = (e: MouseEvent) => {
      if (touchRef.current || inBox(e.target)) return;
      // 等浏览器处理完这次点击（点在选区里会折叠选区）再读
      window.setTimeout(evaluate, 0);
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (inBox(e.target) || e.key === 'Escape') return;
      evaluate();
    };
    const onPointerDown = (e: PointerEvent) => {
      touchRef.current = e.pointerType === 'touch' || e.pointerType === 'pen';
      if (stRef.current && !inBox(e.target)) setSt(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing && stRef.current) setSt(null);
    };
    const onSelectionChange = () => {
      const cur = stRef.current;
      // 回复输入中、「已复制」提示中都不跟随选区（复制兜底实现会临时改选区）
      if (cur && cur.mode !== 'bar') return;
      if (touchRef.current) {
        // 触屏：长按选字、拖动手柄都只有 selectionchange，等选区稳定后再读。
        // 点浮条按钮时系统可能先清掉选区，所以选区消失不立即关浮条，关闭交给点空白处 / 滚动
        window.clearTimeout(settleTimer);
        settleTimer = window.setTimeout(() => {
          const root = scrollRef.current;
          if (!root || stRef.current?.mode === 'reply') return;
          const anchor = read(root);
          if (anchor) setSt({ mode: 'bar', anchor });
        }, TOUCH_SETTLE_MS);
        return;
      }
      if (!cur || cur.mode !== 'bar') return;
      const root = scrollRef.current;
      if (!root || !read(root)) setSt(null);
    };
    const onScroll = () => { if (stRef.current && stRef.current.mode !== 'reply') setSt(null); };
    // 回复输入中视口变化多半是手机键盘弹出，只重新定位不关闭
    const onResize = () => {
      if (stRef.current?.mode === 'reply') setLayoutTick((n) => n + 1);
      else setSt(null);
    };
    const vv = window.visualViewport;
    const scroller = scrollRef.current;
    document.addEventListener('mouseup', onMouseUp);
    document.addEventListener('keyup', onKeyUp);
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('selectionchange', onSelectionChange);
    scroller?.addEventListener('scroll', onScroll);
    window.addEventListener('resize', onResize);
    vv?.addEventListener('resize', onResize);
    return () => {
      window.clearTimeout(settleTimer);
      document.removeEventListener('mouseup', onMouseUp);
      document.removeEventListener('keyup', onKeyUp);
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('selectionchange', onSelectionChange);
      scroller?.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onResize);
      vv?.removeEventListener('resize', onResize);
    };
  }, [scrollRef, read]);

  // 定位：优先放选区下方，放不下放上方；水平居中并夹在可见视口内（手机键盘弹出时按可见区域算）。直接改样式，避免多一次渲染
  const mode = st?.mode;
  useLayoutEffect(() => {
    if (mode !== 'reply') return;
    onReplyOpenChange?.(true);
    return () => onReplyOpenChange?.(false);
  }, [mode, onReplyOpenChange]);
  const anchor = st?.anchor;
  useLayoutEffect(() => {
    const el = boxRef.current;
    if (!el || !anchor) return;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const vv = window.visualViewport;
    const vw = window.innerWidth;
    const minTop = (vv?.offsetTop ?? 0) + EDGE;
    const maxBottom = (vv ? vv.offsetTop + vv.height : window.innerHeight) - EDGE;
    // 触屏选区下方有系统手柄，上方是系统自带的复制菜单，浮条放下方并让开手柄
    const gap = touchRef.current ? TOUCH_GAP : GAP;
    const left = Math.max(EDGE, Math.min(anchor.cx - w / 2, vw - w - EDGE));
    let top = anchor.bottom + gap;
    if (top + h > maxBottom) top = anchor.top - gap - h;
    top = Math.max(minTop, Math.min(top, maxBottom - h));
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
  }, [anchor, mode, layoutTick]);

  // 「已复制」短暂显示后关闭
  useEffect(() => {
    if (mode !== 'copied') return;
    const id = window.setTimeout(close, 900);
    return () => window.clearTimeout(id);
  }, [mode, close]);

  if (!st) return null;

  const onCopy = async () => {
    const { anchor: a } = st;
    await copyText(a.text);
    setSt((cur) => (cur ? { ...cur, mode: 'copied' } : cur));
  };

  return createPortal(
    <div
      ref={boxRef}
      className={`cz-sel${st.mode === 'reply' ? ' cz-sel--reply' : ''}`}
      role={st.mode === 'reply' ? 'dialog' : 'toolbar'}
      aria-label="选中文字操作"
      // 浮条上的按钮不抢焦点，选区才不会丢；回复输入框要正常取得焦点
      onMouseDown={st.mode === 'reply' ? undefined : (e) => e.preventDefault()}
    >
      {st.mode === 'bar' && (
        <>
          <button type="button" className="cz-sel__btn" onClick={() => void onCopy()}>
            <Icon name="copy" size={14} />
            <span>复制</span>
          </button>
          {onTranslate && st.anchor.source && (
            <>
              <span className="cz-sel__sep" aria-hidden />
              <button
                type="button"
                className="cz-sel__btn"
                onClick={() => {
                  const src = st.anchor.source;
                  close();
                  window.getSelection()?.removeAllRanges();
                  if (src) onTranslate(src);
                }}
              >
                <Icon name="translate" size={14} />
                <span>翻译</span>
              </button>
            </>
          )}
          {onReply && (
            <>
              <span className="cz-sel__sep" aria-hidden />
              <button
                type="button"
                className="cz-sel__btn"
                onClick={() => setSt((cur) => (cur ? { ...cur, mode: 'reply' } : cur))}
              >
                <Icon name="reply" size={14} />
                <span>回复</span>
              </button>
            </>
          )}
        </>
      )}
      {st.mode === 'copied' && (
        <span className="cz-sel__done" role="status">
          <Icon name="check" size={14} />
          <span>已复制</span>
        </span>
      )}
      {st.mode === 'reply' && onReply && (
        <ReplyBox
          quote={st.anchor.text}
          onCancel={close}
          onConfirm={(text) => {
            const { text: quote, source } = st.anchor;
            close();
            onReply(quote, text, source);
          }}
        />
      )}
    </div>,
    document.body,
  );
}

function ReplyBox({ quote, onCancel, onConfirm }: { quote: string; onCancel: () => void; onConfirm: (text: string) => void }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
  useEffect(() => { ref.current?.focus({ preventScroll: true }); }, []);

  const grow = () => {
    const ta = ref.current;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(ta.scrollHeight, 120)}px`;
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (composing.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      onConfirm(ref.current?.value.trim() ?? '');
    } else if (e.key === 'Escape') {
      e.preventDefault();
      onCancel();
    }
  };

  return (
    <div className="cz-sel__reply">
      <div className="cz-sel__quote" title={quote}>
        <span className="cz-sel__quote-text">{quote}</span>
      </div>
      <textarea
        ref={ref}
        className="cz-sel__input"
        rows={1}
        placeholder="我的回复"
        aria-label="我的回复"
        spellCheck={false}
        onInput={grow}
        onKeyDown={onKeyDown}
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={() => { composing.current = false; }}
      />
    </div>
  );
}
