import type { DesignBoardData, DesignBoardItem } from '@cosyee/shared';

export interface ItemLocation {
  item: DesignBoardItem;
  parentId: string | null;
  slotKey: string | null;
  index: number;
  zone: string;
}

export type SlotKeysResolver = (type: string) => string[];

const DEFAULT_SLOT_KEYS = ['items', 'aside'];

function resolveSlots(item: DesignBoardItem, slotKeysOf?: SlotKeysResolver): string[] {
  if (slotKeysOf) return slotKeysOf(item.type);
  const keys: string[] = [];
  for (const k of DEFAULT_SLOT_KEYS) {
    if (Array.isArray(item.props?.[k])) keys.push(k);
  }
  return keys;
}

let idSeq = 1;
export function genBoardId(type: string): string {
  const rand = Math.random().toString(36).slice(2, 6);
  return `${type.toLowerCase()}-${Date.now().toString(36).slice(-4)}-${idSeq++}-${rand}`;
}

export function findItemLocation(
  data: DesignBoardData,
  id: string,
  slotKeysOf?: SlotKeysResolver,
): ItemLocation | null {
  const walk = (
    list: DesignBoardItem[],
    parentId: string | null,
    slotKey: string | null,
  ): ItemLocation | null => {
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      const zone = parentId && slotKey ? `${parentId}:${slotKey}` : 'root:default-zone';
      if (item.props?.id === id) {
        return { item, parentId, slotKey, index: i, zone };
      }
      for (const sk of resolveSlots(item, slotKeysOf)) {
        const sub = item.props?.[sk];
        if (Array.isArray(sub)) {
          const hit = walk(sub as DesignBoardItem[], item.props.id, sk);
          if (hit) return hit;
        }
      }
    }
    return null;
  };
  return walk(data.content ?? [], null, null);
}

export function findItemById(
  data: DesignBoardData,
  id: string,
  slotKeysOf?: SlotKeysResolver,
): DesignBoardItem | null {
  return findItemLocation(data, id, slotKeysOf)?.item ?? null;
}

function mapItems(
  list: DesignBoardItem[],
  fn: (item: DesignBoardItem) => DesignBoardItem,
  slotKeysOf?: SlotKeysResolver,
): DesignBoardItem[] {
  return list.map((raw) => {
    let next = fn(raw);
    const slots = resolveSlots(next, slotKeysOf);
    if (slots.length > 0) {
      let changed = false;
      const nextProps = { ...next.props };
      for (const sk of slots) {
        const sub = next.props?.[sk];
        if (Array.isArray(sub)) {
          const mapped = mapItems(sub as DesignBoardItem[], fn, slotKeysOf);
          nextProps[sk] = mapped;
          changed = true;
        }
      }
      if (changed) next = { ...next, props: nextProps };
    }
    return next;
  });
}

export function updateItemProps(
  data: DesignBoardData,
  id: string,
  patch: Record<string, unknown>,
  slotKeysOf?: SlotKeysResolver,
): DesignBoardData {
  return {
    ...data,
    content: mapItems(
      data.content ?? [],
      (item) =>
        item.props?.id === id ? { ...item, props: { ...item.props, ...patch } } : item,
      slotKeysOf,
    ),
  };
}

function filterItems(
  list: DesignBoardItem[],
  id: string,
  slotKeysOf?: SlotKeysResolver,
): DesignBoardItem[] {
  const out: DesignBoardItem[] = [];
  for (const item of list) {
    if (item.props?.id === id) continue;
    const slots = resolveSlots(item, slotKeysOf);
    if (slots.length > 0) {
      const nextProps = { ...item.props };
      for (const sk of slots) {
        const sub = item.props?.[sk];
        if (Array.isArray(sub)) {
          nextProps[sk] = filterItems(sub as DesignBoardItem[], id, slotKeysOf);
        }
      }
      out.push({ ...item, props: nextProps });
    } else {
      out.push(item);
    }
  }
  return out;
}

export function removeItemById(
  data: DesignBoardData,
  id: string,
  slotKeysOf?: SlotKeysResolver,
): DesignBoardData {
  return {
    ...data,
    content: filterItems(data.content ?? [], id, slotKeysOf),
  };
}

export function insertItemInto(
  data: DesignBoardData,
  parentId: string | null,
  slotKey: string,
  item: DesignBoardItem,
  index?: number,
  slotKeysOf?: SlotKeysResolver,
): DesignBoardData {
  if (!parentId) {
    const content = [...(data.content ?? [])];
    content.splice(index ?? content.length, 0, item);
    return { ...data, content };
  }
  return {
    ...data,
    content: mapItems(
      data.content ?? [],
      (node) => {
        if (node.props?.id !== parentId) return node;
        const cur = Array.isArray(node.props?.[slotKey])
          ? [...(node.props[slotKey] as DesignBoardItem[])]
          : [];
        cur.splice(index ?? cur.length, 0, item);
        return { ...node, props: { ...node.props, [slotKey]: cur } };
      },
      slotKeysOf,
    ),
  };
}

/** 根层只允许 tier=layout：若根层出现非布局项，自动用 Stack 包起来 */
export function normalizeRootLayout(
  data: DesignBoardData,
  layoutTypes: ReadonlySet<string>,
): { data: DesignBoardData; changed: boolean } {
  const content = data.content ?? [];
  const hasNonLayout = content.some((item) => !layoutTypes.has(item.type));
  if (!hasNonLayout) return { data, changed: false };

  const nextContent: DesignBoardItem[] = [];
  let pending: DesignBoardItem[] = [];
  const flush = () => {
    if (pending.length === 0) return;
    nextContent.push({
      type: 'Stack',
      props: {
        id: genBoardId('Stack'),
        gap: '3',
        align: 'stretch',
        items: pending,
      },
    });
    pending = [];
  };

  for (const item of content) {
    if (layoutTypes.has(item.type)) {
      flush();
      nextContent.push(item);
    } else {
      pending.push(item);
    }
  }
  flush();

  return {
    data: { ...data, content: nextContent },
    changed: true,
  };
}

export function countBoardNodes(
  data: DesignBoardData,
  slotKeysOf?: SlotKeysResolver,
): number {
  let n = 0;
  const walk = (list: DesignBoardItem[]) => {
    for (const item of list) {
      n++;
      for (const sk of resolveSlots(item, slotKeysOf)) {
        const sub = item.props?.[sk];
        if (Array.isArray(sub)) walk(sub as DesignBoardItem[]);
      }
    }
  };
  walk(data.content ?? []);
  return n;
}

export interface OutlineRow {
  id: string;
  type: string;
  depth: number;
  summary: string;
  isContainer: boolean;
}

export function flattenOutline(
  data: DesignBoardData,
  slotKeysOf: SlotKeysResolver,
  isContainerOf: (type: string) => boolean,
): OutlineRow[] {
  const rows: OutlineRow[] = [];
  const walk = (list: DesignBoardItem[], depth: number) => {
    for (const item of list) {
      const id = String(item.props?.id ?? '');
      const summary = String(
        item.props?.label ??
          item.props?.text ??
          item.props?.placeholder ??
          item.props?.title ??
          '',
      );
      rows.push({
        id,
        type: item.type,
        depth,
        summary,
        isContainer: isContainerOf(item.type),
      });
      for (const sk of slotKeysOf(item.type)) {
        const sub = item.props?.[sk];
        if (Array.isArray(sub)) walk(sub as DesignBoardItem[], depth + 1);
      }
    }
  };
  walk(data.content ?? [], 0);
  return rows;
}
