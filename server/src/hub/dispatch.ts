import type { HubTask, Letter, Role, TaskStore } from './contract.js';

/** 仅明确就绪才可进入会话准备；重开、换版及并发来信均可重复核验。 */
export type PrepareTask = (task: HubTask) => Promise<boolean>;

export interface OwnerPort {
  /** 只建立或续接管理器核准的原负责人会话。 */
  ensureOwner(task: HubTask, role: Role): Promise<void>;
  /** absent 必须证明原号未受理且没有在途投递。 */
  inspectLetter(sessionId: string, id: string): Promise<'absent' | 'accepted' | 'unknown' | 'cancelled'>;
  deliverLetter(letter: Letter): Promise<'accepted' | 'unknown' | 'cancelled'>;
}

type Flight = { done: Promise<void>; again: boolean; stopped: boolean };
const flights = new WeakMap<TaskStore, Flight>();

export class HubDispatch {
  constructor(
    private readonly store: TaskStore & { letterById?(id: string): Letter | undefined },
    private readonly port: OwnerPort,
    private readonly prepareTask?: PrepareTask,
  ) {}

  private stopping?: Promise<void>;

  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    const active = flights.get(this.store);
    if (active) active.stopped = true;
    this.stopping = active?.done ?? Promise.resolve();
    return this.stopping;
  }

  flush(): Promise<void> {
    if (this.stopping) return Promise.resolve();
    const active = flights.get(this.store);
    if (active) {
      active.again = true;
      return active.done;
    }
    // 先登记再进入端口，合并等待期间新提交的通知，不在同一轮重试不明回执。
    const flight: Flight = { again: false, stopped: false, done: Promise.resolve().then(async () => {
      const blocked = new Set<string>();
      try {
        do {
          flight.again = false;
          if (flight.stopped) return;
          await this.drain(blocked, flight);
        } while (flight.again);
      } finally {
        flights.delete(this.store);
      }
    }) };
    flights.set(this.store, flight);
    return flight.done;
  }

  private async drain(blocked: Set<string>, flight: Flight): Promise<void> {
    const queues = new Map<string, Letter[]>();
    for (const letter of this.store.unsettled()) {
      if (letter.state !== 'pending' && letter.state !== 'unknown') continue;
      if (blocked.has(letter.sessionId)) continue;
      const queue = queues.get(letter.sessionId);
      if (queue) queue.push(letter);
      else queues.set(letter.sessionId, [letter]);
    }
    // 库按写入顺序返回；同会话串行，限制同时访问宿主的会话数。
    const sessions = queues.entries();
    const worker = async () => {
      for (const [session, letters] of sessions) {
        for (const letter of letters) {
          if (flight.stopped) return;
          try {
            const result = await this.dispatch(letter, flight);
            // 换版只中断当前队列；若有新通知，下一轮从原信重新核权。
            if (result === 'stale') break;
            if (result) continue;
          } catch { /* 端口异常不是未受理证明，保留落盘状态待下次核对。 */ }
          blocked.add(session);
          break;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, queues.size) }, worker));
  }

  private async dispatch(letter: Letter, flight: Flight): Promise<boolean | 'stale'> {
    const { id, sessionId, to } = letter;
    let task = this.ownerTask(letter);
    if (!task) return false;
    if (letter.state === 'unknown') {
      const receipt = await this.port.inspectLetter(sessionId, id);
      if (receipt !== 'absent') return this.record(id, receipt);
      if (flight.stopped) return false;
      if (!this.store.mark(id, 'unknown', 'pending')) return false;
      task = this.ownerTask(letter);
      if (!task) return false;
    }
    if (closed(task)) return this.store.mark(id, 'pending', 'cancelled');
    if (this.prepareTask) {
      if (!this.pending(letter)) return false;
      const ready = await this.prepareTask(task);
      if (flight.stopped) return false;
      const prepared = this.ownerTask(letter);
      if (!prepared) return false;
      if (closed(prepared)) return this.store.mark(id, 'pending', 'cancelled');
      if (prepared.revision !== task.revision) return 'stale';
      if (ready !== true || !this.pending(letter)) return false;
      task = prepared;
    }
    await this.port.ensureOwner(task, to);
    if (flight.stopped) return false;
    // 等待期间可能撤销任务、更新授权或撤回信件。旧准备结果不能用于新版本。
    const current = this.ownerTask(letter);
    if (!current) return false;
    if (closed(current)) return this.store.mark(id, 'pending', 'cancelled');
    if (current.revision !== task.revision) return 'stale';
    if (!this.store.mark(id, 'pending', 'unknown')) return false;
    // 已进入宿主的投递不能撤销；stop 等真实回执写完再让宿主关库。
    const receipt = await this.port.deliverLetter({ ...letter, state: 'unknown' });
    return this.record(id, receipt);
  }

  private pending(letter: Letter): boolean {
    const current = this.store.letterById ? this.store.letterById(letter.id)
      : this.store.letters(letter.taskId).find(item => item.id === letter.id);
    return current?.state === 'pending' && current.id === letter.id && current.taskId === letter.taskId
      && current.revision === letter.revision && current.sessionId === letter.sessionId
      && current.to === letter.to && current.text === letter.text;
  }

  private ownerTask({ taskId, sessionId, to }: Letter): HubTask | undefined {
    const task = this.store.get(taskId);
    if (task && task.id === taskId && sessionId && task.owners[to] === sessionId) return task;
  }

  private record(id: string, receipt: 'accepted' | 'unknown' | 'cancelled'): boolean {
    if (receipt !== 'accepted' && receipt !== 'cancelled') return false;
    return this.store.mark(id, 'unknown', receipt);
  }
}

function closed(task: HubTask): boolean {
  return task.phase === 'abandoned' || task.phase === 'merged' || task.phase === 'merging';
}
