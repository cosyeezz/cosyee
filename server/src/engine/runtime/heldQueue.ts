import { fault, type EngineSession } from '../contract.js';

type EngineMessage = Parameters<EngineSession['send']>[0];
type EngineQueueItem = Awaited<ReturnType<EngineSession['state']>>['queue'][number];

interface HeldQueuePort {
  items(): readonly EngineQueueItem[];
  commit(before: readonly EngineQueueItem[], after: EngineQueueItem[], beforePublish: () => void): void;
  schedule(): void;
  /** 还没开始投递，可以改为暂扣 */
  idle(item: EngineQueueItem): boolean;
}

interface Ticket {
  token: string;
  message: EngineMessage;
  replace?: EngineQueueItem;
}

function invalid(): never { throw fault('INVALID_ARGUMENT', '消息参数无效'); }

/** 仅取消息契约字段，不能从调用方带入队列状态或票据。 */
function snapshot(input: EngineMessage): EngineMessage {
  const { messageId, content, mode, source, meta } = input;
  if (typeof messageId !== 'string' || !messageId || !Array.isArray(content) || !content.length
      || (mode !== undefined && !['queue', 'steer', 'now'].includes(mode))
      || (source !== undefined && !['user', 'system', 'peer'].includes(source))
      || (meta !== undefined && (!meta || typeof meta !== 'object' || Array.isArray(meta)))) invalid();
  const message: EngineMessage = { messageId, content: content.map((part): EngineMessage['content'][number] => {
    if (part?.type === 'text' && typeof part.text === 'string') return { type: 'text', text: part.text };
    if (part?.type === 'file' && typeof part.path === 'string') return { type: 'file', path: part.path };
    if (part?.type !== 'image') return invalid();
    const image: typeof part = { type: 'image' };
    for (const key of ['path', 'data', 'mediaType'] as const) {
      const value = part[key];
      if (value !== undefined) image[key] = typeof value === 'string' ? value : invalid();
    }
    return image;
  }) };
  if (mode !== undefined) message.mode = mode;
  if (source !== undefined) message.source = source;
  if (meta !== undefined) message.meta = structuredClone(meta);
  return message;
}

function held(item: EngineQueueItem, reason: 'compact' | 'restart') {
  return item.heldReason === reason
    && (item.state === undefined || item.state === 'pending' || item.state === 'held');
}

/** 未受理消息不进 queue。提交后、通知观察者前清票，不能在重入返回后再删同号新票。 */
export class HeldQueue {
  private readonly tickets = new Map<string, Ticket>();

  constructor(private readonly port: HeldQueuePort) {}

  hold(input: EngineMessage, replaceId?: string, provisional?: string): void {
    const message = snapshot(input);
    const id = message.messageId;
    const before = this.port.items();
    const current = before.find(item => item.messageId === id);
    if (current && (provisional !== undefined || !held(current, 'compact'))) {
      throw fault('CONFLICT', '消息已受理');
    }
    let replace: EngineQueueItem | undefined;
    if (replaceId !== undefined && replaceId !== id) {
      replace = before.find(item => item.messageId === replaceId);
      if (!replace || !held(replace, 'compact')) throw fault('CONFLICT', '待替换的压缩消息已变更');
    }
    if (provisional !== undefined) {
      this.tickets.set(id, { token: provisional, message, replace });
      return;
    }
    this.enqueue(before, message, current, replace);
  }

  hasProvisional(messageId: string): boolean { return this.tickets.has(messageId); }

  settle(id: string, token: string, accepted: boolean): void {
    const ticket = this.tickets.get(id);
    if (!ticket || ticket.token !== token) return;
    if (!accepted) {
      this.tickets.delete(id);
      return;
    }
    const before = this.port.items();
    // 仅确定失效的票据在提交前清除；写库失败仍可用原票重试。
    const duplicate = before.some(item => item.messageId === id);
    if (duplicate || (ticket.replace && (!before.includes(ticket.replace) || !held(ticket.replace, 'compact')))) {
      this.tickets.delete(id);
      throw fault('CONFLICT', duplicate ? '消息已受理' : '待替换的压缩消息已变更');
    }
    this.enqueue(before, ticket.message, undefined, ticket.replace);
  }

  private enqueue(before: readonly EngineQueueItem[], message: EngineMessage,
      current?: EngineQueueItem, replace?: EngineQueueItem) {
    const item: EngineQueueItem = { ...message, mode: message.mode ?? 'queue', at: current?.at ?? Date.now(),
      state: 'held', heldReason: 'compact' };
    // 同号原位更新；换号对应持久层删除后追加，重启后顺序一致。
    const after = replace ? before.filter(entry => entry !== replace) : before.slice();
    if (current) after[after.indexOf(current)] = item;
    else after.push(item);
    this.port.commit(before, after, () => { this.tickets.delete(message.messageId); });
  }

  /** 压缩或交接开始时把排队中的消息一并暂扣，免得当前回合一结束就抢先发出 */
  holdPending(reason: 'compact' | 'restart' = 'compact'): void {
    const before = this.port.items();
    const after = before.map(item => item.heldReason === undefined && this.port.idle(item)
      ? { ...item, state: 'held' as const, heldReason: reason } : item);
    if (after.some((item, index) => item !== before[index])) this.port.commit(before, after, () => {});
  }

  take(id: string): EngineMessage | undefined {
    const ticket = this.tickets.get(id);
    if (ticket) {
      this.tickets.delete(id);
      return ticket.message;
    }
    const before = this.port.items();
    const item = before.find(entry => entry.messageId === id);
    if (!item || !held(item, 'compact')) return;
    const message = snapshot(item);
    this.port.commit(before, before.filter(entry => entry !== item), () => {});
    return message;
  }

  any(exceptId?: string): boolean {
    for (const id of this.tickets.keys()) if (id !== exceptId) return true;
    return this.port.items().some(item => item.messageId !== exceptId && held(item, 'compact'));
  }

  release(to: 'send' | 'restart', exceptId?: string): void {
    if (this.transition('compact', to, exceptId) && to === 'send') this.port.schedule();
  }

  releaseRestart(): void;
  releaseRestart(append: EngineQueueItem): boolean;
  releaseRestart(append?: EngineQueueItem) {
    const changed = this.transition('restart', 'send', undefined, append);
    return append ? changed : undefined;
  }

  private transition(from: 'compact' | 'restart', to: 'send' | 'restart', exceptId?: string, append?: EngineQueueItem) {
    const before = this.port.items();
    let after: EngineQueueItem[] | undefined;
    before.forEach((item, index) => {
      if (item.messageId === exceptId || !held(item, from)) return;
      after ??= before.slice();
      if (to === 'restart') after[index] = { ...item, state: 'held', heldReason: 'restart' };
      else {
        const { state: _state, heldReason: _reason, ...pending } = item;
        after[index] = pending;
      }
    });
    if (!after) return false;
    if (append) after.push(append);
    this.port.commit(before, after, () => {});
    return true;
  }
}
