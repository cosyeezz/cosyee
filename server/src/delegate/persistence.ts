// 委派任务快照、编号表、结果缓存与防抖落盘管理。
// 自身拥有写盘定时器、编号表、结果表、已存结果标记与保存失败标记；DelegateJobs 经由窄接口交互。
import { randomUUID } from 'node:crypto';
import { isUnfinishedDelegate, type DelegateJobState, type DelegateNotification, type DelegateRunRoute, type SubagentRoute } from '@cosyee/shared';
import {
  isValidConvId,
  MAX_ID_CACHE,
  MAX_JOBS,
  PERSIST_RESULT_MAX,
  PERSIST_TRUNC_MARK,
} from './format.js';
import { pendingFollowUps, type Gen, type LatestAppend, type QItem } from './jobTypes.js';
import type { DelegateIdRecord, DelegateIndexEntry, PersistedJob, PersistedJobs } from './record.js';
import type { DelegateCommit } from './store.js';

export interface PersistableJob {
  taskId?: string;
  conversationId: string;
  toolUseId: string;
  description: string;
  agent: { name: string };
  background: boolean;
  state: DelegateJobState;
  startedAt: number;
  endedAt?: number;
  error?: string;
  originalPrompt: string;
  latestAppend?: LatestAppend;
  cwd: string;
  cwdExplicit?: boolean;
  persistedRoute: SubagentRoute | null;
  runRoute?: DelegateRunRoute;
  gen: Pick<Gen, 'requestedAccountId' | 'sending'>;
  skillNames: string[];
  toolCalls: number;
  compactNote?: string;
  queue: readonly QItem[];
}

export interface PersistenceStorage {
  results?: { readResult(id: string): Promise<string | null> };
  ids?: { saveId(id: string, rec: DelegateIdRecord): Promise<void>; readId(id: string): Promise<DelegateIdRecord | null> };
  persist?: {
    atomicBindings?: true;
    save(data: PersistedJobs, commit: DelegateCommit): Promise<void>;
    load(): PersistedJobs | null;
    upsertIndex?(entries: DelegateIndexEntry[]): Promise<void>;
  };
}

interface DelegatePersistenceOptions {
  controlled?(): boolean;
  authority?(): import('../hub/assignmentRuntime.js').JobAuthority | undefined;
  storage: PersistenceStorage;
  persistDebounceMs: number;
  getJobs: () => readonly PersistableJob[];
  getPending: () => readonly { readonly n: Readonly<DelegateNotification> }[];
  getUnread: () => Iterable<Readonly<DelegateNotification>>;
  getProtectedConvIds: () => Set<string>;
  warn?: (msg: string, err: unknown) => void;
}

function toIndexEntry(j: PersistableJob): DelegateIndexEntry {
  return {
    toolUseId: j.toolUseId,
    ...(j.taskId && { taskId: j.taskId }),
    conversationId: j.conversationId,
    description: j.description,
    agent: j.agent.name,
    background: j.background,
    state: j.state,
    startedAt: j.startedAt,
    ...(j.endedAt !== undefined ? { endedAt: j.endedAt } : {}),
    ...(j.runRoute ? { route: j.runRoute } : {}),
    ...(j.error ? { error: j.error } : {}),
  };
}

export function toPersistedJob(j: PersistableJob): PersistedJob {
  const followUps: NonNullable<PersistedJob['followUps']> = [];
  let pendingInitial: PersistedJob['pendingInitial'];
  if (isUnfinishedDelegate(j.state)) {
    for (const item of pendingFollowUps(j, true)) {
      const { text, steer, visible, mailId } = item;
      if (item.initial) pendingInitial = { visible: visible === true, ...(mailId && { mailId }) };
      else followUps.push({ text, steer, ...(visible !== undefined ? { visible } : {}), ...(mailId && { mailId }) });
    }
  }
  return {
    ...(pendingInitial && { pendingInitial }),
    ...(followUps.length ? { followUps } : {}),
    ...(j.taskId && { taskId: j.taskId }),
    ...(j.latestAppend && { latestAppend: j.latestAppend }),
    conversationId: j.conversationId,
    toolUseId: j.toolUseId,
    description: j.description,
    agent: j.agent.name,
    background: j.background,
    state: j.state,
    startedAt: j.startedAt,
    ...(j.endedAt !== undefined ? { endedAt: j.endedAt } : {}),
    ...(j.error ? { error: j.error } : {}),
    ...(j.originalPrompt ? { prompt: j.originalPrompt } : {}),
    ...(j.cwd ? { cwd: j.cwd } : {}),
    ...(j.cwdExplicit ? { cwdExplicit: true } : {}),
    ...(j.persistedRoute !== null ? { route: j.persistedRoute } : {}),
    ...(j.gen.requestedAccountId ? { requestedAccountId: j.gen.requestedAccountId } : {}),
    ...(j.skillNames.length ? { skills: j.skillNames } : {}),
    ...(j.toolCalls > 0 ? { toolCalls: j.toolCalls } : {}),
    ...(j.compactNote ? { compactNote: j.compactNote } : {}),
  };
}

export class DelegatePersistence {
  /** result_id → 完整结果，只留最近的；更早的从 storage.results 取 */
  private readonly results = new Map<string, string>();
  /** 子会话 session_id → 后端会话映射 */
  private readonly idMap = new Map<string, DelegateIdRecord>();
  /** 换号失去/重建会话与在途输入回队/出队必须同批提交。只撤销已提交的那个版本。 */
  private readonly pendingBindings = new Map<string, DelegateIdRecord>();
  /** 全文已随快照落盘的结果：快照里对应的通知正文只存开头 */
  private readonly savedResults = new Set<string>();
  /** 等下一次快照一起写的结果和交接授权 */
  private commit: { results: NonNullable<DelegateCommit['results']>; handoff?: DelegateCommit['handoff'] } = { results: [] };
  private readonly readResults = new Set<string>();
  private handoffWriting = false;
  private handoffDirty = false;
  private saveFailed = false;
  private saveFailures = 0;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private lastPersistP: Promise<void> = Promise.resolve();
  private saveTail: Promise<void> | null = null;
  private lastIndexJson: string | null = null;
  private closed = false;
  private disposed = false;
  private readonly warn: (msg: string, err: unknown) => void;

  constructor(private readonly o: DelegatePersistenceOptions) {
    this.warn = o.warn ?? ((msg, err) => console.warn(msg, err instanceof Error ? err.message : err));
  }

  /** 启动恢复的读取部分：只负责从持久化存储读出快照，不做续跑/中断决策 */
  load(): PersistedJobs | null {
    return this.o.storage.persist?.load() ?? null;
  }

  indexSnapshot(): DelegateIndexEntry[] {
    return this.o.getJobs().filter((j) => j.toolUseId).map(toIndexEntry);
  }

  snapshotPersisted(): PersistedJobs {
    const jobs: PersistedJob[] = this.o.getJobs().map(toPersistedJob);
    const unreadNotifications: DelegateNotification[] = [];
    for (const n of this.o.getUnread()) {
      if (!n.resultId) continue;
      // unread 仅用于压缩后提醒，全文已单独落盘，快照里不重复存正文
      unreadNotifications.push({
        ...n,
        result: '',
      });
    }
    return {
      jobs,
      ...(this.o.controlled?.() && { controlled: true }),
      pendingNotifications: this.o.getPending().map((p) => {
        const n = p.n;
        // 全文已单独落盘：快照里只留开头（通知注入只用开头的错误原因，全文靠 AgentResult 取）
        if (n.result.length <= PERSIST_RESULT_MAX || !n.resultId || !this.savedResults.has(n.resultId)) return n;
        return { ...n, result: n.result.slice(0, PERSIST_RESULT_MAX) + PERSIST_TRUNC_MARK };
      }),
      ...(unreadNotifications.length ? { unreadNotifications } : {}),
    };
  }

  resultRead(id: string): void {
    if (this.o.storage.persist) this.readResults.add(id);
  }

  schedulePersist(immediate: boolean): void {
    if (!this.o.storage.persist || this.disposed || this.closed) return;
    if (immediate) {
      if (this.persistTimer) {
        clearTimeout(this.persistTimer);
        this.persistTimer = null;
      }
      this.writePersist();
      return;
    }
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.writePersist();
    }, this.o.persistDebounceMs);
    this.persistTimer.unref?.();
  }

  /** 普通刷新只等本轮收尾；严格屏障还要补写上次失败回滚的快照，单次调用不循环重试。 */
  async flushPersist(strict = false): Promise<void> {
    const failures = this.saveFailures;
    const dirty = () => this.saveFailed || this.readResults.size > 0 || this.pendingBindings.size > 0 || this.commit.results.length > 0 || !!this.commit.handoff;
    let retry = strict && this.o.storage.persist && dirty();
    let barrier: Promise<void>;
    do {
      if (this.persistTimer) {
        clearTimeout(this.persistTimer);
        this.persistTimer = null;
        retry = false;
        this.writePersist();
      }
      barrier = this.lastPersistP;
      await barrier;
      if (retry && barrier === this.lastPersistP && !this.persistTimer && failures === this.saveFailures &&
          dirty() && !this.closed && !this.disposed) {
        retry = false;
        this.writePersist();
      }
    } while (barrier !== this.lastPersistP || this.persistTimer);
    // 后台保存捕获异常以保留重试材料；显式屏障不能把捕获当成提交成功。
    if (strict && this.o.storage.persist && (failures !== this.saveFailures || dirty())) {
      throw new Error('委派快照尚未落盘');
    }
  }

  /** 先刷掉待防抖的落盘，再停止后续落盘 */
  beginClosing(): void {
    if (this.closed) return;
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
      this.writePersist();
    }
    this.closed = true;
  }

  /** 会话永久删除后禁止任何后续落盘 */
  dispose(): void {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    this.disposed = true;
  }

  setHandoff(target: string, notices: readonly DelegateNotification[]): void {
    if (!this.o.storage.persist) return;
    if (this.hasPendingHandoff() || this.closed || this.disposed) throw new Error('委派交接尚未提交或已关闭');
    this.commit.handoff = { target, notices: [...notices] };
  }

  hasPendingHandoff(): boolean {
    return this.handoffWriting || !!this.commit.handoff;
  }

  /** 交接只携带快照内的会话和未读结果，不能依靠来源曾经读过的缓存跨越归属边界。 */
  retainTransferred(data: PersistedJobs): void {
    const ids = new Set(data.jobs.map(j => j.conversationId));
    const results = new Set<string>();
    for (const n of [...data.pendingNotifications, ...data.unreadNotifications ?? []]) {
      ids.add(n.conversationId);
      if (n.resultId) results.add(n.resultId);
    }
    for (const id of this.idMap.keys()) if (!ids.has(id)) this.idMap.delete(id);
    for (const id of this.results.keys()) if (!results.has(id)) this.results.delete(id);
    this.lastIndexJson = null;
  }

  /** 结果先进内存，由调用方随后的快照一起落盘 */
  storeResult(text: string, conversationId: string): string {
    const resultId = `res_${randomUUID().replace(/-/g, '')}`;
    this.o.authority?.()?.result(conversationId, resultId);
    this.results.set(resultId, text);
    if (this.results.size > MAX_JOBS) this.results.delete(this.results.keys().next().value!);
    if (this.o.storage.persist) this.commit.results = [...this.commit.results, { id: resultId, conversationId, text }];
    return resultId;
  }

  getCachedResult(resultId: string): string | undefined {
    return this.results.get(resultId);
  }

  async readResult(resultId: string): Promise<string | null> {
    return this.results.get(resultId) ?? (await this.o.storage.results?.readResult(resultId)) ?? null;
  }

  getId(id: string): DelegateIdRecord | undefined {
    return this.idMap.get(id);
  }

  saveIdRecord(id: string, rec: DelegateIdRecord, withSnapshot = false): void {
    if (this.disposed || !isValidConvId(id)) return;
    if (rec.sessionId) this.o.authority?.()?.started(id, rec.sessionId);
    this.cacheId(id, rec);
    if (!this.closed && this.o.storage.persist?.atomicBindings && (withSnapshot || this.pendingBindings.has(id))) {
      this.pendingBindings.set(id, { ...rec });
      this.schedulePersist(true);
      return;
    }
    this.o.storage.ids?.saveId(id, rec).catch((e) => this.warn('[delegate] 委派会话落盘失败:', e));
    if (withSnapshot) this.schedulePersist(true);
  }

  async resolveIdRecord(id: string): Promise<DelegateIdRecord | null> {
    const cached = this.idMap.get(id);
    if (cached) return cached;
    if (!isValidConvId(id)) return null;
    if (this.o.storage.ids) {
      const port = this.o.storage.ids;
      const disk = await port.readId(id);
      if (port !== this.o.storage.ids) return this.resolveIdRecord(id);
      if (disk) {
        // 等磁盘期间可能已经写进了更新的记录
        const fresh = this.idMap.get(id);
        if (fresh) return fresh;
        this.cacheId(id, disk);
      }
      return disk;
    }
    return null;
  }

  /** 任务因超过 MAX_JOBS 被淘汰时，异步写回不淘汰的会话级索引 */
  upsertEvictedIndex(job: PersistableJob): void {
    if (job.toolUseId && this.o.storage.persist?.upsertIndex) {
      void this.o.storage.persist.upsertIndex([toIndexEntry(job)]).catch(() => {});
    }
  }

  /** 放进内存缓存；超过上限丢掉最早放进去的（活跃/暂停任务的不丢，丢掉的之后从磁盘重读） */
  private cacheId(id: string, rec: DelegateIdRecord): void {
    this.idMap.delete(id);
    this.idMap.set(id, rec);
    if (this.idMap.size <= MAX_ID_CACHE) return;
    const protectedIds = this.o.getProtectedConvIds();
    for (const k of this.idMap.keys()) {
      if (this.idMap.size <= MAX_ID_CACHE) break;
      if (!protectedIds.has(k) && k !== id) this.idMap.delete(k);
    }
  }

  private writePersist(): void {
    const { persist } = this.o.storage;
    if (!persist) return;
    // save 的拒绝在微任务里才回滚；期间不能用无授权的第二份快照单独提交出队。
    if (this.handoffWriting) { this.handoffDirty = true; return; }
    const commit = {
      ...this.commit,
      ...(this.readResults.size && { readResults: [...this.readResults] }),
      ...(this.pendingBindings.size && { bindings: Array.from(this.pendingBindings, ([id, record]) => ({ id, record })) }),
    };
    this.handoffWriting = !!commit.handoff;
    this.commit = { results: [] };
    for (const r of commit.results) this.savedResults.add(r.id);
    while (this.savedResults.size > MAX_JOBS * 4) this.savedResults.delete(this.savedResults.values().next().value!);
    // 空闲时直接进入 SQLite 同步事务；有在途写入时先冻结本次快照，再按提交顺序写入。
    const previous = this.saveTail;
    const save = (async () => {
      const data = this.snapshotPersisted();
      if (!previous) return persist.save(data, commit);
      const snapshot = structuredClone(data);
      await previous;
      return persist.save(snapshot, commit);
    })().then(() => {
      for (const id of commit.readResults ?? []) this.readResults.delete(id);
      for (const { id, record } of commit.bindings ?? []) {
        if (this.pendingBindings.get(id) === record) this.pendingBindings.delete(id);
      }
      this.saveFailed = false;
    }, (e) => {
      // 没写成的留给下一次快照，通知正文也改回全文
      for (const r of commit.results) this.savedResults.delete(r.id);
      this.commit = {
        // MAX_JOBS 只限制近期缓存，尚未提交的全文不能随缓存淘汰。
        results: [...commit.results, ...this.commit.results],
        handoff: this.commit.handoff ?? commit.handoff,
      };
      if (!this.saveFailed) this.warn('[delegate] 任务落盘失败，下次变更时重试:', e);
      this.saveFailures++;
      this.saveFailed = true;
    });
    this.saveTail = save;
    void save.then(() => {
      if (this.saveTail === save) this.saveTail = null;
    });
    const tasks: Promise<void>[] = [this.handoffWriting ? save.then(() => {
      this.handoffWriting = false;
      const dirty = this.handoffDirty;
      this.handoffDirty = false;
      // closed 只拦新请求；关闸前已接收的变更仍由 flushPersist 等到补写完成。
      if (dirty && !this.disposed) this.writePersist();
    }) : save];
    if (persist.upsertIndex) {
      const entries = this.indexSnapshot();
      if (entries.length > 0) {
        const serialized = JSON.stringify(entries);
        if (serialized !== this.lastIndexJson) {
          this.lastIndexJson = serialized;
          tasks.push(
            persist.upsertIndex(entries).catch(() => {
              if (this.lastIndexJson === serialized) this.lastIndexJson = null;
            }),
          );
        }
      }
    }
    this.lastPersistP = Promise.all([this.lastPersistP, ...tasks]).then(() => undefined);
  }
}
