import {
  Fragment, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore,
  type CSSProperties, type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type SyntheticEvent,
} from 'react';
import {
  topologyMemberKey,
  type TopologyChange, type TopologyMemberInfo, type TopologyNamespace, type TopologyNode,
  type TopologySubscription, type TopologyView,
} from '@cosyee/shared';
import { TopologyModel, namespaceName, requiresReview, type Review, type VmAction } from './topology';
import {
  AppLogo, CityArt, Computer, Flag, LinuxIcon, ProtoIcon,
} from './art';
import {
  buildLayout, engineTypes, groupKeyOf, groupLabelOf, isBrowser,
  type Layout, type LayoutGroup, type LayoutMember, type LayoutNode,
} from './layout';
import {
  EditorContent, editorTitle, ManageContent, MenuContent, PickContent, ReviewContent, VmContent,
  namespaceNodeText, namespaceStateText, vmCapsuleText, vmStateLabel,
  vmUnavailable, vmUnavailableReason, type EditorSpec, type MenuChoice, type MenuSpec,
} from './dialogs';
import { ConfigPage, vmStatus } from './ConfigPage';
import { Button, SegmentedControl, StatusDot } from '../../kit';
import { useDismiss } from '../../sidebar/useDismiss';
import './network-topology.css';
import './config-page.css';

type Tab = 'config' | 'graph';
const TAB_KEY = 'cosyee.topology.tab';

function savedTab(): Tab {
  try { return localStorage.getItem(TAB_KEY) === 'graph' ? 'graph' : 'config'; } catch { return 'config'; }
}

type FlowMode = 'checking' | 'auto' | 'review' | 'replaying' | 'confirming';

interface FlowState {
  changes: TopologyChange[];
  message: string;
  mode: FlowMode;
}

type UiDialog =
  | { kind: 'menu'; menu: MenuSpec }
  | { kind: 'pick'; nsIndex: number; groupKey: string; groupLabel: string }
  | { kind: 'editor'; editor: EditorSpec; returnToManage?: boolean }
  | { kind: 'manage' }
  | { kind: 'vm' };

interface DragView {
  started: boolean;
  kind: 'wire' | 'account';
  targetKeys: string[];
  overKey: string | null;
  ghostText?: string;
  ghostX?: number;
  ghostY?: number;
  wireD?: string;
}

interface DragSession {
  source: HTMLElement;
  pointer: number;
  kind: 'wire' | 'account';
  i: number;
  targets: HTMLElement[];
  targetKeys: string[];
  x: number;
  y: number;
  sx: number;
  sy: number;
  top: number;
  bottom: number;
  left: number;
  started: boolean;
  over: HTMLElement | null;
  event?: PointerEvent;
}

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
  switch (ui.kind) {
    case 'menu': return `menu:${ui.menu.title}:${ui.menu.choices.map(c => c.key).join(',')}`;
    case 'pick': return `pick:${ui.nsIndex}:${ui.groupKey}`;
    case 'editor': {
      const e = ui.editor;
      const id = e.kind === 'namespace.rename' ? e.ns.id
        : e.kind === 'node.rename' || e.kind === 'node.remove' ? e.node.id
          : e.kind === 'subscription.remove' ? e.sub.id : '';
      return `editor:${e.kind}:${id}`;
    }
    case 'manage': return 'manage';
    case 'vm': return 'vm';
  }
}

function dialogTitleFor(ui: UiDialog) {
  switch (ui.kind) {
    case 'menu': return ui.menu.title;
    case 'pick': return `选择账号 · ${ui.groupLabel}`;
    case 'editor': return editorTitle(ui.editor);
    case 'manage': return '接线管理';
    case 'vm': return 'Linux 虚拟机';
  }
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
  return {
    position: 'absolute', left: x, top: y,
    ...(w != null ? { width: w } : {}),
    ...(h != null ? { height: h } : {}),
  };
}

export function NetworkTopology({ active }: { active: boolean }) {
  const [model] = useState(() => new TopologyModel());
  const snapshot = useSyncExternalStore(model.subscribe, model.snapshot);
  const view = snapshot.view;
  const review = snapshot.review;
  const busy = snapshot.busy;
  const error = snapshot.error;

  const [tab, setTab] = useState<Tab>(savedTab);
  const plain = tab === 'config';
  const switchTab = (next: Tab) => {
    setTab(next);
    try { localStorage.setItem(TAB_KEY, next); } catch { /* 存不下就只在本次有效 */ }
  };

  const [activated, setActivated] = useState(active);
  useEffect(() => {
    if (active && !activated) setActivated(true);
  }, [active, activated]);
  useEffect(() => {
    if (!activated) return;
    return model.connect();
  }, [activated, model]);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  // ---- metrics / reflow ----
  const graphRef = useRef<HTMLElement>(null);
  const fallbackViewport = typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 1024;
  const [metrics, setMetrics] = useState({ width: 0, height: 0, viewport: fallbackViewport });
  const viewRef = useRef<TopologyView | undefined>(view);
  viewRef.current = view;
  const measure = useCallback(() => {
    const g = graphRef.current;
    if (!g) return;
    if (!g.clientWidth && !g.clientHeight) return;
    const prevHeight = g.style.height;
    g.style.height = '';
    const width = g.clientWidth;
    const height = g.clientHeight;
    g.style.height = prevHeight;
    const viewport = window.innerWidth || width || fallbackViewport;
    setMetrics(prev => (prev.width === width && prev.height === height && prev.viewport === viewport
      ? prev : { width, height, viewport }));
  }, [fallbackViewport]);
  useLayoutEffect(() => {
    if (activated) measure();
  }, [activated, active, tab, measure]);
  useEffect(() => {
    if (!activated) return;
    let frame = 0;
    const onResize = () => {
      caf(frame);
      frame = raf(() => measure());
    };
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      caf(frame);
    };
  }, [activated, measure]);
  useEffect(() => {
    if (!activated || view || !active) return;
    measure();
  }, [activated, view, active, measure]);
  useEffect(() => {
    if (!activated || typeof ResizeObserver === 'undefined') return;
    const g = graphRef.current;
    if (!g) return;
    let last = g.clientWidth;
    const observer = new ResizeObserver(() => {
      const node = graphRef.current;
      if (!node) return;
      const width = node.clientWidth;
      if (width > 0 && Math.abs(width - last) > 1) {
        last = width;
        measure();
      }
    });
    observer.observe(g);
    return () => observer.disconnect();
  }, [activated, measure]);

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

  const submitChanges = useCallback(async (changes: TopologyChange[], message: string) => {
    if (!changes.length) return;
    const current = model.snapshot();
    if (!current.view || current.busy) return;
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

  // ---- local engine type boxes ----
  const [localTypes, setLocalTypes] = useState<Record<string, string[]>>({});

  // ---- dialogs ----
  const [uiDialog, setUiDialog] = useState<UiDialog | null>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const menuAnchorRef = useRef<HTMLElement | null>(null);
  const ghostRef = useRef<HTMLDivElement>(null);
  const trailId = 'trail' + useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const showReview = !!view && !!review && !!flow &&
    (flow.mode === 'review' || flow.mode === 'replaying' || flow.mode === 'confirming');
  const activeKey = showReview ? 'review' : uiDialog ? uiDialogKey(uiDialog) : '';
  const dialogPop = !showReview && uiDialog?.kind === 'menu';
  const dialogTitle = showReview && review ? review.title : uiDialog ? dialogTitleFor(uiDialog) : '';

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

  const positionMenu = useCallback(() => {
    const d = dialogRef.current;
    const anchor = menuAnchorRef.current;
    if (!d || !d.open || !d.classList.contains('pop') || !anchor) return;
    const a = anchor.getBoundingClientRect();
    const w = d.offsetWidth;
    const h = d.offsetHeight;
    const x = clamp(9, a.left, window.innerWidth - w - 9);
    const y = a.bottom + h + 16 < window.innerHeight ? a.bottom + 7 : a.top - h - 7;
    d.style.left = `${x}px`;
    d.style.top = `${clamp(8, y, window.innerHeight - h - 8)}px`;
  }, []);

  const lastDialogKey = useRef('');
  useLayoutEffect(() => {
    const d = dialogRef.current;
    if (!d) return;
    if (!activeKey) {
      if (d.open) {
        if (typeof d.close === 'function') {
          try { d.close(); } catch { d.removeAttribute('open'); }
        } else d.removeAttribute('open');
      }
      d.removeAttribute('open');
      d.removeAttribute('style');
      lastDialogKey.current = '';
      const prev = previousFocusRef.current;
      previousFocusRef.current = null;
      if (prev && prev.isConnected) {
        try { prev.focus({ preventScroll: true }); } catch { /* ignore */ }
      }
      return;
    }
    if (!d.open) {
      if (typeof d.showModal === 'function') {
        try { d.showModal(); } catch { d.setAttribute('open', ''); }
      } else d.setAttribute('open', '');
    }
    if (lastDialogKey.current !== activeKey) {
      lastDialogKey.current = activeKey;
      if (dialogPop) {
        positionMenu();
        const target = d.querySelector<HTMLElement>('[aria-pressed="true"]') || d.querySelector<HTMLElement>('.choice');
        target?.focus({ preventScroll: true });
      } else if (uiDialog?.kind === 'editor' || uiDialog?.kind === 'pick') {
        const target = d.querySelector<HTMLElement>('input,.ntc-select') || d.querySelector<HTMLElement>('.choice');
        target?.focus({ preventScroll: true });
      } else {
        const target = d.querySelector<HTMLElement>('[aria-pressed="true"], .settings input');
        if (target) target.focus({ preventScroll: true });
      }
    }
  }, [activeKey, dialogPop, positionMenu, uiDialog?.kind]);

  useEffect(() => {
    if (!dialogPop) return;
    const onScroll = () => positionMenu();
    const onResize = () => positionMenu();
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onResize);
    };
  }, [dialogPop, activeKey, positionMenu]);

  const openMenu = useCallback((anchor: HTMLElement | null, title: string, choices: MenuChoice[], keepPrevious = false) => {
    clearToast();
    if (anchor && !keepPrevious) {
      menuAnchorRef.current = anchor;
      previousFocusRef.current = anchor;
    }
    setUiDialog({ kind: 'menu', menu: { title, choices } });
  }, [clearToast]);

  const openPick = useCallback((nsIndex: number, groupKey: string, groupLabel: string, anchor: HTMLElement) => {
    clearToast();
    menuAnchorRef.current = null;
    previousFocusRef.current = anchor;
    setUiDialog({ kind: 'pick', nsIndex, groupKey, groupLabel });
  }, [clearToast]);

  const openEditor = useCallback((editor: EditorSpec, anchor?: HTMLElement | null, returnToManage = false) => {
    clearToast();
    if (!returnToManage) {
      if (anchor) previousFocusRef.current = anchor;
      menuAnchorRef.current = null;
    }
    setUiDialog({ kind: 'editor', editor, returnToManage });
  }, [clearToast]);

  const openManage = useCallback((anchor: HTMLElement) => {
    clearToast();
    menuAnchorRef.current = null;
    previousFocusRef.current = anchor;
    setUiDialog({ kind: 'manage' });
  }, [clearToast]);

  const openVm = useCallback((anchor: HTMLElement) => {
    clearToast();
    menuAnchorRef.current = null;
    previousFocusRef.current = anchor;
    setUiDialog({ kind: 'vm' });
  }, [clearToast]);

  const openProxyMenu = useCallback((nsIndex: number, anchor: HTMLElement | null, keepPrevious = false) => {
    const current = model.snapshot().view;
    if (!current) return;
    const ns = current.namespaces[nsIndex];
    if (!ns) return;
    const choices: MenuChoice[] = [{
      key: 'none',
      label: '未接线',
      desc: '暂不连接',
      art: <ProtoIcon name="wire" />,
      pressed: ns.nodeId === null,
      onSelect: () => {
        if (ns.nodeId === null) { setUiDialog(null); return; }
        setUiDialog(null);
        void submitChanges([{ op: 'namespace.node', id: ns.id, nodeId: null }], `${ns.name} 已断开节点`);
      },
    }];
    for (const node of current.nodes) {
      const others = current.namespaces
        .filter(other => other.id !== ns.id && other.nodeId === node.id)
        .map(other => other.name).join('、');
      const owners = current.namespaces.filter(other => other.nodeId === node.id);
      const loc = owners.length ? nodePlaceText(node, owners) : nodePlaceText(node, []);
      const matched = placeKeyOf(node, owners);
      choices.push({
        key: `node:${node.id}`,
        label: node.name,
        desc: others || `${node.protocol}${loc && loc !== '未核验' ? ` · ${loc}` : ''}` || '暂不连接',
        art: matched ? <Flag place={matched} /> : <ProtoIcon name="globe" />,
        pressed: ns.nodeId === node.id,
        onSelect: () => {
          if (ns.nodeId === node.id) { setUiDialog(null); return; }
          setUiDialog(null);
          void submitChanges([{ op: 'namespace.node', id: ns.id, nodeId: node.id }], `${ns.name} 已连接 ${node.name}`);
        },
      });
    }
    choices.push({
      key: 'rename-ns',
      label: '重命名 Namespace',
      desc: ns.name,
      art: <ProtoIcon name="ns" />,
      onSelect: () => {
        clearToast();
        setUiDialog({ kind: 'editor', editor: { kind: 'namespace.rename', ns } });
      },
    });
    choices.push({
      key: 'remove-ns',
      label: '删除 Namespace',
      desc: '成员全部改为直连',
      art: <ProtoIcon name="close" />,
      onSelect: () => {
        setUiDialog(null);
        void submitChanges([{ op: 'namespace.remove', id: ns.id }], `已删除 ${ns.name}`);
      },
    });
    openMenu(anchor, `${ns.name} 的代理节点`, choices, keepPrevious);
  }, [clearToast, model, openMenu, submitChanges]);

  // ---- drag ----
  const dragRef = useRef<DragSession | null>(null);
  const dragFrame = useRef(0);
  const suppressClickRef = useRef(false);
  const [dragView, setDragView] = useState<DragView | null>(null);

  const finishDrag = useCallback((commit = false) => {
    const d = dragRef.current;
    if (!d) return;
    dragRef.current = null;
    caf(dragFrame.current);
    dragFrame.current = 0;
    setDragView(null);
    if (d.source.hasPointerCapture?.(d.pointer)) {
      try { d.source.releasePointerCapture(d.pointer); } catch { /* ignore */ }
    }
    if (!d.started) return;
    if (!commit || !d.over) return;
    const current = viewRef.current;
    if (!current) return;
    if (d.kind === 'account') {
      const n = Number(d.over.dataset.ns);
      const ns = current.namespaces[n];
      const info = current.members[d.i];
      if (!ns || !info || info.locked || info.namespaceId === ns.id) return;
      submitRef.current([{ op: 'bind', member: info.member, namespaceId: ns.id }], `${info.label} 已移入 ${ns.name}`);
    } else {
      const nodeId = d.over.dataset.node;
      const ns = current.namespaces[d.i];
      if (!ns || !nodeId || ns.nodeId === nodeId) return;
      const node = current.nodes.find(item => item.id === nodeId);
      submitRef.current(
        [{ op: 'namespace.node', id: ns.id, nodeId }],
        node ? `${ns.name} 已连接 ${node.name}` : `${ns.name} 已断开节点`,
      );
    }
  }, []);

  const previewDrag = useCallback(() => {
    const d = dragRef.current;
    if (!d || !d.started || !d.event) return;
    const { clientX: x, clientY: y } = d.event;
    d.over = null;
    let overKey: string | null = null;
    for (const target of d.targets) {
      const b = target.getBoundingClientRect();
      const hit = x >= b.left - 4 && x <= b.right + 4 && y >= b.top - 4 && y <= b.bottom + 4;
      if (!hit) continue;
      d.over = target;
      overKey = target.classList.contains('node')
        ? `node:${target.dataset.node}`
        : `group:${target.dataset.ns}`;
    }
    if (d.kind === 'account') {
      const width = ghostRef.current?.offsetWidth ?? 140;
      const ghostX = Math.min(window.innerWidth - width - 10, x + 14);
      const ghostY = Math.min(window.innerHeight - 48, y + 12);
      setDragView(prev => (prev ? { ...prev, overKey, ghostX, ghostY } : prev));
      return;
    }
    const target = d.over || d.targets[0];
    if (!target) return;
    const end = target.getBoundingClientRect();
    const x0 = d.sx;
    const y0 = d.sy;
    const x1 = d.over ? end.left : clamp(x0 + 2, x, end.left);
    const y1 = d.over ? (end.top + end.bottom) / 2 : clamp(d.top, y, d.bottom);
    const dx = (x1 - x0) * .6;
    const wireD = `M${x0 - d.left} ${y0 - d.top}C${x0 - d.left + dx} ${y0 - d.top} ${x1 - d.left - dx} ${y1 - d.top} ${x1 - d.left} ${y1 - d.top}`;
    setDragView(prev => (prev ? { ...prev, overKey, wireD } : prev));
  }, []);

  useEffect(() => {
    if (!activated) return;
    const resetSuppress = () => { suppressClickRef.current = false; };
    const onMove = (e: PointerEvent) => {
      const d = dragRef.current;
      if (!d || e.pointerId !== d.pointer) return;
      if (!d.started) {
        if (Math.hypot(e.clientX - d.x, e.clientY - d.y) < 6) return;
        if ((e.buttons !== undefined && !(e.buttons & 1)) || !d.source.isConnected) {
          finishDrag(false);
          return;
        }
        d.started = true;
        suppressClickRef.current = true;
        try { d.source.setPointerCapture(d.pointer); } catch { /* ignore */ }
        clearToast();
        const info = d.kind === 'account' ? viewRef.current?.members[d.i] : undefined;
        d.event = e;
        setDragView({
          started: true,
          kind: d.kind,
          targetKeys: d.targetKeys,
          overKey: null,
          ghostText: info?.label,
          ghostX: e.clientX,
          ghostY: e.clientY,
          wireD: '',
        });
      }
      d.event = e;
      caf(dragFrame.current);
      dragFrame.current = raf(() => previewDrag());
    };
    const onUp = (e: PointerEvent) => {
      const d = dragRef.current;
      if (!d || e.pointerId !== d.pointer) return;
      d.event = e;
      previewDrag();
      finishDrag(true);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') finishDrag(false);
    };
    const onCancel = () => finishDrag(false);
    window.addEventListener('pointerdown', resetSuppress, true);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('keydown', onKey);
    window.addEventListener('blur', onCancel);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('resize', onCancel);
    window.addEventListener('scroll', onCancel, { passive: true });
    return () => {
      window.removeEventListener('pointerdown', resetSuppress, true);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('blur', onCancel);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('resize', onCancel);
      window.removeEventListener('scroll', onCancel);
    };
  }, [activated, clearToast, finishDrag, previewDrag]);

  const onGraphPointerDown = (e: ReactPointerEvent<HTMLElement>) => {
    if (dragRef.current || (e.button != null && e.button !== 0) || e.isPrimary === false) return;
    const current = model.snapshot().view;
    if (!current || current.readOnly) return;
    const target = e.target as Element | null;
    const source = target?.closest<HTMLElement>('.jack,button.identity');
    if (!source) return;
    if (e.pointerType === 'touch' && !source.matches('.jack')) return;
    const wire = source.matches('.jack');
    const raw = Number(wire ? source.dataset.exit : source.dataset.move);
    if (!Number.isFinite(raw)) return;
    let currentNsIndex = -1;
    if (!wire) {
      const info = current.members[raw];
      if (!info || info.locked) return;
      currentNsIndex = current.namespaces.findIndex(ns => ns.id === info.namespaceId);
    } else if (!current.namespaces[raw]) return;
    const graph = graphRef.current;
    if (!graph) return;
    const targets = (wire
      ? Array.from(graph.querySelectorAll<HTMLElement>('.node'))
        .filter(el => el.dataset.node !== (current.namespaces[raw]?.nodeId ?? null))
      : Array.from(graph.querySelectorAll<HTMLElement>('.group'))
        .filter(el => Number(el.dataset.ns) !== currentNsIndex));
    if (!targets.length) return;
    const targetKeys = targets.map(el => (el.classList.contains('node')
      ? `node:${el.dataset.node}` : `group:${el.dataset.ns}`));
    const b = source.getBoundingClientRect();
    const r = graph.getBoundingClientRect();
    dragRef.current = {
      source, pointer: e.pointerId, kind: wire ? 'wire' : 'account', i: raw, targets, targetKeys,
      x: e.clientX, y: e.clientY, sx: b.left + b.width / 2, sy: b.top + b.height / 2,
      top: r.top, bottom: r.bottom, left: r.left, started: false, over: null,
    };
  };
  const onGraphClickCapture = (e: ReactMouseEvent<HTMLElement>) => {
    if (suppressClickRef.current && e.detail) {
      e.stopPropagation();
      e.preventDefault();
      suppressClickRef.current = false;
    }
  };

  // ---- motion toggle ----
  const [motion, setMotion] = useState(() => (
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? !window.matchMedia('(prefers-reduced-motion: reduce)').matches
      : true
  ));
  const customMotionRef = useRef(false);
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onChange = () => { if (!customMotionRef.current) setMotion(!media.matches); };
    if (typeof media.addEventListener === 'function') media.addEventListener('change', onChange);
    else if (typeof media.addListener === 'function') media.addListener(onChange);
    return () => {
      if (typeof media.removeEventListener === 'function') media.removeEventListener('change', onChange);
      else if (typeof media.removeListener === 'function') media.removeListener(onChange);
    };
  }, []);

  // ---- derived layout ----
  const W = metrics.width || 1100;
  const H = metrics.height || 700;
  const viewport = metrics.viewport || fallbackViewport;
  const layout: Layout | undefined = view
    ? buildLayout(view, W, H, viewport, localTypes)
    : undefined;
  const engines = view ? engineTypes(view) : [];

  const animated = useRef(new WeakMap<SVGPathElement, { d: string; mini: boolean; count: number }>());
  useEffect(() => {
    const g = graphRef.current;
    if (!g) return;
    if (!motion || !layout) {
      g.querySelectorAll('.flow').forEach(el => el.remove());
      return;
    }
    g.querySelectorAll('g.inactive .flow').forEach(el => el.remove());
    const root = g.querySelector<SVGSVGElement>('svg.lineboard');
    if (!root) return;
    const now = typeof (root as SVGSVGElement & { getCurrentTime?: () => number }).getCurrentTime === 'function'
      ? (root as SVGSVGElement & { getCurrentTime: () => number }).getCurrentTime()
      : 0;
    g.querySelectorAll<SVGPathElement>('g.active .track').forEach((path, index) => {
      const d = path.getAttribute('d');
      const edge = path.parentElement;
      if (!edge || !d) return;
      const previous = animated.current.get(path);
      if (previous?.d === d && previous.mini === layout.mini && edge.childElementCount === previous.count + 1) return;
      edge.querySelectorAll('.flow').forEach(el => el.remove());
      let len = 0;
      try {
        len = typeof (path as SVGPathElement & { getTotalLength?: () => number }).getTotalLength === 'function'
          ? (path as SVGPathElement & { getTotalLength: () => number }).getTotalLength() : 0;
      } catch {
        return;
      }
      if (!len) return;
      const seconds = Math.max(.62, len / (layout.mini ? 69 : 121));
      const count = Math.max(1, Math.round(len / (layout.mini ? 102 : 173)));
      const scale = layout.mini ? .7 : 1;
      for (let i = 0; i < count; i++) {
        const start = now - ((.21 + index * .371 + i / count) % 1) * seconds;
        const time = `begin="${start.toFixed(4)}s" dur="${seconds.toFixed(4)}s" repeatCount="indefinite"`;
        const snippet = `<g class="flow" opacity="0"><animateMotion rotate="auto" path="${d}" ${time}/><animate attributeName="opacity" values="0;1;1;0" keyTimes="0;0.14;0.88;1" ${time}/><g transform="scale(${scale})"><circle r="7.5" fill="var(--color)" opacity=".19"/><circle r="4.1" fill="var(--color)"/><rect x="-15" y="-.9" width="14" height="1.8" rx=".9" fill="url(#${trailId})"/><circle r="2.55" fill="white"/></g></g>`;
        edge.insertAdjacentHTML('beforeend', snippet);
      }
      animated.current.set(path, { d, mini: layout.mini, count });
    });
  });

  // ---- menu builders ----
  const openChooseGroup = (info: TopologyMemberInfo, index: number, anchor: HTMLElement) => {
    const current = model.snapshot().view;
    if (!current) return;
    const choices: MenuChoice[] = current.namespaces.map((ns, n) => {
      const count = current.members.filter(item => item.namespaceId === ns.id).length;
      return {
        key: `ns:${ns.id}`,
        label: ns.name,
        desc: `${namespaceNodeText(current, ns)} · ${count} 个成员`,
        art: <ProtoIcon name="ns" />,
        pressed: info.namespaceId === ns.id,
        onSelect: () => {
          if (info.namespaceId === ns.id) { setUiDialog(null); return; }
          setUiDialog(null);
          void submitChanges([{ op: 'bind', member: info.member, namespaceId: ns.id }], `${info.label} 已移入 ${ns.name}`);
        },
      };
    });
    openMenu(anchor, '切换 Namespace', choices);
  };

  const openAddType = (nsIndex: number, anchor: HTMLElement) => {
    const current = model.snapshot().view;
    if (!current) return;
    const ns = current.namespaces[nsIndex];
    if (!ns) return;
    const present = new Set(current.members.filter(info => info.namespaceId === ns.id).map(groupKeyOf));
    for (const key of localTypes[ns.id] ?? []) present.add(key);
    const choices: MenuChoice[] = engineTypes(current).filter(item => !present.has(item.key)).map(item => ({
      key: item.key,
      label: item.label,
      desc: '',
      art: <AppLogo {...memberProps(item.sample)} />,
      onSelect: () => {
        setLocalTypes(prev => {
          const list = prev[ns.id] ?? [];
          if (list.includes(item.key)) return prev;
          return { ...prev, [ns.id]: [...list, item.key] };
        });
        setUiDialog(null);
        notify(`已添加 ${item.label}`);
      },
    }));
    openMenu(anchor, '添加代理类型', choices);
  };

  const openNode = (node: LayoutNode, anchor: HTMLElement) => {
    const current = model.snapshot().view;
    if (!current) return;
    const owners = current.namespaces.map((_, index) => index)
      .filter(index => current.namespaces[index].nodeId === node.node.id);
    if (owners.length === 1) {
      openProxyMenu(owners[0], anchor);
      return;
    }
    const choices: MenuChoice[] = owners.map(n => {
      const ns = current.namespaces[n];
      const count = current.members.filter(info => info.namespaceId === ns.id).length;
      return {
        key: `ns:${ns.id}`,
        label: ns.name,
        desc: `${count} 个成员 · ${node.location}`,
        art: <ProtoIcon name="ns" />,
        onSelect: () => {
          openProxyMenu(n, anchor, true);
        },
      };
    });
    openMenu(anchor, '选择要改线的 Namespace', choices);
  };

  const handleEditorSubmit = (editorDialog: Extract<UiDialog, { kind: 'editor' }>, change: TopologyChange, message: string) => {
    if (editorDialog.returnToManage) setUiDialog({ kind: 'manage' });
    else setUiDialog(null);
    void submitChanges([change], message);
  };

  const handleDeleteNode = (node: TopologyNode) => {
    const current = model.snapshot().view;
    if (!current) return;
    const owners = current.namespaces.filter(ns => ns.nodeId === node.id);
    if (owners.length > 0) {
      openEditor({ kind: 'node.remove', node }, null, uiDialog?.kind === 'manage');
      return;
    }
    void submitChanges([{ op: 'node.remove', id: node.id }], `已删除节点 ${node.name}`);
  };

  const handleDeleteSub = (sub: TopologySubscription) => {
    const current = model.snapshot().view;
    if (!current) return;
    const owners = current.namespaces.filter(ns => {
      const node = current.nodes.find(item => item.id === ns.nodeId);
      return node?.subscriptionId === sub.id;
    });
    if (owners.length > 0) {
      openEditor({ kind: 'subscription.remove', sub }, null, uiDialog?.kind === 'manage');
      return;
    }
    void submitChanges([{ op: 'subscription.remove', id: sub.id }], `已删除订阅 ${sub.name}`);
  };

  if (!activated) return null;

  const graphStyle = layout ? ({
    '--rowH': `${layout.rowH}px`,
    '--titleH': `${layout.titleH}px`,
    height: `${layout.full}px`,
  } as CSSProperties) : undefined;

  const readOnly = !!view?.readOnly;

  const renderAccount = (member: LayoutMember) => {
    const info = member.info;
    const activeOn = info.active > 0;
    const browser = isBrowser(info);
    const label = info.label;
    const groupLabel = groupLabelOf(info);
    const locked = info.locked;
    const unbindOnly = !!info.unbindOnly && info.namespaceId !== null;
    const classes = `account ${member.variant === 'member' ? 'member' : ''} ${member.h < 86 ? 'dense' : ''} ${activeOn ? 'lit' : ''}`;
    const key = topologyMemberKey(info.member);
    const sessions = `${info.active} ${browser ? '页签' : '会话'}`;
    if (member.variant === 'direct') {
      const content = (
        <>
          <AppLogo {...memberProps(info)} />
          <span>
            <span className="name">{label}{!locked ? <ProtoIcon name="down" className="down" /> : null}</span>
            <span className={`address${locked && !info.unsupported ? ' err-text' : ''}`}>
              {locked && !info.unsupported ? `已锁定：${locked}` : groupLabel}
            </span>
          </span>
        </>
      );
      return (
        <div
          className={classes}
          key={key}
          data-account={key}
          data-member-key={key}
          style={boxStyle(member.x, member.y, member.w, member.h)}
        >
          {locked ? (
            <div className="identity" title={`${label} · ${info.unsupported ? '暂不支持' : '已锁定'}：${locked}`}>{content}</div>
          ) : (
            <button
              type="button"
              className="identity"
              id={`move-${member.index}`}
              data-move={member.index}
              data-member-key={key}
              aria-haspopup="dialog"
              aria-label={`${label}，当前属于 直连，切换 Namespace`}
              title={`${label} · 切换 Namespace`}
              onClick={e => openChooseGroup(info, member.index, e.currentTarget)}
            >{content}</button>
          )}
          <span className="status"><i className="led" />{activeOn ? '运行中' : '空闲'}</span>
          <span className="sessions" aria-label={`${label}，${sessions}`} title={sessions}>
            <b>{info.active}</b><span className="unit"> {browser ? '页签' : '会话'}</span>
          </span>
        </div>
      );
    }
    const identityContent = (
      <>
        <i className="led" />
        <span className="mname">{label}</span>
        {unbindOnly
          ? <span className="lock" title={locked || '仅允许解除绑定'}>解除绑定</span>
          : locked ? <span className="lock" title={locked}>{locked}</span> : <ProtoIcon name="down" className="down" />}
      </>
    );
    return (
      <div
        className={classes}
        key={key}
        data-account={key}
        data-member-key={key}
        data-ns={info.namespaceId ?? ''}
        style={boxStyle(member.x, member.y, member.w, member.h)}
      >
        {unbindOnly ? (
          <button
            type="button"
            className="identity"
            id={`unbind-${member.index}`}
            data-member-key={key}
            aria-label={`${label}，解除绑定`}
            title={`${label} · 解除绑定`}
            onClick={() => {
              void submitChanges(
                [{ op: 'bind', member: info.member, namespaceId: null }],
                `${info.label} 已改为直连`,
              );
            }}
          >{identityContent}</button>
        ) : locked ? (
          <div className="identity" title={`${label} · 已锁定：${locked}`}>{identityContent}</div>
        ) : (
          <button
            type="button"
            className="identity"
            id={`move-${member.index}`}
            data-move={member.index}
            data-member-key={key}
            aria-haspopup="dialog"
            aria-label={`${label}，当前属于 ${namespaceName(view!, info.namespaceId)}，切换 Namespace`}
            title={`${label} · 切换 Namespace`}
            onClick={e => openChooseGroup(info, member.index, e.currentTarget)}
          >{identityContent}</button>
        )}
        <span className="status"><i className="led" />{activeOn ? '运行中' : '空闲'}</span>
        <span className="sessions" aria-label={`${label}，${sessions}`} title={sessions}>
          <b>{info.active}</b><span className="unit"> {browser ? '页签' : '会话'}</span>
        </span>
      </div>
    );
  };

  const renderFrame = (native: boolean) => {
    if (!layout || !view) return null;
    const y = native ? 0 : layout.proxyY;
    const height = native ? layout.nativeH : layout.full - layout.proxyY;
    const activeCount = native ? layout.nativeActive : layout.proxyActive;
    const total = native ? layout.nativeTotal : layout.proxyTotal;
    const frameStyle = {
      ...boxStyle(0, y, layout.fw, height),
      '--pad': `${layout.pad}px`,
      '--headH': `${layout.head}px`,
    } as CSSProperties;
    const vm = view.vm;
    const vmText = vmCapsuleText(vm);
    const vmTitle = vmUnavailable(vm) ? vmUnavailableReason(vm)
      : vm.reason ? `${vmStateLabel(vm)} · ${vm.reason}` : vmStateLabel(vm);
    return (
      <div className={`frame ${native ? 'native' : 'proxy'}`} style={frameStyle} key={native ? 'native-frame' : 'proxy-frame'}>
        <div className="heading">
          <ProtoIcon name={native ? 'terminal' : 'cube'} />
          <h2>{native ? '原生模式' : '代理模式'}</h2>
          {!native ? (
            <>
              <button
                type="button"
                className="system row"
                aria-haspopup="dialog"
                aria-label={vmText}
                title={vmTitle}
                onClick={e => openVm(e.currentTarget)}
              >
                <LinuxIcon />
                <span>{vmText}</span>
              </button>
              <button
                type="button"
                className="create"
                id="create"
                disabled={readOnly}
                onClick={e => openEditor({ kind: 'namespace.create' }, e.currentTarget)}
              >＋ 新增 Namespace</button>
            </>
          ) : null}
          <span className="stats">
            <ProtoIcon name="pulse" />
            <span><strong>{activeCount}</strong> / {total}<span className="ext"> 运行中</span></span>
          </span>
        </div>
      </div>
    );
  };

  const renderNode = (item: LayoutNode) => {
    if (!view) return null;
    const node = item.node;
    const ownerNames = item.owners.map(n => view.namespaces[n]?.name).filter(Boolean).join(' 和 ');
    const owners = item.owners.map(n => view.namespaces[n]).filter(Boolean);
    const matched = item.place;
    return (
      <Fragment key={`node-wrap:${node.id}`}>
        <span className="eyebrow" style={boxStyle(item.x + item.w / 2, item.y - 10)}>
          <ProtoIcon name="globe" />{layout?.caption}
        </span>
        <button
          type="button"
          id={`node-${safeId(node.id)}`}
          className="node"
          data-node={node.id}
          disabled={readOnly}
          title={`${node.name}${item.location && item.location !== '未核验' ? ` · ${item.location}` : ''}，点击更换代理`}
          aria-label={`${ownerNames} 的代理节点 ${node.name}，点击更换`}
          aria-haspopup="dialog"
          style={boxStyle(item.x, item.y, item.w, item.h)}
          onClick={e => openNode(item, e.currentTarget)}
        >
          {matched ? <CityArt place={matched} /> : null}
          <span className="place">
            {matched ? <Flag place={matched} /> : <ProtoIcon name="globe" className="place-globe" />}
            <span className="country">
              {item.country}
              {item.city ? <span className="cityName"> · {item.city}</span> : null}
            </span>
            <ProtoIcon name="down" className="down" />
          </span>
          <span className="subline">{node.name} · {node.protocol}</span>
        </button>
      </Fragment>
    );
  };

  const dialogContent = (() => {
    if (showReview && review && flow && view) {
      return (
        <ReviewContent
          view={view}
          review={review}
          plain={plain}
          error={snapshot.error}
          flowMode={flow.mode}
          busy={busy}
          onCancel={cancelReview}
          onConfirm={() => { void confirmFlow(); }}
          onReplay={() => { void replayFlow(); }}
        />
      );
    }
    if (!uiDialog) return null;
    if (uiDialog.kind === 'menu') return <MenuContent menu={uiDialog.menu} />;
    if (!view) return null;
    if (uiDialog.kind === 'pick') {
      const ns = view.namespaces[uiDialog.nsIndex];
      if (!ns) return null;
      return (
        <PickContent
          key={activeKey}
          view={view}
          ns={ns}
          groupKey={uiDialog.groupKey}
          groupLabel={uiDialog.groupLabel}
          error={snapshot.error}
          onCancel={() => setUiDialog(null)}
          onSubmit={(changes, message) => { setUiDialog(null); void submitChanges(changes, message); }}
        />
      );
    }
    if (uiDialog.kind === 'editor') {
      return (
        <EditorContent
          key={activeKey}
          editor={uiDialog.editor}
          view={view}
          plain={plain}
          container={dialogRef}
          error={snapshot.error}
          busy={!!busy}
          onCancel={() => setUiDialog(uiDialog.returnToManage ? { kind: 'manage' } : null)}
          onSubmit={(change, message) => handleEditorSubmit(uiDialog, change, message)}
        />
      );
    }
    if (uiDialog.kind === 'manage') {
      return (
        <ManageContent
          view={view}
          busy={busy}
          error={snapshot.error}
          onOpenEditor={editor => openEditor(editor, null, true)}
          onDeleteNode={handleDeleteNode}
          onDeleteSub={handleDeleteSub}
          onTestNode={node => { void model.run({ nodeId: node.id }); }}
          onSubmitChanges={(changes, message) => { void submitChanges(changes, message); }}
          onOpenProxyMenu={(nsIndex, anchor) => openProxyMenu(nsIndex, anchor)}
          onClose={() => setUiDialog(null)}
        />
      );
    }
    if (uiDialog.kind === 'vm') {
      return (
        <VmContent
          vm={view.vm}
          hostName={view.hostName}
          readOnly={readOnly}
          busy={busy}
          error={snapshot.error}
          onAction={(action: VmAction) => { void model.run({ action }); }}
          onClose={() => setUiDialog(null)}
        />
      );
    }
    return null;
  })();

  const dialogCancel = (e: SyntheticEvent<HTMLDialogElement>) => {
    e.preventDefault();
    closeActiveDialog();
  };
  const dialogClick = (e: ReactMouseEvent<HTMLDialogElement>) => {
    if (e.target !== e.currentTarget) return;
    const b = e.currentTarget.getBoundingClientRect();
    if (e.clientX < b.left || e.clientX > b.right || e.clientY < b.top || e.clientY > b.bottom) {
      closeActiveDialog();
    }
  };
  const dialogKeyDown = (e: ReactKeyboardEvent<HTMLDialogElement>) => {
    // 弹窗里的节点选择框已经处理过这次按键
    if (e.defaultPrevented) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      closeActiveDialog();
      return;
    }
    if (!e.key.startsWith('Arrow')) return;
    const target = e.target as HTMLElement;
    const scope = target.closest<HTMLElement>('.seg,.choices');
    if (!scope) return;
    e.preventDefault();
    const all = Array.from(scope.querySelectorAll<HTMLButtonElement>('button'));
    if (!all.length) return;
    const index = all.indexOf(target as HTMLButtonElement);
    const dir = /Down|Right/.test(e.key) ? 1 : -1;
    all[(index + dir + all.length) % all.length]?.focus();
  };

  const vmBadge = view && vmStatus(view);

  const dragClass = (key: string) => {
    if (!dragView?.started || !dragView.targetKeys.includes(key)) return '';
    return dragView.overKey === key ? ' available targeted' : ' available';
  };

  return (
    <div className="ntc" hidden={!active}>
      <header className="ntc-top">
        <SegmentedControl
          aria-label="网络拓扑视图" value={tab} onChange={switchTab}
          items={[{ value: 'config', label: '配置' }, { value: 'graph', label: '拓扑图' }]}
        />
        <span className="ntc-gap" />
        {plain ? vmBadge && (
          <Button variant="ghost" className="ntc-vm" aria-haspopup="dialog" onClick={e => openVm(e.currentTarget)}>
            <StatusDot tone={vmBadge.tone} className={vmBadge.busy ? 'is-busy' : ''} />{vmBadge.text}
          </Button>
        ) : <Button id="manage" disabled={!view} onClick={e => openManage(e.currentTarget)}>接线管理</Button>}
      </header>
      {plain && (
        <ConfigPage
          view={view}
          busy={busy}
          testing={snapshot.testing}
          error={activeKey ? undefined : error}
          onSubmit={(changes, message) => { void submitChanges(changes, message); }}
          onTest={ids => { void model.testNodes(ids); }}
          onStopTest={model.stopTests}
          onRename={editor => openEditor(editor)}
          onDeleteNode={handleDeleteNode}
          onDeleteSub={handleDeleteSub}
          onOpenVm={openVm}
          onReload={() => { void model.reload(); }}
        />
      )}
    <div className={`nt-root${dragView?.started ? ' dragging' : ''}`} hidden={!active || plain}>
      <main>
        <div className="workspace inset">
          <section
            id="graph"
            ref={graphRef}
            aria-label="账号到本地宿主机的网络路径"
            style={graphStyle}
            onPointerDown={onGraphPointerDown}
            onClickCapture={onGraphClickCapture}
          >
            {!view ? (
              error ? (
                <div className="empty graph-state" role="alert">
                  <span>{error}</span>
                  <button type="button" className="action" onClick={() => { void model.reload(); }}>重试</button>
                </div>
              ) : (
                <div className="empty graph-state" role="status">正在加载网络拓扑…</div>
              )
            ) : layout ? (
              <>
                {renderFrame(false)}
                {renderFrame(true)}
                {layout.direct.map(member => renderAccount(member))}
                <span
                  className={`label ${layout.nativeOn ? '' : 'idle'}`}
                  style={boxStyle((layout.ar + layout.fw) / 2, layout.directCy - 10)}
                >{layout.mini ? '直连' : '直接连接'}</span>

                {layout.groups.map(z => {
                  const groupClass = `group${dragClass(`group:${z.n}`)}`;
                  const availableTypes = typesForGroup(z, view, engines, localTypes);
                  return (
                    <Fragment key={`group-block:${z.ns.id}`}>
                      {z.types.map(type => (
                        <div
                          className="typebox"
                          key={`typebox:${z.ns.id}:${type.key}`}
                          style={boxStyle(type.x, type.y, type.w, type.height)}
                        >
                          <div className="typehead" style={{ height: type.cap }}>
                            <AppLogo {...memberProps(type.sample)} />
                            <span className="tname">{type.label}</span>
                            <button
                              type="button"
                              className="pick"
                              id={`pick-${z.n}-${safeId(type.label)}`}
                              data-pick={type.label}
                              data-group={z.n}
                              data-key={type.key}
                              disabled={readOnly}
                              onClick={e => openPick(z.n, type.key, type.label, e.currentTarget)}
                            >选择账号</button>
                          </div>
                          {type.members.length === 0 ? (
                            <div className="blank" style={{ height: type.height - type.cap }}>未选择账号</div>
                          ) : null}
                        </div>
                      ))}
                      {!layout.small ? (
                        <button
                          type="button"
                          id={`port-${z.n}`}
                          className="jack"
                          data-exit={z.n}
                          disabled={readOnly}
                          style={boxStyle(layout.nsEnd, z.cy)}
                          title="拖到代理节点接线，或点击选择节点"
                          aria-label={`${z.ns.name} 的接线端口，点击选择节点`}
                          aria-haspopup="dialog"
                          onClick={e => openProxyMenu(z.n, e.currentTarget)}
                        />
                      ) : null}
                      <div
                        className={groupClass}
                        data-ns={z.n}
                        data-ns-id={z.ns.id}
                        style={boxStyle(layout.pad, z.y, layout.nsEnd - layout.pad, z.h)}
                      >
                        <div className="ns-title">
                          <ProtoIcon name="ns" />
                          <span title={z.ns.name}>
                            <span className="ns-name">{z.ns.name}</span>
                            <span className="ns-state" data-state={z.ns.state} title={z.ns.reason || z.ns.state}>
                              {namespaceStateText(z.ns)}
                            </span>
                          </span>
                          {availableTypes.length > 0 ? (
                            <button
                              type="button"
                              className="add"
                              id={`add-${z.n}`}
                              data-add={z.n}
                              disabled={readOnly}
                              onClick={e => openAddType(z.n, e.currentTarget)}
                            >添加代理类型</button>
                          ) : null}
                          <button
                            type="button"
                            id={`exit-${z.n}`}
                            className="assign"
                            data-exit={z.n}
                            disabled={readOnly}
                            title={`更换 ${z.ns.name} 的代理节点`}
                            aria-haspopup="dialog"
                            aria-label={`更换 ${z.ns.name} 的代理节点`}
                            onClick={e => openProxyMenu(z.n, e.currentTarget)}
                          >
                            <ProtoIcon name="wire" /><span>接线</span>
                          </button>
                        </div>
                      </div>
                      {z.rows.map(row => renderAccount(row))}
                      {z.types.length === 0 ? (
                        <div
                          className="blank"
                          style={{ ...boxStyle(layout.ax, z.top, layout.aw, z.len) }}
                        >暂无代理类型</div>
                      ) : null}
                      {!z.place ? (
                        <button
                          type="button"
                          className="blank"
                          data-exit={z.n}
                          id={`free-${z.n}`}
                          disabled={readOnly}
                          style={boxStyle(layout.nodeX, z.cy - 24, layout.nodeW, 48)}
                          onClick={e => openProxyMenu(z.n, e.currentTarget)}
                        >未接线</button>
                      ) : null}
                    </Fragment>
                  );
                })}

                {layout.nodes.map(item => renderNode(item))}

                <section
                  className="host"
                  style={boxStyle(layout.hx, layout.jy - layout.hw * .602, layout.hw)}
                  aria-label="本地宿主机，原生与代理模式共用一个出口"
                >
                  <Computer active={layout.live} />
                  <h2>{layout.mini ? <>本地<br />宿主机</> : '本地宿主机'}</h2>
                  <p><ProtoIcon name="globe" />共用出口</p>
                </section>

                <svg
                  aria-hidden="true"
                  className="lineboard"
                  viewBox={`0 0 ${layout.W} ${layout.full}`}
                >
                  <defs>
                    <linearGradient id={trailId}>
                      <stop stopColor="white" stopOpacity="0" />
                      <stop offset="1" stopColor="white" />
                    </linearGradient>
                  </defs>
                  {layout.paths.map(path => (
                    <g
                      key={path.id}
                      data-edge={path.id}
                      className={path.active ? 'active' : 'inactive'}
                      style={{ '--color': `var(--${path.color})` } as CSSProperties}
                    >
                      <path className="track" d={path.d} />
                    </g>
                  ))}
                  {layout.pins.map((pin, index) => {
                    const color = pin.on ? `var(--${pin.color})` : 'var(--off)';
                    return (
                      <g key={`pin:${index}`} transform={`translate(${pin.x} ${pin.y})`}>
                        <circle r={pin.r} fill="var(--surface)" stroke={color} strokeWidth={layout.mini ? 1.45 : 1.9} />
                        {pin.on ? <circle fill={color} r={pin.r * .46} /> : null}
                      </g>
                    );
                  })}
                  {dragView?.started && dragView.kind === 'wire' && dragView.wireD ? (
                    <path
                      d={dragView.wireD}
                      style={{ stroke: 'var(--violet)', fill: 'none', strokeWidth: 2.8, strokeDasharray: '5 5', strokeLinecap: 'round' }}
                    />
                  ) : null}
                </svg>

                {dragView?.started && dragView.kind === 'account' ? (
                  <div
                    ref={ghostRef}
                    className="ghost"
                    style={{ left: dragView.ghostX ?? 0, top: dragView.ghostY ?? 0 }}
                  >
                    <ProtoIcon name="ns" />{dragView.ghostText}
                  </div>
                ) : null}

                {error && !activeKey ? (
                  <div className="empty graph-state graph-error" role="alert">
                    <span>{error}</span>
                    <button type="button" className="action" onClick={() => { void model.reload(); }}>重试</button>
                  </div>
                ) : null}
              </>
            ) : null}
          </section>
          <footer className="foot">
            <div className="legends">
              <span><i className="line" style={{ color: 'var(--blue)' }} />原生直连</span>
              <span><i className="line" style={{ color: 'var(--violet)' }} />代理转发</span>
              <span><i className="line" style={{ color: 'var(--off)' }} />空闲</span>
            </div>
            <div className="hint row"><ProtoIcon name="pointer" />点击账号切换 Namespace，拖动端口或点击节点改线</div>
            <button
              type="button"
              className="motion"
              id="motion"
              role="switch"
              aria-label="电流动效"
              aria-checked={motion}
              onClick={() => { customMotionRef.current = true; setMotion(value => !value); }}
            >
              <span>电流<span className="wide">动效</span></span><i className="switch" />
            </button>
          </footer>
        </div>
      </main>
    </div>

    {/* 弹窗和提示两个页签共用，不能放在会隐藏的拓扑图里 */}
    <div className={`nt-root nt-layer${plain ? ' is-plain' : ''}`}>
      <dialog
        id="dialog"
        ref={dialogRef}
        className={`dialog${dialogPop ? ' pop' : ''}`}
        aria-labelledby={activeKey ? 'dialogTitle' : undefined}
        onCancel={dialogCancel}
        onClick={dialogClick}
        onKeyDown={dialogKeyDown}
      >
        {activeKey ? (
          <>
            <div className="title-row">
              <h2 id="dialogTitle">{dialogTitle}</h2>
              <button
                type="button"
                className="square"
                aria-label="关闭"
                title="关闭"
                onClick={closeActiveDialog}
              ><ProtoIcon name="close" /></button>
            </div>
            {dialogContent}
          </>
        ) : null}
      </dialog>

      <div role="status" aria-live="polite" id="toast">
        {toast ? <span>{toast}</span> : null}
      </div>
    </div>
    </div>
  );
}

function placeKeyOf(node: TopologyNode, owners: TopologyNamespace[]) {
  const raw = node.exit?.country?.trim() || owners.map(ns => ns.exit?.country?.trim()).find(Boolean) || '';
  const upper = raw.toUpperCase();
  return upper === 'US' ? 'us' as const : upper === 'JP' ? 'jp' as const : upper === 'SG' ? 'sg' as const : undefined;
}

function typesForGroup(
  z: LayoutGroup,
  view: TopologyView,
  engines: ReturnType<typeof engineTypes>,
  localTypes: Record<string, string[]>,
) {
  const existing = new Set(z.types.map(type => type.key));
  const list = engines.filter(item => !existing.has(item.key));
  for (const key of localTypes[z.ns.id] ?? []) {
    if (!existing.has(key) && !list.some(item => item.key === key)) {
      const meta = engines.find(item => item.key === key);
      if (meta) list.push(meta);
    }
  }
  return list;
}

function nodePlaceText(node: TopologyNode, owners: TopologyNamespace[]) {
  const rawCountry = node.exit?.country?.trim() || owners.map(ns => ns.exit?.country?.trim()).find(Boolean) || '';
  const rawCity = node.exit?.city?.trim() || owners.map(ns => ns.exit?.city?.trim()).find(Boolean) || '';
  const key = rawCountry.toUpperCase();
  const country = key === 'US' ? '美国' : key === 'JP' ? '日本' : key === 'SG' ? '新加坡' : (rawCountry || '未核验');
  return country + (rawCity ? ` · ${rawCity}` : '');
}
