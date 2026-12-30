import type { EngineQueueItem, MainEngineId, SessionConfig } from '@cosyee/shared';

export type DeliveryState = 'pending' | 'held' | 'delivering' | 'unknown';

export function deliveryGate(states: readonly DeliveryState[]) {
  if (states.includes('unknown')) return 'reject';
  return states.includes('delivering') ? 'wait' : 'ready';
}

interface Queued extends EngineQueueItem {
  state: 'pending' | 'held';
  epoch: string;
  accountId: string;
  meta?: Record<string, unknown> & { config?: SessionConfig };
}
type AllFields<T> = { [K in keyof Required<T>]: T[K] | undefined };
type Target = Omit<SessionConfig, 'permissionMode'> & { engine: MainEngineId; accountId: string };

// 只重建随绑定走的快照。配置顺序、暂扣及开放的消息元数据原样携带。
export function carryQueue(queue: readonly Queued[], sourceEpoch: string, targetEpoch: string,
    target: Target): Queued[] {
  return queue.map(item => {
    if (item.epoch === targetEpoch) return item;
    if (item.epoch !== sourceEpoch) throw new Error('消息绑定已变化');
    const { accountId, engine, model, effort, ultracode } = target;
    const { messageId, content, mode, at, source, heldReason, state, meta } = item;
    const config = meta?.config && ({ engine, model, effort, ultracode, permissionMode: meta.config.permissionMode === 'auto' ? 'auto' : undefined } satisfies AllFields<SessionConfig>);
    return { messageId, content, mode, at, source, heldReason, state, meta: config ? { ...meta, config } : meta,
      epoch: targetEpoch, accountId } satisfies AllFields<Queued>;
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
