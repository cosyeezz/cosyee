// 邮件列表多选状态与纯函数：支持进入/退出选择模式、单选切换、Shift 区间连选、全选当前列表、全选当前筛选结果、筛选变化清空。

export interface MailSelectionState {
  /** 是否处于多选模式 */
  active: boolean;
  /** 已选中的邮件 id 集合（当前已加载列表内） */
  ids: Set<string>;
  /** 最近一次点击的锚点 id（用于 Shift 连选） */
  anchorId: string | null;
  /** 是否已勾选「全选当前筛选结果」（提交时走 filter 而非 ids） */
  allFiltered: boolean;
}

export const EMPTY_SELECTION: MailSelectionState = {
  active: false,
  ids: new Set(),
  anchorId: null,
  allFiltered: false,
};

/** 进入选择模式（保留已有选中项） */
export function enterSelection(state: MailSelectionState): MailSelectionState {
  if (state.active) return state;
  return { ...state, active: true };
}

/** 退出选择模式并清空全部选中 */
export function exitSelection(): MailSelectionState {
  return {
    active: false,
    ids: new Set(),
    anchorId: null,
    allFiltered: false,
  };
}

/** 切换筛选条件或搜索词时清空选择 */
export function clearSelectionOnFilterChange(): MailSelectionState {
  return exitSelection();
}

/**
 * 切换单封选中状态，或按住 Shift 与上次锚点之间连选。
 * - 自动进入 active=true，并取消 allFiltered 标记
 * - Shift 连选时若锚点或目标不在当前列表，退化为普通切换
 */
export function toggleSelect(
  state: MailSelectionState,
  id: string,
  orderedIds: readonly string[],
  opts?: { shift?: boolean },
): MailSelectionState {
  const next = new Set(state.ids);
  if (opts?.shift && state.anchorId) {
    const a = orderedIds.indexOf(state.anchorId);
    const b = orderedIds.indexOf(id);
    if (a >= 0 && b >= 0) {
      const start = Math.min(a, b);
      const end = Math.max(a, b);
      for (let i = start; i <= end; i++) {
        next.add(orderedIds[i]);
      }
      return {
        active: true,
        ids: next,
        anchorId: state.anchorId,
        allFiltered: false,
      };
    }
  }
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return {
    active: true,
    ids: next,
    anchorId: id,
    allFiltered: false,
  };
}

/** 全选当前已加载列表（Ctrl/⌘+A） */
export function selectAllLoaded(orderedIds: readonly string[]): MailSelectionState {
  if (orderedIds.length === 0) return exitSelection();
  return {
    active: true,
    ids: new Set(orderedIds),
    anchorId: orderedIds[0],
    allFiltered: false,
  };
}

/** 全选当前筛选结果（提交时按 filter 处理，不受分页限制） */
export function selectAllFiltered(orderedIds: readonly string[]): MailSelectionState {
  return {
    active: true,
    ids: new Set(orderedIds),
    anchorId: orderedIds[0] ?? null,
    allFiltered: true,
  };
}

/** 列表刷新后剔除已不存在的 id（同筛选条件下）；allFiltered 时同步补齐新加载的 id */
export function syncSelectionWithItems(
  state: MailSelectionState,
  orderedIds: readonly string[],
): MailSelectionState {
  if (!state.active) return state;
  if (state.allFiltered) {
    return {
      ...state,
      ids: new Set(orderedIds),
      anchorId: state.anchorId && orderedIds.includes(state.anchorId) ? state.anchorId : (orderedIds[0] ?? null),
    };
  }
  const valid = new Set(orderedIds);
  const next = new Set<string>();
  for (const id of state.ids) {
    if (valid.has(id)) next.add(id);
  }
  const anchorId = state.anchorId && valid.has(state.anchorId) ? state.anchorId : null;
  if (next.size === state.ids.size && anchorId === state.anchorId) return state;
  return { ...state, ids: next, anchorId };
}
