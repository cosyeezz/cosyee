// 邮件后台增量同步器（MailSync）：
// 定时串行同步各账号、首次拉取最近 200 封、后续按 uidNext 增量拉新 + CONDSTORE / 最近 200 封刷 flags、
// 后台并发 2 预取正文入 bodies 并投递给 MailAi。
import { simpleParser, type AddressObject } from 'mailparser';
import { runWithConcurrency } from '../evolve/triggerEval.js';
import { scheduler } from '../scheduler/index.js';
import { htmlToPlainText, type MailAi } from './ai.js';
import type { CachedMessageInput, MailCache } from './cache.js';
import {
  DEFAULT_IDLE_TIMEOUT_MS,
  encodeMessageId,
  formatImapError,
  hasAttachments,
  inlineCidImages,
  toMailAddress,
  type ImapPool,
} from './imap.js';
import type {
  ImapClientLike,
  MailAddress,
  MailAttachment,
  MailSettings,
  ResolvedMailAccount,
} from './types.js';

export const MAIL_SYNC_INITIAL_LIMIT = 200;
export const MAIL_SYNC_FLAGS_LIMIT = 200;
export const MAIL_SYNC_PREFETCH_CONCURRENCY = 2;
const MAIL_SNIPPET_MAX_BYTES = 2048;
const MAIL_SNIPPET_MAX_CHARS = 160;
const MAIL_FETCH_OLDER_STEP = 50;

export interface MailSyncResult {
  accountId: string;
  added: number;
  error?: string;
}

export interface MailSyncOptions {
  cache: MailCache;
  pool: ImapPool;
  getAccounts: () => ResolvedMailAccount[];
  getSettings: () => MailSettings;
  ai?: MailAi | null;
  onSynced?: (accountId: string, added: number) => void;
  now?: () => number;
  initialLimit?: number;
  prefetchConcurrency?: number;
  /** 是否在同步后自动后台预取正文与触发 AI（默认 true） */
  enablePrefetch?: boolean;
}

function toTimestamp(d: unknown): number {
  if (d instanceof Date) {
    const t = d.getTime();
    return Number.isFinite(t) ? t : 0;
  }
  if (typeof d === 'string' || typeof d === 'number') {
    const t = new Date(d).getTime();
    return Number.isFinite(t) ? t : 0;
  }
  return 0;
}

function parseAddressList(obj: AddressObject | AddressObject[] | undefined): MailAddress[] {
  if (!obj) return [];
  const list = Array.isArray(obj) ? obj : [obj];
  const out: MailAddress[] = [];
  for (const item of list) {
    if (!Array.isArray(item.value)) continue;
    for (const v of item.value) {
      const addr = toMailAddress(v);
      if (addr) out.push(addr);
    }
  }
  return out;
}

/** 从 bodyParts 提取纯文本摘要（最多 160 字），取不到或为乱码/base64 时返回空串 */
export function extractSnippetFromParts(bodyParts: unknown): string {
  if (!bodyParts) return '';
  let buf: Buffer | null = null;
  if (bodyParts instanceof Map) {
    for (const v of bodyParts.values()) {
      if (Buffer.isBuffer(v) && v.length > 0) {
        buf = v;
        break;
      }
      if (typeof v === 'string' && v.length > 0) {
        buf = Buffer.from(v, 'utf8');
        break;
      }
    }
  } else if (typeof bodyParts === 'object') {
    for (const v of Object.values(bodyParts as Record<string, unknown>)) {
      if (Buffer.isBuffer(v) && v.length > 0) {
        buf = v;
        break;
      }
      if (typeof v === 'string' && v.length > 0) {
        buf = Buffer.from(v, 'utf8');
        break;
      }
    }
  }
  if (!buf || buf.length === 0) return '';
  let raw = buf.toString('utf8');
  // 去掉简单 MIME 边界/头行
  if (/^--[A-Za-z0-9._-]+/m.test(raw)) {
    raw = raw
      .replace(/^--[^\r\n]+$/gm, ' ')
      .replace(/^(?:Content-Type|Content-Transfer-Encoding|Content-Disposition|MIME-Version):[^\r\n]*$/gim, ' ');
  }
  const plain = htmlToPlainText(raw).replace(/\s+/g, ' ').trim();
  if (!plain) return '';
  // 若几乎全是连续无空格 base64 串则丢弃
  if (plain.length > 48 && !/\s/.test(plain.slice(0, 64)) && /^[A-Za-z0-9+/=]+$/.test(plain.slice(0, 48))) {
    return '';
  }
  return plain.slice(0, MAIL_SNIPPET_MAX_CHARS);
}

function buildCachedInput(accountId: string, uidValidity: string, msg: any): CachedMessageInput {
  const flags: Set<string> =
    msg.flags instanceof Set ? msg.flags : new Set(Array.isArray(msg.flags) ? msg.flags : []);
  const env = msg.envelope ?? {};
  const fromArr = Array.isArray(env.from) ? env.from : [];
  const date = toTimestamp(env.date) || toTimestamp(msg.internalDate);
  const uid = Number(msg.uid);
  return {
    id: encodeMessageId(accountId, uidValidity, uid),
    accountId,
    uid,
    uidValidity,
    subject: typeof env.subject === 'string' ? env.subject : '',
    from: toMailAddress(fromArr[0]),
    date,
    seen: flags.has('\\Seen'),
    flagged: flags.has('\\Flagged'),
    size: typeof msg.size === 'number' ? msg.size : 0,
    hasAttachments: hasAttachments(msg.bodyStructure),
    snippet: extractSnippetFromParts(msg.bodyParts),
  };
}

/** 计算 IMAP 空闲断开时间：max(5 分钟, 同步间隔 + 1 分钟) */
export function computeImapIdleTimeoutMs(syncMinutes: number): number {
  if (!Number.isFinite(syncMinutes) || syncMinutes <= 0) return DEFAULT_IDLE_TIMEOUT_MS;
  return Math.max(DEFAULT_IDLE_TIMEOUT_MS, (syncMinutes + 1) * 60_000);
}

const MAIL_SYNC_JOB = 'mail.sync';

export class MailSync {
  private readonly cache: MailCache;
  private readonly pool: ImapPool;
  private readonly getAccounts: () => ResolvedMailAccount[];
  private readonly getSettings: () => MailSettings;
  private readonly ai: MailAi | null;
  private readonly onSynced?: (accountId: string, added: number) => void;
  private readonly now: () => number;
  private readonly initialLimit: number;
  private readonly prefetchConcurrency: number;
  private readonly enablePrefetch: boolean;

  private started = false;
  private stopped = false;
  private readonly inflightByAccount = new Map<string, { manual: boolean; result: Promise<MailSyncResult> }>();
  private readonly codeUpdates = new Map<string, { timer: ReturnType<typeof setTimeout>; pending: boolean }>();
  private readonly backgroundTasks = new Set<Promise<void>>();

  constructor(opts: MailSyncOptions) {
    this.cache = opts.cache;
    this.pool = opts.pool;
    this.getAccounts = opts.getAccounts;
    this.getSettings = opts.getSettings;
    this.ai = opts.ai ?? null;
    this.onSynced = opts.onSynced;
    this.now = opts.now ?? (() => Date.now());
    this.initialLimit = opts.initialLimit ?? MAIL_SYNC_INITIAL_LIMIT;
    this.prefetchConcurrency = opts.prefetchConcurrency ?? MAIL_SYNC_PREFETCH_CONCURRENCY;
    this.enablePrefetch = opts.enablePrefetch ?? true;
  }

  /** 启动后台定时同步 */
  start(): void {
    this.stopped = false;
    this.started = true;
    this.applyIdleTimeout();
    scheduler.register({
      id: MAIL_SYNC_JOB,
      owner: 'mail',
      title: '邮箱增量同步',
      group: 'mail',
      lane: 'network',
      cost: 'medium',
      schedule: { kind: 'nextAt', nextAt: ({ now }) => this.nextSyncAt(now) },
      run: async ({ now, setNextAt }) => {
        try {
          if (this.nextSyncAt(now()) !== null) await this.syncAccounts(false);
        } finally {
          setNextAt(this.nextSyncAt(now()));
        }
      },
    });
  }

  /** 停止后台定时同步（不销毁正在复用但已完成的连接，由 MailService.stop 关池） */
  stop(): void {
    this.stopped = true;
    this.started = false;
    for (const update of this.codeUpdates.values()) clearTimeout(update.timer);
    this.codeUpdates.clear();
    scheduler.unregister(MAIL_SYNC_JOB);
  }

  /** 设置变更或账号增删后立即重新排期并更新 IMAP 空闲超时 */
  reschedule(): void {
    this.applyIdleTimeout();
    if (!this.started || this.stopped) return;
    scheduler.wake(MAIL_SYNC_JOB);
  }

  private applyIdleTimeout(): void {
    const mins = this.getSettings().syncMinutes;
    this.pool.setIdleTimeoutMs(computeImapIdleTimeoutMs(mins));
  }

  private nextSyncAt(now: number): number | null {
    if (this.stopped || !this.started) return null;
    const mins = this.getSettings().syncMinutes;
    if (!Number.isFinite(mins) || mins <= 0 || this.getAccounts().length === 0) return null;
    return now + Math.max(1000, Math.round(mins * 60_000));
  }

  /** 手动或定时触发同步；同一账号正在同步时复用进行中的 Promise；多账号串行 */
  async syncNow(accountId?: string): Promise<MailSyncResult[]> {
    return this.syncAccounts(true, accountId);
  }

  private async syncAccounts(manual: boolean, accountId?: string): Promise<MailSyncResult[]> {
    const accounts = this.getAccounts();
    if (accountId) {
      const target = accounts.find((a) => a.id === accountId);
      if (!target) return [];
      return [await this.syncAccountDedup(target, manual)];
    }

    const results: MailSyncResult[] = [];
    for (const acc of accounts) {
      if (this.stopped) break;
      results.push(await this.syncAccountDedup(acc, manual));
    }
    return results;
  }

  private syncAccountDedup(account: ResolvedMailAccount, manual: boolean): Promise<MailSyncResult> {
    const existing = this.inflightByAccount.get(account.id);
    if (existing && (!manual || existing.manual)) return existing.result;

    // 定时同步可能已读过旧快照，后到的手动请求共用一次追加核实。
    const run = () => this.syncAccount(account, manual);
    const p = (existing ? existing.result.then(run) : run()).finally(() => {
      if (this.inflightByAccount.get(account.id)?.result === p) {
        this.inflightByAccount.delete(account.id);
      }
    });
    this.inflightByAccount.set(account.id, { manual, result: p });
    return p;
  }

  private async fetchHeadersWithSnippet(
    client: ImapClientLike,
    range: string | number[],
    options?: { uid?: boolean },
  ): Promise<any[]> {
    const baseQuery: Record<string, unknown> = {
      uid: true,
      envelope: true,
      flags: true,
      internalDate: true,
      size: true,
      bodyStructure: true,
    };
    const withPartsQuery: Record<string, unknown> = {
      ...baseQuery,
      bodyParts: [{ key: 'TEXT', start: 0, maxLength: MAIL_SNIPPET_MAX_BYTES }],
    };

    try {
      const out: any[] = [];
      for await (const msg of client.fetch(range, withPartsQuery, options)) {
        out.push(msg);
      }
      return out;
    } catch {
      // 部分服务器对 bodyParts 支持不佳，回退到不带 snippet 的普通头拉取
      const out: any[] = [];
      for await (const msg of client.fetch(range, baseQuery, options)) {
        out.push(msg);
      }
      return out;
    }
  }

  private async syncAccount(account: ResolvedMailAccount, manual: boolean): Promise<MailSyncResult> {
    let added = 0;
    let newMessageIds: string[] = [];

    try {
      const outcome = await this.pool.withMailboxLock(account, async (client, mb) => {
        let prev = this.cache.getSyncState(account.id);

        if (prev && prev.uidValidity && prev.uidValidity !== mb.uidValidity) {
          this.cache.clearAccountData(account.id);
          prev = null;
        }
        const sameValidityPrevUidNext = prev?.uidNext ?? 0;

        const fetchedNew: CachedMessageInput[] = [];
        let flagsError: string | null = null;
        let minUid = prev?.minUid || Infinity;
        let maxFetchedUid = 0;
        const observeUid = (uid: number): void => {
          if (uid > 0) minUid = Math.min(minUid, uid);
          maxFetchedUid = Math.max(maxFetchedUid, uid);
        };

        if (!prev?.lastSyncAt) {
          // 首次同步：SEARCH 出最近 initialLimit（200）封 UID
          let uids: number[] = [];
          if (mb.exists > 0) {
            try {
              const searched = await client.search({ all: true }, { uid: true });
              if (Array.isArray(searched) && searched.length > 0) {
                uids = [...searched].sort((a, b) => b - a).slice(0, this.initialLimit);
              }
            } catch {
              uids = [];
            }
          }

          let rawMsgs: any[] = [];
          if (uids.length > 0) {
            for (const u of uids) {
              observeUid(u);
            }
            const unarchivedUids = uids.filter(
              (u) => !this.cache.isArchived(encodeMessageId(account.id, mb.uidValidity, u)),
            );
            if (unarchivedUids.length > 0) {
              rawMsgs = await this.fetchHeadersWithSnippet(client, unarchivedUids, { uid: true });
            }
          } else if (mb.exists > 0) {
            const start = Math.max(1, mb.exists - this.initialLimit + 1);
            rawMsgs = await this.fetchHeadersWithSnippet(client, `${start}:${mb.exists}`);
          }

          for (const msg of rawMsgs) {
            const uid = Number(msg.uid);
            observeUid(uid);
            const id = encodeMessageId(account.id, mb.uidValidity, uid);
            if (this.cache.isArchived(id)) continue;
            fetchedNew.push(buildCachedInput(account.id, mb.uidValidity, msg));
          }
        } else {
          // 增量同步：拉取 uidNext:* 的新邮件
          const prevUidNext = prev.uidNext;
          const range = `${prevUidNext}:*`;
          const nonEmpty = prevUidNext > 0 && mb.exists > 0;
          let checkNew = (mb.uidNext === undefined ? !manual : mb.uidNext > prevUidNext)
            || mb.exists > prev.totalExists;
          if (manual && nonEmpty && !checkNew) {
            // 旧版可能只记下了增长后的数量。仅核对 UID，避免无新信时反复下载末封片段。
            for await (const msg of client.fetch(range, { uid: true }, { uid: true })) {
              const uid = Number(msg.uid);
              if (Number.isSafeInteger(uid) && uid >= prevUidNext) checkNew = true;
            }
          }
          if (nonEmpty && checkNew) {
            const rawNew = await this.fetchHeadersWithSnippet(client, range, { uid: true });
            const seen = new Set<number>();
            for (const msg of rawNew) {
              const uid = Number(msg.uid);
              // n:* 在 n 超过最大 UID 时仍可能返回末封，不能让它改变翻页边界。
              if (!Number.isSafeInteger(uid) || uid < prevUidNext || seen.has(uid)) continue;
              seen.add(uid);
              observeUid(uid);
              const id = encodeMessageId(account.id, mb.uidValidity, uid);
              if (this.cache.isArchived(id)) continue;
              fetchedNew.push(buildCachedInput(account.id, mb.uidValidity, msg));
            }
          }

          // 同步 flags：优先 CONDSTORE changedSince，否则刷新最近 200 封的 flags
          const hasCondstore = Boolean(client.capabilities?.has('CONDSTORE'));
          const prevModseq = prev.highestModseq;
          const flagUpdates: Array<{ uid: number; seen: boolean; flagged: boolean }> = [];
          try {
            if (hasCondstore && prevModseq && /^\d+$/.test(prevModseq)) {
              for await (const msg of client.fetch(
                '1:*',
                { uid: true, flags: true },
                { uid: true, changedSince: BigInt(prevModseq) },
              )) {
                const flags: Set<string> =
                  msg.flags instanceof Set ? msg.flags : new Set(Array.isArray(msg.flags) ? msg.flags : []);
                flagUpdates.push({
                  uid: Number(msg.uid),
                  seen: flags.has('\\Seen'),
                  flagged: flags.has('\\Flagged'),
                });
              }
            } else {
              const recentUids = this.cache.getRecentUids(account.id, MAIL_SYNC_FLAGS_LIMIT);
              if (recentUids.length > 0) {
                for await (const msg of client.fetch(recentUids, { uid: true, flags: true }, { uid: true })) {
                  const flags: Set<string> =
                    msg.flags instanceof Set ? msg.flags : new Set(Array.isArray(msg.flags) ? msg.flags : []);
                  flagUpdates.push({
                    uid: Number(msg.uid),
                    seen: flags.has('\\Seen'),
                    flagged: flags.has('\\Flagged'),
                  });
                }
              }
            }
          } catch (err) {
            flagsError = `邮件同步部分失败，标记刷新失败：${formatImapError(err)}`;
          }
          if (flagUpdates.length > 0) {
            this.cache.updateFlags(account.id, flagUpdates);
          }
        }

        const insertedCount = this.cache.upsertMessages(fetchedNew);
        const stats = this.cache.getAccountMessageStats(account.id);
        const maxObservedUid = Math.max(stats.maxUid, maxFetchedUid);
        const nextUid = mb.uidNext ?? (maxObservedUid > 0 ? maxObservedUid + 1 : sameValidityPrevUidNext || 1);
        const highestModseq = (flagsError ? undefined : mb.highestModseq) ?? prev?.highestModseq ?? null;

        this.cache.upsertSyncState({
          accountId: account.id,
          uidValidity: mb.uidValidity,
          uidNext: Math.max(nextUid, maxObservedUid + 1, sameValidityPrevUidNext),
          highestModseq,
          totalExists: mb.exists,
          minUid: Number.isFinite(minUid) ? minUid : 0,
          lastSyncAt: this.now(),
          lastError: flagsError,
        });

        return {
          added: insertedCount,
          flagsError,
          newIds: this.cache.filterArchived(fetchedNew.map((m) => m.id)),
        };
      }, manual);

      added = outcome.added;
      newMessageIds = outcome.newIds;
      this.onSynced?.(account.id, added);

      // 后台预取正文并投递 AI 队列（不阻塞 syncNow 返回）
      if (this.enablePrefetch && !this.stopped) {
        const pendingAiIds = this.ai
          ? this.cache.listPendingAi(50, account.id).map((m) => m.id)
          : [];
        const prefetchIds = [...new Set([...newMessageIds, ...pendingAiIds])];
        if (prefetchIds.length > 0) {
          this.launchBackgroundPrefetch(account, prefetchIds);
        }
      }

      if (manual && outcome.flagsError) return { accountId: account.id, added, error: outcome.flagsError };
      return { accountId: account.id, added };
    } catch (err) {
      const message = formatImapError(err);
      if (!this.cache.isClosed) {
        try {
          this.cache.setSyncError(account.id, message);
        } catch { /* ignore */ }
      }
      return { accountId: account.id, added: 0, error: message };
    }
  }

  /** 缓存不够时向 IMAP 补拉更早的邮件入库 */
  async fetchOlder(account: ResolvedMailAccount, count = MAIL_FETCH_OLDER_STEP): Promise<number> {
    return this.pool.withMailboxLock(account, async (client, mb) => {
      const state = this.cache.getSyncState(account.id);
      if (!state || state.minUid <= 1) return 0;
      if (state.uidValidity && state.uidValidity !== mb.uidValidity) {
        this.cache.clearAccountData(account.id);
        return 0;
      }
      const upper = state.minUid - 1;
      if (upper < 1) return 0;

      let uids: number[] = [];
      try {
        const searched = await client.search({ uid: `1:${upper}` }, { uid: true });
        if (Array.isArray(searched) && searched.length > 0) {
          uids = searched.filter((u) => u < state.minUid).sort((a, b) => b - a).slice(0, count);
        }
      } catch {
        uids = [];
      }
      if (uids.length === 0) return 0;

      const lowestCandidateUid = Math.min(...uids);
      const unarchivedUids = uids.filter(
        (u) => !this.cache.isArchived(encodeMessageId(account.id, mb.uidValidity, u)),
      );
      let added = 0;
      if (unarchivedUids.length > 0) {
        const rawMsgs = await this.fetchHeadersWithSnippet(client, unarchivedUids, { uid: true });
        const items = rawMsgs
          .filter((m) => !this.cache.isArchived(encodeMessageId(account.id, mb.uidValidity, Number(m.uid))))
          .map((m) => buildCachedInput(account.id, mb.uidValidity, m));
        added = this.cache.upsertMessages(items);
      }
      this.cache.updateSyncPaging(account.id, lowestCandidateUid, mb.exists);
      return added;
    });
  }

  private launchBackgroundPrefetch(account: ResolvedMailAccount, messageIds: string[]): void {
    const task = this.prefetchBodiesAndEnqueueAi(account, messageIds)
      .catch(() => {})
      .finally(() => {
        this.backgroundTasks.delete(task);
      });
    this.backgroundTasks.add(task);
  }

  /** 首封立即刷新，同账号短时间内的后续命中合并刷新，不等待整批预取。 */
  private notifyCodeUpdate(accountId: string): void {
    const update = this.codeUpdates.get(accountId);
    if (update) {
      update.pending = true;
      return;
    }
    const timer = setTimeout(() => {
      const pending = this.codeUpdates.get(accountId)?.pending;
      this.codeUpdates.delete(accountId);
      if (pending && !this.stopped && !this.cache.isClosed) this.onSynced?.(accountId, 0);
    }, 250);
    timer.unref();
    this.codeUpdates.set(accountId, { timer, pending: false });
    this.onSynced?.(accountId, 0);
  }

  private async prefetchBodiesAndEnqueueAi(account: ResolvedMailAccount, messageIds: string[]): Promise<void> {
    if (this.stopped || this.cache.isClosed) return;

    // 过滤出尚未缓存正文且未归档的邮件
    const missing: Array<{ id: string; uid: number; uidValidity: string }> = [];
    for (const id of messageIds) {
      if (this.cache.isArchived(id)) continue;
      if (this.cache.hasBody(id)) continue;
      const row = this.cache.getMessage(id);
      if (row) missing.push({ id: row.id, uid: row.uid, uidValidity: row.uidValidity });
    }

    if (missing.length > 0) {
      const tasks = missing.map((item) => async () => {
        if (this.stopped || this.cache.isClosed || this.cache.isArchived(item.id)) return;
        try {
          await this.pool.withMailboxLock(account, async (client, mb) => {
            if (mb.uidValidity !== item.uidValidity) return;
            const fetched = await client.fetchOne(item.uid, { source: true }, { uid: true });
            if (!fetched || !fetched.source) return;
            const mail = await simpleParser(fetched.source);
            const rawHtml = typeof mail.html === 'string' ? mail.html : '';
            const html = inlineCidImages(rawHtml, mail.attachments);
            const text = typeof mail.text === 'string' ? mail.text : '';
            const attachments: MailAttachment[] = (mail.attachments ?? [])
              .filter((a) => !a.related)
              .map((a, index) => ({
                index,
                filename: a.filename || 'attachment',
                size: typeof a.size === 'number' ? a.size : (a.content?.length ?? 0),
                contentType: a.contentType || 'application/octet-stream',
              }));
            if (this.cache.isClosed || this.cache.isArchived(item.id)) return;
            // 写入前再核对，避免重叠预取、主题或片段已命中时重复广播。
            const before = this.onSynced && !this.stopped ? this.cache.getMessage(item.id) : null;
            this.cache.putBody({
              id: item.id,
              accountId: account.id,
              html,
              text,
              to: parseAddressList(mail.to),
              cc: parseAddressList(mail.cc),
              attachments,
              fetchedAt: this.now(),
            });
            if (before) {
              const after = this.cache.getMessage(item.id);
              const previous = before.ai?.codes ?? before.localCodes;
              const current = after?.ai?.codes ?? after?.localCodes;
              if (current?.some(code => !previous?.some(old => old.value === code.value))) {
                this.notifyCodeUpdate(account.id);
              }
            }
          });
        } catch {
          // 单封预取失败不影响其余邮件
        }
      });
      await runWithConcurrency(tasks, this.prefetchConcurrency);
    }

    if (!this.stopped && !this.cache.isClosed && this.ai) {
      const activeIds = this.cache.filterArchived(messageIds);
      if (activeIds.length > 0) {
        this.ai.enqueue(activeIds);
      }
    }
  }

  /** 等待所有后台预取任务结束（主要用于测试） */
  async waitBackground(): Promise<void> {
    if (this.backgroundTasks.size > 0) {
      await Promise.allSettled([...this.backgroundTasks]);
    }
  }
}
