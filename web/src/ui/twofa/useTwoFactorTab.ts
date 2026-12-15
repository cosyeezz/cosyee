import type { HubTabContext } from '../vault/hub/VaultHub';
import { useDismiss } from '../sidebar/useDismiss';
import { copySecretWithClear } from '../../core/vault/memoStore';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import type { MailAccount } from '@cosyee/shared';
import { api } from '../../core/api';
import { copyText } from '../../core/browser';
import { defaultVaultMemoClient } from '../../core/vault/memoClient';
import { useTwoFaStore, type TwoFaClient } from '../../core/twofa/store';
import { generateTotp } from '../../core/twofa/totp';
import {
  buildRecursiveCounts,
  buildViewModel,
  getDescendantIds,
  sortBetween,
  type EntryViewItem,
  type GroupViewItem,
} from '../../core/twofa/tree';
import type {
  TwoFaCreateEntryInput,
  TwoFaData,
  TwoFaEntry,
  TwoFaGroup,
  TwoFaImportResult,
  TwoFaTag,
} from '../../core/twofa/types';
import type { TwoFaImportMethod } from './TwoFactorImport';
import type { AddMethod, ContextTarget } from './TwoFactorMenus';
import { useFlipList, useNavSlide } from './motion';
import { useTwoFaDrag, type DragKind, type DragResult } from './useTwoFaDrag';

const SETUP_CMD = '/cosyee:2fa 第一次使用，请帮我配置 2FA 同步';
/** 排序值步长：新增 / 追加 / 重排时的间距，给后续中点插入留足空间 */
const SORT_STEP = 1024;
/** 全局倒计时对应的标准周期 */
const STD_PERIOD = 30;

export interface TwoFactorOptions {
  /** 可选自定义数据源（用于 ?dev=2fa 调试页与单测） */
  client?: TwoFaClient;
  /** 是否订阅全局 WS 2fa.changed（默认 true） */
  subscribeSocket?: boolean;
  /** 可选初始固定时间戳（仅调试/截图演示用，例如展示最后 5 秒警示态） */
  fixedNowMs?: number;
  /** 可选初始分组 ID（仅调试/截图演示用） */
  initialGroupId?: string | null;
  /** 可选初始已复制条目的 ID（仅调试/截图演示用） */
  initialCopiedId?: string | null;
  /** 可选初始打开「添加方式」气泡（仅调试/截图演示用） */
  initialAddMenuOpen?: boolean;
  /** 可选注入邮箱账号列表（用于反显关联邮箱；未传时打开面板自动拉取） */
  mailAccounts?: MailAccount[];
  /** 嵌入保险箱时：该条目在保险箱里是否存有密码（2FA 条目与保险箱条目同 id） */
  hasPassword?: (id: string) => Promise<boolean>;
  /** 嵌入保险箱时：复制该条目的密码（宿主负责解锁与剪贴板清空） */
  onCopyPassword?: (id: string) => void;
}

type PanelMode =
  | { kind: 'list' }
  | { kind: 'add' }
  | { kind: 'edit'; entry: TwoFaEntry }
  | { kind: 'import'; method: TwoFaImportMethod };

type NavRow =
  | { kind: 'entry'; key: string; item: EntryViewItem }
  | { kind: 'group'; key: string; item: GroupViewItem };

/** 「＋」菜单里的导入类方式 → 导入视图的方式名 */
const IMPORT_METHOD_OF: Partial<Record<AddMethod, TwoFaImportMethod>> = {
  scan: 'scan',
  image: 'image',
  url: 'link',
  file: 'backup',
};

/** 乐观覆盖：拖动提交后、服务端回写前，本地先按新顺序 / 新归属显示 */
interface EntryOverride {
  sort?: number;
  groupId?: string | null;
}
interface GroupOverride {
  sort?: number;
  parentId?: string | null;
}

/** 把拖动后的新顺序按 id 套到列表上；缺失 / 多余时退回原列表，避免丢行 */
function applyOrder<T>(items: T[], idOf: (t: T) => string, order: string[] | null): T[] {
  if (!order) return items;
  const map = new Map(items.map((it) => [idOf(it), it] as const));
  const out: T[] = [];
  for (const id of order) {
    const it = map.get(id);
    if (it) out.push(it);
  }
  return out.length === items.length ? out : items;
}

/**
 * 计算一次拖动排序要写入的 sort。
 * 优先只改被拖项：取新邻居的中点（分组要求整数，向下取整）；
 * 中点落不进两邻居之间（间距耗尽 / 邻居同值）时，整段按 i*1024 重排，只写入值有变化的项。
 */
function planSorts(order: string[], id: string, sorts: Map<string, number>, integer: boolean): Array<[string, number]> {
  const idx = order.indexOf(id);
  if (idx < 0) return [];
  const prev = idx > 0 ? (sorts.get(order[idx - 1]!) ?? null) : null;
  const next = idx < order.length - 1 ? (sorts.get(order[idx + 1]!) ?? null) : null;
  let cand = sortBetween(prev, next);
  if (integer) cand = Math.floor(cand);
  const fits = (prev === null || cand > prev) && (next === null || cand < next);
  if (fits) return [[id, cand]];
  const out: Array<[string, number]> = [];
  order.forEach((x, i) => {
    const v = i * SORT_STEP;
    if (sorts.get(x) !== v) out.push([x, v]);
  });
  return out;
}

export function useTwoFactorTab(ctx: HubTabContext, {
  client,
  subscribeSocket = true,
  fixedNowMs,
  initialGroupId = null,
  initialCopiedId = null,
  initialAddMenuOpen = false,
  mailAccounts: mailAccountsProp,
  hasPassword: checkPassword,
  onCopyPassword: copyPassword,
}: TwoFactorOptions) {
  const { primaryRef: addRef, settingsRef: gearRef, registerActions, target, consumeTarget, gate, closeDrawer, backToList } = ctx;
  const { withUnlock } = gate;
  const open = !gate.locked;
  const inListRef = useRef(ctx.mobile && ctx.listShown);
  inListRef.current = ctx.mobile && ctx.listShown;
  const fromListRef = useRef(false);
  const backRef = useRef(backToList);
  backRef.current = backToList;
  const active = useRef(true);
  useLayoutEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  const panelRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const tagsRowRef = useRef<HTMLDivElement>(null);

  const [toast, setToast] = useState<string | null>(null);
  const toastTimer = useRef<number>(0);
  const flashToast = useCallback((msg: string) => {
    setToast(msg);
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 2200);
  }, []);

  useEffect(() => () => window.clearTimeout(toastTimer.current), []);

  const store = useTwoFaStore({
    open,
    withUnlock,
    client,
    subscribeSocket,
    onToast: flashToast,
  });
  const storeRef = useRef(store);
  storeRef.current = store;

  // 反查关联到 2FA 条目的邮箱账号
  const [fetchedMails, setFetchedMails] = useState<MailAccount[]>([]);
  useEffect(() => {
    if (!open || mailAccountsProp !== undefined || client) return;
    let cancelled = false;
    void api.mailAccounts().then(
      (list) => { if (!cancelled) setFetchedMails(list); },
      () => { /* 邮件模块未配置或不可用时静默忽略 */ },
    );
    return () => { cancelled = true; };
  }, [open, mailAccountsProp, client]);

  const mailByOtpId = useMemo(() => {
    const map = new Map<string, MailAccount[]>();
    const list = mailAccountsProp ?? fetchedMails;
    for (const a of list) {
      if (!a.otpItemId) continue;
      const arr = map.get(a.otpItemId);
      if (arr) arr.push(a);
      else map.set(a.otpItemId, [a]);
    }
    return map;
  }, [mailAccountsProp, fetchedMails]);

  // 导航与筛选状态
  const [mode, setMode] = useState<PanelMode>({ kind: 'list' });
  const [currentGroupId, setCurrentGroupId] = useState<string | null>(initialGroupId);
  const [navDir, setNavDir] = useState<-1 | 0 | 1>(0);
  const [query, setQuery] = useState('');
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [selection, setSelectedId] = useState<string | null>(null);

  const lookup = useCallback(async (id: string) => {
    const item = await withUnlock(() => defaultVaultMemoClient.getItem(id));
    const v = item.params['login.password'];
    return !!(v && typeof v === 'object' && (v as { has?: boolean }).has);
  }, [withUnlock]);
  const hasPassword = checkPassword ?? (client ? undefined : lookup);
  const onCopyPassword = copyPassword ?? (async (id: string) => {
    try {
      const value = await withUnlock(() => defaultVaultMemoClient.reveal(id, 'login.password'));
      if (active.current && value && await copySecretWithClear(value)) flashToast('已复制密码，30 秒后清空剪贴板');
    } catch {
      if (active.current) flashToast('复制密码失败');
    }
  });
  /** 展开条目是否在保险箱存有密码：undefined = 查询中 */
  const [pwdHas, setPwdHas] = useState<Record<string, boolean>>({});

  // 复制就地变形状态
  const [copiedId, setCopiedId] = useState<string | null>(initialCopiedId);
  const copiedTimer = useRef<number>(0);
  const [setupCopied, setSetupCopied] = useState(false);
  const setupTimer = useRef<number>(0);
  useEffect(() => () => {
    window.clearTimeout(copiedTimer.current);
    window.clearTimeout(setupTimer.current);
  }, []);

  // 附属菜单与弹窗状态
  const [manageOpen, setManageOpen] = useState(false);
  const [addOpen, setAddOpen] = useState(initialAddMenuOpen);
  const [ctxTarget, setCtxTarget] = useState<ContextTarget | null>(null);
  const [moveEntryTarget, setMoveEntryTarget] = useState<TwoFaEntry | null>(null);
  const [moveGroupTarget, setMoveGroupTarget] = useState<TwoFaGroup | null>(null);
  const [tagsEntryTarget, setTagsEntryTarget] = useState<TwoFaEntry | null>(null);
  const [deleteEntryTarget, setDeleteEntryTarget] = useState<TwoFaEntry | null>(null);
  const [deleteGroupTarget, setDeleteGroupTarget] = useState<TwoFaGroup | null>(null);
  const [createSubgroupParent, setCreateSubgroupParent] = useState<{ parentId: string | null } | null>(null);
  const [renameGroupTarget, setRenameGroupTarget] = useState<TwoFaGroup | null>(null);
  const [createTagOpen, setCreateTagOpen] = useState(false);
  const [tagManagerOpen, setTagManagerOpen] = useState(false);

  const enterFormMode = useCallback((next: Exclude<PanelMode, { kind: 'list' }>, fromList = inListRef.current) => {
    fromListRef.current = fromList;
    setMode(next);
    closeDrawer();
  }, [closeDrawer]);

  const leaveFormMode = useCallback(() => {
    setMode({ kind: 'list' });
    if (fromListRef.current) {
      fromListRef.current = false;
      backRef.current?.();
    }
  }, []);

  useLayoutEffect(() => registerActions({
    primary: () => setAddOpen(v => !v),
    settings: () => setManageOpen(v => !v),
    settingsOpen: manageOpen,
    onBack: () => {
      if (mode.kind !== 'list') {
        if (!fromListRef.current) {
          setMode({ kind: 'list' });
          return true;
        }
        fromListRef.current = false;
        setMode({ kind: 'list' });
      }
      return false;
    },
  }), [registerActions, manageOpen, mode.kind]);

  const hasSubOverlay =
    manageOpen ||
    addOpen ||
    !!ctxTarget ||
    !!moveEntryTarget ||
    !!moveGroupTarget ||
    !!tagsEntryTarget ||
    !!deleteEntryTarget ||
    !!deleteGroupTarget ||
    !!createSubgroupParent ||
    !!renameGroupTarget ||
    createTagOpen ||
    tagManagerOpen;

  // 打开面板时自动聚焦搜索框
  useEffect(() => {
    if (mode.kind === 'list') {
      const t = window.setTimeout(() => {
        searchRef.current?.focus({ preventScroll: true });
      }, 30);
      return () => window.clearTimeout(t);
    }
  }, [open, mode.kind]);

  // 定时计算 TOTP 验证码（每秒检查一次，仅在秒边界更新）
  const [codes, setCodes] = useState<Record<string, string>>({});
  const generatedAt = useRef(0);
  const [timeSlotKey, setTimeSlotKey] = useState(() =>
    Math.floor((fixedNowMs ?? Date.now()) / 1000),
  );

  useEffect(() => {
    if (!open) return;
    if (fixedNowMs !== undefined) {
      setTimeSlotKey(Math.floor(fixedNowMs / 1000));
      return;
    }
    const tick = () => setTimeSlotKey(Math.floor(Date.now() / 1000));
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [open, fixedNowMs]);

  useEffect(() => {
    if (!open || store.data.entries.length === 0) return;
    let alive = true;
    void Promise.all(
      store.data.entries.map(async (e) => {
        try {
          const code = await generateTotp(e, timeSlotKey);
          return [e.id, code] as const;
        } catch {
          return [e.id, '------'] as const;
        }
      }),
    ).then((pairs) => {
      if (!alive) return;
      const next: Record<string, string> = {};
      for (const [id, code] of pairs) next[id] = code;
      generatedAt.current = timeSlotKey;
      setCodes(next);
    });
    return () => { alive = false; };
  }, [open, store.data.entries, timeSlotKey]);

  // ───────── 乐观覆盖 + 串行更新队列（拖动排序 / 拖入分组） ─────────
  const [entryOv, setEntryOv] = useState<Record<string, EntryOverride>>({});
  const [groupOv, setGroupOv] = useState<Record<string, GroupOverride>>({});

  /** 合并了乐观覆盖的数据：视图模型与计数都基于它，拖完立刻就位，不等网络往返 */
  const data = useMemo<TwoFaData>(() => {
    const eKeys = Object.keys(entryOv);
    const gKeys = Object.keys(groupOv);
    if (eKeys.length === 0 && gKeys.length === 0) return store.data;
    return {
      ...store.data,
      entries: eKeys.length
        ? store.data.entries.map((e) => (entryOv[e.id] ? { ...e, ...entryOv[e.id] } : e))
        : store.data.entries,
      groups: gKeys.length
        ? store.data.groups.map((g) => (groupOv[g.id] ? { ...g, ...groupOv[g.id] } : g))
        : store.data.groups,
    };
  }, [store.data, entryOv, groupOv]);
  const selectedId = data.entries.find(e => e.id === selection)?.id ?? data.entries.find(e => e.pinned)?.id ?? data.entries[0]?.id;
  const dataRef = useRef(data);
  dataRef.current = data;
  const rawDataRef = useRef(store.data);
  rawDataRef.current = store.data;

  const queueRef = useRef<Promise<void>>(Promise.resolve());
  const versionsRef = useRef(new Map<string, number>());
  const pendingRef = useRef(new Map<string, number>());

  /** 把一次 PATCH 排进串行队列：逐个提交，版本号取「本地已知最新」避免自己和自己 409 */
  const queuePatch = useCallback(
    (kind: DragKind, id: string, patch: { sort?: number; groupId?: string | null; parentId?: string | null }) => {
      const key = `${kind}:${id}`;
      if (kind === 'entry') {
        setEntryOv((prev) => ({ ...prev, [id]: { ...prev[id], sort: patch.sort ?? prev[id]?.sort, ...(patch.groupId !== undefined ? { groupId: patch.groupId } : {}) } }));
      } else {
        setGroupOv((prev) => ({ ...prev, [id]: { ...prev[id], sort: patch.sort ?? prev[id]?.sort, ...(patch.parentId !== undefined ? { parentId: patch.parentId } : {}) } }));
      }
      pendingRef.current.set(key, (pendingRef.current.get(key) ?? 0) + 1);
      queueRef.current = queueRef.current.then(async () => {
        try {
          const raw = rawDataRef.current;
          const cur = kind === 'entry' ? raw.entries.find((e) => e.id === id) : raw.groups.find((g) => g.id === id);
          if (!cur) return;
          const version = Math.max(versionsRef.current.get(key) ?? 0, cur.version);
          const s = storeRef.current;
          const res =
            kind === 'entry'
              ? await s.updateEntry(id, {
                  version,
                  ...(patch.sort !== undefined ? { sort: patch.sort } : {}),
                  ...(patch.groupId !== undefined ? { groupId: patch.groupId } : {}),
                })
              : await s.updateGroup(id, {
                  version,
                  ...(patch.sort !== undefined ? { sort: patch.sort } : {}),
                  ...(patch.parentId !== undefined ? { parentId: patch.parentId } : {}),
                });
          const nv = (res as { version?: number } | undefined)?.version;
          if (typeof nv === 'number') versionsRef.current.set(key, nv);
        } catch {
          // 冲突 / 失败已由 store 提示并刷新；这里只需要让覆盖退场，回到服务端数据
        } finally {
          const left = (pendingRef.current.get(key) ?? 1) - 1;
          if (left <= 0) {
            pendingRef.current.delete(key);
            if (kind === 'entry') {
              setEntryOv((prev) => {
                if (!(id in prev)) return prev;
                const { [id]: _drop, ...rest } = prev;
                return rest;
              });
            } else {
              setGroupOv((prev) => {
                if (!(id in prev)) return prev;
                const { [id]: _drop, ...rest } = prev;
                return rest;
              });
            }
          } else {
            pendingRef.current.set(key, left);
          }
        }
      });
    },
    [],
  );

  // 视图模型
  const vm = useMemo(
    () => buildViewModel(data, currentGroupId, query, selectedTags),
    [data, currentGroupId, query, selectedTags],
  );

  const recursiveCounts = useMemo(
    () => buildRecursiveCounts(data.entries, data.groups),
    [data.entries, data.groups],
  );

  const tagMap = useMemo(() => {
    const m = new Map<string, TwoFaTag>();
    for (const t of store.data.tags) m.set(t.id, t);
    return m;
  }, [store.data.tags]);

  // ───────── 拖动 ─────────
  const dragEnabled = open && mode.kind === 'list' && vm.mode !== 'search' && !hasSubOverlay;

  const canDropInto = useCallback((kind: DragKind, id: string, groupId: string | null) => {
    const d = dataRef.current;
    if (kind === 'entry') {
      const e = d.entries.find((x) => x.id === id);
      return !!e && e.groupId !== groupId;
    }
    if (groupId === null) {
      const g = d.groups.find((x) => x.id === id);
      return !!g && g.parentId !== null;
    }
    const g = d.groups.find((x) => x.id === id);
    if (!g || g.parentId === groupId) return false;
    return !getDescendantIds(id, d.groups).has(groupId);
  }, []);

  const handleDragCommit = useCallback(
    (r: DragResult) => {
      const d = dataRef.current;
      const groupName = (gid: string | null) => (gid ? (d.groups.find((g) => g.id === gid)?.name ?? '分组') : '全部');
      if (r.type === 'reorder') {
        if (r.kind === 'entry') {
          const sorts = new Map(d.entries.map((e) => [e.id, e.sort] as const));
          for (const [id, sort] of planSorts(r.order, r.id, sorts, false)) queuePatch('entry', id, { sort });
        } else {
          const sorts = new Map(d.groups.map((g) => [g.id, g.sort] as const));
          for (const [id, sort] of planSorts(r.order, r.id, sorts, true)) queuePatch('group', id, { sort });
        }
        return;
      }
      // 拖入分组 / 面包屑：排到目标末尾
      const target = r.groupId;
      if (r.kind === 'entry') {
        const sibs = d.entries.filter((e) => e.groupId === target && e.id !== r.id);
        const sort = sibs.length ? Math.max(...sibs.map((e) => e.sort)) + SORT_STEP : 0;
        queuePatch('entry', r.id, { groupId: target, sort });
      } else {
        const sibs = d.groups.filter((g) => g.parentId === target && g.id !== r.id);
        const sort = sibs.length ? Math.max(...sibs.map((g) => g.sort)) + SORT_STEP : 0;
        queuePatch('group', r.id, { parentId: target, sort });
      }
      flashToast(`已移到「${groupName(target)}」`);
    },
    [flashToast, queuePatch],
  );

  const handleTapHold = useCallback((kind: DragKind, id: string, x: number, y: number) => {
    const d = dataRef.current;
    if (kind === 'entry') {
      const entry = d.entries.find((e) => e.id === id);
      if (entry) setCtxTarget({ kind: 'entry', entry, x, y });
    } else {
      const group = d.groups.find((g) => g.id === id);
      if (group) setCtxTarget({ kind: 'group', group, x, y });
    }
  }, []);

  const { drag, rowHandlers } = useTwoFaDrag({
    enabled: dragEnabled,
    panelRef,
    bodyRef: listRef,
    canDropInto,
    onCommit: handleDragCommit,
    onTapHold: handleTapHold,
  });

  /** 当前显示的各分区列表（拖动中按虚拟顺序排列，被拖项留在插入位置当占位） */
  const view = useMemo(() => {
    const ord = (section: string) => (drag && drag.section === section ? drag.order : null);
    if (vm.mode === 'search') return { pinned: [], groups: [], entries: vm.entries };
    if (vm.mode === 'root') {
      return {
        pinned: applyOrder(vm.pinned, (i) => i.entry.id, ord('pinned')),
        groups: applyOrder(vm.groups, (i) => i.group.id, ord('groups')),
        entries: applyOrder(vm.ungrouped, (i) => i.entry.id, ord('entries')),
      };
    }
    return {
      pinned: [],
      groups: applyOrder(vm.groups, (i) => i.group.id, ord('groups')),
      entries: applyOrder(vm.entries, (i) => i.entry.id, ord('entries')),
    };
  }, [vm, drag]);

  // 扁平键盘导航列表
  const navRows = useMemo<NavRow[]>(() => {
    if (vm.mode === 'search') {
      return view.entries.map((item) => ({ kind: 'entry', key: `s:${item.entry.id}`, item }));
    }
    const entryPrefix = vm.mode === 'root' ? 'u' : 'e';
    return [
      ...view.pinned.map((item): NavRow => ({ kind: 'entry', key: `p:${item.entry.id}`, item })),
      ...view.groups.map((item): NavRow => ({ kind: 'group', key: `g:${item.group.id}`, item })),
      ...view.entries.map((item): NavRow => ({ kind: 'entry', key: `${entryPrefix}:${item.entry.id}`, item })),
    ];
  }, [vm.mode, view]);

  // FLIP 顺序签名 & 进出分组滑动
  const orderSignature = useMemo(() => navRows.map((r) => r.key).join('|'), [navRows]);
  useFlipList(listRef, orderSignature);
  useNavSlide(stageRef, `${vm.mode}:${currentGroupId ?? 'root'}`, navDir);

  // 标签行左右渐隐遮罩状态
  const [tagFade, setTagFade] = useState({ left: false, right: false });
  const updateTagFade = useCallback(() => {
    const el = tagsRowRef.current;
    if (!el) return;
    const left = el.scrollLeft > 4;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 4;
    setTagFade((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
  }, []);

  useLayoutEffect(() => {
    updateTagFade();
    const el = tagsRowRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(updateTagFade);
    ro.observe(el);
    return () => ro.disconnect();
  }, [updateTagFade, store.data.tags.length, ctx.listShown]);

  // 进入/返回分组
  const enterGroup = useCallback((groupId: string) => {
    setNavDir(1);
    setCurrentGroupId(groupId);
    setActiveKey(null);
  }, []);

  const navigateBreadcrumb = useCallback((targetGroupId: string | null) => {
    if (targetGroupId === currentGroupId) return;
    setNavDir(-1);
    setCurrentGroupId(targetGroupId);
    setActiveKey(null);
  }, [currentGroupId]);

  const goUpOneLevel = useCallback(() => {
    if (vm.mode !== 'group') return false;
    const parentId = vm.breadcrumb.length >= 2 ? vm.breadcrumb[vm.breadcrumb.length - 2]!.id : null;
    setNavDir(-1);
    setCurrentGroupId(parentId);
    setActiveKey(null);
    return true;
  }, [vm]);

  // 复制验证码 + 记录使用次数
  const handleCopyEntry = useCallback(
    async (entry: TwoFaEntry) => {
      const now = Math.floor((fixedNowMs ?? Date.now()) / 1000);
      let code = Math.floor(now / entry.period) === Math.floor(generatedAt.current / entry.period) ? codes[entry.id] : undefined;
      if (!code || code === '------') {
        try {
          code = await generateTotp(entry, Math.floor((fixedNowMs ?? Date.now()) / 1000));
        } catch {
          flashToast('生成验证码失败');
          return;
        }
      }
      if (!active.current) return;
      const ok = await copyText(code);
      if (!active.current) return;
      if (!ok) {
        flashToast('复制失败，请手动复制');
        return;
      }
      setCopiedId(entry.id);
      window.clearTimeout(copiedTimer.current);
      copiedTimer.current = window.setTimeout(() => setCopiedId(null), 1300);
      void store.recordUsage(entry.id);
    },
    [codes, fixedNowMs, flashToast, store],
  );

  const selectEntry = (id: string) => {
    fromListRef.current = false;
    setSelectedId(id);
    setMode({ kind: 'list' });
    closeDrawer();
  };

  useEffect(() => {
    if (!store.loaded || target?.tab !== 'otp') return;
    consumeTarget(target.seq);
    const entry = data.entries.find(e => e.id === target.itemId);
    if (!entry) return;
    setQuery('');
    setSelectedTags([]);
    setCurrentGroupId(entry.groupId);
    setActiveKey(null);
    setSelectedId(entry.id);
    setMode({ kind: 'list' });
  }, [store.loaded, target, consumeTarget, data.entries]);

  useLayoutEffect(() => {
    if (!selectedId || !ctx.listShown) return;
    const id = selectedId;
    const timer = window.setTimeout(() => {
      const rows = listRef.current?.querySelectorAll<HTMLElement>('[data-row-key]');
      Array.from(rows ?? []).find(row => row.dataset.rowKey?.slice(2) === id)?.scrollIntoView?.({ block: 'nearest' });
    }, 0);
    return () => window.clearTimeout(timer);
  }, [selectedId, currentGroupId, ctx.listShown]);

  useEffect(() => {
    if (!selectedId || !hasPassword || selectedId in pwdHas) return;
    let alive = true;
    hasPassword(selectedId).then(
      (has) => alive && setPwdHas((m) => ({ ...m, [selectedId]: has })),
      () => alive && setPwdHas((m) => ({ ...m, [selectedId]: false })),
    );
    return () => {
      alive = false;
    };
  }, [selectedId, hasPassword, pwdHas]);

  // 复制未配置同步时的引导命令
  const handleCopySetupCmd = useCallback(async () => {
    const ok = await copyText(SETUP_CMD);
    if (!ok) {
      flashToast('复制失败');
      return;
    }
    setSetupCopied(true);
    window.clearTimeout(setupTimer.current);
    setupTimer.current = window.setTimeout(() => setSetupCopied(false), 2400);
    flashToast('已复制，粘贴到对话里发送');
  }, [flashToast]);

  // 键盘导航与 Esc 逐级返回
  useDismiss(mode.kind !== 'list' || !!query || !!selectedTags.length || vm.mode === 'group', panelRef, () => {
    if (mode.kind !== 'list') leaveFormMode();
    else if (query || selectedTags.length) {
      setQuery('');
      setSelectedTags([]);
    } else goUpOneLevel();
  }, { escOnly: true });

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (hasSubOverlay || e.defaultPrevented) return;
      if (!ctx.listShown || e.isComposing || (e.target instanceof Element && e.target.closest('button'))) return;
      if (mode.kind !== 'list') return;

      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        if (navRows.length === 0) return;
        e.preventDefault();
        const curIdx = navRows.findIndex((r) => r.key === activeKey);
        const nextIdx =
          curIdx < 0
            ? e.key === 'ArrowDown'
              ? 0
              : navRows.length - 1
            : (curIdx + (e.key === 'ArrowDown' ? 1 : navRows.length - 1)) % navRows.length;
        const nextKey = navRows[nextIdx]!.key;
        setActiveKey(nextKey);
        const el = listRef.current?.querySelector<HTMLElement>(`[data-row-key="${CSS.escape(nextKey)}"]`);
        el?.scrollIntoView({ block: 'nearest' });
      } else if (e.key === 'Enter') {
        const targetRow = navRows.find((r) => r.key === activeKey) ?? (query.trim() && navRows.length === 1 ? navRows[0] : undefined);
        if (!targetRow) return;
        e.preventDefault();
        if (targetRow.kind === 'group') enterGroup(targetRow.item.group.id);
        else void handleCopyEntry(targetRow.item.entry);
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, hasSubOverlay, mode.kind, query, selectedTags.length, ctx.listShown, navRows, activeKey, enterGroup, handleCopyEntry]);

  const handleSearchKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Backspace' && !query && currentGroupId !== null && selectedTags.length === 0) {
      e.preventDefault();
      goUpOneLevel();
    }
  };

  // 导入完成：汇总提示并回到列表
  const handleImportDone = (res: TwoFaImportResult) => {
    const parts: string[] = [];
    if (res.added > 0) parts.push(`导入 ${res.added} 条`);
    if (res.skipped > 0) parts.push(`跳过重复 ${res.skipped} 条`);
    if (res.unsupported > 0) parts.push(`不支持 ${res.unsupported} 条`);
    if (res.errors.length > 0) parts.push(res.errors[0]!);
    flashToast(parts.length ? parts.join('，') : '未发现可导入的验证码');
    leaveFormMode();
  };

  // 「＋」菜单选择
  const handleAddPick = (m: AddMethod) => {
    if (m === 'manual') {
      enterFormMode({ kind: 'add' });
    } else if (m === 'group') {
      setCreateSubgroupParent({ parentId: currentGroupId });
    } else {
      const method = IMPORT_METHOD_OF[m];
      if (method) enterFormMode({ kind: 'import', method });
    }
  };

  // 立即同步
  const handleSyncNow = async () => {
    try {
      const s = await store.syncNow();
      flashToast(s.lastError ? `同步失败：${s.lastError}` : '同步完成');
    } catch (ex) {
      flashToast(ex instanceof Error ? ex.message : '同步失败');
    }
  };

  // 置顶切换
  const handleTogglePin = async (entry: TwoFaEntry) => {
    try {
      await store.updateEntry(entry.id, { version: entry.version, pinned: !entry.pinned });
    } catch {
      // 409 已由 store 提示并刷新
    }
  };

  const openEntryContext = (entry: TwoFaEntry, e: ReactMouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setCtxTarget({ kind: 'entry', entry, x: e.clientX, y: e.clientY });
  };

  const openGroupContext = (group: TwoFaGroup, e: ReactMouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setCtxTarget({ kind: 'group', group, x: e.clientX, y: e.clientY });
  };

  const toggleFilterTag = (tagId: string) => {
    setSelectedTags((prev) => (prev.includes(tagId) ? prev.filter((x) => x !== tagId) : [...prev, tagId]));
  };

  const handleCreateOrEditSubmit = async (values: TwoFaCreateEntryInput) => {
    if (mode.kind === 'add') {
      await store.createEntry(values);
      flashToast('已添加验证码');
      leaveFormMode();
      return;
    }
    if (mode.kind === 'edit') {
      await store.updateEntry(mode.entry.id, { version: mode.entry.version, ...values });
      flashToast('已保存修改');
    }
    leaveFormMode();
  };

  const isEmptyVault = store.loaded && store.data.entries.length === 0 && store.data.groups.length === 0;
  const syncConfigured = store.data.sync.configured;
  const hasStdPeriod = store.data.entries.some((e) => e.period === STD_PERIOD);
  const noTags = store.data.tags.length === 0;
  const dragging = !!drag;
  return {
    showMemoPins: open && !client,
    panelRef, searchRef, stageRef, listRef, tagsRowRef, store, mailByOtpId, data, vm,
    tagMap, view, updateTagFade, enterGroup, navigateBreadcrumb, handleCopyEntry, selectEntry,
    handleCopySetupCmd, handleSearchKeyDown, handleSyncNow, openEntryContext, openGroupContext,
    toggleFilterTag, isEmptyVault, syncConfigured, hasStdPeriod, noTags, dragging, fixedNowMs, drag,
    rowHandlers, mode, setMode, enterFormMode, leaveFormMode, currentGroupId, query, setQuery, selectedTags, setSelectedTags,
    activeKey, setActiveKey, selectedId, copiedId, setupCopied, setAddOpen, setCtxTarget,
    setCreateSubgroupParent, setCreateTagOpen, codes, tagFade, flashToast, hasPassword, onCopyPassword,
    handleImportDone, handleTogglePin, handleCreateOrEditSubmit, pwdHas, setDeleteEntryTarget,
    dataRef, recursiveCounts, handleAddPick, gearRef, addRef, closeDrawer, toast, setCurrentGroupId,
    manageOpen, setManageOpen, addOpen, ctxTarget, moveEntryTarget, setMoveEntryTarget, moveGroupTarget,
    setMoveGroupTarget, tagsEntryTarget, setTagsEntryTarget, deleteEntryTarget, deleteGroupTarget,
    setDeleteGroupTarget, createSubgroupParent, renameGroupTarget, setRenameGroupTarget, createTagOpen,
    tagManagerOpen, setTagManagerOpen,
  };
}

export type TwoFactorState = ReturnType<typeof useTwoFactorTab>;
