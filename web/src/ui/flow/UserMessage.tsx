// 用户消息气泡：正文按 Markdown 渲染；占位名（file1 / img1 / folder1）渲染成内联标签。
// 气泡左侧悬停浮出两个按钮：复制原文、从这条消息之前分支出新会话（每条有消息 id 的气泡都有，含插话和第一条）。
import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { getHighlightPlugins, useHighlightVersion } from './highlight';
import { isElementRef, parsePeerHeader, parseSessionMsgFooter, type Attachment, type PreviewInfo, type ReplySource } from '@cosyee/shared';
import { Icon, type IconName } from '../icons/Icon';
import { parseQuotes } from '../../core/quote';
import { api } from '../../core/api';
import { machineLabel, useLocalMachine } from '../../core/localMachine';
import { elementName, expandLabels } from '../../core/composer';
import { uploadExpired, uploadRef } from '../../core/uploads';
import { ExternalLink } from '../browser/LinkMenu';
import { ChipPreview } from '../composer/ChipPreview';
import { useFiles } from '../files/FileContext';
import { Card } from '../kit';
import { displayTitle } from '../sidebar/sidebarUtil';
import { useFlowMeta } from './flowContext';
import { ForkButton } from './ForkButton';
import { useFlowZoom } from './flowZoom';
import { CJK_REMARK_PLUGINS, CodeBlock, copyText, nodeText } from './Markdown';
import { attachmentIndex, prepareUserMarkdown } from './userMarkdown';
import { remarkSessionRefs, sessionRefComponents } from './remarkSessionRefs';
import { SessionRef, useSessionTitleLookup } from './SessionRef';
import { resolveSessionTitle } from '../../core/sessionRefs';
import './flow.css';
import './userMessage.css';

/** 气泡内容高度超过该阈值时默认折叠到 240px（flow.css），避免长任务提示把下方内容顶走 */
const COLLAPSE_THRESHOLD = 320;
const PLAN_EXEC_PREFIX = 'Implement the following plan:';

const KIND_ICON: Record<Attachment['kind'], IconName> = { file: 'file', img: 'image', folder: 'folder', el: 'pick', video: 'video' };

/** 粘贴的图片（存在 <cosyee 目录>/pastes/ 下、名字由服务端生成）→ 文件名；其它路径返回 null */
export function pasteName(path: string): string | null {
  const m = /[\\/]pastes[\\/](paste-\d{1,16}-[0-9a-f]{12}\.(?:png|jpg|gif|webp))$/.exec(path);
  return m ? m[1]! : null;
}

/**
 * 附件标签：点击弹出和输入框里标签一样的预览浮窗（路径 / 大小 / 修改时间 / 图片缩略图）。
 * 历史消息没有预览令牌：粘贴的图片按文件名走粘贴图片接口，抓取的元素按文件名走元素接口；其它走文件预览接口，
 * 没有会话上下文或文件取不到时只显示路径。
 */
export const AttachmentTag = memo(function AttachmentTag({ attachment }: { attachment: Attachment }) {
  const files = useFiles();
  const session = files?.session;
  const cwd = files?.cwd;
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  // 从本设备上传的文件：过了保留期直接标「已清理」；未过期但预览时 404 也标上
  const upload = useMemo(() => uploadRef(attachment.path), [attachment.path]);
  const [gone, setGone] = useState(() => !!upload && uploadExpired(upload));
  const markGone = useCallback(() => setGone(true), []);
  const info = useCallback(
    async (path: string): Promise<PreviewInfo> => {
      const paste = pasteName(path);
      if (paste) return api.pasteInfo(paste);
      const up = uploadRef(path);
      if (up) return api.uploadInfo(up.dir, up.name);
      const element = elementName(path);
      if (element) return api.elementInfo(`${element}.md`);
      if (isElementRef(path)) throw new Error('element ref'); // 定位文字本身就是内容，没有文件
      if (!session) throw new Error('no session');
      const p = await api.filePreview({ session, cwd, path });
      const dir = p.kind === 'directory';
      return {
        path: p.path,
        kind: dir ? 'folder' : 'file',
        size: dir ? null : p.size,
        mtime: p.mtime,
        isImage: p.kind === 'image',
        childCount: dir ? (p.entries?.length ?? null) : null,
      };
    },
    [session, cwd],
  );
  const rawUrl = useCallback((path: string) => {
    const paste = pasteName(path);
    if (paste) return api.pasteRawUrl(paste);
    const up = uploadRef(path);
    if (up) return api.uploadRawUrl(up.dir, up.name);
    const element = elementName(path);
    if (element) return api.elementRawUrl(`${element}.png`);
    return session ? api.fileRawUrl({ session, cwd, path }) : '';
  }, [session, cwd]);
  const close = useCallback(() => setAnchor(null), []);
  return (
    <>
      <span
        className={`cz-flow__tag cz-flow__tag--${attachment.kind}${gone ? ' is-gone' : ''}`}
        title={gone ? `${attachment.path}（已清理）` : attachment.path}
        role="button"
        tabIndex={0}
        aria-expanded={anchor != null}
        onClick={(e) => {
          const el = e.currentTarget;
          setAnchor((a) => (a ? null : el));
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            const el = e.currentTarget;
            setAnchor((a) => (a ? null : el));
          }
        }}
      >
        <Icon name={KIND_ICON[attachment.kind]} size={13} />
        <span>{attachment.label}</span>
        {gone && <span className="cz-flow__tag-gone">已清理</span>}
      </span>
      {anchor &&
        createPortal(
          <ChipPreview
            anchor={anchor}
            chip={{ kind: attachment.kind, path: attachment.path, label: attachment.label, token: attachment.path }}
            onClose={close}
            previewInfo={info}
            previewRawUrl={rawUrl}
            onGone={markGone}
          />,
          document.body,
        )}
    </>
  );
});

const remarkPlugins = [remarkGfm, ...CJK_REMARK_PLUGINS, remarkSessionRefs];

const INLINE_URL = /^https?:\/\/\S+$/i;

/** 带附件表的 components：附件链接 → AttachmentTag；图片不加载远程资源，按链接文字显示 */
function buildComponents(attachments: Attachment[]): Components {
  return {
    ...sessionRefComponents,
    a({ children, href }) {
      const idx = attachmentIndex(href);
      if (idx !== null && attachments[idx]) return <AttachmentTag attachment={attachments[idx]} />;
      return (
        <ExternalLink href={href}>
          {children}
        </ExternalLink>
      );
    },
    img({ alt, src }) {
      return (
        <ExternalLink href={src}>
          {alt || src}
        </ExternalLink>
      );
    },
    code({ children, className }) {
      const text = nodeText(children);
      if (!className && !text.includes('\n')) {
        const t = text.trim();
        if (INLINE_URL.test(t)) {
          return (
            <ExternalLink href={t}>
              <code>{children}</code>
            </ExternalLink>
          );
        }
      }
      return <code className={className}>{children}</code>;
    },
    pre({ children }) {
      const el = Array.isArray(children) ? children[0] : children;
      let lang: string | undefined;
      if (el && typeof el === 'object' && 'props' in el) {
        const cls = (el.props as { className?: string }).className ?? '';
        lang = /language-([\w+#-]+)/.exec(cls)?.[1];
      }
      return (
        <CodeBlock lang={lang} text={nodeText(children).replace(/\n$/, '')}>
          {children}
        </CodeBlock>
      );
    },
    table({ children }) {
      return (
        <div className="cz-flow__table-wrap">
          <table>{children}</table>
        </div>
      );
    },
  };
}

/** 复制：复制成功后图标短暂变成对勾 */
function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="cz-flow__icon-btn"
      title={copied ? '已复制' : '复制原文'}
      aria-label={copied ? '已复制' : '复制原文'}
      onClick={() => {
        void (async () => {
          if (!(await copyText(text))) return;
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        })();
      }}
    >
      <Icon name={copied ? 'check' : 'copy'} size={14} />
    </button>
  );
}

export const UserMessage = memo(function UserMessage({
  text: fullText,
  attachments,
  onFork,
  forkEmpty = false,
  isFirstTurn = false,
  replySources,
  onJumpSource,
  peer: peerProp,
}: {
  text: string;
  attachments: Attachment[];
  /** 可分支时才传：stay=true 表示分支完留在当前会话 */
  onFork?: (stay: boolean) => void;
  /** 会话的第一条消息：分支出的是空白新会话，不提供「留在当前会话」 */
  forkEmpty?: boolean;
  /** 是否为会话第一轮：配合 FlowMeta.planFrom 决定是否将「Implement the following plan:」首条消息折叠为执行计划卡 */
  isFirstTurn?: boolean;
  /** 该消息各引用块对应的原文定位（与 parseQuotes 顺序一一对应） */
  replySources?: readonly ReplySource[];
  /** 点击引用块跳转到对应原文并短暂闪烁 */
  onJumpSource?: (source: ReplySource) => void;
  /** 跨机协同来源（结构化标记；未传时退回解析旧版三行说明头） */
  peer?: { machine: string; title?: string };
}) {
  const flowMeta = useFlowMeta();
  // 其它机器委派来的任务：优先用结构化 peer prop；旧消息仍从文本信封头解析并剥离说明头
  // 会话间消息（session_send）：来源取自末尾来源行，优先于会话级来源；正文去掉来源行
  const sessionMsg = useMemo(() => parseSessionMsgFooter(fullText), [fullText]);
  const localMachine = useLocalMachine(sessionMsg !== null || Boolean(peerProp));
  // 来源会话标识：本机会话用当前标题，查不到（别的机器上的会话）用来源行里带的标题；都没有时只显示 id 前 8 位
  const sessionTitleOf = useSessionTitleLookup();
  const sessionMsgTitle = sessionMsg ? (resolveSessionTitle(sessionMsg.sessionId, sessionTitleOf) ?? sessionMsg.title) : '';
  const parsedPeer = useMemo(() => (sessionMsg ? null : parsePeerHeader(fullText)), [sessionMsg, fullText]);
  const peer = sessionMsg ? null : (peerProp ?? parsedPeer);
  const text = sessionMsg ? sessionMsg.body : parsedPeer ? parsedPeer.body : fullText;
  const sessionMsgMachine = sessionMsg
    ? localMachine && sessionMsg.machine.toLowerCase() === localMachine.toLowerCase()
      ? '本机'
      : sessionMsg.machine
    : '';
  const planFrom = isFirstTurn ? flowMeta.planFrom : undefined;
  const trimmedText = text.trimStart();
  const isExecPlan = Boolean(planFrom && trimmedText.startsWith(PLAN_EXEC_PREFIX));
  const [planOpen, setPlanOpen] = useState(false);
  // 选中回复的消息（`> ` 引用开头，可有多段）：按段渲染「引用 + 紧跟其后的回复」；回复 / 正文照常还原路径标签
  const parts = useMemo(() => (isExecPlan ? null : parseQuotes(text)), [isExecPlan, text]);
  const components = useMemo(() => buildComponents(attachments), [attachments]);
  const hasFence = text.includes('```') || text.includes('~~~');
  const hlVer = useHighlightVersion(hasFence);
  const rehypePlugins = useMemo(() => getHighlightPlugins(hlVer), [hlVer]);
  const md = (s: string) => {
    const src = prepareUserMarkdown(s, attachments);
    if (src.trim() === '') return null;
    return (
      <div className="cz-umd">
        <ReactMarkdown remarkPlugins={remarkPlugins} rehypePlugins={rehypePlugins} components={components}>
          {src}
        </ReactMarkdown>
      </div>
    );
  };
  // 复制 / 分支预填用的原文：占位名换回 @"绝对路径"，粘到别处可读，填回输入框能解析成标签
  const raw = useMemo(() => expandLabels(text, attachments), [text, attachments]);

  const bubbleRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const zoom = useFlowZoom();
  const [overflow, setOverflow] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [prevText, setPrevText] = useState(text);
  if (text !== prevText) {
    setPrevText(text);
    if (expanded) setExpanded(false);
  }
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;

  useLayoutEffect(() => {
    const el = bubbleRef.current;
    if (!el) return;
    const measure = () => {
      // 展开态下按钮在文档流里，扣掉按钮高度避免临界高度来回抖动；折叠态下按钮绝对定位不占 scrollHeight
      const btnH = expandedRef.current && toggleRef.current ? toggleRef.current.offsetHeight + 8 : 0;
      setOverflow(el.scrollHeight - btnH > COLLAPSE_THRESHOLD);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [text, attachments, zoom]);

  const collapsed = overflow && !expanded;

  if (isExecPlan && planFrom) {
    const planBody = trimmedText.slice(PLAN_EXEC_PREFIX.length).replace(/^\r?\n+/, '');
    const origin = flowMeta.findSession?.(planFrom.sessionId);
    const originTitle = origin ? displayTitle(origin.title) : '原会话';
    return (
      <div className="cz-flow__user">
        <div className="cz-flow__acts">
          {onFork && (
            <ForkButton
              onFork={onFork}
              className="cz-flow__icon-btn"
              iconSize={14}
              title="从这条消息之前分支"
              goNote={forkEmpty ? '第一条消息：开一个空白新会话，原文填回输入框' : '这条消息的原文填回输入框'}
              goOnly={forkEmpty}
            />
          )}
          <CopyButton text={raw} />
        </div>
        <Card
          className="cz-flow__exec-plan cz-spot"
          header={
            <div className="cz-flow__exec-plan-head">
              <button
                type="button"
                className="cz-flow__exec-plan-toggle"
                aria-expanded={planOpen}
                onClick={() => setPlanOpen((v) => !v)}
              >
                <Icon name="plan" size={15} />
                <span className="cz-flow__exec-plan-title">执行计划</span>
                <Icon name="chevron" size={14} open={planOpen} />
              </button>
              <span className="cz-flow__exec-plan-origin">
                <span className="cz-flow__exec-plan-from" title={originTitle}>来自 {originTitle}</span>
                {flowMeta.onJumpSession && (
                  <>
                    <span aria-hidden="true">·</span>
                    <button
                      type="button"
                      className="ui-link"
                      onClick={() => flowMeta.onJumpSession!(planFrom.sessionId, planFrom.toolUseId)}
                    >
                      定位计划来源
                    </button>
                  </>
                )}
              </span>
            </div>
          }
        >
          {planOpen && <div className="cz-flow__exec-plan-body">{md(planBody || text)}</div>}
        </Card>
      </div>
    );
  }

  return (
    <div className="cz-flow__user">
      <div className="cz-flow__acts">
        {onFork && (
          <ForkButton
            onFork={onFork}
            className="cz-flow__icon-btn"
            iconSize={14}
            title="从这条消息之前分支"
            goNote={forkEmpty ? '第一条消息：开一个空白新会话，原文填回输入框' : '这条消息的原文填回输入框'}
            goOnly={forkEmpty}
          />
        )}
        <CopyButton text={raw} />
      </div>
      <div className={`cz-flow__bubble cz-spot${peer || sessionMsg ? ' cz-flow__bubble--peer' : ''}${collapsed ? ' is-collapsed' : ''}`} ref={bubbleRef}>
        {sessionMsg && (
          <div
            className="cz-flow__peer-from"
            title={`会话间消息 · 来自 ${sessionMsgMachine}${sessionMsg.title ? ` · 会话「${sessionMsg.title}」` : ''} · ${sessionMsg.sessionId}`}
          >
            <Icon name="collab-pc" size={13} className="cz-flow__peer-icon" />
            {sessionMsgTitle && <SessionRef id={sessionMsg.sessionId} title={sessionMsgTitle} className="cz-flow__peer-ref" />}
            <span className="cz-flow__peer-machine">{sessionMsgTitle ? '· ' : '来自 '}{sessionMsgMachine}</span>
            {!sessionMsgTitle && <span className="cz-flow__peer-sid" title={sessionMsg.sessionId}>{sessionMsg.sessionId.slice(0, 8)}</span>}
          </div>
        )}
        {peer && (
          <div className="cz-flow__peer-from" title={peer.title ? `来自 ${machineLabel(peer.machine, localMachine)} · 会话「${peer.title}」` : `来自 ${machineLabel(peer.machine, localMachine)}`}>
            <Icon name="collab-pc" size={13} className="cz-flow__peer-icon" />
            <span className="cz-flow__peer-machine">来自 {machineLabel(peer.machine, localMachine)}</span>
            {peer.title && <span className="cz-flow__peer-title">· 会话「{peer.title}」</span>}
          </div>
        )}
        {parts
          ? parts.map((p, i) => {
              const src = onJumpSource && replySources ? replySources[i] : undefined;
              return (
                <div
                  key={i}
                  className={`cz-flow__qpart${src ? ' is-link' : ''}`}
                  role={src ? 'button' : undefined}
                  tabIndex={src ? 0 : undefined}
                  aria-label={src ? '跳转到被回复的原文' : undefined}
                  onClick={src ? (e) => {
                    if (window.getSelection()?.toString()) return;
                    const hit = (e.target as Element).closest('a, button, [role="button"]');
                    if (hit && hit !== e.currentTarget) return;
                    onJumpSource!(src);
                  } : undefined}
                  onKeyDown={src ? (e) => {
                    if (e.target !== e.currentTarget) return;
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onJumpSource!(src);
                    }
                  } : undefined}
                >
                  <div className="cz-flow__quote" title={p.quote}>{p.quote}</div>
                  {md(p.text)}
                </div>
              );
            })
          : md(text)}
        {collapsed && <div className="cz-flow__bubble-fade" aria-hidden="true" />}
        {overflow && (
          <button
            ref={toggleRef}
            type="button"
            className="cz-flow__bubble-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? '收起' : '展开全文'}
          </button>
        )}
      </div>
    </div>
  );
});
