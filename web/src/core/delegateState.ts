// 委派任务细化状态（running / resuming / paused / done / error / stopped）：
// shared 的 SubagentRun.status 保持 'running' | 'done' | 'error'，所有「未结束」语义（计数、能否停止、丢失判定）
// 仍按 status === 'running' 一致判断；展示层通过 delegateState 区分 resuming / paused / stopped。
import type { DelegateJobInfo, DelegateJobState, SubagentRun } from '@cosyee/shared';

declare module '@cosyee/shared' {
  interface SubagentRun {
    /** 委派任务在前端展示用的细化状态：仅在 resuming / paused / stopped 时写入 */
    delegateState?: DelegateJobState;
  }
}

export const DELEGATE_STATE_LABEL: Record<DelegateJobState, string> = {
  running: '执行中',
  resuming: '重启后续跑中',
  paused: '已暂停，重启后续跑',
  done: '已完成',
  error: '出错',
  stopped: '已停止',
};

/** 是否属于「未结束」状态（running / resuming / paused）：计数、停止按钮、后台等待语义一致 */
export function isDelegateUnfinished(state: DelegateJobState): boolean {
  return state === 'running' || state === 'resuming' || state === 'paused';
}

/** 推算一条子代理 / 委派运行的展示状态 */
export function resolveDelegateState(run: SubagentRun, job?: DelegateJobInfo): DelegateJobState {
  if (run.status === 'running') {
    const s = run.delegateState ?? job?.state;
    if (s === 'resuming' || s === 'paused') return s;
    return 'running';
  }
  if (run.status === 'error') return 'error';
  if (run.delegateState === 'stopped' || job?.state === 'stopped') return 'stopped';
  return 'done';
}
