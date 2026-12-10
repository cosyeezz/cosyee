// 本地文件预览浮窗：非模态的悬浮窗口（不遮挡、不替换右侧上下文栏），Esc / 点击窗口外关闭，可最大化。
// 内容由服务端 /api/files/preview 返回（本地文件不限目录）；这里只负责展示，不做编辑 / 保存。
import { memo, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import { getHighlightPlugins, useHighlightVersion } from '../flow/highlight';
import type { FilePreview as FilePreviewData } from '@cosyee/shared';
import { pathBasename } from '@cosyee/shared';
import { api, type FileTarget } from '../../core/api';
import { Icon } from '../icons/Icon';
import { formatSize } from '../composer/ChipPreview';
import { Markdown } from '../flow/Markdown';
import { useFiles } from './FileContext';
import { isImagePath } from './ImageThumbs';
import { LocalPath } from './PathActions';
import { splitHighlightedLines, splitPlainLines } from './codeLines';
import { useMorph } from '../motion/morph';
import '../flow/flow.css';
import './FilePreview.css';

/** 超过这个长度不做语法高亮（hljs 在主线程同步跑，大文件会卡住界面） */
const HIGHLIGHT_LIMIT = 200_000;
/** 一次最多渲染的行数；其余点「显示全部」再展开（几万个 DOM 行会让滚动变卡） */
const ROW_CAP = 3000;

type Mode = 'read' | 'source' | 'split';
const MODE_LABEL: Record<Mode, string> = { read: '阅读', source: '源码', split: '对比' };

const isHtmlFile = (name: string): boolean => /\.html?$/i.test(name);

// ───────────── 带行号的代码视图 ─────────────

interface LinesProps {
  text: string;
  language?: string;
  /** 要定位 / 高亮的行（1 起） */
  line?: number;
  wrap: boolean;
}

function Rows({ lines, line, wrap }: { lines: ReactNode[]; line?: number; wrap: boolean }) {
  const [all, setAll] = useState(false);
  const hostRef = useRef<HTMLDivElement>(null);
  const cap = all || (line ?? 0) > ROW_CAP - 50 ? lines.length : ROW_CAP;
  const shown = lines.length > cap ? lines.slice(0, cap) : lines;
  const digits = String(lines.length).length;

  // 定位到目标行（居中），只在目标行变化 / 首次挂载时执行（展开更多行不再跳动）；jsdom 等没有 scrollIntoView 的环境跳过
  useEffect(() => {
    if (!line) return;
    const el = hostRef.current?.querySelector<HTMLElement>(`[data-line="${line}"]`);
    el?.scrollIntoView?.({ block: 'center' });
  }, [line]);

  return (
    <div ref={hostRef} className={`cz-fp__code${wrap ? ' is-wrap' : ''}`} style={{ ['--cz-fp-ln' as string]: `${digits}ch` }}>
      {shown.map((content, i) => (
        <div key={i} className={`cz-fp__row${line === i + 1 ? ' is-target' : ''}`} data-line={i + 1}>
          <span className="cz-fp__ln" aria-hidden="true">
            {i + 1}
          </span>
          <span className="cz-fp__lc">{content}</span>
        </div>
      ))}
      {shown.length < lines.length && (
        <button type="button" className="cz-fp__more" onClick={() => setAll(true)}>
          仅显示前 {shown.length} 行，共 {lines.length} 行，显示全部
        </button>
      )}
    </div>
  );
}

/** 用 react-markdown + rehype-highlight 跑一遍围栏代码块，拿到与会话里代码块一致的高亮节点树，再按行拆开 */
const HighlightedLines = memo(function HighlightedLines({ text, language, line, wrap }: LinesProps) {
  const hlVer = useHighlightVersion(!!language);
  const rehypePlugins = useMemo(() => getHighlightPlugins(hlVer), [hlVer]);
  const components = useMemo<Components>(
    () => ({
      pre: ({ children }) => <>{children}</>,
      code: ({ children }) => <Rows lines={splitHighlightedLines(children)} line={line} wrap={wrap} />,
    }),
    [line, wrap],
  );
  const source = useMemo(() => {
    // 去掉文件末尾的一个换行：围栏收尾时 hast 会再补一个，免得多出一个空行
    const body = text.replace(/\r\n?/g, '\n').replace(/\n$/, '');
    const longest = Math.max(0, ...(body.match(/`+/g) ?? []).map((m) => m.length));
    const fence = '`'.repeat(Math.max(3, longest + 1));
    const lang = language && /^[\w+#-]+$/.test(language) ? language : '';
    return `${fence}${lang}\n${body}\n${fence}`;
  }, [text, language]);
  return (
    <ReactMarkdown rehypePlugins={rehypePlugins} components={components}>
      {source}
    </ReactMarkdown>
  );
});

function CodeView({ text, language, line, wrap }: LinesProps) {
  const plain = useMemo(() => (language && text.length <= HIGHLIGHT_LIMIT ? null : splitPlainLines(text)), [text, language]);
  if (plain) return <Rows lines={plain} line={line} wrap={wrap} />;
  return <HighlightedLines text={text} language={language} line={line} wrap={wrap} />;
}

// ───────────── HTML 阅读：沙箱 iframe（无脚本、无同源、不加载外部资源） ─────────────

const HTML_CSP = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:"><style>*{scrollbar-width:none}::-webkit-scrollbar{display:none}</style>`;

function HtmlFrame({ text, title }: { text: string; title: string }) {
  return <iframe className="cz-fp__frame" title={title} sandbox="" srcDoc={HTML_CSP + text} />;
}

// ───────────── 目录 ─────────────

function joinPath(dir: string, name: string): string {
  const sep = dir.includes('\\') && !dir.includes('/') ? '\\' : '/';
  return dir.replace(/[\\/]+$/, '') + sep + name;
}

const normKey = (p: string): string => p.replace(/[\\/]+/g, '/').replace(/\/$/, '').toLowerCase();

/** 上一级目录；已是根（`F:\`、`/`）时返回自身 */
function parentDir(p: string): string {
  const trimmed = p.replace(/[\\/]+$/, '');
  const cut = trimmed.replace(/[\\/][^\\/]*$/, '');
  if (cut === trimmed) return p;
  return /^[A-Za-z]:$/.test(cut) ? cut + (p.includes('\\') ? '\\' : '/') : cut || '/';
}

interface Target {
  path: string;
  line?: number;
}

function DirView({ data, atRoot, onGo }: { data: FilePreviewData; atRoot: boolean; onGo: (path: string) => void }) {
  const entries = data.entries ?? [];
  return (
    <ul className="cz-fp__dir">
      {!atRoot && (
        <li>
          <button type="button" className="cz-fp__entry" onClick={() => onGo(data.path.replace(/[\\/]+$/, '').replace(/[\\/][^\\/]*$/, '') || '/')}>
            <Icon name="folder" size={14} />
            <span>..</span>
          </button>
        </li>
      )}
      {entries.map((e) => (
        <li key={e.name}>
          <button type="button" className="cz-fp__entry" onClick={() => onGo(joinPath(data.path, e.name))}>
            <Icon name={e.isDir ? 'folder' : 'file'} size={14} />
            <span>{e.name}</span>
          </button>
        </li>
      ))}
      {entries.length === 0 && <li className="cz-fp__empty">（空目录）</li>}
      {data.truncated && <li className="cz-fp__empty">仅显示前 {entries.length} 项</li>}
    </ul>
  );
}

// ───────────── 浮窗 ─────────────

export interface FilePreviewProps {
  session: string;
  /** 会话所属工作空间（授权提示，服务端只在它是已登记的工作空间时才采信） */
  cwd?: string;
  path: string;
  line?: number;
  /** 每次从外部（再次点击链接）打开时递增，用来让浮窗跳到新的文件 */
  nonce: number;
  /** restoreFocus：是否把焦点还给打开它的元素（Esc / 关闭按钮：是；点击窗口外：否） */
  onClose: (restoreFocus: boolean) => void;
}

export function FilePreview({ session, cwd, path, line, nonce, onClose }: FilePreviewProps) {
  const files = useFiles();
  const panelRef = useRef<HTMLElement>(null);
  // 从被点击的文件链接原位展开；Esc / 关闭按钮缩回原处。
  // 点击窗口外是「顺手去做别的事」（可能正是点了另一个文件链接），直接关，不等动画
  const { requestClose } = useMorph(panelRef);
  const closeAnimated = useCallback(() => requestClose(() => onClose(true)), [requestClose, onClose]);
  const [target, setTarget] = useState<Target>({ path, line });
  // 窗口内逐层进入（目录 → 子目录 → 文件）留下的来路；关闭按钮 / Esc 先逐层退回，退空了才真正关闭
  const [history, setHistory] = useState<Target[]>([]);
  const [seenNonce, setSeenNonce] = useState(nonce);
  const [mode, setMode] = useState<Mode | null>(null);
  const [wrap, setWrap] = useState(false);
  const [maximized, setMaximized] = useState(false);
  const [reloadN, setReloadN] = useState(0);
  const [state, setState] = useState<{ data: FilePreviewData | null; error: string | null; loading: boolean }>({ data: null, error: null, loading: true });
  // 当前图片所在目录里的全部图片（按目录列表顺序），用于上一张 / 下一张
  const [siblings, setSiblings] = useState<{ dir: string; paths: string[] } | null>(null);

  // 外部再次打开（点了另一个链接）：跳到新文件，模式回到默认，来路清空（渲染期调整，避免多一帧旧内容）
  if (seenNonce !== nonce) {
    setSeenNonce(nonce);
    setTarget({ path, line });
    setHistory([]);
    setMode(null);
  }
  const go = useCallback(
    (p: string) => {
      setHistory((h) => [...h, target]);
      setTarget({ path: p, line: undefined });
      setMode(null);
    },
    [target],
  );
  const back = useCallback(() => {
    if (history.length === 0) {
      closeAnimated();
      return;
    }
    setTarget(history[history.length - 1]!);
    setHistory(history.slice(0, -1));
    setMode(null);
  }, [history, closeAnimated]);

  const req = useMemo<FileTarget>(() => ({ session, cwd, path: target.path, line: target.line }), [session, cwd, target.path, target.line]);

  useEffect(() => {
    let cancelled = false;
    setState((s) => ({ data: s.data, error: null, loading: true }));
    api
      .filePreview(req)
      .then((data) => {
        if (!cancelled) setState({ data, error: null, loading: false });
      })
      .catch((e: unknown) => {
        if (!cancelled) setState({ data: null, error: e instanceof Error ? e.message : String(e), loading: false });
      });
    return () => {
      cancelled = true;
    };
  }, [req, reloadN]);

  // 打开时把焦点放进窗口（Esc 才有效，读屏也能读到）
  useEffect(() => {
    panelRef.current?.focus();
  }, []);

  // Esc 关闭：捕获阶段拦截，不让下面的子代理浮层等同时响应
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing) return;
      e.stopImmediatePropagation();
      e.preventDefault();
      back();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [back]);

  // 点击窗口外关闭（非模态：窗口外的界面照常可用，输入框里的草稿不受影响）
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const panel = panelRef.current;
      if (panel && e.target instanceof Node && !panel.contains(e.target)) onClose(false);
    };
    document.addEventListener('mousedown', onDown, true);
    return () => document.removeEventListener('mousedown', onDown, true);
  }, [onClose]);

  const { data, error, loading } = state;
  const isText = !!data && (data.kind === 'markdown' || data.kind === 'code' || data.kind === 'text');
  const text = data?.text ?? '';
  const html = !!data && data.kind === 'code' && isHtmlFile(data.name);
  const modes: Mode[] = data?.kind === 'markdown' ? ['read', 'source', 'split'] : html ? ['source', 'read', 'split'] : [];
  const active: Mode = mode && modes.includes(mode) ? mode : (modes[0] ?? 'source');
  const shownPath = data?.path ?? target.path;
  const name = data?.name ?? pathBasename(target.path);
  const lineCount = useMemo(() => (isText ? splitPlainLines(text).length : 0), [isText, text]);
  const atRoot = !!files?.cwd && !!data && normKey(data.path) === normKey(files.cwd);
  const downloadHref = files?.downloadUrl && data && !error && data.kind !== 'directory' ? files.downloadUrl(shownPath) : null;

  // 图片：取所在目录的列表，算出同目录的图片序列（同一目录只取一次）
  const imageDir = data?.kind === 'image' ? parentDir(data.path) : null;
  useEffect(() => {
    if (!imageDir || siblings?.dir === imageDir) return;
    let cancelled = false;
    api
      .filePreview({ session, cwd, path: imageDir })
      .then((d) => {
        if (cancelled || d.kind !== 'directory') return;
        const paths = (d.entries ?? []).filter((e) => !e.isDir && isImagePath(e.name)).map((e) => joinPath(d.path, e.name));
        setSiblings({ dir: imageDir, paths });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [imageDir, siblings?.dir, session, cwd]);
  const imgList = imageDir && siblings?.dir === imageDir ? siblings.paths : [];
  const imgIndex = data ? imgList.findIndex((p) => normKey(p) === normKey(data.path)) : -1;
  const showImgNav = imgIndex >= 0 && imgList.length > 1;
  // 同目录切换是平级移动：替换当前项，不进来路（关闭按钮仍回到进入图片前的那一层）
  const stepImage = (delta: number) => {
    const next = imgList[imgIndex + delta];
    if (!showImgNav || !next) return;
    setTarget({ path: next, line: undefined });
  };
  const onPanelKey = (e: ReactKeyboardEvent) => {
    if (!showImgNav || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (e.target instanceof HTMLElement && e.target.closest('input, textarea, [contenteditable="true"]')) return;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      stepImage(e.key === 'ArrowLeft' ? -1 : 1);
    }
  };

  const source = data && (
    <CodeView text={text} language={data.language ?? (data.kind === 'markdown' ? 'markdown' : undefined)} line={data.line ?? target.line} wrap={wrap} />
  );
  const rendered =
    data &&
    (data.kind === 'markdown' ? (
      <div className="cz-fp__read">
        <Markdown text={text} baseFile={data.path} />
      </div>
    ) : (
      <HtmlFrame text={text} title={data.name} />
    ));

  let body: ReactNode;
  if (error) {
    body = (
      <div className="cz-fp__state" role="alert">
        <p>{error}</p>
        <button type="button" className="cz-fp__btn" onClick={() => setReloadN((n) => n + 1)}>
          重试
        </button>
      </div>
    );
  } else if (!data) {
    body = <div className="cz-fp__state">正在加载…</div>;
  } else if (isText) {
    body =
      modes.length === 0 || active === 'source' ? (
        source
      ) : active === 'read' ? (
        rendered
      ) : (
        <div className="cz-fp__split">
          <div className="cz-fp__pane">{source}</div>
          <div className="cz-fp__pane">{rendered}</div>
        </div>
      );
  } else if (data.kind === 'image') {
    body = (
      <div className="cz-fp__media">
        <img src={api.fileRawUrl(req)} alt={data.name} />
      </div>
    );
  } else if (data.kind === 'video') {
    body = (
      <div className="cz-fp__media">
        <video className="cz-fp__video" src={api.fileRawUrl(req)} controls preload="metadata" playsInline />
      </div>
    );
  } else if (data.kind === 'pdf') {
    body = <iframe className="cz-fp__frame" title={data.name} src={api.fileRawUrl(req)} />;
  } else if (data.kind === 'directory') {
    body = <DirView data={data} atRoot={atRoot} onGo={go} />;
  } else {
    const reason = data.reason ?? '不支持预览这种文件';
    const hasActions = !!(files?.openLocal || files?.reveal || downloadHref);
    body = (
      <div className="cz-fp__state">
        {hasActions ? (
          <>
            <p className="cz-fp__reason">{reason}</p>
            <div className="cz-fp__actions">
              {files?.openLocal && (
                <button type="button" className="cz-fp__btn" onClick={() => files.openLocal?.(shownPath)}>
                  <Icon name="open-external" size={14} />
                  <span>用默认应用打开</span>
                </button>
              )}
              {files?.reveal && (
                <button type="button" className="cz-fp__btn" onClick={() => files.reveal?.(shownPath)}>
                  <Icon name="folder-reveal" size={14} />
                  <span>在文件管理器中显示</span>
                </button>
              )}
              {downloadHref && (
                <a className="cz-fp__btn" href={downloadHref} download={data.name}>
                  <Icon name="download" size={14} />
                  <span>下载到本设备</span>
                </a>
              )}
            </div>
          </>
        ) : (
          reason
        )}
      </div>
    );
  }

  const footer = data
    ? [
        data.kind === 'directory' ? `${data.entries?.length ?? 0} 项` : formatSize(data.size),
        isText ? `${lineCount} 行` : null,
        isText ? data.encoding : null,
      ].filter(Boolean)
    : [];

  return (
    <section
      ref={panelRef}
      tabIndex={-1}
      className={`cz-flow cz-fp${maximized ? ' is-max' : ''}`}
      role="dialog"
      aria-modal="false"
      aria-label={`文件预览：${name}`}
      onKeyDown={onPanelKey}
    >
      <header className="cz-fp__head">
        <div className="cz-fp__title">
          <Icon name={data?.kind === 'directory' ? 'folder' : data?.kind === 'image' ? 'image' : data?.kind === 'video' ? 'video' : 'file'} size={16} />
          <span className="cz-fp__name" title={name}>
            {name}
          </span>
        </div>
        <button
          type="button"
          className="cz-fp__icon-btn"
          aria-label={maximized ? '还原' : '最大化'}
          title={maximized ? '还原' : '最大化'}
          onClick={() => setMaximized((v) => !v)}
        >
          <Icon name={maximized ? 'window-restore' : 'maximize'} size={16} />
        </button>
        <button
          type="button"
          className="cz-fp__icon-btn"
          aria-label={history.length > 0 ? '返回上一层' : '关闭'}
          title={history.length > 0 ? `返回 ${pathBasename(history[history.length - 1]!.path) || '上一层'} (Esc)` : '关闭 (Esc)'}
          onClick={back}
        >
          <Icon name="close" size={16} />
        </button>
        <LocalPath path={shownPath} className="cz-fp__path" />
      </header>
      <div className="cz-fp__bar">
        {modes.length > 0 && (
          <div className="cz-fp__modes" role="group" aria-label="显示方式">
            {modes.map((m) => (
              <button key={m} type="button" className={`cz-fp__mode${active === m ? ' is-on' : ''}`} aria-pressed={active === m} onClick={() => setMode(m)}>
                {MODE_LABEL[m]}
              </button>
            ))}
          </div>
        )}
        {showImgNav && (
          <div className="cz-fp__nav" role="group" aria-label="同目录图片">
            <button type="button" className="cz-fp__icon-btn" aria-label="上一张" title="上一张 (←)" disabled={imgIndex === 0} onClick={() => stepImage(-1)}>
              <Icon name="chevron-left" size={16} />
            </button>
            <span className="cz-fp__nav-count" aria-live="polite">
              {imgIndex + 1} / {imgList.length}
            </span>
            <button
              type="button"
              className="cz-fp__icon-btn"
              aria-label="下一张"
              title="下一张 (→)"
              disabled={imgIndex >= imgList.length - 1}
              onClick={() => stepImage(1)}
            >
              <Icon name="chevron-right" size={16} />
            </button>
          </div>
        )}
        <span className="cz-fp__spacer" />
        {isText && (
          <button type="button" className={`cz-fp__btn${wrap ? ' is-on' : ''}`} aria-pressed={wrap} title="自动换行" onClick={() => setWrap((v) => !v)}>
            <Icon name="wrap" size={14} />
            <span>换行</span>
          </button>
        )}
        {files?.openLocal && !error && data && (
          <button
            type="button"
            className="cz-fp__btn"
            aria-label={data.kind === 'directory' ? '在文件管理器中打开' : '用默认应用打开'}
            title={data.kind === 'directory' ? '在文件管理器中打开' : '用默认应用打开'}
            onClick={() => files.openLocal?.(shownPath)}
          >
            <Icon name="open-external" size={14} />
            <span>打开</span>
          </button>
        )}
        {downloadHref && data && (
          <a className="cz-fp__btn" href={downloadHref} download={data.name} aria-label="下载到本设备" title="下载到本设备">
            <Icon name="download" size={14} />
            <span>下载</span>
          </a>
        )}
        <button type="button" className="cz-fp__icon-btn" aria-label="重新加载" title="重新加载" onClick={() => setReloadN((n) => n + 1)}>
          <Icon name="refresh" size={14} />
        </button>
      </div>
      <div className="cz-fp__body" aria-busy={loading}>
        {body}
      </div>
      <footer className="cz-fp__foot">{footer.join(' · ')}</footer>
    </section>
  );
}
