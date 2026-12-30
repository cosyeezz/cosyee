import { type DelegateJobState, type DelegateNotification, isUnfinishedDelegate } from '@cosyee/shared';
import { HANDBACK_HEADER, handbackFooter, MAX_JOBS, RESTART_NOTIFY_TEXT, RESULT_RE, unsentMessages } from './format.js';
import type { DelegatePersistence } from './persistence.js';
import type { ArchiveProof } from './store.js';
import type { PersistedJob, PersistedJobs } from './record.js';

export type NoticeRef = Pick<DelegateNotification, 'conversationId' | 'toolUseId' | 'resultId'>;

// 按原引用顺序保留缺席项，不能把缺席当成已签收。现代结果编号唯一，工具编号可为空。
export function resolveNotices(refs: readonly NoticeRef[], pending: readonly DelegateNotification[]) {
  const key = (n: NoticeRef) => n.resultId ? `result:${n.resultId}` : JSON.stringify([n.conversationId, n.toolUseId]);
  const wanted = new Map<string, number>();
  const found = refs.map((): DelegateNotification | undefined => undefined);
  for (const [i, ref] of refs.entries()) {
    const id = key(ref);
    if (!ref.conversationId || (!ref.resultId && !ref.toolUseId) || wanted.has(id)) return null;
    wanted.set(id, i);
  }
  for (const n of pending) {
    const i = wanted.get(key(n));
    if (i === undefined) continue;
    if (found[i] || refs[i]!.conversationId !== n.conversationId) return null;
    found[i] = n;
  }
  return found;
}

interface NotificationJob {
  conversationId: string;
  toolUseId: string;
  description: string;
  agent: { name: string };
  state: DelegateJobState;
  background: boolean;
  queuedForSlot?: boolean;
  lastResponse: string;
  tail: string;
  filesChanged: ReadonlySet<string>;
  error?: string;
  wasForeground: boolean;
  fromRestart: boolean;
}

interface NotificationOptions {
  sessionId?: string;
  isClosed: () => boolean;
  onFinish?: (n: DelegateNotification, opts?: { fromRestart?: boolean }) => void;
}

type NotificationStorage = Pick<DelegatePersistence,
  'storeResult' | 'getCachedResult' | 'setHandoff' | 'hasPendingHandoff' | 'schedulePersist'>;

export class DelegateNotifications {
  private wrapTargets?: Set<NotificationJob>;
  /** 只补本次交接期间签收、整理时仍未读的通知。 */
  private readonly wrapAcknowledged = new Set<string>();
  private readonly pending: { n: DelegateNotification; fromRestart: boolean }[] = [];
  private readonly unread = new Map<string, DelegateNotification>();

  constructor(private readonly persistence: NotificationStorage, private readonly o: NotificationOptions) {}

  pendingView(): readonly { readonly n: Readonly<DelegateNotification> }[] {
    return this.pending;
  }

  unreadView(): Iterable<Readonly<DelegateNotification>> {
    return this.unread.values();
  }

  enqueue(n: DelegateNotification, fromRestart: boolean): void {
    this.pending.push({ n, fromRestart });
  }

  restore(saved: Pick<PersistedJobs, 'pendingNotifications' | 'unreadNotifications'>): void {
    for (const n of saved.pendingNotifications) this.enqueue(n, true);
    for (const n of saved.unreadNotifications ?? []) this.markUnread(n);
  }

  clear(): void {
    this.pending.length = 0;
    this.unread.clear();
  }

  private markUnread(n: DelegateNotification): void {
    if (!n.resultId) return;
    this.unread.set(n.resultId, n);
    while (this.unread.size > MAX_JOBS) this.unread.delete(this.unread.keys().next().value!);
  }

  markRead(resultId: string): void {
    // 状态提示可能先于信箱补投被读完；迟到的签收不得复活这条未读。
    const idx = this.pending.findIndex(p => p.n.resultId === resultId);
    if (idx >= 0) this.pending.splice(idx, 1);
    if (this.unread.delete(resultId) || idx >= 0) this.persistence.schedulePersist(true);
  }

  restartInterrupted(pj: PersistedJob, wasForeground: boolean, reason?: string): void {
    const notice = reason ?? RESTART_NOTIFY_TEXT;
    const wasFg = wasForeground || !pj.background || pj.wasForeground === true;
    const unsent = pj.followUps?.length ? unsentMessages(pj.followUps.map(item => item.text)) : '';
    const baseText = [notice, handbackFooter(pj.conversationId), unsent].filter(Boolean).join('\n');
    const resultText = wasFg
      ? `[原前台委派中断] 对应调用：${pj.description || '(无描述)'} (tool_use_id: ${pj.toolUseId})\n\n${baseText}`
      : baseText;
    const description = wasFg
      ? `${pj.description ? `${pj.description} ` : ''}(原前台委派，因服务重启中断，tool_use_id: ${pj.toolUseId})`
      : pj.description;
    const resultId = this.persistence.storeResult(resultText, pj.conversationId);
    this.enqueue({
      conversationId: pj.conversationId,
      toolUseId: pj.toolUseId,
      status: 'error',
      description,
      resultId,
      result: resultText,
      error: notice,
    }, true);
  }

  /** result_id 只在结束时生成，避免模型在任务执行期间轮询。 */
  notify(job: NotificationJob, status: DelegateNotification['status'], result: string, error?: string): void {
    if (!this.o.onFinish || this.o.isClosed()) return;
    const fullResult = job.wasForeground
      ? `[原前台委派续跑结果] 对应调用：${job.description || '(无描述)'} (tool_use_id: ${job.toolUseId})\n\n${result}`
      : result;
    const description = job.wasForeground
      ? `${job.description ? `${job.description} ` : ''}(原前台委派，因服务重启转为后台续跑，tool_use_id: ${job.toolUseId})`
      : job.description;
    const resultId = this.persistence.storeResult(fullResult, job.conversationId);
    const n: DelegateNotification = {
      conversationId: job.conversationId,
      toolUseId: job.toolUseId,
      status,
      description,
      resultId,
      result: fullResult,
      ...(error ? { error } : {}),
    };
    const fromRestart = job.fromRestart;
    this.enqueue(n, fromRestart);
    this.persistence.schedulePersist(true);
    this.o.onFinish(n, fromRestart ? { fromRestart: true } : undefined);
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
    this.wrapAcknowledged.clear();
  }

  /** 只给状态与续接编号，不把结果正文或已读历史重新写进上下文。 */
  delegateStatus(jobs: readonly NotificationJob[]): string {
    const lines = new Map<string, string>();
    const brief = (text: string) => text.slice(0, 160).replace(/\s+/g, ' ').trim();
    for (const j of jobs) {
      if (!isUnfinishedDelegate(j.state)) continue;
      const state = j.queuedForSlot ? '等待名额' : j.state === 'paused' ? '暂停待恢复' : j.state === 'resuming' ? '恢复中' : '运行中';
      lines.set(j.conversationId, `conversation_id: ${j.conversationId}（${state}）${brief(j.description)}`);
    }
    const add = (n: DelegateNotification) => {
      const key = n.resultId || JSON.stringify([n.conversationId, n.toolUseId]);
      if (lines.has(key)) return;
      const id = n.resultId ? ` result_id: ${n.resultId}` : '';
      lines.set(key, `conversation_id: ${n.conversationId}${id}（${n.status}，未读）${brief(n.description)}`);
    };
    for (const { n } of this.pending.slice(-MAX_JOBS)) add(n);
    for (const n of this.unread.values()) add(n);
    return [...lines.values()].join('\n');
  }

  handoffDigest(): { text: string; notifications: DelegateNotification[] } | null {
    const notifications = this.pending.slice(-MAX_JOBS).map(p => p.n);
    const entries = new Map<string, DelegateNotification>();
    const acknowledged = [...this.unread.values()].filter(n => n.resultId && this.wrapAcknowledged.has(n.resultId));
    for (const n of [...notifications, ...acknowledged]) {
      const key = n.resultId || n.conversationId;
      if (!entries.has(key) && entries.size < MAX_JOBS) entries.set(key, n);
    }
    // 前台委派由工具直接返回，没有后台通知。
    for (const job of this.wrapTargets ?? []) {
      if (job.background || isUnfinishedDelegate(job.state)) continue;
      entries.set(job.conversationId, {
        conversationId: job.conversationId, toolUseId: job.toolUseId, description: job.description,
        status: job.state === 'done' ? 'done' : job.state === 'stopped' ? 'stopped' : 'error',
        result: [job.lastResponse || job.tail, handbackFooter(job.conversationId, undefined, [...job.filesChanged])].join('\n'),
        error: job.error,
      });
    }
    if (!entries.size) return null;
    const limit = Math.min(4000, Math.floor(40_000 / entries.size));
    const sections: string[] = [];
    for (const n of entries.values()) {
      const result = (n.resultId && this.persistence.getCachedResult(n.resultId)) || n.result;
      const footer = result.lastIndexOf(`\nconversation_id: ${n.conversationId} `);
      const files = footer < 0 ? undefined : /^files_changed: (.+)$/m.exec(result.slice(footer))?.[1];
      const unsent = footer < 0 ? undefined : /^unsent_messages: (.+)$/m.exec(result.slice(footer))?.[1];
      const body = footer < 0 ? result : result.slice(0, footer);
      const output = body.startsWith(HANDBACK_HEADER) ? body.slice(HANDBACK_HEADER.length + 1) : body;
      sections.push([
        `任务：${n.description.slice(0, 200)}（${n.status}）`,
        ...(n.resultId ? [`result_id: ${n.resultId}`] : []),
        ...(files ? [`改动文件：${files.slice(0, 500)}`] : []),
        ...(unsent ? [`未送达的追加消息：${unsent.slice(0, 1000)}`] : []),
        ...(n.error ? [`错误：${n.error.slice(0, 300)}`] : []),
        (output || '（请用 delegate_result 读取全文）').slice(-limit),
      ].join('\n').replace(/^/gm, '  '));
    }
    return { text: sections.join('\n\n'), notifications };
  }

  pendingNotifications() {
    return this.pending.slice();
  }

  hasPendingNotification(n: DelegateNotification): boolean {
    return this.pending.some(p => p.n === n);
  }

  ackNotification(notification: DelegateNotification | readonly DelegateNotification[], target?: string, proof?: ArchiveProof): void {
    let list: readonly DelegateNotification[] = Array.isArray(notification) ? notification : [notification];
    if (target && list.length) {
      const matched = resolveNotices(list, this.pending.map(p => p.n));
      if (!matched || !matched.every((n): n is DelegateNotification => !!n)) return;
      list = matched;
      if (proof) this.persistence.setHandoff(target, list, proof);
      else this.persistence.setHandoff(target, list);
    }
    let changed = false;
    for (const n of list) {
      const idx = this.pending.findIndex((p) => p.n === n || (!target && n.resultId && p.n.resultId === n.resultId));
      if (idx < 0) continue;
      this.pending.splice(idx, 1);
      changed = true;
      if (n.resultId && this.wrapping) this.wrapAcknowledged.add(n.resultId);
      this.markUnread(n);
    }
    if (changed || this.persistence.hasPendingHandoff()) this.persistence.schedulePersist(true);
  }

  unreadResultIds(sessionId: string): string[] {
    if (sessionId !== this.o.sessionId) return [];
    return Array.from(this.unread.keys()).filter(id => RESULT_RE.test(id));
  }
}
