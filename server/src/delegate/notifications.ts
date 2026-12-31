import { type DelegateJobState, type DelegateNotification, DELEGATE_NOTIFICATION_HINT, formatDelegateNotification, isUnfinishedDelegate } from '@cosyee/shared';
import { eventText } from '../promptEngineering/catalog.js';
import { DLG_RE, TASK_RE, RESTART_NOTIFY_TEXT, RESULT_RE, unsentMessages } from './format.js';
import type { DelegatePersistence } from './persistence.js';
import type { PersistedJob, PersistedJobs } from './record.js';

export type NoticeRef = Pick<DelegateNotification, 'conversationId' | 'toolUseId' | 'resultId'>;

// 按原引用顺序保留缺席项，不能把缺席当成已签收。现代结果编号唯一，工具编号可为空。
export function resolveNotices(refs: readonly NoticeRef[], pending: readonly DelegateNotification[]) {
  const wanted = new Map<string, number>();
  const found = refs.map((): DelegateNotification | undefined => undefined);
  for (const [i, ref] of refs.entries()) {
    const id = ref.resultId;
    if (!DLG_RE.test(ref.conversationId) || !id || !RESULT_RE.test(id) || wanted.has(id)) return null;
    wanted.set(id, i);
  }
  for (const n of pending) {
    if (!n.resultId) continue;
    const i = wanted.get(n.resultId);
    if (i === undefined) continue;
    if (found[i] || refs[i]!.conversationId !== n.conversationId) return null;
    found[i] = n;
  }
  return found;
}

type TaskNotice = DelegateNotification & { readOffset?: number };

// 仅当前进程真实完成的待投原件可附提醒；恢复、交接副本不继承资格。
const released = new WeakSet<DelegateNotification>();

/** 仅供主会话现有投递入口使用。重试沿用同一 result_id，签收前格式化不消费资格。 */
export function formatMainDelegateNotification(n: DelegateNotification, ultraAuthorized = false): string {
  const wire = formatDelegateNotification(n);
  if (ultraAuthorized !== true || n.status !== 'done' || !released.has(n)) return wire;
  const hint = eventText('delegate-events/slot-released', 'notice', 'main');
  return wire.replace(DELEGATE_NOTIFICATION_HINT, prefix => `${prefix} ${hint}`);
}

interface NotificationJob {
  taskId?: string;
  conversationId: string;
  toolUseId: string;
  description: string;
  agent: { name: string };
  originalPrompt?: string;
  latestAppend?: { text: string; mode: 'steer' | 'queue' };
  state: DelegateJobState;
  background: boolean;
  queuedForSlot?: boolean;
  queue?: readonly unknown[];
  lastResponse: string;
  tail: string;
  filesChanged: ReadonlySet<string>;
  error?: string;
  fromRestart: boolean;
  loopP?: Promise<void>;
}

interface NotificationOptions {
  sessionId?: string;
  isClosed: () => boolean;
  onFinish?: (n: DelegateNotification, opts?: { fromRestart?: boolean }) => void;
}

type NotificationStorage = Pick<DelegatePersistence,
  'storeResult' | 'setHandoff' | 'hasPendingHandoff' | 'schedulePersist'> & Partial<Pick<DelegatePersistence, 'flushPersist' | 'resultRead'>>;

export class DelegateNotifications {
  private wrapTargets?: Set<NotificationJob>;
  /** 只补本次交接期间签收、整理时仍未读的通知。 */
  private readonly pending: { n: DelegateNotification; fromRestart: boolean }[] = [];
  private readonly unread = new Map<string, DelegateNotification>();
  readonly readBeforeAck = new WeakSet<DelegateNotification>();

  constructor(private readonly persistence: NotificationStorage, private readonly o: NotificationOptions) {}

  pendingView(): readonly { readonly n: Readonly<DelegateNotification> }[] {
    return this.pending;
  }

  unreadView(): Iterable<Readonly<DelegateNotification>> {
    return this.unread.values();
  }

  enqueue(n: DelegateNotification, fromRestart: boolean): void {
    if (DLG_RE.test(n.conversationId) && TASK_RE.test(n.taskId ?? '') && RESULT_RE.test(n.resultId ?? '')) this.pending.push({ n, fromRestart });
  }

  restore(saved: Pick<PersistedJobs, 'pendingNotifications' | 'unreadNotifications'>): void {
    for (const n of saved.pendingNotifications) this.enqueue(n, true);
    for (const n of saved.unreadNotifications ?? []) this.markUnread(n);
  }

  clear(): void {
    for (const { n } of this.pending) released.delete(n);
    this.pending.length = 0;
    this.unread.clear();
  }

  private markUnread(n: DelegateNotification): void {
    if (!n.resultId || !RESULT_RE.test(n.resultId) || !DLG_RE.test(n.conversationId) || !TASK_RE.test(n.taskId ?? '')) return;
    this.unread.set(n.resultId, n);
  }

  resultNotice(resultId: string): TaskNotice | undefined {
    return this.unread.get(resultId) ?? this.pending.find(p => p.n.resultId === resultId)?.n;
  }

  advance(n: TaskNotice, offset: number): void {
    if ((n.readOffset ?? 0) >= offset) return;
    n.readOffset = offset;
    this.persistence.schedulePersist(true);
  }

  markRead(resultId: string): void {
    // 状态提示可能先于信箱补投被读完；迟到的签收不得复活这条未读。
    const idx = this.pending.findIndex(p => p.n.resultId === resultId);
    if (idx >= 0) {
      this.readBeforeAck.add(this.pending[idx]!.n);
      released.delete(this.pending[idx]!.n);
      this.pending.splice(idx, 1);
    }
    if (this.unread.delete(resultId) || idx >= 0) {
      this.persistence.resultRead?.(resultId);
      this.persistence.schedulePersist(true);
    }
  }

  restartInterrupted(pj: PersistedJob, reason?: string): void {
    if (!pj.taskId || !TASK_RE.test(pj.taskId) || !DLG_RE.test(pj.conversationId)) return;
    const notice = reason ?? RESTART_NOTIFY_TEXT;
    const unsent = pj.followUps?.length ? unsentMessages(pj.followUps.map(item => item.text)) : '';
    const footer = `session_id: ${pj.conversationId}\ntask_id: ${pj.taskId}`;
    const resultText = [notice, footer, unsent].filter(Boolean).join('\n');
    const description = pj.description;
    const resultId = this.persistence.storeResult(resultText, pj.conversationId);
    const n: TaskNotice = {
      conversationId: pj.conversationId,
      taskId: pj.taskId,
      toolUseId: pj.toolUseId,
      status: 'error',
      description,
      resultId,
      result: resultText,
      error: notice,
    };
    this.enqueue(n, true);
    // restore 可能仍在整表装载，等调用方统一提交后再投递；异步恢复失败也不必等下次用户发言。
    queueMicrotask(() => this.deliverAfterSave(n, true));
  }

  /** result_id 只在结束时生成，避免模型在任务执行期间轮询。 */
  notify(job: NotificationJob, status: DelegateNotification['status'], result: string, error?: string): void {
    if (this.o.isClosed() || !job.taskId || !TASK_RE.test(job.taskId) || !DLG_RE.test(job.conversationId)) return;
    const description = job.description;
    const resultId = this.persistence.storeResult(result, job.conversationId);
    const n: TaskNotice = {
      conversationId: job.conversationId,
      taskId: job.taskId,
      toolUseId: job.toolUseId,
      status,
      description,
      resultId,
      result,
      ...(error ? { error } : {}),
    };
    const fromRestart = job.fromRestart;
    this.enqueue(n, fromRestart);
    // endGen 在 runGen 的 finally 归还名额前触发。未观察到本代退场就不提示，也不等候或补发。
    if (status === 'done' && job.state === 'done' && job.background && !fromRestart && !this.wrapping) {
      void job.loopP?.then(() => {
        if (!this.o.isClosed() && !this.wrapping && this.hasPendingNotification(n)) released.add(n);
      }, () => {});
    }
    this.persistence.schedulePersist(true);
    this.deliverAfterSave(n, fromRestart);
  }

  private deliverAfterSave(n: TaskNotice, fromRestart: boolean): void {
    const deliver = () => {
      if (!this.o.isClosed() && this.hasPendingNotification(n)) this.o.onFinish?.(n, fromRestart ? { fromRestart: true } : undefined);
    };
    // V2 先确认正文和待投通知同批保存，失败保留待补投记录。
    if (this.persistence.flushPersist) void this.persistence.flushPersist(true).then(deliver, () => {});
    else deliver();
  }

  get wrapping(): boolean {
    return !!this.wrapTargets;
  }

  beginWrapUp(jobs: readonly NotificationJob[]): void {
    this.wrapTargets ??= new Set(jobs.filter(j => isUnfinishedDelegate(j.state)));
  }

  isWrapTarget(job: NotificationJob): boolean {
    return this.wrapTargets?.has(job) ?? false;
  }

  endWrapUp(): void {
    this.wrapTargets = undefined;
  }

  /** 只给状态与续接编号，不把结果正文或已读历史重新写进上下文。 */
  delegateStatus(jobs: readonly NotificationJob[], canRead?: (id: string, conversation: string) => boolean): string {
    const groups = new Map<string, Map<string, string>>();
    const group = (session: string) => {
      let rows = groups.get(session);
      if (!rows) groups.set(session, rows = new Map());
      return rows;
    };
    const seen = new Set<string>();
    const brief = (text: string) => text.slice(0, 160).replace(/\s+/g, ' ').trim();
    for (const j of jobs) {
      if (!isUnfinishedDelegate(j.state)) continue;
      const state = j.queuedForSlot ? '等待名额' : j.state === 'paused' ? '暂停待恢复' : j.state === 'resuming' ? '恢复中' : '运行中';
      const task = ` task_id: ${j.taskId}`;
      const goal = brief(j.originalPrompt || j.description);
      const change = j.latestAppend ? `；最近${j.latestAppend.mode === 'queue' ? '排队追加' : '纠偏'}请求：${brief(j.latestAppend.text)}` : '';
      const attempt = j.fromRestart ? '，原任务恢复尝试' : '';
      const queued = j.queue?.length ? `，待发 ${j.queue.length} 项` : '';
      group(j.conversationId).set(j.taskId ?? j.toolUseId, `session_id: ${j.conversationId}${task}（${state}${attempt}${queued}）角色：${brief(j.agent.name)}；${brief(j.description)}${goal === brief(j.description) ? '' : `；目标：${goal}`}${change}`);
    }
    const add = (n: TaskNotice) => {
      const key = n.resultId;
      if (!key || seen.has(key) || (canRead && !canRead(key, n.conversationId))) return;
      seen.add(key);
      const id = ` result_id: ${key}`;
      const task = ` task_id: ${n.taskId}`;
      const cursor = n.readOffset ? ` offset: ${n.readOffset}` : '';
      group(n.conversationId).set(key, `session_id: ${n.conversationId}${task}${id}${cursor}（${n.status}，未读）${brief(n.description)}`);
    };
    for (const { n } of this.pending) add(n);
    for (const n of this.unread.values()) add(n);
    return [...groups.values()].flatMap(rows => [...rows.values()]).join('\n');
  }

  pendingNotifications() {
    return this.pending.slice();
  }

  hasPendingNotification(n: DelegateNotification): boolean {
    return this.pending.some(p => p.n === n);
  }

  ackNotification(notification: DelegateNotification | readonly DelegateNotification[], target?: string): void {
    let list: readonly DelegateNotification[] = Array.isArray(notification) ? notification : [notification];
    if (target && list.length) {
      const matched = resolveNotices(list, this.pending.map(p => p.n));
      if (!matched || !matched.every((n): n is DelegateNotification => !!n)) return;
      list = matched;
      this.persistence.setHandoff(target, list);
    }
    let changed = false;
    for (const n of list) {
      const idx = this.pending.findIndex((p) => p.n === n || (!target && n.resultId && p.n.resultId === n.resultId));
      if (idx < 0) continue;
      const [entry] = this.pending.splice(idx, 1);
      released.delete(entry!.n);
      changed = true;
      this.markUnread(entry!.n);
    }
    if (changed || this.persistence.hasPendingHandoff()) this.persistence.schedulePersist(true);
  }

  unreadResultIds(sessionId: string): string[] {
    if (sessionId !== this.o.sessionId) return [];
    return Array.from(this.unread.keys()).filter(id => RESULT_RE.test(id));
  }
}
