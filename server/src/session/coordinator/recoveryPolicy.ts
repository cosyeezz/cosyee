import type { StopState } from '@cosyee/shared';
import type { InflightPhase } from '../../state.js';

export interface RecoveryFacts {
  /** 已有引擎记录时以它为准；旧状态点可没有回合号。 */
  phase?: InflightPhase;
  expectedTurn?: string;
  currentTurn?: string;
  /** 信箱按队首和来源汇总；restart 仅指整队都因重启暂扣。 */
  queue: 'empty' | 'pending' | 'restart' | 'imported';
  vm: boolean;
  closed?: boolean;
  superseded?: boolean;
  deleted?: boolean;
  ephemeral?: boolean;
  nonChat?: boolean;
  prompt?: boolean;
  compacting?: boolean;
  handingOff?: boolean;
  switching?: boolean;
  draining?: boolean;
  holding?: boolean;
  runner?: 'idle' | 'busy';
  unavailable?: boolean;
  stop?: StopState;
  stopError?: boolean;
  missingCwd?: boolean;
  missingConfig?: boolean;
  /** 未决收据必须先核对；核对完成后重新读回合和队列。 */
  delivery?: 'unresolved' | 'unknown';
}

type RecoveryPlan =
  | { action: 'none' | 'wait-user' | 'mark-unread' | 'unavailable' | 'interrupted-stop' | 'settle-delivery'; startVm: false }
  | { action: 'deliver-only'; startVm: boolean; releaseRestart: boolean }
  | {
    action: 'resume'; startVm: boolean; phase: Exclude<InflightPhase, 'waiting-user'>;
    head: 'separate'; onAccepted: { release: readonly ['imported', 'compact', 'restart']; deliver: 'fifo' };
  };

// Manager.recoverInterrupted / recoverIdleRestartQueues / resumeBoundSession。
// 在排期和回调两处重算。只有实际续接或投递才向环境申请启动。
export function recoveryPlan(f: RecoveryFacts): RecoveryPlan {
  const none = { action: 'none', startVm: false } as const;
  if (f.closed || f.superseded || f.deleted || f.ephemeral || f.nonChat || f.expectedTurn !== f.currentTurn) return none;
  if (f.phase === 'waiting-user' || f.prompt || f.delivery === 'unknown') return { action: 'wait-user', startVm: false };
  if (f.compacting || f.stop === 'compacting') return f.phase ? { action: 'mark-unread', startVm: false } : none;
  if (f.handingOff || f.switching || f.draining || f.holding || f.runner === 'busy') return none;
  if (f.phase) {
    if (f.unavailable) return { action: 'unavailable', startVm: false };
    if (f.stop === 'waiting') return { action: 'mark-unread', startVm: false };
    if (f.missingCwd || f.missingConfig) return { action: 'interrupted-stop', startVm: false };
    if (f.stopError) return none;
    if (f.delivery === 'unresolved') return { action: 'settle-delivery', startVm: false };
    // 决策 123：头不继承旧暂扣；信箱在受理头的事务中只解除上次运行遗留的原因。
    return {
      action: 'resume', phase: f.phase, startVm: f.vm, head: 'separate',
      onAccepted: { release: ['imported', 'compact', 'restart'], deliver: 'fifo' },
    };
  }
  if (f.stop || f.stopError || f.runner || f.missingCwd) return none;
  if (f.delivery === 'unresolved') return { action: 'settle-delivery', startVm: false };
  // 决策 67：普通旧消息跨重启留队，不能因新消息排在后面而越过队首。
  if (f.queue === 'empty' || f.queue === 'imported' || (f.queue === 'restart' && f.missingConfig)) return none;
  if (f.unavailable) return { action: 'unavailable', startVm: false };
  return { action: 'deliver-only', startVm: f.vm, releaseRestart: f.queue === 'restart' };
}

// Manager.deferResume：只给实际排期的会话编号，从 0 开始。
export function resumeAt(startedAt: number, index: number): number {
  return startedAt + index * 1_000;
}
