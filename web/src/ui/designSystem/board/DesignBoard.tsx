import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import {
  createUsePuck,
  Drawer,
  Puck,
  useGetPuck,
  type Data,
  type Overrides,
} from '@puckeditor/core';
import '@puckeditor/core/no-external.css';
import type {
  DesignBoardData,
  DesignBoardSummary,
  DesignCodegenResult,
  DesignData,
  DesignSpec,
} from '@cosyee/shared';
import { api } from '../../../core/api';
import { Icon } from '../../icons/Icon';
import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  IconButton,
  Popover,
  PopoverContent,
  PopoverTrigger,
  SegmentedControl,
  StatusDot,
  Switch,
  TextField,
} from '../../kit';
import { slugifyDesignId, type ThemeMode } from '../tokens';
import {
  getBoardViewports,
  getCandidateFixes,
  measureDocument,
  type BoardFix,
  type BoardIssue,
  type BoardViewport,
} from './boardCheck';
import {
  buildBoardConfig,
  createDefaultBoardItem,
  type BoardComponentMeta,
  type BuiltBoardConfig,
} from './boardConfig';
import {
  findItemById,
  findItemLocation,
  flattenOutline,
  genBoardId,
  insertItemInto,
  normalizeRootLayout,
  removeItemById,
  updateItemProps,
} from './boardTree';
import {
  applyIframeDesign,
  attachIframeHeadSync,
  syncDocumentMarkers,
} from './iframeSync';
import { ViewportFrame } from './ViewportFrame';
import './DesignBoard.css';

const usePuck = createUsePuck();

export interface DesignBoardProps {
  root: string;
  sessionId: string;
  cwd?: string;
  spec: DesignSpec;
  design: DesignData | null;
  mode: ThemeMode;
  onGenerate?: (prompt: string, dir?: string) => void;
}

function createBlankBoardData(): DesignBoardData {
  return {
    root: { props: {} },
    content: [
      {
        type: 'Surface',
        props: {
          id: genBoardId('Surface'),
          variant: 'plain',
          pad: '4',
          items: [
            {
              type: 'Stack',
              props: {
                id: genBoardId('Stack'),
                gap: '3',
                align: 'stretch',
                items: [],
              },
            },
          ],
        },
      },
    ],
  };
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

/** 桥接 Puck 自带可编辑 iframe：注入主题/设计变量、悬浮同步、高度测量与文档注册 */
function PuckIframeBridge({
  doc,
  spec,
  design,
  mode,
  selectedId,
  hoveredId,
  badIds,
  onDocReady,
  onHeightChange,
  onHover,
  children,
}: {
  doc?: Document;
  spec: DesignSpec;
  design: DesignData | null;
  mode: ThemeMode;
  selectedId: string | null;
  hoveredId: string | null;
  badIds: ReadonlySet<string>;
  onDocReady: (doc: Document | null) => void;
  onHeightChange: (h: number) => void;
  onHover: (id: string | null) => void;
  children: ReactNode;
}) {
  const onDocRef = useRef(onDocReady);
  onDocRef.current = onDocReady;
  const onHeightRef = useRef(onHeightChange);
  onHeightRef.current = onHeightChange;
  const onHoverRef = useRef(onHover);
  onHoverRef.current = onHover;

  useEffect(() => {
    if (!doc) return;
    onDocRef.current(doc);
    const stopSync = attachIframeHeadSync(doc);
    return () => {
      stopSync();
      onDocRef.current(null);
    };
  }, [doc]);

  useEffect(() => {
    if (!doc) return;
    applyIframeDesign(doc, spec, design, mode);
  }, [doc, spec, design, mode]);

  useEffect(() => {
    if (!doc) return;
    syncDocumentMarkers(doc, selectedId, hoveredId, badIds);
  }, [doc, selectedId, hoveredId, badIds]);

  useEffect(() => {
    if (!doc) return;
    const report = () => {
      const h = Math.max(200, Math.ceil(doc.body?.scrollHeight || 280));
      onHeightRef.current(h);
    };
    report();
    const ro = new ResizeObserver(report);
    if (doc.body) ro.observe(doc.body);
    return () => ro.disconnect();
  }, [doc]);

  useEffect(() => {
    if (!doc) return;
    const onMove = (e: MouseEvent) => {
      const el = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-puck-id]');
      onHoverRef.current(el?.dataset.puckId ?? null);
    };
    const onLeave = () => onHoverRef.current(null);
    doc.addEventListener('mousemove', onMove);
    doc.addEventListener('mouseleave', onLeave);
    return () => {
      doc.removeEventListener('mousemove', onMove);
      doc.removeEventListener('mouseleave', onLeave);
    };
  }, [doc]);

  return <>{children}</>;
}

interface DesignBoardInnerProps {
  root: string;
  sessionId: string;
  cwd?: string;
  spec: DesignSpec;
  design: DesignData | null;
  mode: ThemeMode;
  built: BuiltBoardConfig;
  viewports: BoardViewport[];
  boards: DesignBoardSummary[];
  boardId: string;
  boardName: string;
  saveState: 'idle' | 'saving' | 'saved' | 'error';
  saveError: string | null;
  data: DesignBoardData;
  editVp: number;
  hoveredId: string | null;
  previewPatch: { id: string; patch: Record<string, unknown> } | null;
  issues: BoardIssue[];
  checking: boolean;
  vpDocsRef: React.MutableRefObject<Map<number, Document>>;
  previewDocsRef: React.MutableRefObject<Map<number, Document>>;
  heights: Record<number, number>;
  onHeightChange: (vp: number, h: number) => void;
  onEditVpChange: (vp: number) => void;
  onHoverChange: (id: string | null) => void;
  onPreviewPatchChange: (p: { id: string; patch: Record<string, unknown> } | null) => void;
  onCommitData: (next: DesignBoardData) => void;
  onSwitchBoard: (id: string) => void;
  onCreateBlank: (name: string) => Promise<void>;
  onDeleteCurrent: () => Promise<void>;
  onGenerateBoard: (name: string, desc: string) => void;
  onSyncSelectedId: (id: string | null) => void;
  onRunMeasure: () => BoardIssue[];
}

function DesignBoardInner({
  sessionId,
  cwd,
  spec,
  design,
  mode,
  built,
  viewports,
  boards,
  boardId,
  boardName,
  saveState,
  saveError,
  data,
  editVp,
  hoveredId,
  previewPatch,
  issues,
  checking,
  vpDocsRef,
  previewDocsRef,
  heights,
  onHeightChange,
  onEditVpChange,
  onHoverChange,
  onPreviewPatchChange,
  onCommitData,
  onSwitchBoard,
  onCreateBlank,
  onDeleteCurrent,
  onGenerateBoard,
  onSyncSelectedId,
  onRunMeasure,
}: DesignBoardInnerProps) {
  const selectedItem = usePuck((s) => s.selectedItem);
  const hasPast = usePuck((s) => s.history.hasPast);
  const getPuck = useGetPuck();

  const selectedId = (selectedItem?.props?.id as string | undefined) ?? null;

  useEffect(() => {
    onSyncSelectedId(selectedId);
  }, [selectedId, onSyncSelectedId]);

  const [tab, setTab] = useState<'props' | 'fix'>('props');
  const [zoom, setZoom] = useState<'fit' | '100'>('fit');
  const [scale, setScale] = useState(0.5);
  const [helping, setHelping] = useState(false);
  const [helpNote, setHelpNote] = useState<string | null>(null);
  const [justFixed, setJustFixed] = useState<string | null>(null);
  const [codeOpen, setCodeOpen] = useState(false);
  const [codeLoading, setCodeLoading] = useState(false);
  const [codeRes, setCodeRes] = useState<DesignCodegenResult | null>(null);
  const [codeCopied, setCodeCopied] = useState(false);

  const [newOpen, setNewOpen] = useState(false);
  const [newName, setNewName] = useState('');
  const [aiOpen, setAiOpen] = useState(false);
  const [aiName, setAiName] = useState('');
  const [aiDesc, setAiDesc] = useState('');

  const stageRef = useRef<HTMLDivElement>(null);
  const slotKeysOf = useCallback(
    (t: string) => built.meta[t]?.slotKeys ?? [],
    [built.meta],
  );
  const isContainerOf = useCallback(
    (t: string) => Boolean(built.meta[t]?.isContainer),
    [built.meta],
  );

  // 自动适配缩放
  useLayoutEffect(() => {
    const st = stageRef.current;
    if (!st) return;
    const fit = () => {
      if (zoom === '100') {
        setScale(1);
        return;
      }
      const W = Math.max(240, st.clientWidth - 40);
      const H = Math.max(240, st.clientHeight - 40);
      const gap = 24;
      const labelH = 24;
      let best = 0.2;
      for (let k = 1; k >= 0.2; k -= 0.01) {
        let x = 0;
        let rowH = 0;
        let total = 0;
        for (const v of viewports) {
          const w = v.width * k;
          const h = (heights[v.width] ?? 320) * k + labelH;
          if (x > 0 && x + gap + w > W) {
            total += rowH + gap;
            x = 0;
            rowH = 0;
          }
          x += (x > 0 ? gap : 0) + w;
          rowH = Math.max(rowH, h);
        }
        total += rowH;
        if (total <= H && viewports.every((v) => v.width * k <= W)) {
          best = k;
          break;
        }
      }
      setScale(best);
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(st);
    return () => ro.disconnect();
  }, [zoom, viewports, heights]);

  const selectById = useCallback(
    (id: string | null) => {
      const { dispatch } = getPuck();
      if (!id) {
        dispatch({ type: 'setUi', ui: { itemSelector: null } });
        return;
      }
      const loc = findItemLocation(data, id, slotKeysOf);
      if (!loc) return;
      dispatch({
        type: 'setUi',
        ui: { itemSelector: { index: loc.index, zone: loc.zone } },
      });
    },
    [data, getPuck, slotKeysOf],
  );

  const pushData = useCallback(
    (next: DesignBoardData) => {
      const { dispatch } = getPuck();
      dispatch({ type: 'setData', data: next as unknown as Data, recordHistory: true });
      onCommitData(next);
    },
    [getPuck, onCommitData],
  );

  const setNodeProp = useCallback(
    (id: string, key: string, value: unknown) => {
      const next = updateItemProps(data, id, { [key]: value }, slotKeysOf);
      pushData(next);
    },
    [data, pushData, slotKeysOf],
  );

  const deleteSelected = useCallback(() => {
    if (!selectedId) return;
    const loc = findItemLocation(data, selectedId, slotKeysOf);
    const next = removeItemById(data, selectedId, slotKeysOf);
    pushData(next);
    if (loc?.parentId) {
      const pLoc = findItemLocation(next, loc.parentId, slotKeysOf);
      const { dispatch } = getPuck();
      dispatch({
        type: 'setUi',
        ui: {
          itemSelector: pLoc ? { index: pLoc.index, zone: pLoc.zone } : null,
        },
      });
    } else {
      selectById(null);
    }
  }, [selectedId, data, slotKeysOf, pushData, getPuck, selectById]);

  const insertPaletteItem = useCallback(
    (type: string) => {
      const item = createDefaultBoardItem(type, built.meta);
      let targetParentId: string | null = null;
      let slotKey = 'items';

      if (selectedId) {
        const cur = findItemById(data, selectedId, slotKeysOf);
        if (cur && built.meta[cur.type]?.isContainer) {
          targetParentId = cur.props.id;
          slotKey = built.meta[cur.type].slotKeys[0] ?? 'items';
        } else {
          const loc = findItemLocation(data, selectedId, slotKeysOf);
          if (loc?.parentId && loc.slotKey) {
            targetParentId = loc.parentId;
            slotKey = loc.slotKey;
          }
        }
      }

      if (!targetParentId && !built.layoutTypes.has(type)) {
        // Find first container in root to insert into
        const firstRootContainer = (data.content ?? []).find((c) => built.meta[c.type]?.isContainer);
        if (firstRootContainer) {
          targetParentId = firstRootContainer.props.id;
          slotKey = built.meta[firstRootContainer.type]?.slotKeys[0] ?? 'items';
        }
      }

      let next = insertItemInto(data, targetParentId, slotKey, item, undefined, slotKeysOf);
      const norm = normalizeRootLayout(next, built.layoutTypes);
      next = norm.data;
      pushData(next);
      setTimeout(() => {
        const loc = findItemLocation(next, item.props.id, slotKeysOf);
        if (loc) {
          getPuck().dispatch({
            type: 'setUi',
            ui: { itemSelector: { index: loc.index, zone: loc.zone } },
          });
        }
      }, 0);
    },
    [built.meta, built.layoutTypes, selectedId, data, slotKeysOf, pushData, getPuck],
  );

  const previewData = useMemo(() => {
    if (!previewPatch) return null;
    return updateItemProps(data, previewPatch.id, previewPatch.patch, slotKeysOf);
  }, [data, previewPatch, slotKeysOf]);

  const applyFix = useCallback(
    (id: string, fix: BoardFix) => {
      onPreviewPatchChange(null);
      setHelpNote(null);
      const next = updateItemProps(data, id, fix.patch, slotKeysOf);
      pushData(next);
      setJustFixed(fix.key);
      window.setTimeout(() => setJustFixed(null), 1400);
    },
    [data, slotKeysOf, pushData, onPreviewPatchChange],
  );

  const selNode = selectedId ? findItemById(data, selectedId, slotKeysOf) : null;
  const selMeta: BoardComponentMeta | null = selNode ? built.meta[selNode.type] ?? null : null;
  const selIssues = useMemo(
    () => (selectedId ? issues.filter((i) => i.id === selectedId) : []),
    [issues, selectedId],
  );
  const firstIssue = selIssues[0] ?? issues[0] ?? null;
  const issueNode = firstIssue ? findItemById(data, firstIssue.id, slotKeysOf) : null;
  const candidateFixes = useMemo(
    () => (firstIssue && issueNode ? getCandidateFixes(firstIssue, issueNode) : []),
    [firstIssue, issueNode],
  );

  // 「帮我修」：逐个试候选（预览 → 等两帧 → 测量全部尺寸），选第一个使该问题消失且不引出新问题的应用
  const handleHelpMe = useCallback(async () => {
    if (!firstIssue || !issueNode || candidateFixes.length === 0) return;
    setHelping(true);
    setHelpNote(null);
    const baseOtherCount = issues.filter((i) => i.id !== firstIssue.id).length;

    let bestFix: BoardFix | null = null;
    let bestScore = Infinity;
    let cleanFix: BoardFix | null = null;

    try {
      for (const fix of candidateFixes) {
        const trialData = updateItemProps(data, firstIssue.id, fix.patch, slotKeysOf);
        onPreviewPatchChange({ id: firstIssue.id, patch: fix.patch });
        await nextFrame();
        await nextFrame();

        const trialIssues: BoardIssue[] = [];
        for (const vp of viewports) {
          const doc =
            vp.width === editVp
              ? previewDocsRef.current.get(vp.width) ?? vpDocsRef.current.get(vp.width)
              : vpDocsRef.current.get(vp.width);
          if (!doc) continue;
          trialIssues.push(...measureDocument(doc, vp, trialData, built.meta));
        }

        const stillHasTarget = trialIssues.some((i) => i.id === firstIssue.id);
        const otherCount = trialIssues.filter((i) => i.id !== firstIssue.id).length;
        if (!stillHasTarget && otherCount <= baseOtherCount) {
          cleanFix = fix;
          break;
        }
        if (trialIssues.length < bestScore) {
          bestScore = trialIssues.length;
          bestFix = fix;
        }
      }

      onPreviewPatchChange(null);
      if (cleanFix) {
        applyFix(firstIssue.id, cleanFix);
      } else if (bestFix) {
        applyFix(firstIssue.id, bestFix);
        setHelpNote('已应用问题最少的方案，建议检查其余尺寸微调');
      } else {
        setHelpNote('暂无可直接消除该问题的属性修法');
      }
    } finally {
      setHelping(false);
    }
  }, [
    firstIssue,
    issueNode,
    candidateFixes,
    issues,
    data,
    slotKeysOf,
    onPreviewPatchChange,
    viewports,
    editVp,
    previewDocsRef,
    vpDocsRef,
    built.meta,
    applyFix,
  ]);

  const handleCodegen = useCallback(async () => {
    if (codeOpen && codeRes) {
      setCodeOpen(false);
      return;
    }
    setCodeOpen(true);
    setCodeLoading(true);
    try {
      const res = await api.designCodegen(sessionId, { id: boardId, data, name: boardName }, cwd);
      setCodeRes(res);
    } catch (e) {
      setCodeRes({
        code: `// 生成失败：${e instanceof Error ? e.message : String(e)}`,
        components: [],
        errors: [],
        lint: { total: 0, issues: [] },
      });
    } finally {
      setCodeLoading(false);
    }
  }, [codeOpen, codeRes, sessionId, boardId, data, boardName, cwd]);

  const handleCopyCode = useCallback(() => {
    if (!codeRes?.code) return;
    navigator.clipboard?.writeText(codeRes.code).catch(() => {});
    setCodeCopied(true);
    window.setTimeout(() => setCodeCopied(false), 1200);
  }, [codeRes]);

  const outlineRows = useMemo(
    () => flattenOutline(data, slotKeysOf, isContainerOf),
    [data, slotKeysOf, isContainerOf],
  );
  const issueNodeCount = useMemo(() => new Set(issues.map((i) => i.id)).size, [issues]);

  return (
    <div className="cz-board" onClick={() => selectById(null)}>
      <div className="cz-board-bar" onClick={(e) => e.stopPropagation()}>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="sm" variant="ghost">
              <Icon name="file" size={13} />
              <span>{boardName || '未命名画板'}</span>
              <Icon name="chevron-down" size={12} />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            {boards.map((b) => (
              <DropdownMenuCheckboxItem
                key={b.id}
                checked={b.id === boardId}
                onSelect={() => onSwitchBoard(b.id)}
              >
                {b.name || b.id}
              </DropdownMenuCheckboxItem>
            ))}
            {boards.length > 0 && <DropdownMenuSeparator />}
            <DropdownMenuItem onSelect={() => setNewOpen(true)}>
              <Icon name="plus" size={13} />
              新建空白画板
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => setAiOpen(true)}>
              <Icon name="wand" size={13} />
              按描述生成画板…
            </DropdownMenuItem>
            {boards.length > 1 && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={() => void onDeleteCurrent()}>
                  <Icon name="trash" size={13} />
                  删除当前画板
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>

        <Popover open={newOpen} onOpenChange={setNewOpen}>
          <PopoverTrigger asChild>
            <IconButton size="sm" aria-label="新建空白画板">
              <Icon name="plus" size={13} />
            </IconButton>
          </PopoverTrigger>
          <PopoverContent align="start">
            <div className="ui-popover__title">新建空白画板</div>
            <div className="cz-board-popform">
              <TextField
                size="sm"
                placeholder="画板名称（如：设置页）"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && newName.trim()) {
                    void onCreateBlank(newName.trim()).then(() => {
                      setNewName('');
                      setNewOpen(false);
                    });
                  }
                }}
                autoFocus
              />
              <div className="cz-board-popform__ft">
                <Button size="sm" variant="ghost" onClick={() => setNewOpen(false)}>
                  取消
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  disabled={!newName.trim()}
                  onClick={() => {
                    void onCreateBlank(newName.trim()).then(() => {
                      setNewName('');
                      setNewOpen(false);
                    });
                  }}
                >
                  创建
                </Button>
              </div>
            </div>
          </PopoverContent>
        </Popover>

        <Popover open={aiOpen} onOpenChange={setAiOpen}>
          <PopoverTrigger asChild>
            <Button size="sm" variant="ghost">
              <Icon name="wand" size={13} />
              按描述生成
            </Button>
          </PopoverTrigger>
          <PopoverContent align="start">
            <div className="ui-popover__title">按描述生成画板</div>
            <div className="cz-board-popform">
              <TextField
                size="sm"
                placeholder="画板名称（如：模型配置页）"
                value={aiName}
                onChange={(e) => setAiName(e.target.value)}
                autoFocus
              />
              <TextField
                size="sm"
                placeholder="页面内容描述"
                value={aiDesc}
                onChange={(e) => setAiDesc(e.target.value)}
              />
              <div className="cz-board-popform__ft">
                <Button size="sm" variant="ghost" onClick={() => setAiOpen(false)}>
                  取消
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  disabled={!aiName.trim() || !aiDesc.trim()}
                  onClick={() => {
                    onGenerateBoard(aiName.trim(), aiDesc.trim());
                    setAiName('');
                    setAiDesc('');
                    setAiOpen(false);
                  }}
                >
                  交给模型生成
                </Button>
              </div>
            </div>
          </PopoverContent>
        </Popover>

        <span className="cz-board-bar__state">
          {saveState === 'saving'
            ? '· 保存中…'
            : saveState === 'saved'
              ? '· 已保存'
              : saveState === 'error'
                ? ''
                : ''}
        </span>
        {saveState === 'error' && saveError && (
          <span className="cz-board-bar__err">保存失败：{saveError}</span>
        )}

        <span className="cz-board-grow" />

        <IconButton
          size="sm"
          aria-label="撤销"
          disabled={!hasPast}
          onClick={() => getPuck().history.back()}
        >
          <Icon name="undo" size={14} />
        </IconButton>
        <SegmentedControl
          size="sm"
          value={zoom}
          onChange={setZoom}
          items={[
            { value: 'fit', label: '适配' },
            { value: '100', label: '100%' },
          ]}
        />
        <Button size="sm" variant="neutral" loading={codeLoading} onClick={() => void handleCodegen()}>
          <Icon name="terminal" size={13} />
          生成代码
        </Button>
      </div>

      <div className="cz-board-body">
        <aside className="cz-board-left" onClick={(e) => e.stopPropagation()}>
          {built.paletteGroups.map((g) => (
            <section key={g.group} className="cz-board-sec">
              <div className="cz-board-sec__h">{g.group}</div>
              <div className="cz-board-pal">
                <Drawer>
                  {g.items.map((it) => (
                    <Drawer.Item key={it.type} name={it.type}>
                      {() => (
                        <div
                          className="cz-board-pal__it"
                          onDoubleClick={() => insertPaletteItem(it.type)}
                          title="拖进编辑尺寸，或双击插入到选中的容器"
                        >
                          <Icon name={it.icon} size={14} />
                          <span>{it.label}</span>
                        </div>
                      )}
                    </Drawer.Item>
                  ))}
                </Drawer>
              </div>
            </section>
          ))}

          <section className="cz-board-sec cz-board-sec--grow">
            <div className="cz-board-sec__h">大纲</div>
            {outlineRows.map((row) => {
              const bad = issues.some((i) => i.id === row.id);
              const label = built.meta[row.type]?.label ?? row.type;
              return (
                <button
                  key={row.id}
                  type="button"
                  className={`cz-board-ol${selectedId === row.id ? ' is-on' : ''}${hoveredId === row.id ? ' is-hov' : ''}`}
                  style={{ '--cz-depth': row.depth } as CSSProperties}
                  onClick={() => {
                    selectById(row.id);
                    setTab(bad ? 'fix' : 'props');
                  }}
                  onMouseEnter={() => onHoverChange(row.id)}
                  onMouseLeave={() => onHoverChange(null)}
                >
                  <span className={`cz-board-ol__k${row.isContainer ? ' is-box' : ''}`} />
                  <span className="cz-board-ol__n">{label}</span>
                  <span className="cz-board-ol__v">{row.summary}</span>
                  {bad && <StatusDot tone="danger" />}
                </button>
              );
            })}
          </section>
        </aside>

        <main className="cz-board-stage" ref={stageRef}>
          <div className="cz-board-frames">
            {viewports.map((vp) => {
              const vpIssues = issues.filter((i) => i.vp === vp.width);
              const badSet = new Set(vpIssues.map((i) => i.id));
              const isEdit = vp.width === editVp;
              const rawH = heights[vp.width] ?? 320;
              const fwStyle = {
                '--cz-fw-w': `${Math.round(vp.width * scale)}px`,
                '--cz-fw-h': `${Math.round(rawH * scale)}px`,
                '--cz-vp-w': `${vp.width}px`,
                '--cz-vp-h': `${rawH}px`,
                '--cz-scale': String(scale),
              } as CSSProperties;

              return (
                <div
                  key={vp.width}
                  className={`cz-board-fw${vpIssues.length ? ' has-bad' : ''}${isEdit ? ' is-editing' : ''}${previewData ? ' is-preview' : ''}`}
                  style={fwStyle}
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="cz-board-fw__lbl">
                    <button
                      type="button"
                      className="cz-board-fw__pill"
                      onClick={() => onEditVpChange(vp.width)}
                      title="点击切换为当前可编辑尺寸"
                    >
                      <span className="cz-board-fw__w">{vp.width}</span>
                      <span className="cz-board-fw__name">{vp.name}</span>
                      <span className="cz-board-fw__tier">{vp.tierLabel}</span>
                      {isEdit && <span className="cz-board-fw__edit">· 编辑</span>}
                    </button>
                    {vpIssues.length > 0 ? (
                      <button
                        type="button"
                        className="cz-board-fw__bad"
                        onClick={() => {
                          selectById(vpIssues[0].id);
                          setTab('fix');
                        }}
                        title={vpIssues[0].msg}
                      >
                        <StatusDot tone="danger" />
                        {vpIssues.length}
                      </button>
                    ) : (
                      <span className={`cz-board-fw__ok${checking ? ' is-checking' : ''}`}>
                        <StatusDot tone={checking ? 'muted' : 'ok'} />
                      </span>
                    )}
                  </div>

                  <div className="cz-board-fw__clip">
                    <div className={`cz-board-frame${isEdit ? ' cz-board-frame--puck' : ''}`}>
                      {isEdit ? (
                        <>
                          <Puck.Preview />
                          {previewData && (
                            <div className="cz-board-preview-overlay">
                              <ViewportFrame
                                width={vp.width}
                                config={built.config}
                                data={previewData}
                                spec={spec}
                                design={design}
                                mode={mode}
                                selectedId={selectedId}
                                hoveredId={hoveredId}
                                badIds={badSet}
                                interactive={false}
                                onDocReady={(doc) => {
                                  if (doc) previewDocsRef.current.set(vp.width, doc);
                                  else previewDocsRef.current.delete(vp.width);
                                }}
                              />
                            </div>
                          )}
                        </>
                      ) : (
                        <ViewportFrame
                          width={vp.width}
                          config={built.config}
                          data={previewData ?? data}
                          spec={spec}
                          design={design}
                          mode={mode}
                          selectedId={selectedId}
                          hoveredId={hoveredId}
                          badIds={badSet}
                          onDocReady={(doc) => {
                            if (doc) vpDocsRef.current.set(vp.width, doc);
                            else vpDocsRef.current.delete(vp.width);
                          }}
                          onHeightChange={(h) => onHeightChange(vp.width, h)}
                          onSelect={(id) => {
                            selectById(id);
                            if (id) {
                              setTab(issues.some((i) => i.id === id) ? 'fix' : 'props');
                            }
                          }}
                          onHover={onHoverChange}
                        />
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </main>

        <aside className="cz-board-right" onClick={(e) => e.stopPropagation()}>
          <div className="cz-board-right__tabs">
            <SegmentedControl
              size="sm"
              value={tab}
              onChange={setTab}
              items={[
                { value: 'props', label: '属性' },
                {
                  value: 'fix',
                  label: (
                    <span className="cz-board-tablbl">
                      修复
                      {issueNodeCount > 0 && (
                        <span className="cz-board-tabcount">{issueNodeCount}</span>
                      )}
                    </span>
                  ),
                },
              ]}
            />
          </div>

          {tab === 'props' &&
            (selNode && selMeta ? (
              <div className="cz-board-props">
                <div className="cz-board-props__hd">
                  <span className="cz-board-props__kind">{selMeta.label}</span>
                  <code className="cz-board-muted cz-board-props__id" title={selNode.props.id}>
                    {selNode.props.id}
                  </code>
                  <span className="cz-board-grow" />
                  <IconButton size="sm" aria-label="删除节点" onClick={deleteSelected}>
                    <Icon name="trash" size={13} />
                  </IconButton>
                </div>

                {selMeta.fields.map((f) => {
                  const val = selNode.props[f.key];
                  return (
                    <div key={f.key} className="cz-board-field">
                      <div className="cz-board-field__l">
                        {f.label}
                        {f.scope === 'compact' && <Badge variant="accent">分档</Badge>}
                      </div>
                      {f.kind === 'enum' && f.options && (
                        <SegmentedControl
                          size="sm"
                          value={String(val ?? f.options[0]?.value ?? '')}
                          onChange={(v) => setNodeProp(selNode.props.id, f.key, v)}
                          items={f.options}
                        />
                      )}
                      {f.kind === 'bool' && (
                        <Switch
                          size="sm"
                          checked={Boolean(val)}
                          onCheckedChange={(v) => setNodeProp(selNode.props.id, f.key, v)}
                        />
                      )}
                      {f.kind === 'number' && (
                        <TextField
                          size="sm"
                          type="number"
                          value={val === undefined || val === null ? '' : String(val)}
                          onChange={(e) => {
                            const n = Number(e.target.value);
                            setNodeProp(selNode.props.id, f.key, Number.isFinite(n) ? n : 0);
                          }}
                        />
                      )}
                      {f.kind === 'text' && (
                        <TextField
                          size="sm"
                          value={val === undefined || val === null ? '' : String(val)}
                          onChange={(e) => setNodeProp(selNode.props.id, f.key, e.target.value)}
                        />
                      )}
                    </div>
                  );
                })}

                {selIssues.length > 0 && (
                  <button
                    type="button"
                    className="cz-board-props__warn"
                    onClick={() => setTab('fix')}
                  >
                    <StatusDot tone="danger" />
                    <span>{selIssues.map((i) => i.vp).join('、')} 下有问题</span>
                    <span className="cz-board-grow" />
                    去修复
                    <Icon name="chevron-right" size={12} />
                  </button>
                )}
              </div>
            ) : (
              <div className="cz-board-blank">
                <Icon name="wand" size={18} />
                <div>在任一尺寸里点选节点</div>
                <div className="cz-board-muted">选中会在所有尺寸同步高亮</div>
              </div>
            ))}

          {tab === 'fix' &&
            (firstIssue && issueNode ? (
              <div className="cz-board-fix">
                <div className="cz-board-fix__cause">
                  <div className="cz-board-fix__where">
                    <Badge variant="danger">{firstIssue.badge}</Badge>
                    <span>{built.meta[issueNode.type]?.label ?? issueNode.type}</span>
                    <code className="cz-board-muted cz-board-props__id">
                      {issueNode.props.id}
                    </code>
                  </div>
                  <div className="cz-board-fix__msg">{firstIssue.msg}</div>
                  <div className="cz-board-fix__vps">
                    {viewports.map((v) => {
                      const hit = issues.find((x) => x.id === firstIssue.id && x.vp === v.width);
                      return (
                        <span
                          key={v.width}
                          className={`cz-board-fix__vp${hit ? ' is-bad' : ''}`}
                        >
                          {v.width}
                          {hit && hit.need > hit.have && (
                            <span className="cz-board-muted"> +{hit.need - hit.have}</span>
                          )}
                        </span>
                      );
                    })}
                  </div>
                  <div className="cz-board-meter">
                    <i
                      style={
                        {
                          '--cz-meter-pct': `${Math.min(100, Math.max(8, Math.round((firstIssue.have / Math.max(1, firstIssue.need)) * 100)))}%`,
                        } as CSSProperties
                      }
                    />
                  </div>
                </div>

                <div className="cz-board-sec__h">候选修法 · 悬停预览所有尺寸</div>
                <div
                  className="cz-board-fix__list"
                  onMouseLeave={() => onPreviewPatchChange(null)}
                >
                  {candidateFixes.map((f) => (
                    <button
                      key={f.key}
                      type="button"
                      className={`cz-board-fixit${justFixed === f.key ? ' is-done' : ''}`}
                      onMouseEnter={() =>
                        onPreviewPatchChange({ id: firstIssue.id, patch: f.patch })
                      }
                      onFocus={() =>
                        onPreviewPatchChange({ id: firstIssue.id, patch: f.patch })
                      }
                      onClick={() => applyFix(firstIssue.id, f)}
                    >
                      <span className="cz-board-fixit__t">
                        {f.title}
                        {f.scope === 'all' ? (
                          <Badge variant="ok">所有尺寸</Badge>
                        ) : (
                          <Badge>仅紧凑档</Badge>
                        )}
                      </span>
                      <span className="cz-board-fixit__d">{f.desc}</span>
                    </button>
                  ))}
                </div>

                <Button
                  variant="primary"
                  loading={helping}
                  disabled={candidateFixes.length === 0}
                  onClick={() => void handleHelpMe()}
                >
                  <Icon name="wand" size={13} />
                  帮我修
                </Button>
                {helpNote && <div className="cz-board-fix__note">{helpNote}</div>}
                <div className="cz-board-muted cz-board-fix__foot">
                  修法只用规范里已有的属性，不写死宽度；应用后自动复查所有尺寸。
                </div>
              </div>
            ) : (
              <div className="cz-board-blank">
                <StatusDot tone="ok" />
                <div>所有尺寸都没有问题</div>
                <div className="cz-board-muted">停止编辑后自动检查截断、溢出与触控尺寸</div>
              </div>
            ))}
        </aside>
      </div>

      <footer className="cz-board-status" onClick={(e) => e.stopPropagation()}>
        {viewports.map((v) => {
          const n = issues.filter((i) => i.vp === v.width).length;
          return (
            <span key={v.width} className="cz-board-status__vp">
              <StatusDot tone={checking ? 'muted' : n ? 'danger' : 'ok'} />
              {v.width}
            </span>
          );
        })}
        <span className="cz-board-status__sep" />
        <span className="cz-board-muted">
          {checking
            ? '检查中…'
            : issueNodeCount > 0
              ? `${issueNodeCount} 处问题`
              : '全部通过'}
        </span>
        <span className="cz-board-grow" />
        <Button size="sm" variant="ghost" onClick={() => onRunMeasure()}>
          <Icon name="refresh" size={12} />
          重新测量
        </Button>
        <span className="cz-board-status__sep" />
        <span className="cz-board-muted">
          {codeRes ? `lint 违规 ${codeRes.lint.total}` : 'lint 新增违规 0'}
        </span>
      </footer>

      {codeOpen && (
        <div className="cz-board-code" onClick={(e) => e.stopPropagation()}>
          <div className="cz-board-code__hd">
            <span>生成的 JSX</span>
            {codeRes && (
              <Badge variant={codeRes.lint.total === 0 ? 'ok' : 'danger'}>
                {codeRes.lint.total === 0 ? 'lint 通过' : `lint ${codeRes.lint.total} 处问题`}
              </Badge>
            )}
            <span className="cz-board-grow" />
            <IconButton size="sm" aria-label="复制代码" onClick={handleCopyCode}>
              <Icon name={codeCopied ? 'check' : 'copy'} size={13} />
            </IconButton>
            <IconButton size="sm" aria-label="关闭代码面板" onClick={() => setCodeOpen(false)}>
              <Icon name="close" size={13} />
            </IconButton>
          </div>
          {codeRes && codeRes.errors.length > 0 && (
            <div className="cz-board-code__errs">
              {codeRes.errors.map((err, idx) => (
                <div key={`${err.path}-${idx}`}>
                  <code>{err.path}</code>：{err.message}
                </div>
              ))}
            </div>
          )}
          <pre>{codeLoading ? '生成中…' : codeRes?.code ?? ''}</pre>
        </div>
      )}
    </div>
  );
}

export function DesignBoard({
  root,
  sessionId,
  cwd,
  spec,
  design,
  mode,
  onGenerate,
}: DesignBoardProps) {
  const built = useMemo(() => buildBoardConfig(spec), [spec]);
  const viewports = useMemo(() => getBoardViewports(spec), [spec]);
  const defaultEditVp = useMemo(
    () => viewports.reduce((max, v) => (v.width > max ? v.width : max), viewports[0]?.width ?? 1280),
    [viewports],
  );

  const [boards, setBoards] = useState<DesignBoardSummary[]>([]);
  const [boardId, setBoardId] = useState<string>('default');
  const [boardName, setBoardName] = useState<string>('新建画板');
  const [data, setData] = useState<DesignBoardData>(() => createBlankBoardData());
  const [puckKey, setPuckKey] = useState(0);
  const [loaded, setLoaded] = useState(false);

  const [editVp, setEditVp] = useState<number>(defaultEditVp);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [previewPatch, setPreviewPatch] = useState<{
    id: string;
    patch: Record<string, unknown>;
  } | null>(null);
  const [issues, setIssues] = useState<BoardIssue[]>([]);
  const [checking, setChecking] = useState(false);
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [saveError, setSaveError] = useState<string | null>(null);
  const [heights, setHeights] = useState<Record<number, number>>({});

  const vpDocsRef = useRef<Map<number, Document>>(new Map());
  const previewDocsRef = useRef<Map<number, Document>>(new Map());
  const saveTimerRef = useRef<number | null>(null);
  const checkTimerRef = useRef<number | null>(null);
  const dataRef = useRef(data);
  dataRef.current = data;

  // 加载画板列表与首个画板
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const list = await api.designBoards(sessionId, cwd);
        if (!alive) return;
        setBoards(list.boards);
        if (list.boards.length > 0) {
          const first = list.boards[0];
          const file = await api.designBoardGet(sessionId, first.id, cwd);
          if (!alive) return;
          setBoardId(file.id);
          setBoardName(file.name);
          setData(file.data);
          setSaveState('saved');
          setPuckKey((k) => k + 1);
        }
      } catch {
        // 首次尚无画板或接口不可用时保留空白画板
      } finally {
        if (alive) setLoaded(true);
      }
    })();
    return () => {
      alive = false;
    };
  }, [sessionId, cwd]);

  useEffect(() => {
    return () => {
      if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
      if (checkTimerRef.current !== null) window.clearTimeout(checkTimerRef.current);
    };
  }, []);

  const scheduleSave = useCallback(
    (id: string, name: string, nextData: DesignBoardData) => {
      if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
      setSaveState('saving');
      setSaveError(null);
      saveTimerRef.current = window.setTimeout(async () => {
        saveTimerRef.current = null;
        try {
          await api.designBoardPut(sessionId, id, { name, data: nextData }, cwd);
          setSaveState('saved');
          const list = await api.designBoards(sessionId, cwd);
          setBoards(list.boards);
        } catch (e) {
          setSaveState('error');
          setSaveError(e instanceof Error ? e.message : '保存失败');
        }
      }, 800);
    },
    [sessionId, cwd],
  );

  const runMeasure = useCallback((): BoardIssue[] => {
    const out: BoardIssue[] = [];
    for (const vp of viewports) {
      const doc = vpDocsRef.current.get(vp.width);
      if (!doc) continue;
      out.push(...measureDocument(doc, vp, dataRef.current, built.meta));
    }
    setIssues(out);
    setChecking(false);
    return out;
  }, [viewports, built.meta]);

  // 停止编辑 400ms 后自动测量
  useEffect(() => {
    if (!loaded || previewPatch) return;
    setChecking(true);
    if (checkTimerRef.current !== null) window.clearTimeout(checkTimerRef.current);
    checkTimerRef.current = window.setTimeout(() => {
      checkTimerRef.current = null;
      runMeasure();
    }, 400);
    return () => {
      if (checkTimerRef.current !== null) window.clearTimeout(checkTimerRef.current);
    };
  }, [data, loaded, previewPatch, editVp, design, mode, runMeasure]);

  const handleCommitData = useCallback(
    (next: DesignBoardData) => {
      const norm = normalizeRootLayout(next, built.layoutTypes);
      const finalData = norm.data;
      setData(finalData);
      scheduleSave(boardId, boardName, finalData);
    },
    [built.layoutTypes, boardId, boardName, scheduleSave],
  );

  const handlePuckChange = useCallback(
    (nextRaw: Data) => {
      const next = nextRaw as unknown as DesignBoardData;
      const norm = normalizeRootLayout(next, built.layoutTypes);
      setData(norm.data);
      if (norm.changed) {
        setPuckKey((k) => k + 1);
      }
      scheduleSave(boardId, boardName, norm.data);
    },
    [built.layoutTypes, boardId, boardName, scheduleSave],
  );

  const handleSwitchBoard = useCallback(
    async (id: string) => {
      if (id === boardId) return;
      try {
        const file = await api.designBoardGet(sessionId, id, cwd);
        setBoardId(file.id);
        setBoardName(file.name);
        setData(file.data);
        setSaveState('saved');
        setPreviewPatch(null);
        setPuckKey((k) => k + 1);
      } catch (e) {
        setSaveState('error');
        setSaveError(e instanceof Error ? e.message : '加载画板失败');
      }
    },
    [boardId, sessionId, cwd],
  );

  const handleCreateBlank = useCallback(
    async (name: string) => {
      const id = slugifyDesignId(
        name,
        boards.map((b) => b.id),
      );
      const blank = createBlankBoardData();
      setBoardId(id);
      setBoardName(name);
      setData(blank);
      setPreviewPatch(null);
      setPuckKey((k) => k + 1);
      await api.designBoardPut(sessionId, id, { name, data: blank }, cwd);
      setSaveState('saved');
      const list = await api.designBoards(sessionId, cwd);
      setBoards(list.boards);
    },
    [boards, sessionId, cwd],
  );

  const handleDeleteCurrent = useCallback(async () => {
    if (boards.length <= 1) return;
    await api.designBoardDelete(sessionId, boardId, cwd);
    const list = await api.designBoards(sessionId, cwd);
    setBoards(list.boards);
    if (list.boards[0]) {
      await handleSwitchBoard(list.boards[0].id);
    }
  }, [boards.length, sessionId, boardId, cwd, handleSwitchBoard]);

  const handleGenerateBoard = useCallback(
    (name: string, desc: string) => {
      const id = slugifyDesignId(
        name,
        boards.map((b) => b.id),
      );
      const targetPath = `${root.replace(/[\\/]+$/, '')}/design/boards/${id}.json`;
      const prompt = [
        `请按设计系统画板格式，在 ${targetPath} 生成一个页面布局 JSON：`,
        `- id：${id}`,
        `- 名称（name）：${name}`,
        `- 页面描述：${desc}`,
        `- 格式为 { "id": "${id}", "name": "${name}", "data": { "root": { "props": {} }, "content": [...] } }，根层 content 只放 layout 容器（Surface/Stack/Row/Grid/Split）。`,
        `- 组件名使用 design/ui-spec.json 组件 key 的大驼峰，每个节点带唯一 props.id，容器子项放在 props.items（Split 侧栏放 props.aside）。`,
        `- 写完后运行 \`node server/src/uiDesign/assets/scripts/ui.mjs spec codegen ${targetPath} --check\` 确认契约与 lint 全部通过。`,
      ].join('\n');
      onGenerate?.(prompt, root);
    },
    [boards, root, onGenerate],
  );

  const handleHeightChange = useCallback((vp: number, h: number) => {
    setHeights((prev) => (prev[vp] === h ? prev : { ...prev, [vp]: h }));
  }, []);

  const editBadSet = useMemo(
    () => new Set(issues.filter((i) => i.vp === editVp).map((i) => i.id)),
    [issues, editVp],
  );

  const puckOverrides = useMemo<Partial<Overrides>>(
    () => ({
      iframe: ({ children, document: iframeDoc }) => (
        <PuckIframeBridge
          doc={iframeDoc}
          spec={spec}
          design={design}
          mode={mode}
          selectedId={selectedId}
          hoveredId={hoveredId}
          badIds={editBadSet}
          onDocReady={(doc) => {
            if (doc) vpDocsRef.current.set(editVp, doc);
            else vpDocsRef.current.delete(editVp);
          }}
          onHeightChange={(h) => handleHeightChange(editVp, h)}
          onHover={setHoveredId}
        >
          {children}
        </PuckIframeBridge>
      ),
    }),
    [spec, design, mode, selectedId, hoveredId, editBadSet, editVp, handleHeightChange],
  );

  return (
    <Puck
      key={puckKey}
      config={built.config}
      data={data as unknown as Data}
      onChange={handlePuckChange}
      iframe={{ enabled: true }}
      overrides={puckOverrides}
    >
      <DesignBoardInner
        root={root}
        sessionId={sessionId}
        cwd={cwd}
        spec={spec}
        design={design}
        mode={mode}
        built={built}
        viewports={viewports}
        boards={boards}
        boardId={boardId}
        boardName={boardName}
        saveState={saveState}
        saveError={saveError}
        data={data}
        editVp={editVp}
        hoveredId={hoveredId}
        previewPatch={previewPatch}
        issues={issues}
        checking={checking}
        vpDocsRef={vpDocsRef}
        previewDocsRef={previewDocsRef}
        heights={heights}
        onHeightChange={handleHeightChange}
        onEditVpChange={setEditVp}
        onHoverChange={setHoveredId}
        onPreviewPatchChange={setPreviewPatch}
        onCommitData={handleCommitData}
        onSwitchBoard={(id) => void handleSwitchBoard(id)}
        onCreateBlank={handleCreateBlank}
        onDeleteCurrent={handleDeleteCurrent}
        onGenerateBoard={handleGenerateBoard}
        onSyncSelectedId={setSelectedId}
        onRunMeasure={runMeasure}
      />
    </Puck>
  );
}
