import { randomUUID } from 'node:crypto';
import {
  applyEngineEvent, createEngineSessionState, type EngineEvent, type EngineEventMap,
  type EngineSessionState, type EventCursor,
} from '@cosyee/shared';

export interface ReplayOptions {
  eventLimit?: number;
  byteLimit?: number;
}

// 连续序号直接定位，慢订阅者只持有游标，不另建无上限的投递队列。
class Window<T> {
  private readonly items = new Map<number, { value: T; size: number }>();
  private bytes = 0;
  constructor(private readonly limits: ReplayOptions) {}

  push(seq: number, value: T, size: number) {
    this.items.set(seq, { value, size });
    this.bytes += size;
    let dropped = false;
    while (this.items.size && (this.items.size > (this.limits.eventLimit ?? 16384)
        || this.bytes > (this.limits.byteLimit ?? 16 * 1024 * 1024))) {
      const key = this.items.keys().next().value!;
      this.bytes -= this.items.get(key)!.size;
      this.items.delete(key);
      dropped = true;
    }
    return dropped;
  }

  get(seq: number) { return this.items.get(seq)?.value; }
  values() { return Array.from(this.items.values(), (item) => item.value); }
  clear() {
    this.items.clear();
    this.bytes = 0;
  }
}

export class SessionEvents {
  readonly epoch = randomUUID();
  seq = 0;
  state: EngineSessionState;
  private readonly replay: Window<EngineEvent>;
  private readonly messages: Window<unknown>;
  private truncated = false;
  private readonly waiting = new Set<() => void>();
  private finished = false;

  constructor(readonly id: string, initial: Partial<EngineSessionState>, limits: ReplayOptions) {
    this.state = createEngineSessionState(initial);
    this.replay = new Window(limits);
    this.messages = new Window(limits);
  }

  publish<K extends Exclude<keyof EngineEventMap, 'snapshot'>>(
    kind: K, data: EngineEventMap[K], ts = Date.now(), envelopeTurnId?: string,
  ): EngineEvent {
    const turnId = envelopeTurnId
      ?? (kind === 'turn.start' ? (data as EngineEventMap['turn.start']).turnId : this.state.turn?.turnId);
    const event = { v: 1, sessionId: this.id, epoch: this.epoch, seq: this.seq + 1,
      ts, kind, data, turnId } as EngineEvent;
    const size = Buffer.byteLength(JSON.stringify(event));
    this.state = applyEngineEvent(this.state, event);
    this.replay.push(++this.seq, event, size);
    if (kind === 'turn.start' || kind === 'turn.end') {
      this.messages.clear();
      this.truncated = false;
    } else if (kind === 'message' && turnId) {
      if (this.messages.push(this.seq, data, size)) this.truncated = true;
    }
    this.wake();
    return event;
  }

  rewound(lastTurn: EngineSessionState['lastTurn'], usage: EngineSessionState['usage']) {
    // 旧游标必须改读快照，不能重放已被截掉的轮末事件。
    this.replay.clear();
    this.state = { ...this.state, lastTurn, usage };
    this.seq++;
    this.wake();
  }

  private wake() {
    for (const wake of this.waiting) wake();
    this.waiting.clear();
  }

  finish() {
    this.finished = true;
    this.wake();
  }

  async *events(after?: EventCursor, signal?: AbortSignal): AsyncGenerator<EngineEvent> {
    let seq = after?.epoch === this.epoch && Number.isSafeInteger(after.seq) ? after.seq : -1;
    while (!signal?.aborted) {
      const event = this.replay.get(seq + 1);
      if (event) {
        seq = event.seq;
        yield structuredClone(event);
      } else if (seq !== this.seq) {
        seq = this.seq;
        yield { v: 1, kind: 'snapshot', sessionId: this.id, epoch: this.epoch, seq, ts: Date.now(),
          data: structuredClone({ state: this.state, turnMessages: this.messages.values(),
            truncated: this.truncated || undefined }) };
      } else if (this.finished) return;
      else await new Promise<void>((resolve) => {
        const wake = () => {
          this.waiting.delete(wake);
          signal?.removeEventListener('abort', wake);
          resolve();
        };
        signal?.addEventListener('abort', wake, { once: true });
        this.waiting.add(wake);
      });
    }
  }
}
