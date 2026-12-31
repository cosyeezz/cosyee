import {
  Fragment, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore,
  type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent, type ReactNode, type SyntheticEvent,
} from 'react';
import {
  DIRECT_NAMESPACE_ID, topologyMemberKey,
  type TopologyChange, type TopologyMemberInfo, type TopologyNamespace, type TopologyNode,
  type TopologySubscription, type TopologyView,
} from '@cosyee/shared';
import { TopologyModel, isDirect, namespaceName, plainText, requiresReview, type Review, type VmAction } from './topology';
import { AppLogo, CityArt, Computer, Flag, LinuxIcon, ProtoIcon } from './art';
import {
  buildLayout, engineTypes, groupLabelOf, isBrowser, onNativeSide,
  type LayoutGroup, type LayoutMember, type LayoutNode,
} from './layout';
import {
  EditorContent, editorTitle, PickContent, ReviewContent, VmContent,
  namespaceNodeText, namespaceStateText, nodeUsage, vmStateLabel, vmUnavailable, vmUnavailableReason, type EditorSpec,
} from './dialogs';
import { AddNodeDialog } from './AddNodeDialog';
import { ConfigPage, vmStatus } from './ConfigPage';
import { AnchorPanel, ChoiceList, NodeList } from './NodePicker';
import {
  Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
  IconButton, StatusDot, Switch,
} from '../../kit';
import { Icon } from '../../icons/Icon';
import { useDismiss } from '../../sidebar/useDismiss';
import './network-topology.css';
import './config-page.css';

type FlowMode = 'checking' | 'auto' | 'review' | 'replaying' | 'confirming';

interface FlowState {
  changes: TopologyChange[];
  message: string;
  mode: FlowMode;
}

/** 居中的弹窗 */
type UiDialog =
  | { kind: 'pick'; nsId: string; groupKey?: string; groupLabel?: string }
  | { kind: 'editor'; editor: EditorSpec }
  | { kind: 'vm' };

/** 锚在触发元素旁边的选择面板 */
type Pop = { anchor: HTMLElement } & (
  | { kind: 'move'; member: string }
  | { kind: 'owners'; nodeId: string }
  | { kind: 'node'; nsId: string }
);

interface DragView {
  kind: 'wire' | 'account';
  /** 正在拖的账号 */
  member?: string;
  /** 能放下的分组 id 或节点 id */
  over?: string;
  /** 指到了不能放的那个框 */
  denied?: 'native' | 'proxy';
  text?: string;
  note?: string;
  x: number;
  y: number;
  wireD?: string;
}

interface DragSession {
  source: HTMLElement;
  pointer: number;
  kind: 'wire' | 'account';
  /** 账号的成员键，或接线的分组 id */
  id: string;
  /** 不能拖的原因，动起来才提示 */
  blocked?: string;
  x: number;
  y: number;
  started: boolean;
  dirty: boolean;
  over?: string;
}

const CROSS_VM = '跨虚拟机要重新登录，请点它再选分组';
const clamp = (min: number, value: number, max: number) => Math.max(min, Math.min(max, value));

function raf(cb: FrameRequestCallback) {
  if (typeof requestAnimationFrame === 'function') return requestAnimationFrame(cb);
  return window.setTimeout(() => cb(Date.now()), 16);
}

function caf(id: number) {
  if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(id);
  else window.clearTimeout(id);
}

function safeId(value: string) {
  return value.replace(/[^a-zA-Z0-9_-]/g, '-');
}

function uiDialogKey(ui: UiDialog) {
  if (ui.kind === 'vm') return 'vm';
  if (ui.kind === 'pick') return `pick:${ui.nsId}:${ui.groupKey ?? ''}`;
  const e = ui.editor;
  const id = e.kind === 'namespace.rename' ? e.ns.id
    : e.kind === 'node.rename' || e.kind === 'node.remove' ? e.node.id
      : e.kind === 'subscription.remove' ? e.sub.id : '';
  return `editor:${e.kind}:${id}`;
}

function dialogTitleFor(ui: UiDialog) {
  if (ui.kind === 'vm') return '虚拟机';
  return ui.kind === 'pick' ? `选择${ui.groupLabel ? ` ${ui.groupLabel} ` : ''}账号` : editorTitle(ui.editor);
}

function memberProps(info: TopologyMemberInfo) {
  return {
    icon: info.icon,
    type: info.member.kind === 'account' ? info.member.type : undefined,
    groupLabel: info.groupLabel,
    title: info.label,
  };
}

function boxStyle(x: number, y: number, w?: number, h?: number): CSSProperties {
  return { left: x, top: y, width: w, height: h };
}

const hits = (b: DOMRect, x: number, y: number, slack = 0) =>
  x >= b.left - slack && x <= b.right + slack && y >= b.top - slack && y <= b.bottom + slack;

export function NetworkTopology({ active, focusMember, connectedModel, vmId }: {
  vmId?: string;
  active: boolean;
  connectedModel?: TopologyModel;
  /** 直接打开配置页并定位到这个账号（topologyMemberKey） */
  focusMember?: string;
}) {
  const [model] = useState(() => connectedModel ?? new TopologyModel(vmId));
  const linesOnly = !!vmId || !!connectedModel;
  const snapshot = useSyncExternalStore(model.subscribe, model.snapshot);
  const { view, review, busy, error } = snapshot;

  // 默认看图，点齿轮才进配置页
  const [page, setPage] = useState<'graph' | 'config'>(focusMember ? 'config' : 'graph');
  useEffect(() => { if (focusMember) setPage('config'); }, [focusMember]);
  const config = page === 'config';
  const gearRef = useRef<HTMLButtonElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const shownPage = useRef(page);
  useLayoutEffect(() => {
    if (shownPage.current === page) return;
    shownPage.current = page;
    (page === 'config' ? backRef : gearRef).current?.focus({ preventScroll: true });
  }, [page]);
  const rootRef = useRef<HTMLDivElement>(null);
  // 配置页算一层：Esc 先回到图。点窗口外面仍由外层窗口自己处理。
  useDismiss(active && config, rootRef, () => setPage('graph'), { ignore: '*' });

  const [activated, setActivated] = useState(active);
  useEffect(() => {
    if (active && !activated) setActivated(true);
  }, [active, activated]);
  useEffect(() => {
    if (!activated || connectedModel) return;
    return model.connect();
  }, [activated, model, connectedModel]);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  // ---- 画布尺寸 ----
  const canvasRef = useRef<HTMLDivElement>(null);
  const graphRef = useRef<HTMLElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0, upright: false });
  const [hoveredNode, setHoveredNode] = useState<string>();
  const viewRef = useRef<TopologyView | undefined>(view);
  viewRef.current = view;
  const measure = useCallback(() => {
    const canvas = canvasRef.current;
    const width = graphRef.current?.clientWidth;
    if (!canvas || !width) return;
    const height = vmId ? graphRef.current!.clientHeight : canvas.clientHeight;
    const upright = window.innerHeight > window.innerWidth;
    setSize(prev => (prev.width === width && prev.height === height && prev.upright === upright ? prev : { width, height, upright }));
  }, [vmId]);
  useLayoutEffect(() => {
    if (activated && active && !config) measure();
  }, [activated, active, config, measure]);
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!activated || !canvas || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(canvas);
    if (vmId) window.addEventListener('resize', measure);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [activated, measure, config, vmId]);

  // ---- toast ----
  const [toast, setToast] = useState('');
  const toastTimer = useRef<number | undefined>(undefined);
  const clearToast = useCallback(() => {
    if (toastTimer.current !== undefined) window.clearTimeout(toastTimer.current);
    toastTimer.current = undefined;
    setToast('');
  }, []);
  const notify = useCallback((message: string) => {
    if (toastTimer.current !== undefined) window.clearTimeout(toastTimer.current);
    setToast(message);
    toastTimer.current = window.setTimeout(() => {
      toastTimer.current = undefined;
      setToast('');
    }, 4100);
  }, []);
  useEffect(() => () => {
    if (toastTimer.current !== undefined) window.clearTimeout(toastTimer.current);
  }, []);
  const lastError = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (snapshot.error && snapshot.error !== lastError.current && snapshot.view) notify(snapshot.error);
    lastError.current = snapshot.error;
  }, [snapshot.error, snapshot.view, notify]);

  // ---- flow / preview ----
  const [flow, setFlow] = useState<FlowState | null>(null);
  const flowRef = useRef<FlowState | null>(null);
  const setFlowState = useCallback((next: FlowState | null) => {
    flowRef.current = next;
    setFlow(next);
  }, []);

  const autoApply = useCallback(async (f: FlowState) => {
    setFlowState({ ...f, mode: 'auto' });
    await model.confirm();
    if (!mountedRef.current) return;
    const after = model.snapshot();
    if (after.review) {
      setFlowState({ ...f, mode: 'review' });
      return;
    }
    setFlowState(null);
    if (after.error) notify(after.error);
    else notify(f.message);
  }, [model, setFlowState, notify]);

  const processPreview = useCallback((f: FlowState, returned: Review | undefined) => {
    if (!mountedRef.current) return;
    const current = model.snapshot();
    const result = returned ?? current.review;
    if (!result) { setFlowState(null); return; }
    const need = !!result.invalid || !!result.conflict || !!current.error || !result.impact ||
      requiresReview(f.changes, result.impact);
    if (need) {
      setFlowState({ ...f, mode: 'review' });
      return;
    }
    void autoApply(f);
  }, [model, setFlowState, autoApply]);

  /** 从菜单或选择框里触发时，那个按钮这时还是展开的，弹窗关掉后焦点要还给它 */
  const rememberTrigger = useCallback(() => {
    const trigger = rootRef.current?.querySelector<HTMLElement>('[aria-haspopup][aria-expanded="true"]');
    if (trigger) previousFocusRef.current = trigger;
  }, []);

  const submitChanges = useCallback(async (changes: TopologyChange[], message: string) => {
    if (!changes.length) return;
    const current = model.snapshot();
    if (!current.view || current.busy) return;
    rememberTrigger();
    const f: FlowState = { changes, message, mode: 'checking' };
    setFlowState(f);
    const returned = await model.previewMany(changes);
    if (!mountedRef.current) return;
    processPreview(f, returned);
  }, [model, setFlowState, processPreview]);
  const submitRef = useRef<(changes: TopologyChange[], message: string) => void>(() => {});
  submitRef.current = (changes, message) => { void submitChanges(changes, message); };

  const replayFlow = useCallback(async () => {
    const f = flowRef.current;
    if (!f || model.snapshot().busy) return;
    setFlowState({ ...f, mode: 'replaying' });
    const returned = await model.replay();
    if (!mountedRef.current) return;
    processPreview(f, returned);
  }, [model, setFlowState, processPreview]);

  const confirmFlow = useCallback(async () => {
    const f = flowRef.current;
    if (!f || model.snapshot().busy) return;
    setFlowState({ ...f, mode: 'confirming' });
    await model.confirm();
    if (!mountedRef.current) return;
    const after = model.snapshot();
    if (after.review) {
      setFlowState({ ...f, mode: 'review' });
      return;
    }
    setFlowState(null);
    if (after.error) notify(after.error);
    else notify(f.message);
  }, [model, setFlowState, notify]);

  const cancelReview = useCallback(() => {
    if (model.snapshot().busy) return;
    model.cancel();
    setFlowState(null);
  }, [model, setFlowState]);

  // ---- 图上临时加出来、还没选账号的类型 ----
  const [localTypes, setLocalTypes] = useState<Record<string, string[]>>({});

  // ---- 弹窗 ----
  const [uiDialog, setUiDialog] = useState<UiDialog | null>(null);
  const [pop, setPop] = useState<Pop | null>(null);
  const total = view ? view.nodes.length + view.subscriptions.length : 0;
  const [adding, setAdding] = useState<number | null>(null);
  useEffect(() => {
    if (adding !== null && total > adding) setAdding(null);
  }, [adding, total]);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const showReview = !!view && !!review && !!flow &&
    (flow.mode === 'review' || flow.mode === 'replaying' || flow.mode === 'confirming');
  const activeKey = showReview ? 'review' : uiDialog ? uiDialogKey(uiDialog) : '';
  const dialogTitle = showReview && review ? plainText(review.title) : uiDialog ? dialogTitleFor(uiDialog) : '';

  const closeActiveDialog = useCallback(() => {
    const f = flowRef.current;
    if (f && (f.mode === 'review' || f.mode === 'replaying' || f.mode === 'confirming')) {
      cancelReview();
      return;
    }
    setUiDialog(null);
  }, [cancelReview]);
  // 原生弹窗自己处理 Esc；登记成一层，同一次按键才不会把外层窗口一起关掉
  useDismiss(!!activeKey, dialogRef, closeActiveDialog, { escOnly: true });

  const lastDialogKey = useRef('');
  useLayoutEffect(() => {
    const d = dialogRef.current;
    if (!d) return;
    if (!activeKey) {
      if (d.open && typeof d.close === 'function') {
        try { d.close(); } catch { /* 下面直接去掉 open */ }
      }
      d.removeAttribute('open');
      lastDialogKey.current = '';
      const prev = previousFocusRef.current;
      previousFocusRef.current = null;
      if (prev?.isConnected) prev.focus({ preventScroll: true });
      return;
    }
    if (!d.open) {
      if (typeof d.showModal === 'function') {
        try { d.showModal(); } catch { d.setAttribute('open', ''); }
      } else d.setAttribute('open', '');
    }
    if (lastDialogKey.current !== activeKey) {
      lastDialogKey.current = activeKey;
      if (uiDialog?.kind === 'editor' || uiDialog?.kind === 'pick') {
        d.querySelector<HTMLElement>('input:not(:disabled),.ntc-select')?.focus({ preventScroll: true });
      }
    }
  }, [activeKey, uiDialog?.kind]);

  const openDialog = useCallback((next: UiDialog, anchor?: HTMLElement | null) => {
    clearToast();
    setPop(null);
    if (anchor) previousFocusRef.current = anchor;
    else rememberTrigger();
    setUiDialog(next);
  }, [clearToast, rememberTrigger]);
  const openEditor = useCallback((editor: EditorSpec, anchor?: HTMLElement | null) => {
    openDialog({ kind: 'editor', editor }, anchor);
  }, [openDialog]);
  const openVm = useCallback((anchor: HTMLElement) => openDialog({ kind: 'vm' }, anchor), [openDialog]);
  const openPop = (next: Pop) => {
    clearToast();
    previousFocusRef.current = next.anchor;
    setPop(next);
  };

  // ---- 拖动 ----
  const dragRef = useRef<DragSession | null>(null);
  const dragFrame = useRef(0);
  const pointerAt = useRef({ x: 0, y: 0 });
  const ghostRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const suppressClickRef = useRef(false);
  const [dragView, setDragView] = useState<DragView | null>(null);

  const finishDrag = useCallback((commit = false) => {
    const d = dragRef.current;
    if (!d) return;
    dragRef.current = null;
    caf(dragFrame.current);
    setDragView(null);
    if (d.source.hasPointerCapture?.(d.pointer)) {
      try { d.source.releasePointerCapture(d.pointer); } catch { /* 已经释放 */ }
    }
    const current = viewRef.current;
    if (!commit || !d.started || !d.over || !current) return;
    if (model.snapshot().busy) { notify('上一次修改还没完成，请稍后再试'); return; }
    if (d.kind === 'account') {
      const ns = current.namespaces.find(item => item.id === d.over);
      const info = current.members.find(item => topologyMemberKey(item.member) === d.id);
      if (!ns || !info || info.locked || info.directOnly || info.namespaceId === ns.id) return;
      submitRef.current([{ op: 'bind', member: info.member, namespaceId: ns.id }], `${info.label} 已移入 ${ns.name}`);
    } else {
      const ns = current.namespaces.find(item => item.id === d.id);
      const node = current.nodes.find(item => item.id === d.over);
      if (!ns || !node || ns.nodeId === node.id) return;
      submitRef.current([{ op: 'namespace.node', id: ns.id, nodeId: node.id }], `${ns.name} 已换到 ${node.name}`);
    }
  }, [model, notify]);

  const previewDrag = useCallback(() => {
    const d = dragRef.current;
    const stage = stageRef.current;
    const current = viewRef.current;
    if (!d?.started || !stage || !current) return;
    const { x, y } = pointerAt.current;
    if (d.kind === 'account') {
      const info = current.members.find(item => topologyMemberKey(item.member) === d.id);
      if (!info) return;
      const native = onNativeSide(info);
      const group = [...stage.querySelectorAll<HTMLElement>('.group')].find(el => hits(el.getBoundingClientRect(), x, y, 4));
      const ns = native ? undefined : current.namespaces.find(item => item.id === group?.dataset.nsId && item.id !== info.namespaceId);
      const side = native ? 'proxy' : 'native';
      const denied = hits(stage.querySelector(`.frame.${side}`)!.getBoundingClientRect(), x, y) ? side : undefined;
      d.over = ns?.id;
      const linked = info.linked?.length ?? 0;
      const note = ns ? `移到“${ns.name}”` : denied ? info.directOnly ?? CROSS_VM
        : native ? '只能在代理的分组之间拖动'
          : current.namespaces.filter(item => item.kind !== 'direct').length < 2 ? '没有别的分组，先新建一个'
            : linked ? `共用登录的 ${linked + 1} 个账号会一起移动` : '拖到另一个分组';
      const ghost = ghostRef.current;
      setDragView({
        kind: 'account', member: d.id, over: ns?.id, denied, text: info.label, note,
        x: clamp(8, x + 14, window.innerWidth - (ghost?.offsetWidth ?? 200) - 8),
        y: clamp(8, y + 14, window.innerHeight - (ghost?.offsetHeight ?? 52) - 8),
      });
      return;
    }
    const now = current.namespaces.find(item => item.id === d.id)?.nodeId;
    const target = [...stage.querySelectorAll<HTMLElement>('.node')]
      .find(el => el.dataset.node !== now && hits(el.getBoundingClientRect(), x, y, 4));
    d.over = target?.dataset.node;
    const box = stage.getBoundingClientRect();
    const start = d.source.getBoundingClientRect();
    const end = target?.getBoundingClientRect();
    const x0 = start.left + start.width / 2 - box.left;
    const y0 = start.top + start.height / 2 - box.top;
    const x1 = (end ? end.left : x) - box.left;
    const y1 = (end ? end.top + end.height / 2 : y) - box.top;
    const dx = (x1 - x0) * .6;
    setDragView({ kind: 'wire', over: d.over, x, y, wireD: `M${x0} ${y0}C${x0 + dx} ${y0} ${x1 - dx} ${y1} ${x1} ${y1}` });
  }, []);

  useEffect(() => {
    if (!activated) return;
    const step = () => {
      const d = dragRef.current;
      const canvas = canvasRef.current;
      if (!d?.started || !canvas) return;
      // 指针靠近上下边缘时带着画布滚
      const box = canvas.getBoundingClientRect();
      const { y } = pointerAt.current;
      const edge = 48;
      const pull = y < box.top + edge ? y - box.top - edge : y > box.bottom - edge ? y - box.bottom + edge : 0;
      const before = canvas.scrollTop;
      if (pull) canvas.scrollTop += clamp(-14, pull / 4, 14);
      if (d.dirty || canvas.scrollTop !== before) {
        d.dirty = false;
        previewDrag();
      }
      dragFrame.current = raf(step);
    };
    const resetSuppress = () => { suppressClickRef.current = false; };
    const onMove = (e: PointerEvent) => {
      const d = dragRef.current;
      if (!d || e.pointerId !== d.pointer) return;
      pointerAt.current = { x: e.clientX, y: e.clientY };
      d.dirty = true;
      if (d.started || Math.hypot(e.clientX - d.x, e.clientY - d.y) < 6) return;
      if (!(e.buttons & 1) || !d.source.isConnected) { finishDrag(); return; }
      suppressClickRef.current = true;
      if (d.blocked) { finishDrag(); notify(d.blocked); return; }
      d.started = true;
      try { d.source.setPointerCapture(d.pointer); } catch { /* 不影响拖动 */ }
      clearToast();
      step();
    };
    const onUp = (e: PointerEvent) => {
      const d = dragRef.current;
      if (!d || e.pointerId !== d.pointer) return;
      pointerAt.current = { x: e.clientX, y: e.clientY };
      previewDrag();
      finishDrag(true);
    };
    // 抢在外层窗口之前：这次 Esc 只取消拖动
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || !dragRef.current?.started) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      finishDrag();
    };
    const onScroll = () => { if (dragRef.current) dragRef.current.dirty = true; };
    const onCancel = () => finishDrag();
    window.addEventListener('pointerdown', resetSuppress, true);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('blur', onCancel);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('scroll', onScroll, { passive: true, capture: true });
    return () => {
      finishDrag();
      window.removeEventListener('pointerdown', resetSuppress, true);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('blur', onCancel);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('scroll', onScroll, { capture: true });
    };
  }, [activated, clearToast, finishDrag, notify, previewDrag]);

  const onGraphPointerDown = (e: ReactPointerEvent<HTMLElement>) => {
    if (dragRef.current || e.button || e.isPrimary === false) return;
    const current = model.snapshot().view;
    const source = (e.target as Element).closest<HTMLElement>('.jack,.identity');
    if (!current || !source || vmId) return;
    const wire = source.matches('.jack');
    if (!wire && linesOnly) return;
    // 手指划账号是滚动，换分组用点的
    if (e.pointerType === 'touch' && !wire) return;
    const id = wire ? source.dataset.nsId : source.dataset.memberKey;
    if (!id) return;
    const info = wire ? undefined : current.members.find(item => topologyMemberKey(item.member) === id);
    const blocked = current.blocked ? '这次不能运行，不能换分组' : current.readOnly ? '网络配置只读，不能换分组'
      : info?.locked ? `${info.label}不能移动：${plainText(info.locked)}` : undefined;
    dragRef.current = { source, pointer: e.pointerId, kind: wire ? 'wire' : 'account', id, blocked, x: e.clientX, y: e.clientY, started: false, dirty: false };
  };
  const onGraphClickCapture = (e: ReactMouseEvent<HTMLElement>) => {
    if (suppressClickRef.current && e.detail) {
      e.stopPropagation();
      e.preventDefault();
      suppressClickRef.current = false;
    }
  };

  // ---- 电流动效 ----
  const [motion, setMotion] = useState(() => !(typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches));
  const layout = view ? buildLayout(view, size.width || 1100, size.height || 700, localTypes, !!vmId, size.upright) : undefined;
  const previewNode = vmId && hoveredNode ? layout?.nodes.find(item => item.uid === hoveredNode) : undefined;
  const fit = vmId && layout && size.width && size.height ? Math.min(1, size.width / layout.W, size.height / layout.full) : 1;
  const engines = view ? engineTypes(view) : [];
  const trailId = 'trail' + useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const small = !!layout?.small;

  const animated = useRef(new WeakMap<SVGPathElement, string>());
  useEffect(() => {
    const root = stageRef.current?.querySelector<SVGSVGElement>('.lineboard');
    if (!root) return;
    if (!motion) {
      root.querySelectorAll('.flow').forEach(el => el.remove());
      animated.current = new WeakMap();
      return;
    }
    root.querySelectorAll('g.inactive .flow').forEach(el => el.remove());
    const now = root.getCurrentTime?.() ?? 0;
    root.querySelectorAll<SVGPathElement>('g.active > .track').forEach((path, index) => {
      const d = path.getAttribute('d') ?? '';
      const edge = path.parentElement!;
      if (animated.current.get(path) === small + d && edge.querySelector('.flow')) return;
      edge.querySelectorAll('.flow').forEach(el => el.remove());
      const len = path.getTotalLength?.() ?? 0;
      if (!len) return;
      const seconds = Math.max(.62, len / (small ? 69 : 121));
      const count = Math.max(1, Math.round(len / (small ? 102 : 173)));
      for (let i = 0; i < count; i++) {
        const start = now - ((.21 + index * .371 + i / count) % 1) * seconds;
        const time = `begin="${start.toFixed(3)}s" dur="${seconds.toFixed(3)}s" repeatCount="indefinite"`;
        edge.insertAdjacentHTML('beforeend', `<g class="flow" opacity="0"><animateMotion rotate="auto" path="${d}" ${time}/><animate attributeName="opacity" values="0;1;1;0" keyTimes="0;0.14;0.88;1" ${time}/><g transform="scale(${small ? .7 : 1})"><circle class="halo" r="7.5"/><circle class="spark" r="4.1"/><rect x="-15" y="-.9" width="14" height="1.8" rx=".9" fill="url(#${trailId})"/><circle class="core" r="2.55"/></g></g>`);
      }
      animated.current.set(path, small + d);
    });
  });

  const handleDeleteNode = (node: TopologyNode) => {
    if (viewRef.current?.namespaces.some(ns => ns.nodeId === node.id)) openEditor({ kind: 'node.remove', node });
    else void submitChanges([{ op: 'node.remove', id: node.id }], `已删除节点 ${node.name}`);
  };
  const handleDeleteSub = (sub: TopologySubscription) => {
    const nodes = new Set(viewRef.current?.nodes.filter(node => node.subscriptionId === sub.id).map(node => node.id));
    if (viewRef.current?.namespaces.some(ns => ns.nodeId && nodes.has(ns.nodeId))) openEditor({ kind: 'subscription.remove', sub });
    else void submitChanges([{ op: 'subscription.remove', id: sub.id }], `已删除订阅 ${sub.name}`);
  };
  const removeGroup = (ns: TopologyNamespace) => {
    void submitChanges([{ op: 'namespace.remove', id: ns.id }], `已删除 ${ns.name}`);
  };

  if (!activated) return null;

  const readOnly = !!view?.readOnly || !!vmId;
  const root = `nt-root nt-view${layout?.small ? ' is-small' : layout?.mid ? ' is-mid' : ''}${
    dragView ? ' dragging' : ''}${dragView?.denied ? ' is-denied' : ''}`;
  const targetClass = (kind: DragView['kind'], id: string, current: boolean) => {
    if (dragView?.kind !== kind || current) return '';
    return dragView.over === id ? ' available targeted' : ' available';
  };
  const dragged = dragView?.member ? view?.members.find(info => topologyMemberKey(info.member) === dragView.member) : undefined;

  const renderAccount = (member: LayoutMember) => {
    const { info } = member;
    const { label } = info;
    const locked = linesOnly ? true : info.locked;
    const key = topologyMemberKey(info.member);
    const direct = member.variant === 'direct';
    const unbindOnly = !!info.unbindOnly && info.namespaceId !== null;
    const unit = isBrowser(info) ? '页签' : '会话';
    const status = info.active > 0 ? '运行中' : '空闲';
    // 网络配置只读，锁定和“虚拟机里还不能运行”都与当前无关，不逐个写
    const why = readOnly && !info.missing ? undefined : info.unsupported ?? info.locked;
    const sub = why ? plainText(why) : !direct ? '' : vmId && !isDirect(info) ? '未选择出口' : readOnly ? groupLabelOf(info)
      : `${isDirect(info) ? '直连' : '还没选网络'} · ${groupLabelOf(info)}`;
    const content = (
      <>
        {!locked && <ProtoIcon name="grip" className="grip" />}
        {direct ? <AppLogo {...memberProps(info)} /> : <i className="led" />}
        <span className="who">
          <span className="mline"><span className="mname">{label}</span>{!locked && <ProtoIcon name="down" className="down" />}</span>
          {sub && <span className="sub">{sub}</span>}
        </span>
      </>
    );
    const shared = { 'data-member-key': key, title: sub ? `${label} · ${sub}` : label };
    return (
      <div
        key={key} data-account={key} style={boxStyle(member.x, member.y, member.w, member.h)}
        className={`account${direct ? '' : ' member'}${vmId && !direct && member.x !== layout?.ax ? ' inline-member' : ''}${info.active > 0 ? ' lit' : ''}${dragView?.member === key ? ' is-source' : ''}`}
      >
        {locked ? <div className="identity" {...shared}>{content}</div> : (
          <button
            type="button" id={`move-${member.index}`} {...shared} aria-haspopup="dialog"
            className={`identity${readOnly ? '' : ' can-drag'}`}
            aria-label={`${label}，${info.namespaceId === null ? '不在任何分组' : isDirect(info) ? '直连' : `在分组 ${namespaceName(view!, info.namespaceId)}`}，切换分组`}
            onClick={e => openPop({ kind: 'move', member: key, anchor: e.currentTarget })}
          >{content}</button>
        )}
        <span className="status"><i className="led" />{status}</span>
        <span className="sessions" title={`${status}，${info.active} 个${unit}`}><b>{info.active}</b> {unit}</span>
        {!linesOnly && unbindOnly && (
          <button
            type="button" id={`unbind-${member.index}`} className="mini" aria-label={`${label}，解除绑定`}
            onClick={() => { void submitChanges([{ op: 'bind', member: info.member, namespaceId: null }], `${label} 已解除绑定`); }}
          >解除绑定</button>
        )}
      </div>
    );
  };

  const renderFrame = (native: boolean) => {
    if (!layout || !view) return null;
    const waiting = view.members.filter(info => info.namespaceId === null && !info.unsupported).length;
    const directBad = view.namespaces.find(ns => ns.kind === 'direct' && (ns.state === 'blocked' || ns.state === 'fault'));
    const note = vmId ? '' : view.blocked ? '这次不能运行，不能联网' : native ? (readOnly ? '直接走本机网络' : directBad ? plainText(directBad.reason ?? '直连已断网')
      : waiting ? `${waiting} 个还没选网络` : '')
      : readOnly ? '网络配置只读'
        : view.vm.state !== 'running' ? '虚拟机没有运行，暂时不能联网' : '';
    const side = native ? 'native' : 'proxy';
    const pct = (view.vm.state === 'installing' || view.vm.state === 'starting') && view.vm.progress != null
      ? ` ${Math.round(clamp(0, view.vm.progress, 1) * 100)}%` : '';
    const vmText = `Linux VM · ${vmUnavailable(view.vm) ? '不可用' : vmStateLabel(view.vm)}${pct}`;
    return (
      <section
        key={side} aria-label={native ? (vmId ? '虚拟机直连' : '本机') : '代理'}
        className={`frame ${side}${dragView?.denied === side ? ' denied' : ''}`}
        style={boxStyle(0, native ? 0 : layout.proxyY, layout.fw, native ? layout.nativeH : layout.proxyH)}
      >
        <div className="heading">
          <ProtoIcon name={native ? 'terminal' : 'cube'} />
          <h2>{native ? (vmId ? '虚拟机直连' : '本机') : '代理'}</h2>
          {!native && !linesOnly && (
            <button
              type="button" className="system ntc-vm" aria-haspopup="dialog" aria-label={`虚拟机，${vmText}`}
              title={vmUnavailable(view.vm) ? vmUnavailableReason(view.vm) : view.vm.reason ? `${vmText} · ${view.vm.reason}` : vmText}
              onClick={e => openVm(e.currentTarget)}
            ><LinuxIcon /><span>{vmText}</span></button>
          )}
          {note && <span className="note" title={note}>{note}</span>}
          <span className="stats">
            <ProtoIcon name="pulse" /><strong>{native ? layout.nativeActive : layout.proxyActive}</strong> / {native ? layout.nativeTotal : layout.proxyTotal} 运行中
          </span>
          {!native && !readOnly && layout.groups.length > 0 && (
            <button
              type="button" id="create" className="mini" aria-label="新建分组"
              onClick={e => openEditor({ kind: 'namespace.create' }, e.currentTarget)}
            ><ProtoIcon name="plus" /><span>新建分组</span></button>
          )}
        </div>
      </section>
    );
  };

  const renderNode = (item: LayoutNode) => {
    const { node } = item;
    const owners = item.owners.map(n => view!.namespaces[n]);
    const current = dragView?.kind === 'wire' && owners.some(ns => ns.id === dragRef.current?.id);
    return (
      <Fragment key={`node:${item.uid}`}>
      {!layout!.small && <span className="eyebrow" style={boxStyle(item.x + item.w / 2, item.y - 9)}><ProtoIcon name="globe" />代理节点</span>}
      <button
        type="button" id={`node-${safeId(item.uid)}`} data-node={node.id} disabled={readOnly}
        className={`node${targetClass('wire', node.id, current)}`} aria-haspopup="dialog"
        onPointerEnter={vmId ? () => setHoveredNode(item.uid) : undefined}
        onPointerLeave={vmId ? () => setHoveredNode(undefined) : undefined}
        title={vmId ? undefined : `${node.name} · ${item.location} · ${node.protocol}`} aria-label={`${owners.map(ns => ns.name).join('、')}的节点 ${node.name}，换节点`}
        style={boxStyle(item.x, item.y, item.w, item.h)}
        onClick={e => openPop(owners.length === 1
          ? { kind: 'node', nsId: owners[0].id, anchor: e.currentTarget }
          : { kind: 'owners', nodeId: node.id, anchor: e.currentTarget })}
      >
        {item.place && <CityArt place={item.place} />}
        <span className="place">
          {item.place ? <Flag place={item.place} /> : <ProtoIcon name="globe" />}
          <span className="country">{item.location}</span>
          {!readOnly && <ProtoIcon name="down" className="down" />}
        </span>
        <span className="subline">{node.name} · {node.protocol}</span>
      </button>
      </Fragment>
    );
  };

  const renderGroup = (z: LayoutGroup) => {
    if (!layout || !view) return null;
    const { ns } = z;
    const present = new Set(z.types.map(type => type.key));
    const more = engines.filter(item => !present.has(item.key));
    // 虚拟机没运行或配置只读时，框标题已经写明不能用，这里不再写“正常”
    const state = readOnly || view.vm.state !== 'running' ? '' : ns.nodeId ? plainText(namespaceStateText(ns)) : '没有节点';
    return [
      <section
        key={`group:${ns.id}`} aria-label={`分组 ${ns.name}`} data-ns-id={ns.id}
        className={`group${dragView?.member && dragged && !onNativeSide(dragged) ? targetClass('account', ns.id, dragged.namespaceId === ns.id) : ''}`}
        style={boxStyle(layout.pad, z.y, layout.nsEnd - layout.pad, z.h)}
      >
        <div className="ns-title">
          <ProtoIcon name="ns" />
          <span className="ns-label">
            <span className="ns-name" title={ns.name}>{ns.name}</span>
            {state && <span className="ns-state" data-state={ns.state} title={state}>{state}</span>}
          </span>
          {!readOnly && <>
            {!linesOnly && more.length > 0 && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button type="button" className="mini" id={`add-${z.n}`} aria-label={`给 ${ns.name} 添加类型`}><ProtoIcon name="plus" /><span>添加类型</span></button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {more.map(item => (
                    <DropdownMenuItem key={item.key} onSelect={() => setLocalTypes(prev => ({ ...prev, [ns.id]: [...prev[ns.id] ?? [], item.key] }))}>
                      <span className="nt-type"><AppLogo {...memberProps(item.sample)} /></span>{item.label}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button type="button" className="mini" id={`more-${z.n}`} aria-label={`${ns.name}的更多操作`}><ProtoIcon name="more" /></button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem disabled={!!busy} onSelect={() => openEditor({ kind: 'namespace.rename', ns })}><Icon name="pencil" size={14} />重命名</DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem className="ntc-danger" disabled={!!busy} onSelect={() => removeGroup(ns)}><Icon name="trash" size={14} />删除分组</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </>}
        </div>
      </section>,
      ...z.types.map(type => (
        <div className={type.cap ? 'typebox' : 'typebox inline-type'} key={`type:${ns.id}:${type.key}`} style={boxStyle(type.x, type.y, type.w, type.height)}>
          <div className="typehead">
            <AppLogo {...memberProps(type.sample)} />
            <span className="tname">{type.label}</span>
            {!linesOnly && !readOnly && (
              <button
                type="button" className="mini" id={`pick-${z.n}-${safeId(type.key)}`} aria-label={`给 ${ns.name} 选择 ${type.label} 账号`}
                onClick={e => openDialog({ kind: 'pick', nsId: ns.id, groupKey: type.key, groupLabel: type.label }, e.currentTarget)}
              >选择账号</button>
            )}
          </div>
          {!type.members.length && <div className="blank" style={{ height: type.height - type.cap }}>还没选账号</div>}
        </div>
      )),
      ...z.rows.map(renderAccount),
      !z.types.length && <div key={`none:${ns.id}`} className="blank nt-slot is-text" style={boxStyle(layout.ax, z.top, layout.aw, z.len)}>还没有账号</div>,
      !z.place && (
        <button
          type="button" key={`free:${ns.id}`} id={`free-${z.n}`} className="blank nt-slot" disabled={readOnly} aria-haspopup="dialog"
          aria-label={`${ns.name}没有节点，选择节点`}
          style={boxStyle(layout.nodeX, z.cy - 24, layout.nodeW, 48)}
          onClick={e => openPop({ kind: 'node', nsId: ns.id, anchor: e.currentTarget })}
        >{readOnly ? '没有节点' : '选择节点'}</button>
      ),
      !layout.small && !readOnly && (
        <button
          type="button" key={`port:${ns.id}`} id={`port-${z.n}`} className="jack" data-ns-id={ns.id} aria-haspopup="dialog"
          title="拖到节点上，或点击选择节点" aria-label={`${ns.name}的连接点，选择节点`}
          style={boxStyle(layout.nsEnd, z.cy)}
          onClick={e => openPop({ kind: 'node', nsId: ns.id, anchor: e.currentTarget })}
        />
      ),
    ];
  };

  const popContent = ((): { label: string; body: ReactNode } | undefined => {
    if (!pop || !view) return undefined;
    const close = () => setPop(null);
    if (pop.kind === 'move') {
      const info = view.members.find(item => topologyMemberKey(item.member) === pop.member);
      if (!info) return undefined;
      const move = (to: string | null, message: string) => {
        close();
        if (info.namespaceId !== to) void submitChanges([{ op: 'bind', member: info.member, namespaceId: to }], message);
      };
      const groups = view.namespaces.filter(ns => ns.kind !== 'direct');
      const label = `“${info.label}”的分组`;
      return { label, body: (
        <ChoiceList
          title={label} empty="还没有分组" hint={info.directOnly}
          choices={[
            ...(readOnly ? [] : [{
              key: DIRECT_NAMESPACE_ID, label: '直连', desc: '用这台电脑的网络', pressed: isDirect(info),
              onSelect: () => move(DIRECT_NAMESPACE_ID, `${info.label} 已改为直连`),
            }]),
            ...(info.directOnly ? [] : groups.map(ns => ({
              key: ns.id, label: ns.name, desc: namespaceNodeText(view, ns), pressed: info.namespaceId === ns.id,
              onSelect: () => move(ns.id, `${info.label} 已移入 ${ns.name}`),
            }))),
          ]}
          foot={info.namespaceId !== null ? <><span /><Button variant="ghost" onClick={() => move(null, `已清除 ${info.label} 的网络设置`)}>清除网络设置</Button></>
            : groups.length || info.directOnly ? undefined : <Button variant="ghost" onClick={() => openEditor({ kind: 'namespace.create' }, pop.anchor)}><Icon name="plus" size={14} />新建分组</Button>}
        />
      ) };
    }
    if (pop.kind === 'owners') {
      return { label: '给哪个分组换节点', body: (
        <ChoiceList
          title="给哪个分组换节点"
          choices={view.namespaces.filter(ns => ns.nodeId === pop.nodeId).map(ns => ({
            key: ns.id, label: ns.name, desc: `${view.members.filter(info => info.namespaceId === ns.id).length} 个账号`,
            onSelect: () => setPop({ kind: 'node', nsId: ns.id, anchor: pop.anchor }),
          }))}
        />
      ) };
    }
    const ns = view.namespaces.find(item => item.id === pop.nsId);
    if (!ns) return undefined;
    return { label: `“${ns.name}”的节点`, body: (
      <NodeList
        nodes={view.nodes} subscriptions={view.subscriptions} usage={nodeUsage(view)} value={ns.nodeId} allowNone={!!ns.nodeId}
        onAdd={() => { close(); setAdding(total); }}
        onPick={nodeId => {
          close();
          if (nodeId === ns.nodeId) return;
          const node = view.nodes.find(item => item.id === nodeId);
          void submitChanges([{ op: 'namespace.node', id: ns.id, nodeId }], node ? `${ns.name} 已换到 ${node.name}` : `${ns.name} 不再使用节点`);
        }}
      />
    ) };
  })();

  const dialogContent = (() => {
    if (!view) return null;
    if (showReview && review && flow) {
      return (
        <ReviewContent
          view={view} review={review} plain={config} error={snapshot.error} flowMode={flow.mode} busy={busy}
          onCancel={cancelReview} onConfirm={() => { void confirmFlow(); }} onReplay={() => { void replayFlow(); }}
        />
      );
    }
    if (!uiDialog) return null;
    const close = () => setUiDialog(null);
    if (uiDialog.kind === 'pick') {
      const ns = view.namespaces.find(item => item.id === uiDialog.nsId);
      return ns && (
        <PickContent
          key={activeKey} view={view} ns={ns} groupKey={uiDialog.groupKey} error={snapshot.error}
          onCancel={close} onSubmit={(changes, message) => { close(); void submitChanges(changes, message); }}
        />
      );
    }
    if (uiDialog.kind === 'editor') {
      return (
        <EditorContent
          key={activeKey} editor={uiDialog.editor} view={view} plain={config} container={dialogRef}
          error={snapshot.error} busy={!!busy} onCancel={close}
          onSubmit={(change, message) => { close(); void submitChanges([change], message); }}
        />
      );
    }
    return (
      <VmContent
        vm={view.vm} sessions={view.vmSessions} hostName={view.hostName} readOnly={readOnly} busy={busy} error={snapshot.error}
        onAction={(action: VmAction) => { void model.run({ action }); }} onClose={close}
      />
    );
  })();

  const dialogCancel = (e: SyntheticEvent<HTMLDialogElement>) => {
    e.preventDefault();
    closeActiveDialog();
  };
  const dialogClick = (e: ReactMouseEvent<HTMLDialogElement>) => {
    if (e.target === e.currentTarget && !hits(e.currentTarget.getBoundingClientRect(), e.clientX, e.clientY)) closeActiveDialog();
  };
  const dialogKeyDown = (e: ReactKeyboardEvent<HTMLDialogElement>) => {
    // 弹窗里的节点选择框已经处理过这次按键
    if (e.defaultPrevented || e.key !== 'Escape') return;
    e.preventDefault();
    closeActiveDialog();
  };

  const vm = view && vmStatus(view);
  const vmButton = vm && (
    <Button variant="ghost" className="ntc-vm" aria-haspopup="dialog" onClick={e => openVm(e.currentTarget)}>
      <StatusDot tone={vm.tone} className={vm.busy ? 'is-busy' : ''} />{vm.text}
    </Button>
  );

  return (
    <div className="ntc" data-vm-fit={vmId || undefined} hidden={!active} ref={rootRef}>
      <header className="ntc-top">
        {config && <Button ref={backRef} variant="ghost" className="ntc-back" onClick={() => setPage('graph')}><Icon name="chevron-left" size={14} />返回拓扑图</Button>}
        {vmId && !config && <strong>网络拓扑</strong>}
        <span className="ntc-gap" />
        {config ? !linesOnly && vmButton : vmId ? (
          <Button size="sm" ref={gearRef} onClick={() => setPage('config')}>管理线路</Button>
        ) : (
          <IconButton ref={gearRef} aria-label="编辑配置" onClick={() => setPage('config')}><Icon name="settings" size={16} /></IconButton>
        )}
      </header>
      {config && (
        <ConfigPage linesOnly={linesOnly}
          view={view} focusMember={focusMember} busy={busy} testing={snapshot.testing} error={activeKey ? undefined : error}
          onSubmit={(changes, message) => { void submitChanges(changes, message); }}
          onTest={ids => { void model.testNodes(ids); }} onStopTest={model.stopTests}
          onRename={editor => openEditor(editor)} onPick={ns => openDialog({ kind: 'pick', nsId: ns.id })}
          onDeleteNode={handleDeleteNode} onDeleteSub={handleDeleteSub} onDeleteGroup={removeGroup}
          onOpenVm={openVm} onReload={() => { void model.reload(); }}
        />
      )}
      <div className={root} hidden={config}>
        <div className="nt-canvas" ref={canvasRef}>
          <section
            id="graph" ref={graphRef} aria-label="账号从哪个节点联网"
            onPointerDown={onGraphPointerDown} onClickCapture={onGraphClickCapture}
          >
            {!view ? (
              error ? (
                <div className="graph-state" role="alert"><span>{error}</span><Button onClick={() => { void model.reload(); }}>重试</Button></div>
              ) : <div className="graph-state" role="status">正在加载…</div>
            ) : layout && (
              <div className="nt-stage" ref={stageRef} style={vmId ? { height: layout.full, width: layout.W, transform: `translate(-50%, -50%) scale(${fit})` } : { height: layout.full }}>
                {renderFrame(true)}
                {layout.direct.map(renderAccount)}
                {layout.directText && !layout.small && (
                  <span className={`label${layout.nativeOn ? '' : ' idle'}`} style={boxStyle((layout.ar + layout.fw) / 2, layout.directCy - 10)}>直接连接</span>
                )}
                {!layout.direct.length && <div className="blank nt-slot is-text" style={boxStyle(layout.ax, layout.head, layout.aw, layout.nativeH - layout.head - (layout.small ? layout.pad : 23))}>没有账号</div>}
                {renderFrame(false)}
                {layout.groups.map(renderGroup)}
                {!layout.groups.length && (
                  <div className="blank nt-slot is-text nt-first" style={boxStyle(layout.ax, layout.proxyY + layout.head, layout.fw - 2 * layout.ax, 96)}>
                    <span>{view.blocked ? plainText(view.blocked) : vmId ? '还没有代理分组' : readOnly ? '网络配置当前只读。' : '还没有分组。新建一个并选好节点，放进去的账号就从这个节点联网。'}</span>
                    {!readOnly && <Button id="create" onClick={e => openEditor({ kind: 'namespace.create' }, e.currentTarget)}><Icon name="plus" size={14} />新建分组</Button>}
                  </div>
                )}
                {layout.nodes.map(renderNode)}
                <section className={vmId && layout.hy >= layout.proxyY + layout.proxyH ? 'host below' : 'host'} style={boxStyle(layout.hx, layout.hy, layout.hw)} aria-label="本地宿主机" title={view.hostName}>
                  <Computer active={layout.live} />
                  <div><h2>本地宿主机</h2><p><ProtoIcon name="globe" />共用出口</p></div>
                </section>
                <svg aria-hidden="true" className="lineboard" viewBox={`0 0 ${layout.W} ${layout.full}`}>
                  <defs><linearGradient id={trailId}><stop className="trail" stopOpacity="0" /><stop className="trail" offset="1" /></linearGradient></defs>
                  {layout.paths.map(path => (
                    <g key={path.id} data-edge={path.id} className={`${path.active ? 'active' : 'inactive'} is-${path.color}`}><path className="track" d={path.d} /></g>
                  ))}
                  {layout.pins.map((pin, index) => (
                    <g key={`pin:${index}`} className={`is-${pin.color}`} transform={`translate(${pin.x} ${pin.y})`}>
                      <circle className={`pin${pin.on ? ' on' : ''}`} r={pin.r} />
                      {pin.on && <circle className="pin-core" r={pin.r * .46} />}
                    </g>
                  ))}
                  {dragView?.wireD && <path className="wire-draft" d={dragView.wireD} />}
                </svg>
              </div>
            )}
            {previewNode && layout && <span role="tooltip" className={`nt-node-preview${previewNode.cy < layout.full / 2 ? ' is-bottom' : ''}`}>
              {previewNode.node.name} · {previewNode.node.protocol}
            </span>}
          </section>
        </div>
        {view && error && !activeKey && (
          <div className="graph-error" role="alert"><span>{error}</span><Button onClick={() => { void model.reload(); }}>重试</Button></div>
        )}
        {view && <footer className="foot">
          <span className="legend is-native"><i />直连</span>
          <span className="legend is-proxy"><i />代理</span>
          <span className="legend"><i />空闲</span>
          {!linesOnly && !readOnly && <span className="hint">点账号换分组或改直连，也可以拖到另一个分组；点节点换节点</span>}
          <label className="motion">电流动效<Switch size="sm" id="motion" aria-label="电流动效" checked={motion} onCheckedChange={setMotion} /></label>
        </footer>}
        {dragView?.kind === 'account' && (
          <div ref={ghostRef} className={`ghost${dragView.denied ? ' is-denied' : ''}`} style={{ left: dragView.x, top: dragView.y }}>
            {dragView.text}<small>{dragView.note}</small>
          </div>
        )}
      </div>

      {pop && popContent && <AnchorPanel anchor={pop.anchor} label={popContent.label} onClose={() => setPop(null)}>{popContent.body}</AnchorPanel>}
      {adding !== null && <AddNodeDialog busy={!!busy} onSubmit={changes => { void submitChanges(changes, '已添加'); }} onClose={() => setAdding(null)} />}

      {/* 弹窗和提示两页共用，不能放在会隐藏的拓扑图里 */}
      <div className="nt-root nt-layer">
        <dialog
          id="dialog" ref={dialogRef} className="dialog" aria-labelledby={activeKey ? 'dialogTitle' : undefined}
          onCancel={dialogCancel} onClick={dialogClick} onKeyDown={dialogKeyDown}
        >
          {activeKey && <>
            <div className="title-row">
              <h2 id="dialogTitle">{dialogTitle}</h2>
              <IconButton aria-label="关闭" onClick={closeActiveDialog}><Icon name="close" size={14} /></IconButton>
            </div>
            {dialogContent}
          </>}
        </dialog>
        <div role="status" aria-live="polite" id="toast">{toast ? <span>{toast}</span> : null}</div>
      </div>
    </div>
  );
}
