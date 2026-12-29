// 委派任务快照、编号表、结果缓存与防抖落盘管理。
// 自身拥有写盘定时器、编号表、结果表、已存结果标记与保存失败标记；DelegateJobs 经由窄接口交互。
import { randomUUID } from 'node:crypto';
import { isUnfinishedDelegate, type DelegateJobState, type DelegateNotification, type DelegateRunRoute, type SubagentRoute } from '@cosyee/shared';
import {
  isValidConvId,
  LEGACY_CONV_RE,
  MAX_ID_CACHE,
  MAX_JOBS,
  PERSIST_RESULT_MAX,
  PERSIST_TRUNC_MARK,
} from './format.js';
import { pendingFollowUps, type Gen, type QItem } from './jobTypes.js';
import type { DelegateIdRecord, DelegateIndexEntry, PersistedJob, PersistedJobs } from './record.js';
import type { DelegateCommit } from './store.js';

export interface PersistableJob {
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
  cwd: string;
  cwdExplicit?: boolean;
  persistedRoute: SubagentRoute | null;
  runRoute?: DelegateRunRoute;
  gen: Pick<Gen, 'requestedAccountId' | 'sending'>;
  skillNames: string[];
  toolCalls: number;
  wasForeground: boolean;
  compactNote?: string;
  queue: readonly QItem[];
}

export interface PersistenceStorage {
  results?: { readResult(id: string): Promise<string | null> };
  ids?: { saveId(id: string, rec: DelegateIdRecord): Promise<void>; readId(id: string): Promise<DelegateIdRecord | null> };
  persist?: {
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
    conversationId: j.conversationId,
    description: j.description,
    agent: j.agent.name,
    background: j.background,
    state: j.state,
    startedAt: j.startedAt,
    ...(j.endedAt !== undefined ? { endedAt: j.endedAt } : {}),
    ...(j.runRoute ? { route: j.runRoute } : {}),
    ...(j.error ? { error: j.error } : {}),
    ...(j.wasForeground ? { wasForeground: true } : {}),
  };
}

export function toPersistedJob(j: PersistableJob): PersistedJob {
  const followUps: NonNullable<PersistedJob['followUps']> = [];
  if (isUnfinishedDelegate(j.state)) {
    for (const item of pendingFollowUps(j)) {
      const { text, steer, visible } = item;
      followUps.push({ text, steer, ...(visible !== undefined ? { visible } : {}) });
    }
  }
  return {
    ...(followUps.length ? { followUps } : {}),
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
    ...(j.wasForeground ? { wasForeground: true } : {}),
    ...(j.compactNote ? { compactNote: j.compactNote } : {}),
  };
}

export class DelegatePersistence {
  /** result_id → 完整结果，只留最近的；更早的从 storage.results 取 */
  private readonly results = new Map<string, string>();
  /** conversation_id → 后端会话映射 */
  private readonly idMap = new Map<string, DelegateIdRecord>();
  /** 全文已随快照落盘的结果：快照里对应的通知正文只存开头 */
  private readonly savedResults = new Set<string>();
  /** 等下一次快照一起写的结果和交接授权 */
  private commit: { results: NonNullable<DelegateCommit['results']>; handoff?: DelegateCommit['handoff'] } = { results: [] };
  private saveFailed = false;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private lastPersistP: Promise<void> = Promise.resolve();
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
        conversationId: n.conversationId,
        toolUseId: n.toolUseId,
        status: n.status,
        description: n.description,
        resultId: n.resultId,
        result: '',
        ...(n.error ? { error: n.error } : {}),
      });
    }
    return {
      jobs,
      ...(this.o.controlled?.() && { controlled: true }),
      pendingNotifications: this.o.getPending().map((p) => {
        const n = p.n;
        // 全文已单独落盘：快照里只留开头（通知注入只用开头的错误原因，全文靠 delegate_result 取）
        if (n.result.length <= PERSIST_RESULT_MAX || !n.resultId || !this.savedResults.has(n.resultId)) return n;
        return { ...n, result: n.result.slice(0, PERSIST_RESULT_MAX) + PERSIST_TRUNC_MARK };
      }),
      ...(unreadNotifications.length ? { unreadNotifications } : {}),
    };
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

  /** 等待所有已调度的持久化落盘完成 */
  flushPersist(): Promise<void> {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
      this.writePersist();
    }
    return this.lastPersistP;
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
    this.commit.handoff = { target, notices: [...notices] };
  }

  hasPendingHandoff(): boolean {
    return !!this.commit.handoff;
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

  saveIdRecord(id: string, rec: DelegateIdRecord): void {
    if (this.disposed) return;
    if (rec.sessionId) this.o.authority?.()?.started(id, rec.sessionId);
    this.cacheId(id, rec);
    this.o.storage.ids?.saveId(id, rec).catch((e) => this.warn('[delegate] 委派会话落盘失败:', e));
  }

  async resolveIdRecord(id: string): Promise<DelegateIdRecord | null> {
    const cached = this.idMap.get(id);
    if (cached) return cached;
    if (!isValidConvId(id)) return null;
    if (this.o.storage.ids) {
      // 旧的裸 UUID 也要能查到归属，否则别的会话凭编号就能续聊
      const disk = await this.o.storage.ids.readId(id);
      if (disk) {
        // 等磁盘期间可能已经写进了更新的记录
        const fresh = this.idMap.get(id);
        if (fresh) return fresh;
        this.cacheId(id, disk);
      }
      return disk;
    }
    if (LEGACY_CONV_RE.test(id)) {
      const legacy: DelegateIdRecord = { backend: 'agy', group: 'agy', sessionId: id, agent: 'general-purpose', cwd: '', createdAt: 0 };
      this.cacheId(id, legacy);
      return legacy;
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
    const commit = this.commit;
    this.commit = { results: [] };
    for (const r of commit.results) this.savedResults.add(r.id);
    while (this.savedResults.size > MAX_JOBS * 4) this.savedResults.delete(this.savedResults.values().next().value!);
    const save = (async () => persist.save(this.snapshotPersisted(), commit))().then(() => { this.saveFailed = false; }, (e) => {
      // 没写成的留给下一次快照，通知正文也改回全文
      for (const r of commit.results) this.savedResults.delete(r.id);
      this.commit = {
        results: [...commit.results, ...this.commit.results].slice(-MAX_JOBS),
        handoff: this.commit.handoff ?? commit.handoff,
      };
      if (!this.saveFailed) this.warn('[delegate] 任务落盘失败，下次变更时重试:', e);
      this.saveFailed = true;
    });
    const tasks: Promise<void>[] = [save];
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
    this.lastPersistP = tasks.length === 1 ? tasks[0]! : Promise.all(tasks).then(() => undefined);
  }
}
