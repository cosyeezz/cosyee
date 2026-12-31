// unconfirmed 只用于视图：近期快照缺项不构成服务端任务状态。
import type { DelegateJobInfo, DelegateJobState, SubagentRun } from '@cosyee/shared';

declare module '@cosyee/shared' {
  interface SubagentRun {
    /** 委派任务在前端展示用的细化状态：仅在 resuming / paused / stopped 时写入 */
    delegateState?: DelegateJobState;
  }
}

export type DelegateDisplayState = DelegateJobState | 'unconfirmed';

export const DELEGATE_STATE_LABEL: Record<DelegateDisplayState, string> = {
  unconfirmed: '状态未确认',
  running: '执行中',
  resuming: '重启后续跑中',
  paused: '已暂停，重启后续跑',
  done: '已完成',
  error: '出错',
  stopped: '已停止',
};

/** 是否属于「未结束」状态（running / resuming / paused）：计数、停止按钮、后台等待语义一致 */
export function isDelegateUnfinished(state: DelegateDisplayState): boolean {
  return state === 'running' || state === 'resuming' || state === 'paused';
}

/** 推算一条子代理 / 委派运行的展示状态 */
export function resolveDelegateState(run: SubagentRun, job?: DelegateJobInfo): DelegateDisplayState {
  if (run.status === 'unconfirmed') return 'unconfirmed';
  if (run.taskId && job?.taskId && run.taskId !== job.taskId) job = undefined;
  if (run.status === 'running') {
    const s = run.delegateState ?? job?.state;
    if (s === 'resuming' || s === 'paused') return s;
    return 'running';
  }
  if (run.status === 'error') return 'error';
  if (run.delegateState === 'stopped' || job?.state === 'stopped') return 'stopped';
  return 'done';
}
