// 输入框：大圆角长条，左「+」、中间 contenteditable（文字与标签混排）、右侧麦克风与发送 / 停止，下方模型菜单。
// 编辑区的内部 DOM 完全由本组件命令式维护（React 不渲染其子节点），内容变化后统一走 afterChange()。
import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { ApiModelMap, ModelListItem, PickedItem, PreviewInfo, QueueItem, QueueMode, ReplySource, SessionConfig, UsageInfo } from '@cosyee/shared';
import type { Attachment } from '@cosyee/shared';
import { isVideoPath, itemKind, labelChips, mention, type ChipKind, parseUserText, serialize, splitMentions, toAttachments, trimSegments } from '../../core/composer';
import { buildQuotedMessage, type QuoteReply } from '../../core/quote';
import { api } from '../../core/api';
import { ensureSpeech } from '../../core/speech/ensure';
import {
  downsampleToInt16,
  effectiveRate,
  frameRms,
  micSupport,
  openMic,
  Pcm16kChunker,
  TARGET_RATE,
  type Mic,
} from '../../core/speech/recorder';
import * as sttStream from '../../core/speech/sttStream';
import type { SttStreamSession } from '../../core/speech/sttStream';
import { acquireWakeLock } from '../../core/speech/wakeLock';
import { splitUserText } from '../flow/format';
import { AttachmentTag } from '../flow/UserMessage';
import { Icon } from '../icons/Icon';
import { TOUCH_QUERY, useMediaQuery } from '../layout/useMediaQuery';
import { Menu, type MenuEntry } from '../menus/Menu';
import { ModelMenu } from '../menus/ModelMenu';
import { ModeMenu } from '../menus/ModeMenu';
import { UsageMeter } from '../usage/UsageMeter';
import { ChipPreview } from './ChipPreview';
import { RewindPicker, type RewindTarget } from './RewindPicker';
import { SlashMenu } from './SlashMenu';
import { createChipElement, createPendingChip } from './chipElement';
import { prepareUpload } from './compressImage';
import { CHIP_CLASS, insertNodesAt, isEditorEmpty, isPendingChip, isSessionChip, readSegments, relabelChips } from './editorDom';
import { chipifySessionRefs } from './sessionChip';
import { useSessionTitleLookup } from '../flow/SessionRef';
import { clearSessionDraft, DRAFT_DELAY_MS, readSessionDraft, writeSessionDraft } from './draft';
import { applyTextEdit, charBeforeNode, getSelectionOffsets, highlightEditor, scanEditor, setEditorContent, setSelectionOffsets } from './mdEditorDom';
import { computeDictationReplace, type DictationSpan } from './dictationRange';
import { CHIP_CHAR, tokenize } from './mdHighlight';
import { listIndentEdit, listNewlineEdit } from './mdList';
import { filterSlash, matchSlash, type SlashItem } from './slash';
import { cleanPastedText } from './pasteText';
import './Composer.css';

/** 双击 Esc 的最大间隔 */
const DOUBLE_ESC_MS = 400;
/** 从本设备上传的单个文件上限（与服务端 UPLOAD_LIMIT 一致）：视频 2 GB，其它 100 MB */
export const UPLOAD_LIMIT = 100 * 1024 * 1024;
export const VIDEO_UPLOAD_LIMIT = 2 * 1024 * 1024 * 1024;
const isVideoFile = (f: File) => f.type.startsWith('video/') || isVideoPath(f.name || '');
export const uploadLimitFor = (f: File) => (isVideoFile(f) ? VIDEO_UPLOAD_LIMIT : UPLOAD_LIMIT);

/** 拖放落点 → 编辑区里的光标位置；不在编辑区内返回 null（插到末尾） */
function rangeFromPoint(ed: HTMLElement, x: number, y: number): Range | null {
  const doc = document as Document & {
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
  };
  let r: Range | null = null;
  if (typeof doc.caretRangeFromPoint === 'function') r = doc.caretRangeFromPoint(x, y);
  else if (typeof doc.caretPositionFromPoint === 'function') {
    const p = doc.caretPositionFromPoint(x, y);
    if (p) {
      r = document.createRange();
      r.setStart(p.offsetNode, p.offset);
      r.collapse(true);
    }
  }
  return r && ed.contains(r.startContainer) ? r : null;
}

export interface ComposerProps {
  /**
   * 空闲时只传前两个参数；执行中 Enter 为 'next'（插话，并入当前这一轮），Ctrl+Enter 为 'later'（排队，这一轮结束后再发）。
   * 若本次发送包含带定位来源的引用，第 4 参数为 replyTo。
   */
  onSend: (text: string, attachments: Attachment[], mode?: QueueMode, replyTo?: ReplySource[]) => void;
  /** 发送前拦截（在清空输入框之前调用）：返回 false 时中止发送并保留输入内容 */
  beforeSend?: () => boolean;
  onInterrupt: () => void;
  running: boolean;
  /** 通话模式：点电话按钮开始 / 挂断；不传则不显示按钮 */
  onCall?: () => void;
  callActive?: boolean;
  /** 当前会话：换会话时流光直接消失（不带着绕圈的光头淡出，否则会闪一道蓝光） */
  sessionKey?: string | null;
  pick: (mode?: 'mixed' | 'files' | 'folders') => Promise<{ items: PickedItem[]; supportsMixed: boolean }>;
  /** 粘贴图片：上传到后端，返回可作为标签的项。不传则忽略剪贴板里的图片 */
  paste?: (blob: Blob) => Promise<PickedItem>;
  /**
   * 从本设备上传任意文件（图片会先压缩），返回可作为标签的项。传了才支持拖放上传；
   * 远程连接（remote）时「+」还会多出「从本设备上传」
   */
  upload?: (file: Blob, name: string, onProgress?: (ratio: number) => void) => Promise<PickedItem>;
  /** 远程连接：浏览器和宿主机不是同一台机器，「+」分成「本设备 / 宿主机」两种来源 */
  remote?: boolean;
  /** 系统选择窗口是否支持文件 / 文件夹混选（决定「+」的行为） */
  supportsMixed: boolean;
  previewInfo: (token: string) => Promise<PreviewInfo>;
  previewRawUrl: (token: string) => string;
  slashCommands: string[];
  skills: string[];
  config: SessionConfig;
  onConfigChange: (c: SessionConfig) => void;
  disabled?: boolean;
  /** 整体锁定（代理未就绪等）：除 disabled 的范围外，停止、通话、排队项按钮也禁用；占位文字显示该文案 */
  lock?: string;
  /** 读取订阅额度；不传则不显示额度 */
  loadUsage?: (refresh: boolean | 'turn') => Promise<UsageInfo | null>;
  usageTarget?: object;
  usageSnapshot?: UsageInfo | null;
  /** false 时模型菜单隐藏 Ultracode 开关 */
  ultracodeAvailable?: boolean;
  /** 配了模型映射的 API 账号：模型菜单改用映射项 */
  modelMap?: ApiModelMap | null;
  /** CLI 报告的该账号实际可用模型；null = 模型菜单用内置表（非 Claude 缺失/未加载为 undefined） */
  modelList?: readonly ModelListItem[] | null;
  /** 模型菜单里的「刷新模型列表」 */
  onRefreshModels?: () => Promise<unknown>;
  /**
   * 选中回复带来的引用（可有多段），每段带着对它的回复：显示在输入框顶部（每段一行：引用 + 可编辑的回复），
   * 发送时按「引用 → 它的回复 → 下一段 …… → 正文」交错拼在消息开头
   */
  quotes?: readonly QuoteReply[];
  /** 点某段引用的 ✕：只移除这一段（index 对应 quotes 下标） */
  onRemoveQuote?: (index: number) => void;
  /** 改了某段引用的回复（index 对应 quotes 下标） */
  onEditQuoteReply?: (index: number, reply: string) => void;
  /** 发送后调用，清掉全部引用 */
  onClearQuotes?: () => void;
  /** 切换会话恢复草稿时，把该会话保存的引用卡片交回父组件 */
  onRestoreQuotes?: (quotes: QuoteReply[]) => void;
  /** 已发给 CLI、还没开始执行的消息（后端推送的快照）：显示在输入框上方 */
  queue?: QueueItem[];
  /** 排队项的「立即发送」：中断当前这一轮，马上执行它 */
  onQueueSendNow?: (id: string) => void;
  /** 排队项的「撤回编辑」：撤回后原文由外部按会话填回 */
  onQueueCancel?: (id: string) => void;
  /** 双击 Esc 浮层里可回退的用户消息（旧 → 新，不含 steering） */
  rewindTargets?: RewindTarget[];
  rewindEnabled?: boolean;
  /** 在浮层里选定了回退目标 */
  onRewind?: (targetId: string) => void;
  /** 打开回退浮层前触发（分页历史场景下用于按需补全更早的轮次） */
  onOpenRewind?: () => void;
  /** 输入框下方一行的左侧内容（新会话时放工作空间选择器）；不传则不占位 */
  footLeft?: ReactNode;
  /** 覆盖默认的占位提示 */
  placeholder?: string;
  /** 计划 / 意图待确认：这里输入的内容作为修改/纠正意见发出（由外部 onSend 处理） */
  planReview?: boolean;
  /** 输入框从空变有字、或从有字变空时通知（意图确认卡 / 计划卡据此暂停倒计时） */
  onEmptyChange?: (empty: boolean) => void;
  /** 可选：读取当前会话最近对话上下文（用于提升流式语音识别准确率） */
  getSttContext?: () => string[];
}

/** 给外部（选中回复）用的命令式接口 */
export interface ComposerHandle {
  sessionKey: string | null;
  /** 把文字追加到编辑区末尾（空编辑区则直接填入），光标放到末尾并聚焦 */
  appendText: (text: string) => void;
  /** 拒发默认静默追加；主动撤回、回退或回复失效指定写入方式并聚焦。返回 false 时留待重试。 */
  restoreRejectedText: (sessionId: string, text: string, how?: 'replace' | 'append') => boolean;
  /** 当前是否有未发送的内容（文字或标签） */
  hasContent: () => boolean;
  /** 等同按 Enter：有内容就发送 */
  submit: () => void;
  /** 在光标处（没有光标则末尾）插入标签并聚焦；输入框不可用时返回 false */
  insertChips: (chips: { kind: ChipKind; path: string; token?: string }[]) => boolean;
  /** 聚焦指定下标的引用卡片回复输入框（找不到时聚焦主编辑区） */
  focusQuote: (index: number) => void;
}

interface SlashState {
  query: string;
  node: Text;
  start: number;
  end: number;
}

/** 带 `@"路径"` 的文本 → 文字节点 + 标签元素 */
function textToNodes(text: string): Node[] {
  return splitMentions(text).map((seg) =>
    seg.t === 'text' ? document.createTextNode(seg.text) : createChipElement({ kind: seg.kind, path: seg.path, label: '' }),
  );
}

function putText(ed: HTMLElement, text: string, how: 'replace' | 'append') {
  if (how === 'append' && !isEditorEmpty(ed)) ed.append(document.createTextNode('\n'));
  else ed.replaceChildren();
  ed.append(...textToNodes(text));
}

/** 单行显示：取首个非空行 */
function oneLine(text: string): string {
  return (text.split('\n').find((l) => l.trim()) ?? '').trim();
}

/** 排队 / 插话条目：`@"路径"` 还原成和会话流一样的附件标签（点击预览）；整条消息解析后再取首行，编号与气泡一致 */
function QueueText({ text }: { text: string }) {
  const { userText, attachments } = useMemo(() => parseUserText(text), [text]);
  const segs = useMemo(() => splitUserText(oneLine(userText), attachments), [userText, attachments]);
  return (
    <span className="cz-queue__text" title={userText}>
      {segs.map((s, i) => (s.type === 'text' ? s.text : <AttachmentTag key={i} attachment={s.attachment} />))}
    </span>
  );
}

export const Composer = forwardRef<ComposerHandle, ComposerProps>(function Composer(props, handleRef) {
  const { onSend, onInterrupt, running, supportsMixed, slashCommands, skills, config, onConfigChange, lock } = props;
  const disabled = props.disabled || !!lock;
  const editorRef = useRef<HTMLDivElement>(null);
  const savedRange = useRef<Range | null>(null);
  const composing = useRef(false);
  const picking = useRef(false);
  const [empty, setEmpty] = useState(true);
  const onEmptyChange = props.onEmptyChange;
  useEffect(() => { onEmptyChange?.(empty); }, [empty, onEmptyChange]);
  // 全是空白的引用等同于没有；下标仍对应 props.quotes（移除时回传）
  const quoteItems = useMemo(
    () => (props.quotes ?? []).map((q, index) => ({ ...q, index })).filter((q) => q.quote.trim()),
    [props.quotes],
  );
  const hasQuote = quoteItems.length > 0;
  const [preview, setPreview] = useState<HTMLElement | null>(null);
  const [slash, setSlash] = useState<SlashState | null>(null);
  const [slashIdx, setSlashIdx] = useState(0);
  const slashRef = useRef<SlashState | null>(null);
  slashRef.current = slash;
  const [rewindOpen, setRewindOpen] = useState(false);
  const lastEsc = useRef(0);

  // 把会变的回调放进 ref，给 ChipPreview 传稳定引用，避免它反复请求
  const latest = useRef(props);
  useLayoutEffect(() => { latest.current = props; });
  // 本机已知会话 id → 标题：输入 / 粘贴完整 sessionId 后换成会话芯片
  const sessionTitleOf = useSessionTitleLookup();
  const sessionTitleRef = useRef(sessionTitleOf);
  sessionTitleRef.current = sessionTitleOf;
  const previewInfo = useCallback((t: string) => latest.current.previewInfo(t), []);
  const previewRawUrl = useCallback((t: string) => latest.current.previewRawUrl(t), []);
  const closePreview = useCallback(() => setPreview(null), []);

  // ───────────── 草稿（按会话存储，正文防抖写，引用增删改及切会话立即写） ─────────────

  const sessionKey = props.sessionKey ?? null;
  const quotesRef = useRef<HTMLDivElement>(null);
  const prevSessionRef = useRef<string | null>(null);
  const prevQuotesRef = useRef<readonly QuoteReply[]>(props.quotes ?? []);
  const restoredQuotesRef = useRef<readonly QuoteReply[] | null>(null);
  const quotesInitRef = useRef(true);
  const draftTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const savedDraft = useRef('');
  const saveDraftNow = useCallback(() => {
    if (draftTimer.current) clearTimeout(draftTimer.current);
    draftTimer.current = null;
    const key = latest.current.sessionKey;
    const ed = editorRef.current;
    if (!key || !ed) return;
    const draft = { text: isEditorEmpty(ed) ? '' : serialize(readSegments(ed)), quotes: latest.current.quotes ?? [] };
    writeSessionDraft(key, draft);
    savedDraft.current = JSON.stringify(draft);
  }, []);
  const scheduleDraft = useCallback(() => {
    if (!latest.current.sessionKey) return;
    if (draftTimer.current) clearTimeout(draftTimer.current);
    draftTimer.current = setTimeout(saveDraftNow, DRAFT_DELAY_MS);
  }, [saveDraftNow]);
  const clearDraft = useCallback(() => {
    if (draftTimer.current) clearTimeout(draftTimer.current);
    draftTimer.current = null;
    clearSessionDraft(latest.current.sessionKey);
    savedDraft.current = JSON.stringify({ text: '', quotes: [] });
  }, []);
  useEffect(() => {
    // 页面关闭 / 切后台前补写一次，避免丢最后 300ms 的输入
    const flush = () => { if (draftTimer.current) saveDraftNow(); };
    window.addEventListener('pagehide', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
    };
  }, [saveDraftNow]);

  // 记住编辑区里最后一次选区，点「+」之前的光标位置靠它
  useEffect(() => {
    const onSel = () => {
      const ed = editorRef.current;
      const sel = window.getSelection();
      if (ed && sel && sel.rangeCount && ed.contains(sel.anchorNode)) savedRange.current = sel.getRangeAt(0).cloneRange();
    };
    document.addEventListener('selectionchange', onSel);
    return () => document.removeEventListener('selectionchange', onSel);
  }, []);

  // ───────────── / 菜单 ─────────────

  const slashItems: SlashItem[] = useMemo(
    () => (slash ? filterSlash(slashCommands, skills, slash.query) : []),
    [slash, slashCommands, skills],
  );
  const slashOpen = slash !== null && slashItems.length > 0;

  const evalSlash = useCallback(() => {
    const ed = editorRef.current;
    const sel = window.getSelection();
    if (!ed || !sel || !sel.rangeCount || !sel.isCollapsed) return setSlash(null);
    const r = sel.getRangeAt(0);
    const node = r.startContainer;
    if (node.nodeType !== Node.TEXT_NODE || !ed.contains(node)) return setSlash(null);
    const text = node as Text;
    const m = matchSlash(text.data.slice(0, r.startOffset));
    if (!m) return setSlash(null);
    if (m.start === 0) {
      // 在文本节点开头：前面紧邻的字符若是标签 / 非空白文字，则不算行首（着色后文本节点被拆进各种 span，所以按文档顺序找前一个字符）
      const before = charBeforeNode(ed, text);
      if (before !== null && !/\s/.test(before)) return setSlash(null);
    }
    if (!slashRef.current || slashRef.current.query !== m.query) setSlashIdx(0);
    setSlash({ query: m.query, node: text, start: m.start, end: r.startOffset });
  }, []);

  const pickSlash = useCallback((item: SlashItem) => {
    if (!slash) return;
    const { node, start, end } = slash;
    const ins = `/${item.name} `;
    const after = node.data.slice(end);
    node.data = node.data.slice(0, start) + ins + after.replace(/^ /, '');
    const r = document.createRange();
    r.setStart(node, start + ins.length);
    r.collapse(true);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(r);
    setSlash(null);
    setEmpty(false);
    const ed = editorRef.current;
    if (ed && !composing.current) highlightEditor(ed);
    scheduleDraft();
  }, [slash, scheduleDraft]);

  // ───────────── 内容变化 ─────────────

  /**
   * skipHighlight：输入法组合期间不能动 DOM（重渲染会打断候选 / 移动光标），compositionend 之后再统一着色。
   */
  const afterChange = useCallback((skipHighlight = false) => {
    const ed = editorRef.current;
    if (!ed) return;
    if (skipHighlight !== true && !composing.current) {
      chipifySessionRefs(ed, sessionTitleRef.current);
      highlightEditor(ed);
    }
    relabelChips(ed);
    setEmpty(isEditorEmpty(ed));
    setPreview((p) => (p && p.isConnected ? p : null));
    evalSlash();
    scheduleDraft();
  }, [evalSlash, scheduleDraft]);

  const [hint, setHint] = useState<string | null>(null);
  const hintTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showHint = useCallback((msg: string) => {
    setHint(msg);
    if (hintTimer.current) clearTimeout(hintTimer.current);
    hintTimer.current = setTimeout(() => setHint(null), 4000);
  }, []);
  useEffect(() => () => { if (hintTimer.current) clearTimeout(hintTimer.current); }, []);

  /** 还在上传的文件数：大于 0 时不能发送（否则消息里会少附件） */
  const uploadingRef = useRef(new Map<string | null, number>());
  const [uploads, setUploads] = useState(uploadingRef.current);
  const uploading = uploads.get(sessionKey) ?? 0;
  const bumpUploading = useCallback((key: string | null, d: number) => {
    const next = new Map(uploadingRef.current);
    const count = (next.get(key) ?? 0) + d;
    if (count > 0) next.set(key, count);
    else next.delete(key);
    uploadingRef.current = next;
    setUploads(next);
  }, []);

  // ───────────── 发送 ─────────────

  /** 读出编辑区内容并清空；空内容返回 null */
  const take = useCallback(() => {
    const ed = editorRef.current;
    if (!ed || disabled) return null;
    if ((uploadingRef.current.get(latest.current.sessionKey ?? null) ?? 0) > 0) {
      showHint('文件还在上传');
      return null;
    }
    const segs = labelChips(trimSegments(readSegments(ed)));
    if (!segs.length && !hasQuote) return null; // 有引用时正文可以为空
    const replyTo = quoteItems.map((q) => q.source).filter((s): s is ReplySource => !!s);
    const out = { text: buildQuotedMessage(quoteItems, serialize(segs)), attachments: toAttachments(segs), replyTo };
    ed.innerHTML = '';
    setEmpty(true);
    setSlash(null);
    setPreview(null);
    clearDraft();
    if (hasQuote) {
      prevQuotesRef.current = []; // 同批切换时，不能把刚发出的引用再写回旧草稿
      latest.current.onClearQuotes?.();
    }
    return out;
  }, [disabled, hasQuote, quoteItems, clearDraft, showHint]);

  // 空闲时直接发送；执行中按 mode 发给 CLI（next=插话 / later=排队），排队由后端与 CLI 维护，前端只显示快照
  const send = useCallback((mode: QueueMode = 'next') => {
    if (sessionKey !== prevSessionRef.current || sessionKey !== (latest.current.sessionKey ?? null)) return;
    if (latest.current.beforeSend && !latest.current.beforeSend()) return;
    const m = take();
    if (!m) return;
    if (m.replyTo.length > 0) onSend(m.text, m.attachments, latest.current.running ? mode : undefined, m.replyTo);
    else if (latest.current.running) onSend(m.text, m.attachments, mode);
    else onSend(m.text, m.attachments);
  }, [take, onSend, sessionKey]);

  // ───────────── 选中回复：聚焦编辑区 / 追加文字 ─────────────

  useImperativeHandle(handleRef, () => ({
    sessionKey,
    appendText(text: string) {
      const ed = editorRef.current;
      if (!ed || disabled) return;
      if (isEditorEmpty(ed)) ed.innerHTML = '';
      ed.focus();
      if (text) {
        const end = document.createRange();
        end.selectNodeContents(ed);
        end.collapse(false);
        insertNodesAt(ed, end, [document.createTextNode(text)]); // 光标落在插入内容之后
      } else {
        const r = document.createRange();
        r.selectNodeContents(ed);
        r.collapse(false);
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(r);
      }
      afterChange();
      ed.scrollTop = ed.scrollHeight;
    },
    restoreRejectedText(sessionId, text, how) {
      const ed = editorRef.current;
      if (!ed || !sessionId || sessionId !== prevSessionRef.current || sessionId !== latest.current.sessionKey
        || disabled || composing.current || (!how && !text.trim())) return false;
      putText(ed, text, how ?? 'append');
      if (how) {
        ed.focus();
        const r = document.createRange();
        r.selectNodeContents(ed);
        r.collapse(false);
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(r);
        ed.scrollTop = ed.scrollHeight;
      }
      afterChange();
      saveDraftNow();
      return true;
    },
    hasContent() {
      const ed = editorRef.current;
      return !!ed && !isEditorEmpty(ed);
    },
    submit() {
      send('next');
    },
    insertChips(chips) {
      const ed = editorRef.current;
      if (!ed || disabled) return false;
      if (!chips.length) return true;
      const saved = savedRange.current ? savedRange.current.cloneRange() : null;
      if (isEditorEmpty(ed)) ed.innerHTML = '';
      const nodes: Node[] = [];
      for (const c of chips) {
        nodes.push(createChipElement({ kind: c.kind, path: c.path, label: '', token: c.token }));
        nodes.push(document.createTextNode(' '));
      }
      ed.focus();
      insertNodesAt(ed, saved, nodes);
      afterChange();
      return true;
    },
    focusQuote(index: number) {
      const ta = quotesRef.current?.querySelector<HTMLTextAreaElement>(
        `[data-quote-index="${index}"] .cz-composer__quote-reply`,
      );
      if (ta) {
        ta.scrollIntoView?.({ block: 'nearest' });
        ta.focus();
      } else {
        editorRef.current?.focus();
      }
    },
  }), [disabled, afterChange, saveDraftNow, send, sessionKey]);

  // 挂载及切换会话时恢复草稿：切走前先把当前内容写回旧会话，再读新会话的正文与引用；不抢焦点
  useLayoutEffect(() => {
    const ed = editorRef.current;
    prevSessionRef.current = sessionKey;
    composing.current = false;
    savedRange.current = null;
    if (!ed) return;
    const draft = readSessionDraft(sessionKey);
    savedDraft.current = JSON.stringify(draft);
    ed.innerHTML = '';
    if (draft.text) ed.append(...textToNodes(draft.text));
    if (!composing.current) {
      chipifySessionRefs(ed, sessionTitleRef.current);
      highlightEditor(ed);
    }
    relabelChips(ed);
    setEmpty(isEditorEmpty(ed));
    setPreview(null);
    setSlash(null);
    restoredQuotesRef.current = draft.quotes;
    prevQuotesRef.current = draft.quotes;
    latest.current.onRestoreQuotes?.(draft.quotes);
    return () => {
      if (!sessionKey || !draftTimer.current) return;
      clearTimeout(draftTimer.current);
      draftTimer.current = null;
      // 别处刚预填或恢复的草稿优先，不能用旧编辑区覆盖。
      const stored = readSessionDraft(sessionKey);
      const text = isEditorEmpty(ed) ? '' : serialize(readSegments(ed));
      if (JSON.stringify(stored) === savedDraft.current) {
        writeSessionDraft(sessionKey, { text, quotes: prevQuotesRef.current });
      } else if (text && !stored.text.includes(text)) {
        writeSessionDraft(sessionKey, { ...stored, text: stored.text ? `${stored.text}\n${text}` : text });
      }
    };
  }, [sessionKey]);

  // 引用增删改时同步写回当前会话草稿（恢复草稿本身不触发重写）
  useEffect(() => {
    const next = props.quotes ?? [];
    if (quotesInitRef.current) {
      quotesInitRef.current = false;
      prevQuotesRef.current = next;
      return;
    }
    if (next === restoredQuotesRef.current) {
      restoredQuotesRef.current = null;
      prevQuotesRef.current = next;
      return;
    }
    restoredQuotesRef.current = null;
    if (prevQuotesRef.current === next) return;
    prevQuotesRef.current = next;
    saveDraftNow();
  }, [props.quotes, saveDraftNow]);

  // ───────────── Markdown 列表：换行续写 / 退出、Tab 缩进 ─────────────

  /** 折叠光标所在的列表项里换行：续写下一项或退出列表。返回是否已处理（已处理则要 preventDefault） */
  const continueList = useCallback((): boolean => {
    const ed = editorRef.current;
    if (!ed || disabled || composing.current) return false;
    const sel = getSelectionOffsets(ed);
    if (!sel || sel.anchor !== sel.focus) return false;
    const { text } = scanEditor(ed);
    const lineNo = text.slice(0, sel.focus).split('\n').length - 1;
    const lines = tokenize(text);
    const edit = listNewlineEdit(text, sel.focus, lines[lineNo]?.fence ?? false);
    if (!edit) return false;
    applyTextEdit(ed, edit);
    afterChange();
    return true;
  }, [disabled, afterChange]);

  /** Tab / Shift+Tab：缩进 / 反缩进选区里的列表项。返回是否已处理 */
  const indentList = useCallback((outdent: boolean): boolean => {
    const ed = editorRef.current;
    if (!ed || disabled || composing.current) return false;
    const sel = getSelectionOffsets(ed);
    if (!sel) return false;
    const { text, chips } = scanEditor(ed);
    const lines = tokenize(text);
    const start = Math.min(sel.anchor, sel.focus);
    const end = Math.max(sel.anchor, sel.focus);
    const res = listIndentEdit(text, start, end, outdent, (n) => lines[n]?.fence ?? false);
    if (!res) return false;
    if (res.text !== text) setEditorContent(ed, res.text, chips);
    const forward = sel.anchor <= sel.focus;
    setSelectionOffsets(ed, forward ? res.start : res.end, forward ? res.end : res.start);
    afterChange();
    return true;
  }, [disabled, afterChange]);

  // 软键盘 / 其它来源的「插入换行」也走列表续写（Shift+Enter 在 onKeyDown 里已处理）
  useEffect(() => {
    const ed = editorRef.current;
    if (!ed) return;
    const onBeforeInput = (ev: Event) => {
      const t = (ev as InputEvent).inputType;
      if (t !== 'insertLineBreak' && t !== 'insertParagraph') return;
      if ((ev as InputEvent).isComposing) return;
      if (continueList()) ev.preventDefault();
    };
    ed.addEventListener('beforeinput', onBeforeInput);
    return () => ed.removeEventListener('beforeinput', onBeforeInput);
  }, [continueList]);

  // ───────────── 「+」选择文件 ─────────────

  const doPick = useCallback(async (shift: boolean) => {
    const ed = editorRef.current;
    if (!ed || picking.current || disabled) return;
    const owner = prevSessionRef.current;
    const saved = savedRange.current ? savedRange.current.cloneRange() : null; // 点按钮前的光标位置
    const mode = supportsMixed ? 'mixed' : shift ? 'folders' : 'files';
    picking.current = true;
    try {
      const { items } = await latest.current.pick(mode);
      if (!items.length) return;
      if (editorRef.current !== ed || prevSessionRef.current !== owner) {
        if (!owner) return;
        const draft = readSessionDraft(owner);
        const refs = items.map(it => mention(it.path)).join(' ');
        writeSessionDraft(owner, { ...draft, text: `${draft.text}${/\S$/.test(draft.text) ? ' ' : ''}${refs} ` });
        return;
      }
      const nodes: Node[] = [];
      for (const it of items) {
        nodes.push(createChipElement({ kind: itemKind(it), path: it.path, label: '', token: it.previewToken }));
        nodes.push(document.createTextNode(' '));
      }
      ed.focus();
      insertNodesAt(ed, saved, nodes);
      afterChange();
    } catch {
      /* 选择窗口失败：忽略，用户可重试 */
    } finally {
      picking.current = false;
    }
  }, [supportsMixed, disabled, afterChange]);

  // ───────────── 事件 ─────────────

  /**
   * 退格 / Delete 删标签：标签是 contenteditable=false 且包在着色行 span 里，WebKit 原生删不掉，
   * 所以按扁平文本偏移自己删。光标紧挨标签、或选区里含标签时处理并返回 true；其余交给浏览器。
   */
  const deleteChipAtCaret = (backward: boolean): boolean => {
    const ed = editorRef.current;
    if (!ed) return false;
    const sel = getSelectionOffsets(ed);
    if (!sel) return false;
    const { text } = scanEditor(ed);
    let from = Math.min(sel.anchor, sel.focus);
    let to = Math.max(sel.anchor, sel.focus);
    if (from === to) {
      if (backward) from -= 1;
      else to += 1;
      if (from < 0 || to > text.length) return false;
    }
    if (!text.slice(from, to).includes(CHIP_CHAR)) return false;
    applyTextEdit(ed, { from, to, insert: '', caret: from });
    afterChange();
    return true;
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (composing.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (slashOpen) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const d = e.key === 'ArrowDown' ? 1 : -1;
        setSlashIdx((i) => (i + d + slashItems.length) % slashItems.length);
        return;
      }
      if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
        e.preventDefault();
        pickSlash(slashItems[Math.min(slashIdx, slashItems.length - 1)]);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setSlash(null);
        return;
      }
    }
    if (e.key === 'Escape' && props.rewindEnabled !== false) {
      // 双击 Esc（400ms 内）：打开回退浮层。单击 Esc 不做任何事
      e.preventDefault();
      const now = Date.now();
      if (now - lastEsc.current <= DOUBLE_ESC_MS) {
        lastEsc.current = 0;
        if (props.rewindTargets?.length) {
          props.onOpenRewind?.();
          setRewindOpen(true);
        } else showHint('没有可回退的消息');
      } else {
        lastEsc.current = now;
      }
      return;
    }
    if ((e.key === 'Backspace' || e.key === 'Delete') && deleteChipAtCaret(e.key === 'Backspace')) {
      e.preventDefault();
      return;
    }
    if (e.key === 'Enter' && e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
      // Shift+Enter 换行：在列表项里自动续写；其它情况走浏览器默认换行
      if (continueList()) e.preventDefault();
      return;
    }
    if (e.key === 'Tab' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      // 补全菜单打开时 Tab 已在上面用于选择；这里只处理列表缩进，非列表行保持默认
      if (indentList(e.shiftKey)) e.preventDefault();
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      // Shift+Enter 走浏览器默认换行；执行中 Enter=插话，Ctrl/⌘+Enter=排队
      send(e.ctrlKey || e.metaKey ? 'later' : 'next');
    }
  };

  // ───────────── 语音输入 ─────────────
  // 点一下开始流式听写（实时把识别文字写到光标处，不自动发送），再点一下或连续 10 秒无声结束；
  // 豆包流式不可用或中途异常时，自动回退为整段录音 + /api/stt 识别。
  const [mic, setMic] = useState<{ phase: 'idle' | 'recording' | 'streaming' | 'downloading' | 'recognizing'; pct?: number | null }>({ phase: 'idle' });
  const [micSecs, setMicSecs] = useState(0);
  interface ActiveDictation {
    owner: string | null;
    mic: Mic;
    rawChunks: Float32Array[];
    rate: number;
    chunker: Pcm16kChunker | null;
    session: SttStreamSession | null;
    span: DictationSpan;
    lastText: string;
    silenceMs: number;
    ending: boolean;
    flushed: boolean;
    done: boolean;
    finalTimer: ReturnType<typeof setTimeout> | null;
    endCapTimer: ReturnType<typeof setTimeout> | null;
  }
  const dictation = useRef<ActiveDictation | null>(null);
  const micTick = useRef<ReturnType<typeof setInterval> | null>(null);
  const micWake = useRef<(() => void) | null>(null);
  const micAlive = useRef(true);
  const MAX_REC_SECS = 120;
  const SILENCE_RMS_THRESHOLD = 0.012;
  const AUTO_STOP_SILENCE_MS = 10_000;
  const clearTick = () => { if (micTick.current) { clearInterval(micTick.current); micTick.current = null; } };
  const releaseMicWake = () => { micWake.current?.(); micWake.current = null; };
  const clearDictationTimers = (d: ActiveDictation) => {
    if (d.finalTimer) {
      clearTimeout(d.finalTimer);
      d.finalTimer = null;
    }
    if (d.endCapTimer) {
      clearTimeout(d.endCapTimer);
      d.endCapTimer = null;
    }
  };
  const abortDictation = useCallback(() => {
    clearTick();
    releaseMicWake();
    const d = dictation.current;
    dictation.current = null;
    if (!d) return;
    d.done = true;
    clearDictationTimers(d);
    d.session?.cancel();
    d.session = null;
    d.mic.close();
  }, []);
  useEffect(() => {
    micAlive.current = true;
    return () => {
      micAlive.current = false;
      // 已结束录音的流仍有最终结果或超时上限；不再持有麦克风。
      if (!dictation.current?.ending) abortDictation();
    };
  }, [abortDictation]);
  // 进入通话模式时立即中止单次录音/听写，避免两路麦克风冲突
  useEffect(() => {
    if (!props.callActive) return;
    if (dictation.current) {
      abortDictation();
      setMic({ phase: 'idle' });
    }
  }, [props.callActive, abortDictation]);

  const applyDictationText = (d: ActiveDictation, text: string) => {
    const current = editorRef.current && d.owner === prevSessionRef.current;
    if (!current && !d.owner) return;
    // 草稿中的附件是路径，编辑区只占一个字符，不能直接拿编辑区偏移切字符串。
    const draft = current ? null : readSessionDraft(d.owner);
    const ed = current ? editorRef.current! : document.createElement('div');
    if (draft) ed.append(...textToNodes(draft.text));
    const { text: curText } = scanEditor(ed);
    const { edit, nextSpan } = computeDictationReplace(curText.length, d.span, text);
    applyTextEdit(ed, edit, !!current);
    if (draft) {
      writeSessionDraft(d.owner, { ...draft, text: serialize(readSegments(ed)) });
      return;
    }
    d.span = nextSpan;
    d.lastText = text;
    afterChange();
    const sel = window.getSelection();
    if (sel && sel.rangeCount && ed.contains(sel.anchorNode)) {
      savedRange.current = sel.getRangeAt(0).cloneRange();
    }
  };

  const resolveInitialDictationSpan = (): DictationSpan => {
    const ed = editorRef.current;
    if (!ed) return { from: 0, to: 0 };
    const r = savedRange.current;
    if (r && ed.contains(r.startContainer) && ed.contains(r.endContainer)) {
      const { offsets } = scanEditor(ed, [
        { node: r.startContainer, offset: r.startOffset },
        { node: r.endContainer, offset: r.endOffset },
      ]);
      if (offsets[0] >= 0 && offsets[1] >= 0) {
        return { from: Math.min(offsets[0], offsets[1]), to: Math.max(offsets[0], offsets[1]) };
      }
    }
    const selOff = getSelectionOffsets(ed);
    if (selOff) {
      return { from: Math.min(selOff.anchor, selOff.focus), to: Math.max(selOff.anchor, selOff.focus) };
    }
    const { text } = scanEditor(ed);
    return { from: text.length, to: text.length };
  };

  const runBatchFallback = async (d: ActiveDictation) => {
    try {
      const pcm = downsampleToInt16(d.rawChunks, d.rate, TARGET_RATE);
      const outRate = effectiveRate(d.rate, TARGET_RATE);
      if (!micAlive.current) return;
      if (pcm.length < outRate / 4) {
        if (!d.lastText) showHint('没有识别到语音');
        return;
      }
      setMic({ phase: 'downloading', pct: null });
      await ensureSpeech('stt', (pct) => { if (micAlive.current) setMic({ phase: 'downloading', pct }); });
      if (!micAlive.current) return;
      setMic({ phase: 'recognizing' });
      const { text } = await api.stt(pcm, outRate);
      if (!micAlive.current) return;
      const t = text.trim();
      if (t) applyDictationText(d, t);
      else if (!d.lastText) showHint('没有识别到语音');
    } catch (err) {
      // 整段兜底也失败时保留已有 partial；无 partial 才报错提示
      if (micAlive.current && !d.lastText.trim()) {
        showHint(`语音识别失败：${err instanceof Error ? err.message : err}`);
      }
    } finally {
      if (micAlive.current) setMic({ phase: 'idle' });
    }
  };

  const triggerDictationTimeoutFallback = (d: ActiveDictation) => {
    if (d.done || dictation.current !== d) return;
    d.done = true;
    dictation.current = null;
    clearDictationTimers(d);
    d.session?.cancel();
    d.session = null;
    void runBatchFallback(d);
  };

  const finishRecording = async () => {
    const d = dictation.current;
    if (!d || d.done || d.ending) return;
    d.ending = true;
    clearTick();
    releaseMicWake();
    d.mic.close();

    if (d.session) {
      setMic({ phase: 'recognizing' });
      const rest = d.chunker?.flush();
      if (rest && rest.length > 0) d.session.sendPcm(rest);
      const audioSecs = sttStream.chunksDurationSeconds(d.rawChunks, d.rate);
      // 收到 end 后若迟迟未收到 flushed，设总上限兜底；真正等待 final 的定时器在 onFlushed 后启动
      d.endCapTimer = setTimeout(() => {
        d.endCapTimer = null;
        triggerDictationTimeoutFallback(d);
      }, sttStream.computeSttEndCapMs(audioSecs));
      d.session.end();
      return;
    }

    d.done = true;
    dictation.current = null;
    await runBatchFallback(d);
  };

  const onMicClick = async () => {
    if (disabled || props.callActive) return;
    if (mic.phase === 'recording' || mic.phase === 'streaming') { void finishRecording(); return; }
    if (mic.phase !== 'idle') return; // 下载 / 识别中
    const sup = micSupport();
    if (!sup.ok) { showHint(sup.reason); return; }
    const initialSpan = resolveInitialDictationSpan();
    const context = props.getSttContext?.();
    const canStream = sttStream.isSupported();
    try {
      setMic({ phase: canStream ? 'streaming' : 'recording' }); // 先占位，防止授权弹窗期间重复点击
      let dRef: ActiveDictation | null = null;
      const m = await openMic(
        (f) => {
          const d = dRef;
          if (!d || d.done || d.ending) return;
          d.rawChunks.push(f);
          if (d.session && d.chunker) {
            for (const chunk of d.chunker.push(f)) {
              d.session.sendPcm(chunk);
            }
            const ms = (f.length / d.rate) * 1000;
            if (frameRms(f) > SILENCE_RMS_THRESHOLD) {
              d.silenceMs = 0;
            } else {
              d.silenceMs += ms;
              if (d.silenceMs >= AUTO_STOP_SILENCE_MS) {
                void finishRecording();
              }
            }
          }
        },
        undefined,
        { echoCancellation: true, noiseSuppression: false, autoGainControl: false },
      );
      if (!micAlive.current || latest.current.callActive) { m.close(); return; }

      const d: ActiveDictation = {
        owner: sessionKey,
        mic: m,
        rawChunks: [],
        rate: m.rate,
        chunker: canStream ? new Pcm16kChunker(m.rate) : null,
        session: null,
        span: initialSpan,
        lastText: '',
        silenceMs: 0,
        ending: false,
        flushed: false,
        done: false,
        finalTimer: null,
        endCapTimer: null,
      };
      dRef = d;
      dictation.current = d;

      if (canStream) {
        const handleStreamFallback = () => {
          if (d.done || dictation.current !== d) return;
          clearDictationTimers(d);
          d.session = null;
          d.chunker = null;
          if (d.ending) {
            d.done = true;
            dictation.current = null;
            void runBatchFallback(d);
          } else if (micAlive.current) {
            // 无缝降级为整段录音，继续采集原始 PCM，等用户再点停止后走 /api/stt
            setMic({ phase: 'recording' });
          }
        };

        const onProgress = (text: string) => {
          if (d.done || dictation.current !== d || !micAlive.current || text === d.lastText) return;
          if (d.owner === prevSessionRef.current) applyDictationText(d, text);
          else d.lastText = text; // 后台不逐帧写草稿，最终结果为空时仍有最后一次识别。
        };
        const sess = sttStream.startSession(
          {
            onPartial: onProgress,
            onDefinite: onProgress,
            onFlushed: () => {
              if (d.done || dictation.current !== d) return;
              d.flushed = true;
              if (d.endCapTimer) {
                clearTimeout(d.endCapTimer);
                d.endCapTimer = null;
              }
              if (!d.finalTimer) {
                const audioSecs = sttStream.chunksDurationSeconds(d.rawChunks, d.rate);
                d.finalTimer = setTimeout(() => {
                  d.finalTimer = null;
                  triggerDictationTimeoutFallback(d);
                }, sttStream.computeSttFinalWaitMs(audioSecs));
              }
            },
            onFinal: (text) => {
              if (d.done || dictation.current !== d) return;
              d.done = true;
              dictation.current = null;
              clearDictationTimers(d);
              d.session = null;
              const finalText = text.trim() || d.lastText.trim();
              if (finalText) applyDictationText(d, finalText);
              else if (micAlive.current && !d.lastText) showHint('没有识别到语音');
              if (micAlive.current) setMic({ phase: 'idle' });
            },
            onFallback: handleStreamFallback,
            onError: handleStreamFallback,
          },
          {
            rate: TARGET_RATE,
            ...(context?.length ? { context } : {}),
          },
        );
        if (sess) {
          d.session = sess;
        } else {
          d.chunker = null;
          setMic({ phase: 'recording' });
        }
      }

      micWake.current = acquireWakeLock();
      setMicSecs(0);
      const t0 = Date.now();
      micTick.current = setInterval(() => {
        const s = Math.floor((Date.now() - t0) / 1000);
        setMicSecs(s);
        if (s >= MAX_REC_SECS) void finishRecording(); // 录音上限，到点自动停止并识别
      }, 250);
    } catch (err) {
      if (micAlive.current) {
        setMic({ phase: 'idle' });
        showHint(`无法录音：${err instanceof Error ? err.message : err}`);
      }
    }
  };
  const touch = useMediaQuery(TOUCH_QUERY);
  const micSup = micSupport();
  const micBusy = mic.phase === 'downloading' || mic.phase === 'recognizing';
  const micActive = mic.phase === 'recording' || mic.phase === 'streaming';
  const micTime = `${Math.floor(micSecs / 60)}:${String(micSecs % 60).padStart(2, '0')}`;
  const micLabel =
    mic.phase === 'streaming' ? `听写中 ${micTime}`
    : mic.phase === 'recording' ? micTime
    : mic.phase === 'downloading' ? (mic.pct != null ? `下载识别模型 ${mic.pct}%` : '下载识别模型…')
    : mic.phase === 'recognizing' ? '识别中…'
    : null;

  const insertPending = useCallback((ed: HTMLElement, files: File[], at: Range | null) => {
    if (isEditorEmpty(ed) && !ed.querySelector(`.${CHIP_CLASS}`)) ed.innerHTML = '';
    const slots = files.map((f) => createPendingChip(f.name || 'file', f.type.startsWith('image/') ? 'img' : isVideoFile(f) ? 'video' : 'file'));
    const nodes: Node[] = [];
    for (const s of slots) nodes.push(s.el, document.createTextNode(' '));
    ed.focus();
    insertNodesAt(ed, at, nodes);
    afterChange();
    return slots;
  }, [afterChange]);

  /** 图片按粘贴顺序占位，上传结束后只替换仍在原会话中的标签。 */
  const pasteImages = useCallback(async (files: File[], at: Range | null) => {
    const ed = editorRef.current;
    const upload = latest.current.paste;
    if (!ed || !upload) return;
    const startKey = latest.current.sessionKey ?? null;
    const slots = insertPending(ed, files, at);
    bumpUploading(startKey, 1);
    try {
      const items = await Promise.all(files.map((f) => upload(f)));
      if (editorRef.current !== ed || (latest.current.sessionKey ?? null) !== startKey ||
          (at && !ed.contains(at.commonAncestorContainer))) return;
      items.forEach((it, i) => {
        const slot = slots[i]!;
        if (ed.contains(slot.el)) {
          slot.el.replaceWith(createChipElement({ kind: itemKind(it), path: it.path, label: '', token: it.previewToken }));
        }
      });
    } catch (err) {
      if ((latest.current.sessionKey ?? null) === startKey) {
        showHint(`图片粘贴失败：${err instanceof Error ? err.message : err}`);
      }
    } finally {
      for (const slot of slots) slot.el.remove();
      bumpUploading(startKey, -1);
      if (editorRef.current === ed && (latest.current.sessionKey ?? null) === startKey) afterChange();
    }
  }, [afterChange, showHint, bumpUploading, insertPending]);

  /**
   * 从本设备上传（「+」→ 从本设备上传 / 拖放 / 粘贴非图片文件）：先在 at 处插入「上传中」占位标签，
   * 每个文件压缩、上传完成后把占位换成正式标签；失败删掉占位并提示。上传途中占位被删掉就丢弃结果。
   */
  const uploadFiles = useCallback((files: File[], at: Range | null) => {
    const ed = editorRef.current;
    const upload = latest.current.upload;
    if (!ed || !upload || disabled || !files.length) return;
    const ok = files.filter((f) => {
      if (f.size <= uploadLimitFor(f)) return true;
      showHint(`「${f.name || '文件'}」超过 ${isVideoFile(f) ? '2GB' : '100MB'}`);
      return false;
    });
    if (!ok.length) return;
    const startKey = latest.current.sessionKey ?? null;
    const slots = insertPending(ed, ok, at);
    ok.forEach((f, i) => {
      const slot = slots[i];
      bumpUploading(startKey, 1);
      void (async () => {
        try {
          const { blob, name } = await prepareUpload(f);
          const item = await upload(blob, name, slot.setProgress);
          if (!editorRef.current?.contains(slot.el)) return; // 上传途中被删掉了
          slot.el.replaceWith(createChipElement({ kind: itemKind(item), path: item.path, label: '', token: item.previewToken }));
        } catch (err) {
          slot.el.remove();
          showHint(`上传失败：${err instanceof Error ? err.message : err}`);
        } finally {
          bumpUploading(startKey, -1);
          if ((latest.current.sessionKey ?? null) === startKey) afterChange();
        }
      })();
    });
  }, [disabled, afterChange, showHint, bumpUploading, insertPending]);

  /** 当前光标（不在编辑区里就用最后记住的位置） */
  const caretRange = () => {
    const sel = window.getSelection();
    const ed = editorRef.current;
    return sel && sel.rangeCount && ed?.contains(sel.anchorNode) ? sel.getRangeAt(0).cloneRange() : savedRange.current;
  };

  const onPaste = (e: React.ClipboardEvent<HTMLDivElement>) => {
    e.preventDefault(); // 只接受纯文本与文件
    const files = Array.from(e.clipboardData.files);
    if (files.length) {
      // 剪贴板里同时有文件和文字时（如从网页复制图片）以文件为准。图片照旧走粘贴图片，其它文件走上传
      const images = files.filter((f) => f.type.startsWith('image/'));
      const others = files.filter((f) => !f.type.startsWith('image/'));
      const at = caretRange();
      if (images.length && latest.current.paste) void pasteImages(images, at);
      if (others.length) uploadFiles(others, at);
      return;
    }
    const text = cleanPastedText(e.clipboardData.getData('text/plain').replace(/\r\n?/g, '\n'));
    if (!text) return;
    if (!document.execCommand('insertText', false, text)) {
      const ed = editorRef.current;
      if (ed) insertNodesAt(ed, savedRange.current, [document.createTextNode(text)]);
    }
    afterChange();
  };

  const onEditorClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const chip = (e.target as Element).closest<HTMLElement>(`.${CHIP_CLASS}`);
    if (chip) {
      if (isPendingChip(chip) || isSessionChip(chip)) return; // 上传中的占位、会话芯片没有可预览的内容
      setPreview((p) => (p === chip ? null : chip)); // 再点同一个标签关闭
      return;
    }
    evalSlash();
  };

  const onEditorMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    // 点标签不移动光标，也不让编辑区失焦
    if ((e.target as Element).closest(`.${CHIP_CLASS}`)) {
      e.preventDefault();
      editorRef.current?.focus();
    }
  };

  const keepFocus = (e: React.MouseEvent) => e.preventDefault();
  const queueItems = props.queue ?? [];

  // ───────────── 从本设备上传：「+」菜单 / 文件框 / 拖放 ─────────────

  const canUpload = !!props.upload && !disabled;
  /** 远程连接时「+」分成「本设备 / 宿主机」两种来源 */
  const twoSources = canUpload && !!props.remote;
  const plusRef = useRef<HTMLButtonElement>(null);
  const [plusMenu, setPlusMenu] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  /** 打开文件框时的光标位置（选文件期间编辑区可能失焦） */
  const fileAt = useRef<Range | null>(null);
  const openDeviceFiles = () => {
    fileAt.current = savedRange.current ? savedRange.current.cloneRange() : null;
    fileRef.current?.click();
  };
  const onFilesChosen = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = ''; // 同一个文件可以再选一次
    uploadFiles(files, fileAt.current);
    fileAt.current = null;
  };
  const plusItems: MenuEntry[] = [
    { key: 'device', label: '从本设备上传', note: '照片、拍照或文件', onSelect: openDeviceFiles },
    { key: 'host', label: '选择宿主机上的文件', note: '运行 Cosyee 的电脑', onSelect: () => void doPick(false) },
  ];

  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);
  const hasFiles = (e: React.DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files');
  const onDragEnter = (e: React.DragEvent) => {
    if (!canUpload || !hasFiles(e)) return;
    e.preventDefault();
    dragDepth.current += 1;
    setDragging(true);
  };
  const onDragOver = (e: React.DragEvent) => {
    if (!canUpload || !hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  };
  const onDragLeave = () => {
    if (dragDepth.current === 0) return;
    dragDepth.current -= 1;
    if (dragDepth.current === 0) setDragging(false);
  };
  const onDropFiles = (e: React.DragEvent) => {
    dragDepth.current = 0;
    setDragging(false);
    if (!canUpload || !hasFiles(e)) return;
    e.preventDefault();
    const ed = editorRef.current;
    const files = Array.from(e.dataTransfer.files);
    if (!ed || !files.length) return;
    uploadFiles(files, rangeFromPoint(ed, e.clientX, e.clientY));
  };

  return (
    <div className="cz-composer">
      {queueItems.length > 0 && (
        <ul className="cz-queue" aria-label="排队中的消息">
          {queueItems.map((q) => {
            const label = q.held === 'compact' ? '压缩后发送'
              : q.held === 'restart' ? '重启后发送'
              : q.held === 'handoff' ? '交接结束后发到原会话'
              : q.held === 'env' ? '虚拟机环境准备中'
              : q.held === 'switch' ? '正在切换账号' : undefined;
            return <li key={q.id} className={`cz-queue__item${label ? ' is-held' : ''}`}>
              <span className={`cz-queue__tag cz-queue__tag--${label ? q.held : q.mode}`}>
                {label ?? (q.mode === 'next' ? '插话' : '排队')}
              </span>
              <QueueText text={q.text} />
              {!label && (
                <button type="button" className="cz-queue__btn" title="中断当前任务，立即执行这条" disabled={!!lock} onMouseDown={keepFocus} onClick={() => props.onQueueSendNow?.(q.id)}>立即发送</button>
              )}
              <button type="button" className="cz-queue__btn" title="撤回这条并放回输入框编辑" disabled={!!lock} onMouseDown={keepFocus} onClick={() => props.onQueueCancel?.(q.id)}>撤回编辑</button>
            </li>;
          })}
        </ul>
      )}
      <div className="cz-composer__boxwrap">
      {props.rewindEnabled !== false && rewindOpen && props.rewindTargets && props.rewindTargets.length > 0 && (
        <RewindPicker
          items={props.rewindTargets}
          onPick={(id) => { setRewindOpen(false); props.onRewind?.(id); }}
          onClose={() => setRewindOpen(false)}
        />
      )}
      {slashOpen && (
        <SlashMenu
          items={slashItems}
          activeIndex={Math.min(slashIdx, slashItems.length - 1)}
          onHover={setSlashIdx}
          onPick={pickSlash}
        />
      )}
      <div
        className={`cz-composer__box${disabled ? ' is-disabled' : ''}${dragging ? ' is-dragging' : ''}`}
        onDragEnter={onDragEnter}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDropFiles}
      >
        {/* 磨砂玻璃底（单独一层） */}
        <span className="cz-composer__glass" aria-hidden="true" />
        {dragging && (
          <div className="cz-composer__drop" aria-hidden="true">
            <Icon name="upload" size={16} />
            松开上传
          </div>
        )}
        {hasQuote && (
          <div className="cz-composer__quotes" ref={quotesRef}>
            {quoteItems.map(({ quote, reply, index }) => (
              <QuoteRow
                key={`${index}:${quote}`}
                index={index}
                quote={quote}
                reply={reply}
                disabled={!!disabled}
                onReply={(text) => props.onEditQuoteReply?.(index, text)}
                onRemove={() => props.onRemoveQuote?.(index)}
                onSend={(mode) => send(mode)}
                keepFocus={keepFocus}
              />
            ))}
          </div>
        )}
        <div className="cz-composer__row">
          <button
            ref={plusRef}
            type="button"
            className={`cz-composer__btn${plusMenu ? ' is-open' : ''}`}
            disabled={disabled}
            title={twoSources ? '添加文件' : supportsMixed ? '添加文件或文件夹' : '添加文件（按住 Shift 点击添加文件夹）'}
            aria-label="添加文件"
            aria-haspopup={twoSources ? 'menu' : undefined}
            aria-expanded={twoSources ? plusMenu : undefined}
            onMouseDown={keepFocus}
            onClick={(e) => { if (twoSources) setPlusMenu((v) => !v); else void doPick(e.shiftKey); }}
          >
            <Icon name="plus" size={18} />
          </button>
          {plusMenu && twoSources && (
            <Menu anchor={plusRef.current} items={plusItems} onClose={() => setPlusMenu(false)} placement="top" align="start" minWidth={220} />
          )}
          {canUpload && (
            <input ref={fileRef} type="file" multiple className="cz-composer__file" tabIndex={-1} aria-hidden="true" onChange={onFilesChosen} />
          )}
          <div className="cz-composer__editor-wrap">
            <div
              ref={editorRef}
              className="cz-composer__editor"
              role="textbox"
              aria-multiline="true"
              aria-label="输入消息"
              contentEditable={!disabled}
              suppressContentEditableWarning
              spellCheck={false}
              data-empty={empty ? 'true' : 'false'}
              data-placeholder={lock ?? props.placeholder ?? (!running ? '输入 / 以使用命令' : touch ? '输入以插话' : 'Enter 插话 · Ctrl+Enter 排队')}
              onInput={(e) => afterChange(composing.current || (e.nativeEvent as InputEvent).isComposing === true)}
              onKeyDown={onKeyDown}
              onKeyUp={(e) => { if (e.key.startsWith('Arrow') || e.key === 'Home' || e.key === 'End') evalSlash(); }}
              onPaste={onPaste}
              onClick={onEditorClick}
              onMouseDown={onEditorMouseDown}
              onBlur={() => { setSlash(null); setRewindOpen(false); }}
              onCompositionStart={() => { composing.current = true; }}
              onCompositionEnd={() => { composing.current = false; afterChange(false); }}
              onDrop={(e) => e.preventDefault()}
              onDragOver={(e) => e.preventDefault()}
            />
          </div>
          {running && touch && (!empty || hasQuote) && ( // 触屏输入法的「换行」键不触发 Enter 发送：执行中有内容时在停止按钮旁补一个插话按钮
            <button
              type="button"
              className="cz-composer__btn cz-composer__btn--send"
              title={uploading > 0 ? '文件还在上传' : '插话'}
              aria-label="插话"
              disabled={disabled || uploading > 0}
              onMouseDown={keepFocus}
              onClick={() => send('next')}
            >
              <Icon name="send" size={18} />
            </button>
          )}
          {running ? ( // 执行中始终保留停止按钮作为「进行中」标识；桌面插话用 Enter、排队用 Ctrl+Enter，触屏另有上面的插话按钮
            <button
              type="button"
              className="cz-composer__btn cz-composer__btn--stop"
              title="停止"
              aria-label="停止"
              disabled={!!lock}
              onMouseDown={keepFocus}
              onClick={onInterrupt}
            >
              <Icon name="stop" size={16} />
            </button>
          ) : empty && !hasQuote && uploading === 0 ? null : ( // 没有内容（空白 / 无附件 / 无引用）时不显示发送按钮，输入区自动占满空出的宽度；只有上传占位时显示置灰的发送按钮
            <button
              type="button"
              className="cz-composer__btn cz-composer__btn--send"
              title={uploading > 0 ? '文件还在上传' : props.planReview ? '发送修改意见（Enter）' : '发送（Enter）'}
              aria-label="发送"
              disabled={disabled || uploading > 0}
              onMouseDown={keepFocus}
              onClick={() => send('next')}
            >
              <Icon name="send" size={18} />
            </button>
          )}
          {micLabel && <span className="cz-composer__mic-label" role="status">{micLabel}</span>}
          {props.onCall && (
            <button
              type="button"
              className={`cz-composer__btn${props.callActive ? ' is-calling' : ''}`}
              title={props.callActive ? '挂断' : '通话模式：像打电话一样实时对话，随时开口打断'}
              aria-label={props.callActive ? '挂断' : '通话模式'}
              aria-pressed={!!props.callActive}
              disabled={!!lock}
              onMouseDown={keepFocus}
              onClick={props.onCall}
            >
              <Icon name="phone" size={18} />
            </button>
          )}
          <button
            type="button"
            className={`cz-composer__btn${micActive ? ' is-recording' : ''}`}
            title={
              props.callActive ? '通话中'
              : mic.phase === 'streaming' ? '正在听写，点击结束'
              : mic.phase === 'recording' ? '停止录音并识别'
              : micBusy ? '识别中…'
              : '语音输入'
            }
            aria-label={
              props.callActive ? '通话中'
              : mic.phase === 'streaming' ? '正在听写，点击结束'
              : mic.phase === 'recording' ? '停止录音并识别'
              : micBusy ? '识别中…'
              : '语音输入'
            }
            aria-disabled={!micSup.ok || micBusy || !!props.callActive || undefined}
            disabled={disabled || !!props.callActive}
            onMouseDown={keepFocus}
            onClick={() => void onMicClick()}
          >
            <Icon name="mic" size={18} />
          </button>
        </div>
      </div>
      </div>
      {hint && <div className="cz-composer__hint" role="status">{hint}</div>}
      <div className="cz-composer__foot">
        {props.footLeft && <div className="cz-composer__foot-left">{props.footLeft}</div>}
        <ModelMenu config={config} onChange={onConfigChange} disabled={disabled} ultracodeAvailable={props.ultracodeAvailable} modelMap={props.modelMap} modelList={props.modelList} onRefreshModels={props.onRefreshModels} />
        <ModeMenu mode={config.permissionMode ?? 'auto'} onChange={(m) => onConfigChange({ ...config, permissionMode: m })} disabled={disabled} />
        {props.loadUsage && <UsageMeter load={props.loadUsage} running={running} usageTarget={props.usageTarget}
          usageSnapshot={props.usageSnapshot} />}
      </div>
      {preview && (
        <ChipPreview
          anchor={preview}
          onClose={closePreview}
          onRemove={() => {
            const ed = editorRef.current;
            // 标签包在着色行 <span class="cz-md-line"> 里，不是编辑区的直接子节点
            if (ed && ed.contains(preview)) {
              preview.remove();
              afterChange();
            }
          }}
          previewInfo={previewInfo}
          previewRawUrl={previewRawUrl}
        />
      )}
    </div>
  );
});

/** 一段引用：左侧引用文字（单行省略），右侧是对这段的回复（可编辑，Enter 发送整条消息） */
function QuoteRow({
  index, quote, reply, disabled, onReply, onRemove, onSend, keepFocus,
}: {
  index: number;
  quote: string;
  reply: string;
  disabled: boolean;
  onReply: (text: string) => void;
  onRemove: () => void;
  onSend: (mode: QueueMode) => void;
  keepFocus: (e: React.MouseEvent) => void;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
  // 高度随内容（最多约 4 行）
  useLayoutEffect(() => {
    const ta = ref.current;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(ta.scrollHeight, 96)}px`;
  }, [reply]);
  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (composing.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      onSend(e.ctrlKey || e.metaKey ? 'later' : 'next');
    }
  };
  return (
    <div className="cz-composer__quote" data-quote-index={index}>
      <Icon name="reply" size={14} className="cz-composer__quote-icon" />
      <span className="cz-composer__quote-text" title={quote}>{quote}</span>
      <textarea
        ref={ref}
        className="cz-composer__quote-reply"
        rows={1}
        value={reply}
        disabled={disabled}
        placeholder="回复这段（可留空）"
        aria-label="对这段引用的回复"
        spellCheck={false}
        onChange={(e) => onReply(e.target.value)}
        onKeyDown={onKeyDown}
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={() => { composing.current = false; }}
      />
      <button
        type="button"
        className="cz-composer__quote-x"
        title="移除引用"
        aria-label="移除引用"
        onMouseDown={keepFocus}
        onClick={onRemove}
      >
        <Icon name="close" size={12} />
      </button>
    </div>
  );
}
