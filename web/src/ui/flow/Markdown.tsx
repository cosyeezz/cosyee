// Markdown 渲染：remark-gfm + rehype-highlight；代码块带语言标签和复制按钮。
// 本地路径：链接里的本地文件路径渲染成 FilePathLink（点击打开预览浮窗）；行内代码里的路径保持代码样式，悬停显示完整路径，点击同样打开预览浮窗；
// 远程链接只放行 http / https / mailto，其它（javascript: 等）退化成纯文本；http(s) 链接默认在内置浏览器面板里打开（ui/browser/links.ts）。
import { Children, Fragment, cloneElement, createContext, isValidElement, memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import ReactMarkdown, { defaultUrlTransform, type Components, type UrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkCjkFriendly from 'remark-cjk-friendly';
import remarkCjkFriendlyGfmStrikethrough from 'remark-cjk-friendly-gfm-strikethrough';
import { getHighlightPlugins, useHighlightVersion } from './highlight';
import { type ExecResult, SHELL_LABEL, guessSnippetLang, isLocalPath, localFileLink, localPathHref, pathBasename, pathRelativeToFile, resolveAgainst, snippetShell } from '@cosyee/shared';
import { copyText } from '../../core/browser';
import { Icon } from '../icons/Icon';
import { ExternalLink } from '../browser/LinkMenu';
import { useFiles } from '../files/FileContext';
import { FilePathLink } from '../files/FilePathLink';
import { ImageThumbs, imageGroup, isImagePath } from '../files/ImageThumbs';
import { SketchFence } from '../sketch/LazySketch';
import { hideOpenSketch } from '../sketch/sketchEdits';
import { remarkSessionRefs, sessionRefComponents } from './remarkSessionRefs';

/**
 * CommonMark 规定结尾的 ** 前是标点、后紧跟文字时不算闭合，中文「**标题。**正文」会原样露出星号；
 * remark-cjk-friendly（及删除线版）放宽中日韩文字旁的这条规则，其它文字不受影响。
 */
const CJK_REMARK_PLUGINS = [remarkCjkFriendly, remarkCjkFriendlyGfmStrikethrough];
const remarkPlugins = [remarkGfm, ...CJK_REMARK_PLUGINS, remarkProxyLinks];
/** 会话消息里本机已知会话的 id 显示成会话标识（预览浮窗里的 .md 文件不转换） */
export const flowRemarkPlugins = [...remarkPlugins, remarkSessionRefs];

/**
 * 默认的 urlTransform 会把 `F:\a.md`、`file:///…` 这类「未知协议」的 href 清空：
 * href / 图片 src 能解析成本地文件链接就原样保留（图片 src 由 MdImage 换成服务端读取地址，不直接给 <img>），其余仍走默认的安全过滤。
 */
const urlTransform: UrlTransform = (url, key) => ((key === 'href' || key === 'src') && localFileLink(url) ? url : defaultUrlTransform(url));

const proxyScheme = /^(?:vless|vmess|ss|ssr|trojan|hysteria2|hy2|tuic):\/\//i;
const proxyLinks = new RegExp(`(\\b${proxyScheme.source.slice(1)}\\S+)`, 'gi');

interface MarkdownNode {
  type: string;
  children?: MarkdownNode[];
  value?: string;
  url?: string;
  data?: { hProperties: { originalUrl: string } };
}

function remarkProxyLinks() {
  function walk(node: MarkdownNode) {
    // remark-rehype 会编码中文片段，保留原文用于展示和复制。
    if (node.type === 'link' && node.url && proxyScheme.test(node.url)) {
      node.data = { hProperties: { originalUrl: node.url } };
    }
    if (!node.children || ['link', 'linkReference', 'code', 'inlineCode'].includes(node.type)) return;
    node.children = node.children.flatMap((child): MarkdownNode[] => {
      if (child.type !== 'text' || !child.value?.includes('://')) {
        walk(child);
        return [child];
      }
      return child.value.split(proxyLinks).filter(Boolean).map(value => {
        const text = { type: 'text', value };
        return proxyScheme.test(value) ? { type: 'link', url: value, children: [text], data: { hProperties: { originalUrl: value } } } : text;
      });
    });
  }
  return walk;
}

function remarkSoftBreaks() {
  function walk(node: MarkdownNode) {
    if (!node.children || ['code', 'inlineCode', 'html'].includes(node.type)) return;
    node.children = node.children.flatMap((child): MarkdownNode[] => {
      if (child.type !== 'text' || !child.value?.includes('\n')) {
        walk(child);
        return [child];
      }
      const parts = child.value.split(/\r?\n/);
      const out: MarkdownNode[] = [];
      for (let i = 0; i < parts.length; i++) {
        if (i > 0) out.push({ type: 'break' });
        if (parts[i]) out.push({ type: 'text', value: parts[i] });
      }
      return out;
    });
  }
  return walk;
}

const vaultRemarkPlugins = [...remarkPlugins, remarkSoftBreaks];
const VaultMarkdownContext = createContext<{ vault: boolean; onCopy?: (text: string) => void } | null>(null);

/** 相对路径的基准文件：预览浮窗里渲染 .md 时是该文件的完整路径，其中的相对链接按它所在目录解析 */
const BaseFileContext = createContext<string | undefined>(undefined);

/** 路径 → 完整路径：先按基准文件所在目录，再按会话工作目录；`~/` 和 file:// 留给服务端 */
function fullPath(path: string, cwd: string | undefined, baseFile: string | undefined): string {
  const p = pathRelativeToFile(path, baseFile);
  return cwd ? resolveAgainst(cwd, p) : p;
}

const REMOTE_HREF = /^(?:https?:|mailto:)/i;
export const INLINE_URL = /^https?:\/\/\S+$/i;

function MdLink({ children, href }: { children?: ReactNode; href?: string }) {
  const files = useFiles();
  const baseFile = useContext(BaseFileContext);
  const link = href ? localFileLink(href) : null;
  if (link) {
    const resolved = fullPath(link.path, files?.cwd, baseFile);
    const onOpen = files?.rawUrl && files.openImage && !link.line && isImagePath(link.path)
      ? (el: HTMLElement) => files.openImage!(imageGroup(el, resolved), el)
      : undefined;
    return (
      <FilePathLink path={resolved} line={link.line} onOpen={onOpen}>
        {children}
      </FilePathLink>
    );
  }
  if (href && REMOTE_HREF.test(href)) {
    return (
      <ExternalLink href={href}>
        {children}
      </ExternalLink>
    );
  }
  return <span>{children}</span>;
}

const REMOTE_IMG = /^https?:/i;

/**
 * Markdown 图片 `![说明](地址)`：本地图片按服务端读取地址显示缩略图，点击进图片查看器（和同一条消息里的缩略图一组）；
 * 网络图片直接显示、点击放大。读取失败或地址不可用（被安全过滤清空）时退回链接文字，不出现破图图标。
 */
function MdImage({ src, alt }: { src?: string; alt?: string }) {
  const files = useFiles();
  const baseFile = useContext(BaseFileContext);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const [loadedSrc, setLoadedSrc] = useState<string | null>(null);
  const link = src ? localFileLink(src) : null;
  const label = alt || (link ? pathBasename(link.path) || link.path : src) || '图片';
  const failed = !!src && failedSrc === src;
  if (link) {
    const resolved = fullPath(link.path, files?.cwd, baseFile);
    if (!files?.rawUrl || failed) return <MdLink href={src}>{label}</MdLink>;
    return (
      <button
        type="button"
        className={`cz-thumb cz-thumb--md${loadedSrc === src ? ' is-loaded' : ''}`}
        title={resolved}
        aria-label={`预览图片 ${label}`}
        data-file-path={resolved}
        onClick={(e) => {
          const el = e.currentTarget;
          if (files.openImage) files.openImage(imageGroup(el, resolved), el);
          else files.open({ path: resolved }, el);
        }}
      >
        <img src={files.rawUrl(resolved)} alt={alt ?? ''} loading="lazy" decoding="async" draggable={false} onLoad={() => setLoadedSrc(src!)} onError={() => setFailedSrc(src!)} />
      </button>
    );
  }
  if (src && REMOTE_IMG.test(src)) {
    if (failed) return <ExternalLink href={src}>{label}</ExternalLink>;
    const img = <img src={src} alt={alt ?? ''} loading="lazy" decoding="async" referrerPolicy="no-referrer" draggable={false} onLoad={() => setLoadedSrc(src)} onError={() => setFailedSrc(src)} />;
    const cls = `cz-thumb cz-thumb--md${loadedSrc === src ? ' is-loaded' : ''}`;
    if (!files?.openImage) return <span className={cls} title={src}>{img}</span>;
    return (
      <button
        type="button"
        className={cls}
        title={src}
        aria-label={`预览图片 ${label}`}
        onClick={(e) => files.openImage!({ paths: [src], index: 0, srcs: [src], virtual: true }, e.currentTarget)}
      >
        {img}
      </button>
    );
  }
  return <span>{label}</span>;
}

/** 语法树节点（只用到这几个字段，免得引入 hast 类型依赖） */
interface HastNode { type: string; tagName?: string; properties?: { href?: unknown }; children?: HastNode[] }

/** 块里不往下找的子元素：嵌套列表 / 段落各自显示自己的缩略图，代码里的不算链接 */
const THUMB_STOP = new Set(['ul', 'ol', 'li', 'p', 'pre', 'code', 'table', 'blockquote']);

function imageHrefs(node: HastNode | undefined, out: string[] = []): string[] {
  for (const c of node?.children ?? []) {
    if (c.type !== 'element' || THUMB_STOP.has(c.tagName ?? '')) continue;
    if (c.tagName === 'a' && typeof c.properties?.href === 'string') out.push(c.properties.href);
    else imageHrefs(c, out);
  }
  return out;
}

/** 段落 / 列表项里直接提到的本地图片链接 → 文字下方的缩略图（按完整路径去重） */
function BlockThumbs({ node }: { node?: HastNode }) {
  const files = useFiles();
  const baseFile = useContext(BaseFileContext);
  if (!files?.rawUrl) return null;
  const paths: string[] = [];
  for (const href of imageHrefs(node)) {
    const link = localFileLink(href);
    if (!link || !isImagePath(link.path)) continue;
    const p = fullPath(link.path, files.cwd, baseFile);
    if (!paths.includes(p)) paths.push(p);
  }
  return <ImageThumbs paths={paths} />;
}

const isNestedList = (c: ReactNode) => isValidElement(c) && (c.type === 'ul' || c.type === 'ol');

/** 开头像路径但不当路径的行内代码：只有一段的根路径（`/compact` 多半是斜杠命令）、带选项的命令行（`./run.sh --watch`） */
const NOT_A_PATH = /^\/[^/\\]*$|\s--?[A-Za-z]/;

/**
 * 行内代码：内容像本地路径时，悬停显示解析后的完整路径，点击打开预览浮窗。
 * 用 <code role=button> 而不是 <button>：按钮是原子行内盒，长路径没法跟着正文换行，里面的文字也拖不出选区；
 * 在里面拖选了文字时不打开，方便复制路径。
 */
function InlineCode({ text, children }: { text: string; children?: ReactNode }) {
  const files = useFiles();
  const baseFile = useContext(BaseFileContext);
  const t = text.trim();
  if (INLINE_URL.test(t)) {
    return <MdLink href={t}><code>{children}</code></MdLink>;
  }
  // 行内代码是原样的文件系统路径：先转义 % # ?，免得文件名里的这些字符被当成 URL 语法
  const link = isLocalPath(t) && !NOT_A_PATH.test(t) ? localFileLink(localPathHref(t)) : null;
  if (!link) return <code>{children}</code>;
  const path = fullPath(link.path, files?.cwd, baseFile);
  const title = link.line ? `${path}:${link.line}` : path;
  if (!files) return <code title={title}>{children}</code>;
  const open = (el: HTMLElement) => files.open({ path, ...(link.line ? { line: link.line } : {}) }, el);
  return (
    <code
      className="cz-codepath"
      title={title}
      role="button"
      tabIndex={0}
      data-file-path={path}
      onClick={(e) => {
        const sel = window.getSelection();
        if (sel && !sel.isCollapsed && e.currentTarget.contains(sel.anchorNode)) return;
        open(e.currentTarget);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          open(e.currentTarget);
        }
      }}
    >
      {children}
    </code>
  );
}

/** 递归取 React 节点里的纯文本（高亮后代码被拆成很多 span） */
export function nodeText(node: ReactNode): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join('');
  if (isValidElement(node)) return nodeText((node.props as { children?: ReactNode }).children);
  return '';
}

export { copyText };

/** 一段输出：同一路相邻的块合并成一段 */
interface OutSeg { stream: 'stdout' | 'stderr'; text: string }
/** 前端最多保留的输出（字符）：常驻服务一直有输出，超出后丢掉最早的部分 */
const RUN_OUTPUT_KEEP = 64 * 1024;

function appendOut(segs: OutSeg[], stream: OutSeg['stream'], text: string): { segs: OutSeg[]; dropped: boolean } {
  const last = segs[segs.length - 1];
  let next = last && last.stream === stream ? [...segs.slice(0, -1), { stream, text: last.text + text }] : [...segs, { stream, text }];
  let total = next.reduce((n, x) => n + x.text.length, 0);
  let dropped = false;
  while (total > RUN_OUTPUT_KEEP && next.length) {
    dropped = true;
    const over = total - RUN_OUTPUT_KEEP;
    const head = next[0]!;
    if (head.text.length <= over) {
      next = next.slice(1);
      total -= head.text.length;
    } else {
      next = [{ stream: head.stream, text: head.text.slice(over) }, ...next.slice(1)];
      total -= over;
    }
  }
  return { segs: next, dropped };
}

/** 一次运行：运行中 / 正常结束 / 请求失败 / 用户点了停止；输出边跑边追加 */
interface RunState {
  status: { kind: 'running' } | { kind: 'done'; result: ExecResult } | { kind: 'error'; message: string } | { kind: 'stopped' };
  out: OutSeg[];
  dropped: boolean;
}

function formatMs(ms: number): string {
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
}

function RunOutput({ state, onClose }: { state: RunState; onClose: () => void }) {
  const st = state.status;
  const preRef = useRef<HTMLPreElement>(null);
  const stick = useRef(true);
  // 运行中贴底滚动；用户往上翻了就不再跟随，翻回底部再恢复
  useLayoutEffect(() => {
    const el = preRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [state.out]);
  let status: ReactNode;
  if (st.kind === 'running') status = <span className="cz-flow__run-status">运行中…</span>;
  else if (st.kind === 'stopped') status = <span className="cz-flow__run-status is-bad">已停止</span>;
  else if (st.kind === 'error') status = <span className="cz-flow__run-status is-bad">运行失败</span>;
  else {
    const r = st.result;
    status = (
      <>
        {r.timedOut
          ? <span className="cz-flow__run-status is-bad">已超时</span>
          : <span className={`cz-flow__run-status ${r.exitCode === 0 ? 'is-ok' : 'is-bad'}`}>退出码 {r.exitCode ?? '—'}</span>}
        <span className="cz-flow__run-time">{formatMs(r.durationMs)}</span>
      </>
    );
  }
  const empty = state.out.length === 0;
  return (
    <div className="cz-flow__run">
      <div className="cz-flow__run-head">
        <span className="cz-flow__run-meta">
          运行结果 {status}
          {state.dropped && <span className="cz-flow__run-time">只显示最近的输出</span>}
        </span>
        {st.kind !== 'running' && <button type="button" className="cz-flow__code-copy" onClick={onClose} aria-label="收起运行结果">收起</button>}
      </div>
      {!empty && (
        <pre
          ref={preRef}
          className="cz-flow__run-out"
          onScroll={(e) => {
            const el = e.currentTarget;
            stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 8;
          }}
        >
          {state.out.map((x, i) => (x.stream === 'stderr' ? <span key={i} className="cz-flow__run-errtext">{x.text}</span> : x.text))}
        </pre>
      )}
      {st.kind === 'error' && <pre className="cz-flow__run-err">{st.message}</pre>}
      {empty && st.kind === 'done' && <div className="cz-flow__run-empty">（无输出）</div>}
    </div>
  );
}

/**
 * 代码块。runnable 为真且语言是 shell 类（或没标语言但内容像命令，见 guessSnippetLang）、上下文提供了 exec 时，
 * 头部多一个「运行」按钮：在会话工作目录里执行，不限时，输出边跑边显示在代码块下方；运行中按钮变成「停止」。
 * 代码块卸载（切走会话等）时停止运行，免得进程失去控制入口。
 */
type BlockProps = { lang?: string; text: string; children: ReactNode; runnable?: boolean };

export function CodeBlock(props: BlockProps) {
  return props.lang?.toLowerCase() === 'mermaid' ? <MermaidBlock {...props} /> : <CodeFrame {...props} />;
}

function MermaidBlock(props: BlockProps) {
  const { text } = props;
  const files = useFiles();
  const [source, setSource] = useState(false);
  const [diagram, setDiagram] = useState<{ text: string; url: string }>();
  const [dark, setDark] = useState(() => typeof document !== 'undefined' && document.documentElement.dataset.theme !== 'light');
  useEffect(() => {
    const root = document.documentElement;
    const observer = new MutationObserver(() => setDark(root.dataset.theme !== 'light'));
    observer.observe(root, { attributes: true, attributeFilter: ['data-theme'] });
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    let stale = false;
    const timer = setTimeout(async () => {
      try {
        const { renderDiagram } = await import('./mermaidDiagram');
        if (stale) return;
        const url = await renderDiagram(text, dark);
        if (!stale) setDiagram({ text, url });
      } catch {
        // 流式输出可能暂时不符合语法，继续显示可复制的源码。
        if (!stale) setDiagram(undefined);
      }
    }, 250);
    return () => { stale = true; clearTimeout(timer); };
  }, [text, dark]);

  const url = diagram?.text === text ? diagram.url : undefined;
  const open = files?.openImage;
  const zoom = url && open ? (el: HTMLElement) =>
    open({ paths: ['Mermaid.svg'], srcs: [url], index: 0, virtual: true }, el) : undefined;
  const image = url && !source && (
    <img src={url} alt="Mermaid 图表" onError={() => setDiagram(undefined)} />
  );
  return <CodeFrame {...props} runnable={false}
    actions={url && <>
      {zoom && !source && <button type="button" className="cz-flow__code-copy" onClick={e => zoom(e.currentTarget)}>放大</button>}
      <button type="button" className="cz-flow__code-copy" onClick={() => setSource(!source)}>{source ? '图表' : '源码'}</button>
    </>}
    preview={image && (zoom
      ? <button type="button" className="cz-flow__diagram" aria-label="放大查看 Mermaid 图表" onClick={e => zoom(e.currentTarget)}>{image}</button>
      : <div className="cz-flow__diagram">{image}</div>)}
  />;
}

function CodeFrame({ lang, text, children, runnable = false, actions, preview }: BlockProps & { actions?: ReactNode; preview?: ReactNode }) {
  const files = useFiles();
  const [copied, setCopied] = useState(false);
  const [running, setRunning] = useState<AbortController | null>(null);
  const [run, setRun] = useState<RunState | null>(null);
  const runLang = runnable && files?.exec && files.platform ? (snippetShell(lang, files.platform) ? lang : guessSnippetLang(lang, text, files.platform)) : undefined;
  const shell = runLang && files?.platform ? snippetShell(runLang, files.platform) : null;
  const runningRef = useRef<AbortController | null>(null);
  useEffect(() => () => runningRef.current?.abort(), []);
  // 换行：内容横向溢出时头部出现「换行」按钮，开启后长行自动折行；开着时按钮一直在，方便关回去
  const [wrap, setWrap] = useState(false);
  const [overflow, setOverflow] = useState(false);
  const preRef = useRef<HTMLPreElement>(null);
  useLayoutEffect(() => {
    const pre = preRef.current;
    if (!pre || wrap) return;
    const check = () => setOverflow(pre.scrollWidth > pre.clientWidth + 1);
    check();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(check);
    ro.observe(pre);
    return () => ro.disconnect();
  }, [wrap, text, !!preview]);
  const vault = useContext(VaultMarkdownContext);
  const onCopy = async () => {
    if (await copyText(text)) {
      vault?.onCopy?.(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }
  };
  const onRun = async () => {
    if (running) {
      running.abort();
      return;
    }
    if (!files?.exec || !runLang) return;
    const ac = new AbortController();
    runningRef.current = ac;
    setRunning(ac);
    setRun({ status: { kind: 'running' }, out: [], dropped: false });
    const onOutput = (stream: OutSeg['stream'], data: string) =>
      setRun((r) => {
        if (!r) return r;
        const { segs, dropped } = appendOut(r.out, stream, data);
        return { ...r, out: segs, dropped: r.dropped || dropped };
      });
    let status: RunState['status'];
    try {
      status = { kind: 'done', result: await files.exec(runLang, text, onOutput, ac.signal) };
    } catch (e) {
      status = ac.signal.aborted ? { kind: 'stopped' } : { kind: 'error', message: e instanceof Error ? e.message : String(e) };
    }
    setRun((r) => (r ? { ...r, status } : r));
    if (runningRef.current === ac) runningRef.current = null;
    setRunning(null);
  };
  return (
    <div className="cz-flow__code">
      <div className="cz-flow__code-head">
        <span className="cz-flow__code-lang">{lang || 'text'}</span>
        <span className="cz-flow__code-actions">
          {shell && (
            <button
              type="button"
              className={`cz-flow__code-copy cz-flow__code-run${running ? ' is-running' : ''}`}
              onClick={onRun}
              title={running ? '停止运行' : `在 ${files!.cwd} 中用 ${SHELL_LABEL[shell]} 执行`}
            >
              {running ? '停止' : '运行'}
            </button>
          )}
          {actions}
          {!preview && (overflow || wrap) && (
            <button
              type="button"
              className={`cz-flow__code-copy${wrap ? ' is-on' : ''}`}
              aria-pressed={wrap}
              onClick={() => setWrap((w) => !w)}
              title={wrap ? '取消自动换行' : '长行自动换行'}
            >
              换行
            </button>
          )}
          <button
            type="button"
            className="cz-flow__code-copy"
            aria-label={vault ? (copied ? '已复制' : '复制代码块') : undefined}
            onClick={(e) => {
              if (vault) e.stopPropagation();
              void onCopy();
            }}
          >
            {copied ? '已复制' : '复制'}
          </button>
        </span>
      </div>
      {preview || <pre ref={preRef} className={`cz-flow__code-pre${wrap ? ' is-wrap' : ''}`}>{children}</pre>}
      {run && <RunOutput state={run} onClose={() => setRun(null)} />}
    </div>
  );
}

/**
 * 会话消息里的代码块可以运行；预览浮窗里渲染的 .md 文件（有基准文件）不行：
 * 文档里的命令通常相对文档所在目录，而运行用的是会话工作目录，容易跑错地方。
 */
function MdCodeBlock({ lang, text, children }: { lang?: string; text: string; children: ReactNode }) {
  const baseFile = useContext(BaseFileContext);
  return <CodeBlock lang={lang} text={text} runnable={!baseFile}>{linkifyCode(children)}</CodeBlock>;
}

/** 代码块里的网址：遇到空白、引号、括号、尖括号就截止，再去掉句末标点 */
const CODE_URL = /https?:\/\/[^\s"'`<>()[\]{}]+/g;
const URL_TAIL = /[.,;:!?]+$/;

function linkifyText(text: string): ReactNode {
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(CODE_URL)) {
    const url = m[0].replace(URL_TAIL, '');
    if (url.length <= 'https://'.length) continue;
    const at = m.index;
    if (at > last) out.push(text.slice(last, at));
    out.push(<ExternalLink key={at} href={url}>{url}</ExternalLink>);
    last = at + url.length;
  }
  if (!out.length) return text;
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/**
 * 围栏代码块内容里的 http(s) 网址渲染成可点击链接（和正文链接一样默认在内置浏览器打开）。
 * 高亮后的内容是嵌套的 span，逐层替换文本叶子；复制按钮用的是原始文本，不受影响。
 */
function linkifyCode(node: ReactNode): ReactNode {
  if (typeof node === 'string') return node.includes('://') ? linkifyText(node) : node;
  if (Array.isArray(node)) return node.map((c, i) => <Fragment key={i}>{linkifyCode(c)}</Fragment>);
  if (isValidElement<{ children?: ReactNode }>(node) && node.type !== 'a' && node.props.children != null) {
    return cloneElement(node, undefined, linkifyCode(node.props.children));
  }
  return node;
}

const components: Components = {
  ...sessionRefComponents,
  pre({ children }) {
    // children 通常是一个 <code className="hljs language-xxx">
    const el = Array.isArray(children) ? children[0] : children;
    let lang: string | undefined;
    if (isValidElement(el)) {
      const cls = (el.props as { className?: string }).className ?? '';
      lang = /language-([\w+#-]+)/.exec(cls)?.[1];
    }
    if (lang === 'sketch') return <SketchFence src={nodeText(children).replace(/\n$/, '')} />;
    return (
      <MdCodeBlock lang={lang} text={nodeText(children).replace(/\n$/, '')}>
        {children}
      </MdCodeBlock>
    );
  },
  a: function MarkdownLink({ children, href, node }) {
    const vault = useContext(VaultMarkdownContext);
    const original = node?.properties.originalUrl;
    if (typeof original === 'string') return <ProxyLink text={original} />;
    const link = <MdLink href={href}>{children}</MdLink>;
    if (!vault || !href || !/^https?:/i.test(href)) return link;
    return <span className="cz-md-copy">{link}<MarkdownCopy text={href} label="复制链接" /></span>;
  },
  img({ src, alt }) {
    return <MdImage src={typeof src === 'string' ? src : undefined} alt={alt} />;
  },
  p({ children, node }) {
    return (
      <>
        <p>{children}</p>
        <BlockThumbs node={node as HastNode | undefined} />
      </>
    );
  },
  li({ children, node, className }) {
    // 缩略图放在本项文字之后、嵌套列表之前
    const kids = Children.toArray(children);
    const at = kids.findIndex(isNestedList);
    const head = at < 0 ? kids : kids.slice(0, at);
    const tail = at < 0 ? [] : kids.slice(at);
    return (
      <li className={className}>
        {head}
        <BlockThumbs node={node as HastNode | undefined} />
        {tail}
      </li>
    );
  },
  code({ children, className }) {
    // 围栏代码块（带 language-/hljs 类，或含换行）原样输出，由上面的 pre 包装
    const text = nodeText(children);
    if (className || text.includes('\n')) return <code className={className}>{children}</code>;
    return <InlineCode text={text}>{children}</InlineCode>;
  },
  table({ children }) {
    return (
      <div className="cz-flow__table-wrap">
        <table>{children}</table>
      </div>
    );
  },
};

// 自定义协议仅提供复制，不把地址交给浏览器或系统协议处理器。
export function ProxyLink({ text }: { text: string }) {
  return <span className="cz-md-copy cz-md-proxy">{text}<MarkdownCopy text={text} label="复制代理链接" /></span>;
}

function MarkdownCopy({ text, label }: { text: string; label: string }) {
  const vault = useContext(VaultMarkdownContext);
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="cz-md-copy__act"
      aria-label={copied ? '已复制' : label}
      title={label}
      onClick={async (e) => {
        e.stopPropagation();
        e.preventDefault();
        if (await copyText(text)) {
          vault?.onCopy?.(text);
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        }
      }}
    >
      <Icon name={copied ? 'check' : 'copy'} size={13} />
    </button>
  );
}

const vaultComponents: Components = {
  ...components,
  code({ children, className }) {
    const text = nodeText(children);
    if (className || text.includes('\n')) return <code className={className}>{children}</code>;
    return (
      <span className="cz-md-copy">
        <InlineCode text={text}>{children}</InlineCode>
        <MarkdownCopy text={text} label="复制代码" />
      </span>
    );
  },
};

/** 模块级 Markdown 解析结果 LRU：切回已看过的会话或重挂载时直接命中，跳过 remark/rehype 同步解析 */
const MD_CACHE_MAX_ENTRIES = 500;
const MD_CACHE_MAX_CHARS = 2_000_000;
const mdCache = new Map<string, { el: ReactNode; chars: number }>();
let mdCacheChars = 0;
let mdCacheHits = 0;
let mdCacheMisses = 0;

/** 测试用：清空 Markdown 解析缓存 */
export function clearMarkdownCache(): void {
  mdCache.clear();
  mdCacheChars = 0;
  mdCacheHits = 0;
  mdCacheMisses = 0;
}

/** 测试用：读取 Markdown 解析缓存统计 */
export function getMarkdownCacheStats(): { size: number; chars: number; hits: number; misses: number } {
  return { size: mdCache.size, chars: mdCacheChars, hits: mdCacheHits, misses: mdCacheMisses };
}

function renderMarkdownCached(
  text: string,
  hasBaseFile: boolean,
  hlVer: number,
  rehypePlugins: ReturnType<typeof getHighlightPlugins>,
  variant?: 'vault',
): ReactNode {
  const source = hideOpenSketch(text);
  const key = `${variant ?? 'default'}:${hasBaseFile ? '1' : '0'}:${hlVer}\0${source}`;
  const hit = mdCache.get(key);
  if (hit) {
    mdCacheHits++;
    mdCache.delete(key);
    mdCache.set(key, hit);
    return hit.el;
  }
  mdCacheMisses++;
  const el = ReactMarkdown({
    remarkPlugins: variant === 'vault' ? vaultRemarkPlugins : hasBaseFile ? remarkPlugins : flowRemarkPlugins,
    rehypePlugins,
    components: variant === 'vault' ? vaultComponents : components,
    urlTransform,
    children: source,
  });
  const chars = source.length;
  if (chars <= MD_CACHE_MAX_CHARS) {
    mdCache.set(key, { el, chars });
    mdCacheChars += chars;
    while (mdCache.size > MD_CACHE_MAX_ENTRIES || mdCacheChars > MD_CACHE_MAX_CHARS) {
      const oldestKey = mdCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = mdCache.get(oldestKey)!;
      mdCache.delete(oldestKey);
      mdCacheChars -= oldest.chars;
    }
  }
  return el;
}

export const Markdown = memo(function Markdown({ text, className, baseFile, variant, onCopy }: { text: string; className?: string; baseFile?: string; variant?: 'vault'; onCopy?: (text: string) => void }) {
  const hasFence = text.includes('```') || text.includes('~~~');
  const hlVer = useHighlightVersion(hasFence);
  const rehypePlugins = useMemo(() => getHighlightPlugins(hlVer), [hlVer]);
  const hasBaseFile = Boolean(baseFile);
  const rendered = useMemo(
    () => renderMarkdownCached(text, hasBaseFile, hlVer, rehypePlugins, variant),
    [text, hasBaseFile, hlVer, rehypePlugins, variant],
  );
  return (
    <div className={`cz-flow__md${className ? ' ' + className : ''}`}>
      <BaseFileContext.Provider value={baseFile}>
        {variant === 'vault' ? <VaultMarkdownContext.Provider value={{ vault: true, onCopy }}>{rendered}</VaultMarkdownContext.Provider> : rendered}
      </BaseFileContext.Provider>
    </div>
  );
});
