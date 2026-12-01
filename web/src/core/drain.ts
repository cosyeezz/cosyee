// 服务排空 / 重启状态（来自 WebSocket { t: 'drain.state' } 推送）与只读 Context。
import { createContext, useContext } from 'react';
import type { DrainStateView } from '@cosyee/shared';

export const IDLE_DRAIN_STATE: DrainStateView = {
  active: false,
  phase: 'idle',
};

/** 规范化服务端推送的排空状态：非激活或 idle 统一归为 IDLE_DRAIN_STATE */
export function normalizeDrainState(state: DrainStateView | null | undefined): DrainStateView {
  if (!state || !state.active || state.phase === 'idle') return IDLE_DRAIN_STATE;
  return state;
}

/** 计算 draining 阶段距离 deadlineAt 的剩余秒数；无倒计时或非 draining 返回 null */
export function remainingDrainSeconds(state: DrainStateView, now: number = Date.now()): number | null {
  if (!state.active || state.phase !== 'draining' || typeof state.deadlineAt !== 'number' || !Number.isFinite(state.deadlineAt)) {
    return null;
  }
  return Math.max(0, Math.ceil((state.deadlineAt - now) / 1000));
}

export const DrainContext = createContext<DrainStateView>(IDLE_DRAIN_STATE);
export const useDrainState = (): DrainStateView => useContext(DrainContext);
