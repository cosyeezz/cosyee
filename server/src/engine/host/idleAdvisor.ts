import type { EngineEvent, EngineSessionState, EngineUsage } from '@cosyee/shared';
import { fault } from '../contract.js';
import {
  IDLE_LEAD_MS, IDLE_TTL_1H_MS, IdleCompact, type IdleAdvisorView, type IdleCompactOptions, type IdleTurnEnd,
} from '../consumers/idleCompact.js';
import type { MainSession, MainSessions } from '../consumers/main.js';
import type { RuntimeRegistry } from '../runtime/index.js';
import type { Session } from '../runtime/session.js';

export interface IdleAdvisorOptions extends Omit<IdleCompactOptions, 'sessions' | 'live' | 'advisor' | 'send'> {
  registry: RuntimeRegistry;
  mains: MainSessions;
}

interface Cursor {
  seq: number;
  message?: { id: string; after: number; turnId?: string };
}

interface Reply {
  index: number;
  requestId: string;
  view: IdleAdvisorView;
}

interface Cycle {
  session: Session;
  main: MainSession;
  live: object;
  turnId: string;
  witnessed: boolean;
  compacted: boolean;
  reply?: Reply;
  finished?: EngineSessionState['lastTurn'];
  boundary?: EngineSessionState['compaction'];
  /** undefined 尚未尝试，null 已拒收，只有交付中的消息 ID 才豁免 onMessage。 */
  checkId?: string | null;
}

function tokens(value: number | null) {
  return value != null && Number.isFinite(value) && value > 0 ? value : 0;
}

function viewOf(u: EngineUsage, at: number): IdleAdvisorView {
  // 一小时写入是 cacheWrite 的子集。每次助手回复给的是当前占用，不能累加请求。
  const used = tokens(u.input) + tokens(u.output) + tokens(u.cacheRead) + tokens(u.cacheWrite);
  return { used, lastAssistantAt: at, ttlMs: tokens(u.cacheWrite1h ?? null) ? IDLE_TTL_1H_MS : undefined };
}

function belongs(u: EngineUsage | undefined, turnId: string): u is EngineUsage {
  return !!u && u.turnId === turnId && u.scope === 'main' && !u.estimated && !!u.requestId;
}

function matches(reply: Reply, turnId: string, state: EngineSessionState) {
  const u = state.usage[reply.index];
  if (!belongs(u, turnId) || u.requestId !== reply.requestId) return false;
  const view = viewOf(u, u.at);
  return view.used === reply.view.used && view.ttlMs === reply.view.ttlMs;
}

/** 每宿主一个。只接本机 MainSession 折叠后的事件，网页补发不参与判定。 */
export class IdleAdvisor {
  readonly watch: IdleCompact;
  private readonly cycles = new Map<string, Cycle>();
  private cursors = new WeakMap<Session, Cursor>();
  private disposed = false;

  constructor(private readonly options: IdleAdvisorOptions) {
    this.watch = new IdleCompact({
      ...options, sessions: () => this.sessions(), live: this.live, advisor: this.advisor, send: this.send,
    });
  }

  // 只在设置变更时枚举。未知 TTL、未收尾和已失去控制器的会话不做宿主静止检查。
  private *sessions() {
    for (const [id, cycle] of this.cycles) {
      if (cycle.finished && !cycle.compacted && cycle.reply?.view.ttlMs === IDLE_TTL_1H_MS
        && cycle.session.live === cycle.live && this.options.mains.peek(id) === cycle.main) yield id;
    }
  }

  private local(id: string) {
    if (this.disposed) return;
    const session = this.options.registry.peekLocal(id);
    if (session?.record.kind === 'chat' && !session.engine.closing) return session;
  }

  readonly live: IdleCompactOptions['live'] = id => this.local(id)?.live;

  readonly advisor: IdleCompactOptions['advisor'] = id => {
    const cycle = this.cycles.get(id);
    if (!cycle?.finished) return;
    const { session, main, live, finished, reply, turnId } = cycle;
    if (this.local(id) !== session || session.live !== live || this.options.mains.peek(id) !== main
      || session.current.turn || session.current.lastTurn !== finished) return;
    if (cycle.compacted) return { used: 0, lastAssistantAt: 0 };
    if (session.current.compaction !== cycle.boundary || !reply || !matches(reply, turnId, session.current)) return;
    return { ...reply.view };
  };

  /** 发送、排队或暂存前调用。只豁免自己正在交付的原件，不相信来信的 origin。 */
  onMessage(id: string, messageId: string) {
    if (this.disposed || this.cycles.get(id)?.checkId === messageId) return;
    const session = this.local(id);
    this.cycles.delete(id);
    if (session) {
      const cursor = this.cursor(session);
      cursor.message = { id: messageId, after: session.stream.seq,
        turnId: (session.current.turn ?? session.current.lastTurn)?.turnId };
    }
    this.watch.onMessage(id, messageId);
  }

  private cursor(session: Session) {
    let cursor = this.cursors.get(session);
    if (!cursor) this.cursors.set(session, cursor = { seq: -1 });
    return cursor;
  }

  onEvent(event: EngineEvent, focus: string | null = null): IdleTurnEnd | undefined {
    if (event.kind !== 'usage' && event.kind !== 'turn.start' && event.kind !== 'turn.end'
      && event.kind !== 'compaction' && event.kind !== 'snapshot' && event.kind !== 'closed'
      && !(event.kind === 'status' && event.data.status === 'exited')) return;
    const id = event.sessionId;
    const session = this.local(id);
    if (!session || event.epoch !== session.stream.epoch || event.seq > session.stream.seq) return;
    const cursor = this.cursor(session);
    if (event.seq < cursor.seq || (event.seq === cursor.seq && event.kind !== 'snapshot')) return;
    cursor.seq = event.seq;
    const previous = this.cycles.get(id);
    const live = session.live;
    if (event.kind === 'closed' || event.kind === 'status') {
      if (!live || previous?.live !== live) this.forget(id, previous?.live);
      return;
    }
    const main = this.options.mains.peek(id);
    if (!main || main.session !== session) return;
    const cycle = previous?.session === session && previous.live === live ? previous : undefined;
    if (event.kind === 'snapshot') {
      // 重订阅只认同一驱动上已经见证的回复。快照中的 lastTurn 和 usage 都可能来自上次进程。
      const state = event.data.state;
      if (cycle?.finished && cycle.reply && !state.turn && state.lastTurn?.turnId === cycle.turnId
        && session.current.lastTurn === cycle.finished && session.current.compaction === cycle.boundary
        && matches(cycle.reply, cycle.turnId, state)) {
        cycle.main = main;
      } else if (cycle) {
        // 观察断档后不从快照补证。同一驱动已经认领的静默轮仍须收尾。
        this.cycles.delete(id);
        if (cycle.finished && cycle.checkId === undefined) this.watch.forget(id, cycle.live);
      } else if (previous) this.forget(id, previous.live);
      return;
    }
    if (event.kind === 'turn.start') {
      this.cycles.delete(id);
      const message = cursor.message;
      const { turnId, messageIds, startedBy } = event.data;
      const latest = session.current.turn ?? session.current.lastTurn;
      if (live && event.turnId === turnId && turnId === latest?.turnId
        && (!message || (event.seq > message.after && turnId !== message.turnId
          && startedBy === 'message' && messageIds.includes(message.id)))) {
        cursor.message = undefined;
        this.cycles.set(id, { session, main, live, turnId, compacted: false,
          witnessed: session.current.turn?.turnId === turnId });
      }
      // 自主开轮也撤旧计时。已认领的检查、压缩原件仍由看门狗按消息和回合消费。
      if (previous?.finished && previous.checkId === undefined) this.watch.forget(id, previous.live);
    } else if (cycle && cycle.main === main) {
      if (event.kind === 'usage') {
        if (cycle.finished || cycle.compacted || event.turnId !== cycle.turnId || !belongs(event.data, cycle.turnId)) return;
        const { requestId, at } = event.data;
        // 镜像按请求首次出现的位置覆盖修正。只看尾项或本次请求，不扫描本轮用量。
        const last = cycle.reply;
        const same = last?.requestId === requestId;
        const index = same ? last.index : main.state.usage.length - 1;
        if (main.state.usage[index] !== event.data || (!same && last && index <= last.index)) return;
        cycle.reply = { index, requestId, view: viewOf(event.data, same ? last.view.lastAssistantAt : at) };
        return;
      }
      if (event.kind === 'compaction' && event.data.phase === 'done'
        && (!event.turnId || event.turnId === cycle.turnId)) {
        cycle.compacted = true;
        cycle.reply = undefined;
        if (cycle.finished) this.watch.schedule(id);
      }
      if (event.kind === 'turn.end' && event.turnId === cycle.turnId && !cycle.finished) {
        const last = session.current.lastTurn;
        // 主观察者可能一次追上整轮。没亲见运行中的 turn 时，只有流尾的收尾能排除中间已退出再启动。
        if (last?.turnId === cycle.turnId && !session.current.turn
          && (cycle.witnessed || event.seq === session.stream.seq)) {
          cycle.finished = last;
          cycle.boundary = session.current.compaction;
          if (event.data.compacted) cycle.compacted = true;
        }
        const end = this.watch.onEvent(event, focus);
        if (this.cycles.get(id) === cycle) {
          if (end || (!cycle.reply && !cycle.compacted)) this.cycles.delete(id);
          // 先排进串行队列的普通消息或自主回合可能不经过 onMessage。只有新回复才能解除旧轮的已检查标记。
          else if (cycle.finished && cycle.reply && !cycle.compacted) this.watch.forget(id, cycle.live);
        }
        return end;
      }
    }
    return this.watch.onEvent(event, focus);
  }

  readonly send: IdleCompactOptions['send'] = async (id, message, live) => {
    const cycle = this.cycles.get(id);
    const session = this.local(id);
    const rejected = () => fault('CONFLICT', '闲置预压缩检查已失效');
    if (!session || !cycle?.reply || cycle.session !== session || cycle.live !== live || cycle.checkId !== undefined) {
      throw rejected();
    }
    const { main, reply } = cycle;
    const { seq } = session.stream;
    const record = session.record;
    cycle.checkId = message.messageId;
    const ready = () => {
      if (this.disposed || !this.options.quiescent(id)) return false;
      const view = this.advisor(id);
      const state = session.current;
      if (view?.ttlMs !== IDLE_TTL_1H_MS || view.lastAssistantAt <= 0 || !Number.isFinite(view.used) || state.status !== 'idle'
        || state.queue.length || state.requests.length || record.requests?.length
        || state.compaction?.phase === 'running' || state.background.some(t => t.state === 'running')) return false;
      // 宿主回调可能同步接手、重排或关闭。查完占用再读钟，随后只比较当前设置和本机身份。
      const now = this.options.now();
      const settings = this.watch.idleCompactSettings();
      return settings.enabled && view.used >= settings.minTokens
        && now >= view.lastAssistantAt + IDLE_TTL_1H_MS - IDLE_LEAD_MS && now < view.lastAssistantAt + IDLE_TTL_1H_MS
        && this.cycles.get(id) === cycle && cycle.reply === reply && session.stream.seq === seq
        && session.record === record && !session.busy && !session.restart
        && this.local(id) === session && session.live === live && this.options.mains.peek(id) === main;
    };
    try {
      const result = await session.send(message, ready);
      if (!result) throw rejected();
      return result;
    } catch (error) {
      cycle.checkId = null;
      throw error;
    }
  };

  forget(id: string, live?: object) {
    if (!live || this.cycles.get(id)?.live === live) this.cycles.delete(id);
    this.watch.forget(id, live);
  }

  dispose() {
    this.disposed = true;
    this.cycles.clear();
    this.cursors = new WeakMap();
    this.watch.dispose();
  }
}
