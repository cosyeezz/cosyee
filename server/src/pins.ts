// 置顶：手动置顶（一直保留到取消）+ 自动置顶。
// 自动置顶规则：新会话 / 开始执行 / 出现状态点（橙=需要处理、绿=执行中、蓝=已完成未看）时自动置顶，
// 有状态点期间一直保留；状态点消失（看过了 / 处理完）后空闲满 15 分钟回到工作空间列表，期间查看或新操作会顺延 15 分钟。
// 数据在 state.json 的 pinned / autoPinned 里；到期靠内部定时器 + onExpire 回调推送给前端，不需要刷新页面。
import type { PinKind } from '@cosyee/shared';
import { sessionEntry, setSessionEntry } from './engine/shared/pathIds.js';
import { scheduler } from './scheduler/index.js';
import { HttpError, type StateStore } from './workspaces.js';

/** 自动置顶在会话没有状态点后保留的时间 */
export const AUTO_PIN_IDLE_MS = 15 * 60 * 1000;
/** setTimeout 的最大延迟（超过会立即触发） */
const MAX_TIMER_MS = 2 ** 31 - 1;

export interface PinsOptions {
  now?: () => number;
  idleMs?: number;
  /** 有自动置顶到期被清掉时调用，带上原目录 */
  onExpire?: (id: string, cwd: string) => void;
  /** 会话当前是否有状态点（server.ts 里接 DotState；服务重启后持久化的蓝点也据此保持置顶） */
  hasStatus?: (id: string) => boolean;
  /** 是否为跨机协作（peer）会话：跨机会话跳过自动置顶，手动置顶不受影响 */
  isPeer?: (id: string) => boolean;
}

export interface PinEntry {
  id: string;
  cwd: string;
  kind: PinKind;
}

let pinsScheduleSequence = 0;

export class Pins {
  private readonly now: () => number;
  private readonly idleMs: number;
  private readonly onExpire: (id: string, cwd: string) => void;
  private readonly hasStatus: (id: string) => boolean;
  private readonly isPeer: (id: string) => boolean;
  /** 当前有状态点的会话（有状态期间自动置顶永不过期） */
  private readonly active = new Set<string>();
  private readonly scheduleId = `session.auto-unpin:${++pinsScheduleSequence}`;

  constructor(private readonly store: StateStore, opts: PinsOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.idleMs = opts.idleMs ?? AUTO_PIN_IDLE_MS;
    this.onExpire = opts.onExpire ?? (() => {});
    this.hasStatus = opts.hasStatus ?? (() => false);
    this.isPeer = opts.isPeer ?? (() => false);
    // 不在构造时立刻清理：等 manager 把重启前残留的待回应请求（橙点）登记完再按到期定时清
    this.schedule();
  }

  /**
   * 会话状态点出现 / 消失时调用（DotState.onChange）。返回置顶集合是否变化。
   * 出现：自动置顶（手动置顶 / 已删除的除外；用户在有状态期间手动取消的，要等状态消失后下一次出现才回来）。
   * 消失：从此刻起计 15 分钟。
   */
  onStatus(id: string, cwd: string | undefined, has: boolean): boolean {
    if (this.isPeer(id)) {
      if (!has) this.active.delete(id);
      return false;
    }
    const st = this.store.state;
    if (has) {
      const was = this.active.has(id);
      this.active.add(id);
      if (was) return false;
      if (sessionEntry(st.deleted, id) || sessionEntry(st.pinned, id)) return false;
      const a = sessionEntry(st.autoPinned, id);
      if (a) {
        a.since ??= a.at;
        a.at = this.now();
        this.store.save();
        this.schedule();
        return false;
      }
      if (!cwd) return false;
      setSessionEntry(st.autoPinned, id, { cwd, at: this.now(), since: this.now() });
      this.store.save();
      this.schedule();
      return true;
    }
    this.active.delete(id);
    const a = sessionEntry(st.autoPinned, id);
    if (a) {
      a.since ??= a.at;
      a.at = this.now(); // 从状态消失的时刻开始计 15 分钟
      this.store.save();
    }
    this.schedule();
    return false; // 状态消失瞬间置顶集合没有变（仍在置顶区）
  }

  /** 新建会话（分支 / 新会话执行等）：自动置顶，空闲 15 分钟后回到工作空间 */
  autoPin(id: string, cwd: string): boolean {
    if (this.isPeer(id)) return false;
    const st = this.store.state;
    if (sessionEntry(st.deleted, id) || sessionEntry(st.pinned, id)) return false;
    const prev = sessionEntry(st.autoPinned, id);
    const existed = !!prev && this.kind(id) === 'auto';
    setSessionEntry(st.autoPinned, id, { cwd, at: this.now(), since: existed ? (prev.since ?? prev.at) : this.now() });
    this.store.save();
    this.schedule();
    return !existed;
  }

  /** 会话有新活动（查看 / 一轮结束 / 新操作）时顺延自动置顶的到期时间 */
  touch(id: string): void {
    const a = sessionEntry(this.store.state.autoPinned, id);
    if (!a) return;
    a.since ??= a.at;
    a.at = this.now();
    this.store.save();
    this.schedule();
  }

  /** 有状态点（执行中 / 需要处理 / 未读）的会话不会过期 */
  private held(id: string): boolean {
    return this.active.has(id) || this.hasStatus(id);
  }

  /** 会话当前是否有状态点（执行中等；置顶列表据此给还没落盘的新会话出占位行） */
  isRunning(id: string): boolean {
    return this.held(id);
  }

  kind(id: string): PinKind | null {
    const st = this.store.state;
    if (sessionEntry(st.pinned, id)) return 'manual';
    if (this.isPeer(id)) return null;
    const a = sessionEntry(st.autoPinned, id);
    if (a && (this.held(id) || this.now() - a.at < this.idleMs)) return 'auto';
    return null;
  }

  pin(id: string, cwd: string): void {
    const st = this.store.state;
    if (sessionEntry(st.deleted, id)) throw new HttpError(409, '该会话已删除，请先恢复');
    setSessionEntry(st.pinned, id, { cwd, pinnedAt: this.now() });
    delete st.autoPinned[id];
    this.store.save();
    this.schedule();
  }

  /** 取消置顶：手动与自动都清掉。有状态点的会话取消后保持隐藏，直到状态消失后下一次出现。 */
  unpin(id: string): void {
    this.clear(id);
  }

  /** 清掉某个会话的所有置顶（取消置顶 / 删除 / 永久删除共用） */
  clear(id: string): void {
    const st = this.store.state;
    if (!sessionEntry(st.pinned, id) && !sessionEntry(st.autoPinned, id)) return;
    delete st.pinned[id];
    delete st.autoPinned[id];
    this.store.save();
    this.schedule();
  }

  /**
   * 当前有效的置顶：手动在前，其后自动；组内都按进入置顶区的先后正序，后进来的排在后面。
   * 查看 / 点击 / 新活动只顺延自动置顶的到期时间，不改变顺序。
   */
  list(): PinEntry[] {
    const st = this.store.state;
    const manual = Object.entries(st.pinned)
      .sort((a, b) => a[1].pinnedAt - b[1].pinnedAt)
      .map(([id, e]): PinEntry => ({ id, cwd: e.cwd, kind: 'manual' }));
    const auto = Object.entries(st.autoPinned)
      .filter(([id]) => this.kind(id) === 'auto')
      .sort((a, b) => (a[1].since ?? a[1].at) - (b[1].since ?? b[1].at))
      .map(([id, e]): PinEntry => ({ id, cwd: e.cwd, kind: 'auto' }));
    return [...manual, ...auto];
  }

  /** 清掉已过期的自动置顶。返回是否清掉了东西。notify 为 true 时调用 onExpire。 */
  sweep(notify = true): boolean {
    const st = this.store.state;
    let changed = false;
    for (const [id, a] of Object.entries(st.autoPinned)) {
      if (this.held(id)) continue;
      if (this.now() - a.at >= this.idleMs) {
        delete st.autoPinned[id];
        if (notify) this.onExpire(id, a.cwd);
        changed = true;
      }
    }
    if (changed) {
      this.store.save();
    }
    this.schedule();
    return changed;
  }

  /** 按最早的到期时间安排下一次 sweep */
  private schedule(): void {
    let earliest = Infinity;
    for (const [id, a] of Object.entries(this.store.state.autoPinned)) {
      if (this.held(id)) continue;
      earliest = Math.min(earliest, a.at + this.idleMs);
    }
    if (earliest === Infinity) {
      scheduler.unregister(this.scheduleId);
      return;
    }
    const delay = Math.min(Math.max(earliest - this.now(), 0) + 50, MAX_TIMER_MS);
    scheduler.register({
      id: this.scheduleId,
      owner: 'session:pins',
      title: '自动取消会话置顶',
      group: 'session',
      lane: 'disk',
      cost: 'low',
      schedule: { kind: 'once', at: Date.now() + delay },
      run: () => { this.sweep(); },
    });
  }

  dispose(): void {
    scheduler.unregister(this.scheduleId);
  }
}
