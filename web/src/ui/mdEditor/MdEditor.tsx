// 通用 Markdown 编辑器：编辑 / 分栏 / 预览三模式 + 液态分段指示器 + 可拖拽/键盘调节分隔条 + 左右互换 FLIP + 滚动同步。
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { Icon, type IconName } from '../icons/Icon';
import { GooeyIndicator } from '../motion/GooeyIndicator';
import { motionOK } from '../motion/reduced';
import { Markdown } from '../flow/Markdown';
import '../flow/flow.css';
import { splitFrontmatter } from './frontmatter';
import './MdEditor.css';

const CodePane = lazy(() => import('./CodePane'));

export type MdEditorMode = 'edit' | 'split' | 'preview';

export interface MdEditorProps {
  value: string;
  onChange: (v: string) => void;
  onSave?: () => void;
  readOnly?: boolean;
  dirty?: boolean;
  baseFile?: string;
  variant?: 'vault';
  storageKey: string;
  initialMode?: MdEditorMode;
  toolbarExtra?: ReactNode;
}

const MIN_RATIO = 20;
const MAX_RATIO = 80;
const DEFAULT_RATIO = 50;
const FLIP_MS = 280;
const FLIP_EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';

const MODES: { mode: MdEditorMode; label: string; icon: IconName }[] = [
  { mode: 'edit', label: '编辑', icon: 'pencil' },
  { mode: 'split', label: '分栏', icon: 'md-split' },
  { mode: 'preview', label: '预览', icon: 'md-preview' },
];

function isMode(v: string | null): v is MdEditorMode {
  return v === 'edit' || v === 'split' || v === 'preview';
}

function clampRatio(n: number): number {
  if (!Number.isFinite(n)) return DEFAULT_RATIO;
  return Math.round(Math.min(MAX_RATIO, Math.max(MIN_RATIO, n)));
}

function readStorage(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, val: string): void {
  try {
    localStorage.setItem(key, val);
  } catch {
    // 无痕或配额满时忽略
  }
}

function readMode(storageKey: string, initialMode?: MdEditorMode): MdEditorMode {
  const saved = readStorage(`${storageKey}.mode`);
  if (isMode(saved)) return saved;
  return initialMode ?? 'split';
}

function readRatio(storageKey: string): number {
  const raw = readStorage(`${storageKey}.ratio`);
  if (raw === null) return DEFAULT_RATIO;
  return clampRatio(Number(raw));
}

function readSwapped(storageKey: string): boolean {
  return readStorage(`${storageKey}.swapped`) === '1';
}

export function MdEditor({
  value,
  onChange,
  onSave,
  readOnly = false,
  dirty = false,
  baseFile,
  variant,
  storageKey,
  initialMode,
  toolbarExtra,
}: MdEditorProps) {
  const [mode, setModeState] = useState<MdEditorMode>(() => readMode(storageKey, initialMode));
  const [ratio, setRatioState] = useState<number>(() => readRatio(storageKey));
  const [swapped, setSwappedState] = useState<boolean>(() => readSwapped(storageKey));
  const [dragging, setDragging] = useState(false);

  // storageKey 变化时同步读取对应持久化配置
  const prevKeyRef = useRef(storageKey);
  useEffect(() => {
    if (prevKeyRef.current === storageKey) return;
    prevKeyRef.current = storageKey;
    setModeState(readMode(storageKey, initialMode));
    setRatioState(readRatio(storageKey));
    setSwappedState(readSwapped(storageKey));
  }, [storageKey, initialMode]);

  const effectiveMode: MdEditorMode = readOnly ? 'preview' : mode;
  const showEdit = effectiveMode === 'edit' || effectiveMode === 'split';
  const showPreview = effectiveMode === 'preview' || effectiveMode === 'split';
  const isSplit = effectiveMode === 'split';

  const stageRef = useRef<HTMLDivElement>(null);
  const editPaneRef = useRef<HTMLDivElement>(null);
  const previewPaneRef = useRef<HTMLDivElement>(null);
  const previewScrollRef = useRef<HTMLDivElement>(null);
  const segBtnRefs = useRef<Partial<Record<MdEditorMode, HTMLButtonElement | null>>>({});
  const flipRectsRef = useRef<{ edit: DOMRect; preview: DOMRect } | null>(null);
  const flipAnimsRef = useRef<Animation[]>([]);
  const dragCleanupRef = useRef<(() => void) | null>(null);

  const setMode = useCallback(
    (next: MdEditorMode) => {
      setModeState(next);
      writeStorage(`${storageKey}.mode`, next);
    },
    [storageKey],
  );

  const commitRatio = useCallback(
    (next: number) => {
      const clamped = clampRatio(next);
      setRatioState(clamped);
      writeStorage(`${storageKey}.ratio`, String(clamped));
    },
    [storageKey],
  );

  const handleSwap = useCallback(() => {
    if (motionOK() && editPaneRef.current && previewPaneRef.current) {
      flipRectsRef.current = {
        edit: editPaneRef.current.getBoundingClientRect(),
        preview: previewPaneRef.current.getBoundingClientRect(),
      };
    } else {
      flipRectsRef.current = null;
    }
    setSwappedState((prev) => {
      const next = !prev;
      writeStorage(`${storageKey}.swapped`, next ? '1' : '0');
      return next;
    });
  }, [storageKey]);

  // FLIP 左右互换动画（只动 transform，保持文字锐利）
  useLayoutEffect(() => {
    const prev = flipRectsRef.current;
    flipRectsRef.current = null;
    if (!prev || !motionOK()) return;
    const editEl = editPaneRef.current;
    const previewEl = previewPaneRef.current;
    if (!editEl || !previewEl) return;

    for (const anim of flipAnimsRef.current) anim.cancel();
    flipAnimsRef.current = [];

    const pairs: [HTMLElement, DOMRect][] = [
      [editEl, prev.edit],
      [previewEl, prev.preview],
    ];
    for (const [el, before] of pairs) {
      const after = el.getBoundingClientRect();
      const dx = before.left - after.left;
      if (Math.abs(dx) < 1) continue;
      const anim = el.animate(
        [{ transform: `translate3d(${dx}px, 0, 0)` }, { transform: 'translate3d(0, 0, 0)' }],
        { duration: FLIP_MS, easing: FLIP_EASE },
      );
      flipAnimsRef.current.push(anim);
    }
  }, [swapped]);

  // 卸载时清理可能残留的拖动监听与 FLIP 动画
  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
      for (const anim of flipAnimsRef.current) anim.cancel();
      flipAnimsRef.current = [];
    };
  }, []);

  // 分段控件方向键导航
  const onSegKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const idx = MODES.findIndex((m) => m.mode === effectiveMode);
    if (idx < 0) return;
    let nextIdx: number | null = null;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      nextIdx = (idx + 1) % MODES.length;
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      nextIdx = (idx - 1 + MODES.length) % MODES.length;
    } else if (e.key === 'Home') {
      nextIdx = 0;
    } else if (e.key === 'End') {
      nextIdx = MODES.length - 1;
    }
    if (nextIdx === null) return;
    e.preventDefault();
    const next = MODES[nextIdx]!.mode;
    segBtnRefs.current[next]?.focus();
    setMode(next);
  };

  // 分隔条拖动
  const onSepPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const stage = stageRef.current;
    if (!stage) return;
    e.preventDefault();
    dragCleanupRef.current?.();

    let latest = ratio;
    const updateFromClientX = (clientX: number) => {
      const rect = stage.getBoundingClientRect();
      if (rect.width <= 0) return;
      latest = clampRatio(((clientX - rect.left) / rect.width) * 100);
      setRatioState(latest);
    };

    const onMove = (ev: PointerEvent) => {
      updateFromClientX(ev.clientX);
    };

    const finish = () => {
      cleanup();
      writeStorage(`${storageKey}.ratio`, String(latest));
    };

    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      document.body.classList.remove('cz-mde-resizing');
      setDragging(false);
      dragCleanupRef.current = null;
    };

    dragCleanupRef.current = cleanup;
    setDragging(true);
    document.body.classList.add('cz-mde-resizing');
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
  };

  // 分隔条键盘调节：←/→ 2%，Shift 10%，Home/End 极值
  const onSepKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 10 : 2;
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      commitRatio(ratio - step);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      commitRatio(ratio + step);
    } else if (e.key === 'Home') {
      e.preventDefault();
      commitRatio(MIN_RATIO);
    } else if (e.key === 'End') {
      e.preventDefault();
      commitRatio(MAX_RATIO);
    }
  };

  // 预览区按编辑区滚动比例同步
  const handleEditScrollRatio = useCallback((scrollRatio: number) => {
    const preview = previewScrollRef.current;
    if (!preview) return;
    const max = preview.scrollHeight - preview.clientHeight;
    if (max <= 0) return;
    preview.scrollTop = scrollRatio * max;
  }, []);

  // 全局 Ctrl/Cmd+S（若 CodeMirror 已处理并 preventDefault，则不重复触发）
  const onRootKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.defaultPrevented) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      if (onSave) {
        e.preventDefault();
        onSave();
      }
    }
  };

  const parsed = useMemo(() => splitFrontmatter(value), [value]);

  const showToolbar = !readOnly || dirty || toolbarExtra != null;

  const editPaneClass = isSplit
    ? `cz-mde__pane cz-mde__pane--edit ${swapped ? 'cz-mde__pane--second' : 'cz-mde__pane--first'}`
    : 'cz-mde__pane cz-mde__pane--edit cz-mde__pane--full';

  const previewPaneClass = isSplit
    ? `cz-mde__pane cz-mde__pane--preview ${swapped ? 'cz-mde__pane--first' : 'cz-mde__pane--second'}`
    : 'cz-mde__pane cz-mde__pane--preview cz-mde__pane--full';

  const editPaneNode = showEdit ? (
    <div key="edit" ref={editPaneRef} className={editPaneClass} data-pane="edit">
      <Suspense fallback={<div className="cz-mde__loading">加载编辑器…</div>}>
        <CodePane
          value={value}
          onChange={onChange}
          onSave={onSave}
          onScrollRatio={isSplit ? handleEditScrollRatio : undefined}
        />
      </Suspense>
    </div>
  ) : null;

  const previewPaneNode = showPreview ? (
    <div key="preview" ref={previewPaneRef} className={previewPaneClass} data-pane="preview">
      <div ref={previewScrollRef} className="cz-mde__preview-scroll">
        <div className="cz-mde__preview-inner">
          {parsed.entries.length > 0 && (
            <dl className="cz-mde__fm" aria-label="文档属性">
              {parsed.entries.map((entry, i) => (
                <div key={`${entry.key}-${i}`} style={{ display: 'contents' }}>
                  <dt className="cz-mde__fm-key">{entry.key}</dt>
                  <dd className="cz-mde__fm-val">
                    {Array.isArray(entry.value) ? (
                      <span className="cz-mde__fm-tags">
                        {entry.value.map((tag, j) => (
                          <span key={j} className="cz-mde__fm-tag">
                            {tag}
                          </span>
                        ))}
                      </span>
                    ) : (
                      entry.value
                    )}
                  </dd>
                </div>
              ))}
            </dl>
          )}
          {parsed.body.trim() !== '' ? (
            <Markdown text={parsed.body} baseFile={baseFile} variant={variant} />
          ) : (
            parsed.entries.length === 0 && <div className="cz-mde__empty">暂无内容</div>
          )}
        </div>
      </div>
    </div>
  ) : null;

  const separatorNode = isSplit ? (
    <div
      key="sep"
      className={`cz-mde__sep${dragging ? ' is-dragging' : ''}`}
      role="separator"
      aria-orientation="vertical"
      aria-label="调整编辑与预览宽度比例"
      aria-valuemin={MIN_RATIO}
      aria-valuemax={MAX_RATIO}
      aria-valuenow={ratio}
      tabIndex={0}
      onPointerDown={onSepPointerDown}
      onKeyDown={onSepKeyDown}
    />
  ) : null;

  const stageStyle = isSplit ? ({ '--mde-ratio': `${ratio}%` } as CSSProperties) : undefined;

  return (
    <div
      className={`cz-mde cz-flow${dragging ? ' is-dragging' : ''}`}
      data-mode={effectiveMode}
      data-swapped={swapped ? '1' : '0'}
      onKeyDown={onRootKeyDown}
    >
      {showToolbar && (
        <div className="cz-mde__bar">
          <div className="cz-mde__bar-left">
            {!readOnly && (
              <div
                className="cz-mde__seg"
                role="radiogroup"
                aria-label="编辑模式"
                onKeyDown={onSegKeyDown}
              >
                <GooeyIndicator activeKey={effectiveMode} selector=".cz-mde__seg-btn.is-on" />
                {MODES.map((m) => {
                  const active = effectiveMode === m.mode;
                  return (
                    <button
                      key={m.mode}
                      ref={(el) => {
                        segBtnRefs.current[m.mode] = el;
                      }}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      tabIndex={active ? 0 : -1}
                      className={`cz-mde__seg-btn${active ? ' is-on' : ''}`}
                      onClick={() => setMode(m.mode)}
                    >
                      <Icon name={m.icon} size={13} />
                      <span>{m.label}</span>
                    </button>
                  );
                })}
              </div>
            )}
            {isSplit && (
              <button
                type="button"
                className="cz-mde__icon-btn"
                aria-label="左右互换"
                title="左右互换"
                aria-pressed={swapped}
                onClick={handleSwap}
              >
                <Icon name="swap-h" size={14} />
              </button>
            )}
          </div>
          <div className="cz-mde__bar-right">
            {dirty && (
              <span className="cz-mde__dirty" title="有未保存的更改">
                <i className="cz-mde__dirty-dot" aria-hidden="true" />
                <span>未保存</span>
              </span>
            )}
            {toolbarExtra}
          </div>
        </div>
      )}

      <div ref={stageRef} className="cz-mde__stage" style={stageStyle}>
        {isSplit
          ? swapped
            ? [previewPaneNode, separatorNode, editPaneNode]
            : [editPaneNode, separatorNode, previewPaneNode]
          : [editPaneNode, previewPaneNode]}
      </div>
    </div>
  );
}
