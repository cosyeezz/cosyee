import type { MainEngineId, SessionConfig } from '@cosyee/shared';

export type DeliveryState = 'pending' | 'held' | 'delivering' | 'unknown';

export function deliveryGate(states: readonly DeliveryState[]) {
  if (states.includes('unknown')) return 'reject';
  return states.includes('delivering') ? 'wait' : 'ready';
}

interface Queued {
  messageId: string;
  state: 'pending' | 'held';
  epoch: string;
  accountId: string;
  config?: SessionConfig;
}
type Target = Omit<SessionConfig, 'permissionMode'> & { engine: MainEngineId; accountId: string };

// 信箱负责拆装 meta.config、暂扣和调度；这里只替换随绑定走的快照，不解除任何暂扣。
export function carryQueue<T extends Queued>(queue: readonly T[], sourceEpoch: string, targetEpoch: string,
    target: Target): (Omit<T, 'epoch' | 'accountId' | 'config'> & Queued)[] {
  return queue.map(item => {
    if (item.epoch === targetEpoch) return item;
    if (item.epoch !== sourceEpoch) throw new Error('消息绑定已变化');
    const { accountId, engine, model, effort, ultracode } = target;
    const config: SessionConfig = { engine, model, effort, permissionMode: item.config?.permissionMode };
    if (ultracode !== undefined) config.ultracode = ultracode;
    return { ...item, epoch: targetEpoch, accountId, config };
  });
}

type Receipt = { messageId: string; epoch: string };
export type Injection = { descriptionId: string; seq: number } & (
  | { state: 'pending' | 'consumed' }
  | ({ state: 'reserved' | 'unknown' } & Receipt)
);
export type InjectionEvent = Receipt & { seq: number } & (
  | { kind: 'reserve' | 'withdraw' | 'unsent' | 'unknown' | 'confirm' | 'discard' }
  | { kind: 'resend'; newMessageId: string }
);

export function nextInjection(current: Injection, event: InjectionEvent): Injection {
  const { messageId, epoch, kind } = event;
  const { descriptionId, seq, state } = current;
  if (seq !== event.seq || state === 'consumed') return current;
  if (state === 'pending') {
    return kind === 'reserve' ? { descriptionId, seq, state: 'reserved', messageId, epoch } : current;
  }
  if (!('messageId' in current) || current.messageId !== messageId || current.epoch !== epoch) return current;
  if (kind === 'confirm') return { descriptionId, seq, state: 'consumed' };
  if (state === 'reserved') {
    if (kind === 'unknown') return { ...current, state: 'unknown' };
    if (kind === 'withdraw' || kind === 'unsent') return { descriptionId, seq, state: 'pending' };
  } else {
    if (kind === 'discard') return { descriptionId, seq, state: 'pending' };
    if (kind === 'resend' && event.newMessageId && messageId !== event.newMessageId) {
      return { ...current, state: 'reserved', messageId: event.newMessageId };
    }
  }
  return current;
}
