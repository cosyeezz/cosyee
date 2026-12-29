// 会话状态点：attention（有待回应的提问 / 计划审阅）→ 橙；waiting（本轮已答完，在等后台委派 / 子代理 / 排队）→ 绿空心；
// running（进程或后台任务在跑）→ 绿；error（出错停下未处理，查看不清除）→ 红；retry（出错后等自动重试）→ 琥珀空心；
// unread（一轮结束时没人订阅且未查看）→ 蓝；其余不显示。状态点变化通过 onChange 通知（置顶据此保持 / 开始计时）。
import fs from 'node:fs';
import path from 'node:path';
import type { RunStatus, SessionPhase, SessionDot, StopInfo } from '@cosyee/shared';
import { isSafeId } from './engine/shared/pathIds.js';
import type { StateStore } from './workspaces.js';

/** 后台任务来源：claude=Claude 原生后台子代理/命令（随进程退出清零）；delegate=Antigravity 委派任务（独立于进程） */
export type BackgroundSource = 'claude' | 'delegate';

/** 主会话执行阶段（落盘到 <state>/inflight.json，供服务重启后决定续接策略） */
export type InflightPhase = 'generating' | 'tool-running' | 'tool-boundary' | 'waiting-user' | 'drained';

export const INFLIGHT_PHASES: readonly InflightPhase[] = ['generating', 'tool-running', 'tool-boundary', 'waiting-user', 'drained'];

export interface InflightRecord {
  cwd: string;
  at: number;
  phase: InflightPhase;
  toolUseId?: string;
}

export interface InflightEntry extends InflightRecord {
  id: string;
}

const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

/** 同步原子写 JSON：临时文件 + fsync + rename（Windows EPERM/EBUSY 短暂重试） */
export function writeJsonAtomicSync(file: string, data: unknown, tmpSuffix: string): void {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.${tmpSuffix}.tmp`;
  const json = JSON.stringify(data, null, 2);
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeFileSync(fd, json, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (e) {
      if (i >= 5) {
        try {
          fs.rmSync(tmp, { force: true });
        } catch { /* ignore */ }
        throw e;
      }
      try {
        Atomics.wait(SLEEP_BUF, 0, 0, 10 * (i + 1));
      } catch { /* ignore */ }
    }
  }
}

function sanitizeInflightMap(raw: unknown, deleted?: Record<string, unknown>): Record<string, InflightRecord> {
  const out: Record<string, InflightRecord> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [id, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!isSafeId(id) || deleted?.[id]) continue;
    const e = v as Record<string, unknown> | null;
    if (!e || typeof e !== 'object' || typeof e.cwd !== 'string' || !e.cwd) continue;
    const at = typeof e.at === 'number' && Number.isFinite(e.at) ? e.at : 0;
    const rawPhase = typeof e.phase === 'string' ? e.phase : '';
    const phase: InflightPhase = INFLIGHT_PHASES.includes(rawPhase as InflightPhase) ? (rawPhase as InflightPhase) : 'generating';
    const toolUseId = phase === 'tool-running' && typeof e.toolUseId === 'string' && e.toolUseId.length > 0 ? e.toolUseId : undefined;
    out[id] = { cwd: e.cwd, at, phase, ...(toolUseId ? { toolUseId } : {}) };
  }
  return out;
}

/** 停止记录对应的状态点：等自动重试（含重试那一轮）→ retry；放弃 / 停止 / 中断 → error */
function stopMark(info: StopInfo | null | undefined): 'error' | 'retry' | null {
  if (!info) return null;
  return info.state === 'waiting' || info.state === 'retrying' || info.state === 'compacting' ? 'retry' : 'error';
}

/** 状态点变化回调：before / after 为变化前后的状态点 */
export type DotChangeListener = (id: string, before: SessionDot, after: SessionDot) => void;

// phase 表示流程，不等于引擎正在执行：排队、重试也可为 running，交接和待答可遮住执行。
export function sessionIndicators(f: {
  phase: SessionPhase; engine?: RunStatus; background: boolean; attention: boolean;
  waiting: boolean; unread: boolean; stop?: 'retry' | 'error';
}): { phase: SessionPhase; running: boolean; dot: SessionDot } {
  const running = f.background || f.engine === 'starting' || f.engine === 'running';
  const dot = f.attention ? 'attention' : running ? (f.waiting ? 'waiting' : 'running') :
    f.stop ?? (f.unread ? 'unread' : null);
  return { phase: f.phase, running, dot };
}

export class DotState {
  engineStatus: (id: string) => RunStatus | undefined = () => undefined;
  /** 有待用户回应请求（提问 / 计划审阅）的会话 */
  private attention = new Set<string>();
  /** 本轮模型已答完、在等后台（委派 / 子代理 / 排队）的会话 */
  private waiting = new Set<string>();
  /** 状态点变化时调用（manager 接到置顶：有状态一直置顶，状态消失后开始计时） */
  onChange: DotChangeListener | null = null;
  onRunningChange: ((id: string) => void) | null = null;
  /** 按会话、按来源记录活跃后台任务数，不同来源互不覆盖 */
  private background = new Map<string, Partial<Record<BackgroundSource, number>>>();
  /** 因错误停下、尚未处理的会话（镜像 state.json 的 stops） */
  private stopMarks = new Map<string, 'error' | 'retry'>();
  private readonly inflightFile: string;
  private inflight: Record<string, InflightRecord> = {};
  // 只标记本进程中新建的运行点，不落盘；重启加载、旧点更新均仍按恢复候选处理。
  private readonly liveInflight = new WeakSet<InflightRecord>();
  isLiveInflight(id: string) { return this.liveInflight.has(this.inflight[id]!); }
  private tmpSeq = 0;

  constructor(private readonly store: StateStore) {
    this.inflightFile = path.join(this.store.dir, 'inflight.json');
    this.loadAndMigrateInflight();
    for (const [id, info] of Object.entries(this.store.state.stops ?? {})) {
      const mark = stopMark(info);
      if (mark) this.stopMarks.set(id, mark);
    }
  }

  /** inflight.json 绝对路径 */
  get inflightPath(): string {
    return this.inflightFile;
  }

  /** state 目录绝对路径 */
  get stateDir(): string {
    return this.store.dir;
  }

  private loadAndMigrateInflight(): void {
    const deleted = this.store.state.deleted;
    try {
      const raw = JSON.parse(fs.readFileSync(this.inflightFile, 'utf8'));
      this.inflight = sanitizeInflightMap(raw, deleted);
    } catch {
      this.inflight = {};
    }
    // 兼容旧版 state.json 里的 inflight：迁移一次到 inflight.json 并从 state.json 删除
    const legacy = this.store.state.inflight;
    if (legacy && Object.keys(legacy).length > 0) {
      const migrated = sanitizeInflightMap(legacy, deleted);
      let merged = false;
      for (const [id, rec] of Object.entries(migrated)) {
        if (!this.inflight[id]) {
          this.inflight[id] = rec;
          merged = true;
        }
      }
      this.store.state.inflight = {};
      this.store.save();
      if (merged || fs.existsSync(this.inflightFile)) {
        this.writeInflightSync();
      }
    }
  }

  private writeInflightSync(): void {
    try {
      writeJsonAtomicSync(this.inflightFile, this.inflight, String(++this.tmpSeq));
    } catch (e) {
      console.warn('[state] 写入 inflight.json 失败:', e instanceof Error ? e.message : e);
    }
  }

  /** 比较前后状态点，有变化时回调 onChange。返回是否有变化。 */
  private settle(id: string, before: SessionDot): boolean {
    const after = this.dot(id);
    if (before === after) return false;
    try {
      this.onChange?.(id, before, after);
    } catch (e) {
      console.warn('[state] 状态点回调失败:', e instanceof Error ? e.message : e);
    }
    return true;
  }

  private settleRunning(id: string, before: SessionDot, wasRunning: boolean): boolean {
    const changed = this.settle(id, before);
    if (wasRunning !== this.isRunning(id)) this.onRunningChange?.(id);
    return changed;
  }

  /** 引擎先更改 status 再通知。旧值只用于比较事件边沿，不作为查询来源。 */
  setRunning(id: string, running: boolean, previous: RunStatus | undefined): boolean {
    const before = this.indicators(id, 'idle', previous ?? 'idle');
    if (!running) this.waiting.delete(id);
    return this.settleRunning(id, before.dot, before.running);
  }

  /** 本轮模型已答完、正在等后台（limbo）。返回 dot 是否有变化。 */
  setWaiting(id: string, on: boolean): boolean {
    const before = this.dot(id);
    if (on) this.waiting.add(id);
    else this.waiting.delete(id);
    return this.settle(id, before);
  }

  /** 会话是否有待用户回应的请求（提问 / 计划审阅）。返回 dot 是否有变化。 */
  setAttention(id: string, on: boolean): boolean {
    const before = this.dot(id);
    if (on) this.attention.add(id);
    else this.attention.delete(id);
    return this.settle(id, before);
  }

  hasAttention(id: string): boolean {
    return this.attention.has(id);
  }

  /** 更新会话某来源的活跃后台任务数（<=0 视为无活跃任务）。返回 dot 是否有变化。 */
  setBackground(id: string, count: number, source: BackgroundSource = 'claude'): boolean {
    const before = this.dot(id);
    const wasRunning = this.isRunning(id);
    const n = count > 0 ? count : 0;
    let entry = this.background.get(id);
    if (n > 0) {
      if (!entry) this.background.set(id, (entry = {}));
      entry[source] = n;
    } else if (entry) {
      delete entry[source];
      if (!entry.claude && !entry.delegate) this.background.delete(id);
    }
    return this.settleRunning(id, before, wasRunning);
  }

  /** 一轮结束：没有任何订阅者时标记未读。返回 dot 是否有变化。 */
  turnFinished(id: string, hasSubscribers: boolean): boolean {
    const before = this.dot(id);
    if (!hasSubscribers) {
      this.store.state.unread[id] = true;
      this.store.save();
    }
    return this.settle(id, before);
  }

  /** 查看（POST viewed / WS subscribe）：清除蓝点。返回是否真的清除了。 */
  viewed(id: string): boolean {
    if (!this.store.state.unread[id]) return false;
    const before = this.dot(id);
    delete this.store.state.unread[id];
    this.store.save();
    this.settle(id, before);
    return true;
  }

  hasHandoffNotice(id: string, key: string): boolean {
    return this.store.state.handoffNotice?.[id] === key;
  }

  // 与蓝点一起落盘。若用户查看后、交接库记账前断电，不能再点亮。
  markHandoffUnread(id: string, key: string) {
    const notices = this.store.state.handoffNotice ??= {};
    if (notices[id] === key) return false;
    notices[id] = key;
    if (this.store.state.unread[id]) this.store.save();
    else this.markUnread(id);
    return true;
  }

  /** 标记会话为未读（蓝点）。 */
  markUnread(id: string): void {
    if (this.store.state.unread[id]) return;
    const before = this.dot(id);
    this.store.state.unread[id] = true;
    this.store.save();
    this.settle(id, before);
  }

  /**
   * 标记或更新会话正在执行中的阶段（同步原子落盘到 inflight.json）。
   * phase / cwd / toolUseId 均未变化时不重复写盘。
   */
  markInflight(id: string, cwd: string, phase: InflightPhase = 'generating', toolUseId?: string, live = false): void {
    if (!isSafeId(id) || !cwd) return;
    const tid = phase === 'tool-running' && typeof toolUseId === 'string' && toolUseId.length > 0 ? toolUseId : undefined;
    const cur = this.inflight[id];
    // 恢复消费前，运行期阶段通知不能覆盖旧点的原生历史定位和工具证据。
    if (live && cur && !this.liveInflight.has(cur)) return;
    if (cur && cur.cwd === cwd && cur.phase === phase && cur.toolUseId === tid) return;
    const next = { cwd, at: Date.now(), phase, ...(tid ? { toolUseId: tid } : {}) };
    if (live) this.liveInflight.add(next);
    this.inflight[id] = next;
    this.writeInflightSync();
  }

  /** 清除执行中标记；不存在则不写盘。 */
  clearInflight(id: string): void {
    if (!this.inflight[id]) return;
    delete this.inflight[id];
    this.writeInflightSync();
  }

  /** 读取单条执行中记录（副本） */
  getInflight(id: string): InflightRecord | null {
    const cur = this.inflight[id];
    return cur ? { ...cur } : null;
  }

  /** 读取全部执行中记录（副本） */
  allInflight(): Record<string, InflightRecord> {
    const out: Record<string, InflightRecord> = {};
    for (const [id, rec] of Object.entries(this.inflight)) out[id] = { ...rec };
    return out;
  }

  /** 取出满足条件的残留执行中记录并从 inflight.json 移除（未命中的记录原样保留，只写一次盘）。 */
  takeInflight(predicate?: (record: InflightRecord, id: string) => boolean): InflightEntry[] {
    const entries = Object.entries(this.inflight);
    if (!entries.length) return [];
    const taken: InflightEntry[] = [];
    for (const [id, rec] of entries) {
      if (!predicate || predicate(rec, id)) {
        taken.push({ id, ...rec });
        delete this.inflight[id];
      }
    }
    if (!taken.length) return [];
    this.writeInflightSync();
    return taken;
  }

  hasBackground(id: string): boolean {
    const entry = this.background.get(id);
    return !!entry && ((entry.claude ?? 0) > 0 || (entry.delegate ?? 0) > 0);
  }

  isRunning(id: string): boolean {
    return this.indicators(id).running;
  }

  /**
   * 停止记录变化（StopStore.onChange）时调用：waiting / retrying → 等待自动重试；gave_up / stopped → 出错待处理；
   * null = 记录已清除（用户重发 / 回退 / 删除、重试成功）。查看会话不清除。返回 dot 是否有变化。
   */
  setStop(id: string, info: StopInfo | null): boolean {
    const before = this.dot(id);
    const mark = stopMark(info);
    if (mark) this.stopMarks.set(id, mark);
    else this.stopMarks.delete(id);
    return this.settle(id, before);
  }

  indicators(id: string, phase: SessionPhase = 'idle', engine = this.engineStatus(id)) {
    return sessionIndicators({ phase, engine, background: this.hasBackground(id),
      attention: this.attention.has(id), waiting: this.waiting.has(id),
      stop: this.stopMarks.get(id), unread: !!this.store.state.unread[id] });
  }

  dot(id: string): SessionDot {
    return this.indicators(id).dot;
  }
}
