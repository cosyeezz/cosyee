import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_MAIL_SETTINGS, type MailDigestEvent } from '@cosyee/shared';
import { scheduler } from '../scheduler/index.js';
import { sanitizeMailSettings } from '../workspaces.js';
import {
  DEFAULT_AI_DIGEST_PROMPT,
  ImapPool,
  MailAi,
  MailCache,
  MailDigest,
  MailService,
  MailSync,
  computeLatestCompletedDigestPeriod,
  computeNextDigestTriggerMs,
  encodeMessageId,
  loadAiDigestPrompt,
  parseDigestJson,
  resetDigestPromptCache,
  type ImapClientLike,
  type ResolvedMailAccount,
} from './index.js';

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-mail-abd-'));
});

afterEach(async () => {
  await scheduler.shutdown();
  vi.useRealTimers();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

interface MockMsg {
  uid: number;
  subject: string;
  from: { name: string; address: string };
  date: Date;
  flags: Set<string>;
  size: number;
  source?: Buffer;
}

class FakeImapClient implements ImapClientLike {
  usable = true;
  capabilities = new Map<string, boolean | number>();
  mailbox: { exists: number; uidValidity: bigint; uidNext?: number } | false = false;
  uidValidity: bigint;
  uidNext?: number;
  messages: MockMsg[];
  lockCalls = 0;
  fetchCalls: Array<{ range: string | number[]; options?: { uid?: boolean } }> = [];
  flagsAddCalls: Array<{ range: string | number | number[]; flags: string[] }> = [];
  flagsRemoveCalls: Array<{ range: string | number | number[]; flags: string[] }> = [];

  constructor(opts: { uidValidity?: bigint; uidNext?: number; messages?: MockMsg[] } = {}) {
    this.uidValidity = opts.uidValidity ?? 100n;
    this.uidNext = opts.uidNext;
    this.messages = opts.messages ?? [];
  }

  async connect(): Promise<void> {
    this.usable = true;
  }
  async logout(): Promise<void> {
    this.usable = false;
  }
  close(): void {
    this.usable = false;
  }

  async getMailboxLock(): Promise<{ release(): void }> {
    this.lockCalls++;
    const maxUid = this.messages.reduce((m, x) => Math.max(m, x.uid), 0);
    this.mailbox = {
      exists: this.messages.length,
      uidValidity: this.uidValidity,
      uidNext: this.uidNext ?? (maxUid > 0 ? maxUid + 1 : 1),
    };
    return { release: () => {} };
  }

  async status() {
    return {
      messages: this.messages.length,
      unseen: this.messages.filter((m) => !m.flags.has('\\Seen')).length,
      uidValidity: this.uidValidity,
    };
  }

  async *fetch(range: string | number[], _query: Record<string, unknown>, options?: { uid?: boolean }): AsyncIterable<any> {
    this.fetchCalls.push({ range, options });
    let selected: MockMsg[] = [];
    if (Array.isArray(range)) {
      const set = new Set(range);
      selected = this.messages.filter((m) => set.has(m.uid));
    } else if (typeof range === 'string') {
      const [sRaw, eRaw] = range.split(':');
      const s = Number(sRaw);
      const e = eRaw === '*' ? Number.MAX_SAFE_INTEGER : Number(eRaw);
      selected = options?.uid
        ? this.messages.filter((m) => m.uid >= s && m.uid <= e)
        : this.messages.slice(Math.max(0, s - 1), e);
    }
    for (const m of selected) {
      yield {
        uid: m.uid,
        flags: new Set(m.flags),
        internalDate: m.date,
        size: m.size,
        envelope: { subject: m.subject, from: [m.from], date: m.date },
        bodyStructure: {},
      };
    }
  }

  async fetchOne(seq: string | number, _query: Record<string, unknown>, options?: { uid?: boolean }): Promise<any> {
    const num = Number(seq);
    const m = options?.uid ? this.messages.find((x) => x.uid === num) : this.messages[num - 1];
    if (!m) return null;
    const rawSource =
      m.source ??
      Buffer.from(
        `From: ${m.from.name} <${m.from.address}>\r\nTo: me@example.com\r\nSubject: ${m.subject}\r\nDate: ${m.date.toUTCString()}\r\n\r\nHello body ${m.uid}`,
        'utf8',
      );
    return { uid: m.uid, flags: new Set(m.flags), internalDate: m.date, source: rawSource };
  }

  async search(query: Record<string, unknown>): Promise<number[]> {
    if (typeof query.uid === 'string') {
      const [sRaw, eRaw] = query.uid.split(':');
      const s = Number(sRaw);
      const e = eRaw === '*' ? Number.MAX_SAFE_INTEGER : Number(eRaw);
      return this.messages.filter((m) => m.uid >= s && m.uid <= e).map((m) => m.uid);
    }
    if (Array.isArray(query.or)) {
      const qStr = String((query.or[0] as { subject?: string })?.subject ?? '').toLowerCase();
      return this.messages
        .filter((m) => m.subject.toLowerCase().includes(qStr) || m.from.address.toLowerCase().includes(qStr))
        .map((m) => m.uid);
    }
    return this.messages.map((m) => m.uid);
  }

  async messageFlagsAdd(range: string | number | number[], flags: string[]): Promise<boolean> {
    this.flagsAddCalls.push({ range, flags });
    const uids = Array.isArray(range) ? range : [Number(range)];
    for (const u of uids) {
      const m = this.messages.find((x) => x.uid === u);
      if (m) for (const f of flags) m.flags.add(f);
    }
    return true;
  }

  async messageFlagsRemove(range: string | number | number[], flags: string[]): Promise<boolean> {
    this.flagsRemoveCalls.push({ range, flags });
    const uids = Array.isArray(range) ? range : [Number(range)];
    for (const u of uids) {
      const m = this.messages.find((x) => x.uid === u);
      if (m) for (const f of flags) m.flags.delete(f);
    }
    return true;
  }
}

function makeMsg(uid: number, opts: Partial<MockMsg> = {}): MockMsg {
  return {
    uid,
    subject: opts.subject ?? `Mail #${uid}`,
    from: opts.from ?? { name: `Sender ${uid}`, address: `sender${uid}@example.com` },
    date: opts.date ?? new Date(Date.UTC(2026, 11, 10, 0, uid, 0)),
    flags: opts.flags ?? new Set(),
    size: opts.size ?? 512,
    source: opts.source,
  };
}

function makeAccount(id: string): ResolvedMailAccount {
  return {
    id,
    label: id,
    email: `${id}@example.com`,
    host: 'imap.example.com',
    port: 993,
    secure: true,
    user: `${id}@example.com`,
    password: 'secret',
    color: '#3b82f6',
    proxy: 'none',
    mailbox: 'INBOX',
    createdAt: 1,
    hasWebPassword: false,
    hasRecoveryCodes: false,
  };
}

describe('mail local archive & tombstones', () => {
  it('writes tombstone snapshot and deletes messages/bodies/notices in transaction, and blocks upsert/listPendingAi', () => {
    const cache = new MailCache(':memory:');
    const id1 = encodeMessageId('acc1', '100', 1);
    const id2 = encodeMessageId('acc1', '100', 2);

    cache.upsertMessages([
      {
        id: id1,
        accountId: 'acc1',
        uid: 1,
        uidValidity: '100',
        subject: 'Invoice 1',
        from: { name: 'Billing', address: 'bill@example.com' },
        date: 1000,
        seen: false,
        flagged: false,
        size: 100,
        hasAttachments: false,
      },
      {
        id: id2,
        accountId: 'acc1',
        uid: 2,
        uidValidity: '100',
        subject: 'Invoice 2',
        from: { name: 'Billing', address: 'bill@example.com' },
        date: 2000,
        seen: false,
        flagged: false,
        size: 100,
        hasAttachments: false,
      },
    ]);
    cache.putBody({ id: id1, accountId: 'acc1', html: '<p>hi</p>', text: 'hi', to: [], cc: [], attachments: [], fetchedAt: 1000 });
    cache.insertNotice({
      id: 'n1',
      messageId: id1,
      accountId: 'acc1',
      kind: 'bill',
      from: 'Billing',
      title: 'Invoice 1',
      createdAt: 1000,
      read: false,
    });

    expect(cache.archiveMessages([id1], 5000)).toBe(1);
    expect(cache.isArchived(id1)).toBe(true);
    expect(cache.isArchived(id2)).toBe(false);
    expect(cache.filterArchived([id1, id2])).toEqual([id2]);
    expect(cache.archivedCount('acc1')).toBe(1);
    expect(cache.getMessage(id1)).toBeNull();
    expect(cache.getBody(id1)).toBeNull();
    expect(cache.hasNoticeForMessage(id1)).toBe(false);

    const archived = cache.listArchived({ accountId: 'acc1' });
    expect(archived.total).toBe(1);
    expect(archived.items[0]).toMatchObject({
      id: id1,
      subject: 'Invoice 1',
      from: { name: 'Billing', address: 'bill@example.com' },
      date: 1000,
      archivedAt: 5000,
    });

    // upsertMessages 双保险跳过已归档邮件
    const reAdded = cache.upsertMessages([
      {
        id: id1,
        accountId: 'acc1',
        uid: 1,
        uidValidity: '100',
        subject: 'Invoice 1',
        from: { name: 'Billing', address: 'bill@example.com' },
        date: 1000,
        seen: false,
        flagged: false,
        size: 100,
        hasAttachments: false,
      },
    ]);
    expect(reAdded).toBe(0);
    expect(cache.getMessage(id1)).toBeNull();

    // listPendingAi 排除已归档
    expect(cache.listPendingAi(10).map((m) => m.id)).toEqual([id2]);

    // unarchive 删墓碑
    expect(cache.unarchive([id1])).toBe(1);
    expect(cache.isArchived(id1)).toBe(false);
    expect(cache.archivedCount('acc1')).toBe(0);
    cache.close();
  });

  it('blocks archived messages across initial sync, incremental sync, fetchOlder, and keeps uid_next monotonic', async () => {
    const cache = new MailCache(':memory:');
    const acc = makeAccount('acc1');
    const client = new FakeImapClient({
      uidValidity: 100n,
      messages: [makeMsg(1), makeMsg(2), makeMsg(3), makeMsg(4)],
    });
    const pool = new ImapPool({ factory: () => client });
    const sync = new MailSync({
      cache,
      pool,
      getAccounts: () => [acc],
      getSettings: () => DEFAULT_MAIL_SETTINGS,
      initialLimit: 2,
      enablePrefetch: false,
    });

    // 预先归档 uid=4（首次同步目标）和 uid=2（fetchOlder 目标）
    const id4 = encodeMessageId('acc1', '100', 4);
    const id2 = encodeMessageId('acc1', '100', 2);
    cache.archiveMessages([id4, id2], 1000);

    // 首次同步只拉最近 2 封 (uid 4, 3)，uid 4 被墓碑拦截
    const r1 = await sync.syncNow('acc1');
    expect(r1[0]?.added).toBe(1);
    expect(cache.listMessages({ limit: 10 }).items.map((m) => m.id)).toEqual([encodeMessageId('acc1', '100', 3)]);
    // uid_next 至少推进到 5（不因 uid 4 被归档而回退）
    expect(cache.getSyncState('acc1')?.uidNext).toBe(5);

    // 增量同步：新增 uid 5（预先归档）与 uid 6（未归档）
    const id5 = encodeMessageId('acc1', '100', 5);
    cache.archiveMessages([id5], 2000);
    client.messages.push(makeMsg(5), makeMsg(6));
    const r2 = await sync.syncNow('acc1');
    expect(r2[0]?.added).toBe(1);
    expect(cache.getMessage(id5)).toBeNull();
    expect(cache.getMessage(encodeMessageId('acc1', '100', 6))).not.toBeNull();
    expect(cache.getSyncState('acc1')?.uidNext).toBe(7);

    // 再归档最新的 uid 6，随后即使服务器未报 uidNext，uid_next 仍单调保持 >= 7
    cache.archiveMessages([encodeMessageId('acc1', '100', 6)], 3000);
    client.uidNext = undefined;
    await sync.syncNow('acc1');
    expect(cache.getSyncState('acc1')?.uidNext).toBeGreaterThanOrEqual(7);

    // fetchOlder 拉更早的 uid 2, 1：uid 2 被墓碑拦截，只入库 uid 1
    const olderAdded = await sync.fetchOlder(acc, 2);
    expect(olderAdded).toBe(1);
    expect(cache.getMessage(id2)).toBeNull();
    expect(cache.getMessage(encodeMessageId('acc1', '100', 1))).not.toBeNull();

    await pool.closeAll();
    cache.close();
  });

  it('prevents infinite fetchOlder loop via active+archived hasMore, filters IMAP search, and returns 410 on read/attachment', async () => {
    const client = new FakeImapClient({
      uidValidity: 100n,
      messages: [
        makeMsg(1, { subject: 'Alpha Secret' }),
        makeMsg(2, { subject: 'Alpha Public' }),
        makeMsg(3, { subject: 'Beta' }),
      ],
    });
    const svc = new MailService({
      dataDir: tmpDir,
      factory: () => client,
    });
    const acc = await svc.createAccount({
      email: 'a@example.com',
      host: 'imap.example.com',
      port: 993,
      secure: true,
      password: 'pwd',
      proxy: 'none',
    });

    // 首次列出触发同步
    const list1 = await svc.listMessages();
    expect(list1.items).toHaveLength(3);
    expect(list1.hasMore).toBe(false);

    const id1 = encodeMessageId(acc.id, '100', 1);
    // 归档 id1
    const batchRes = await svc.batchMessages({ action: 'archive', ids: [id1] });
    expect(batchRes).toEqual({ matched: 1, done: 1, errors: [] });

    // hasMore 用 活跃(2) + 归档(1) = 3 == totalExists(3)，不再为 true，也不会触发无限 fetchOlder
    const list2 = await svc.listMessages({ more: true });
    expect(list2.items).toHaveLength(2);
    expect(list2.hasMore).toBe(false);
    expect(list2.archivedCount).toBe(1);

    // IMAP 搜索补充过滤已归档邮件
    const searchRes = await svc.listMessages({ q: 'Alpha' });
    expect(searchRes.items.map((x) => x.id)).toEqual([encodeMessageId(acc.id, '100', 2)]);

    // readMessage 遇归档返回 410 且不写 bodies
    await expect(svc.readMessage(id1)).rejects.toMatchObject({ status: 410 });
    expect(svc.cache?.getBody(id1)).toBeNull();

    // getAttachment 遇归档返回 410
    await expect(svc.getAttachment(id1, 0)).rejects.toMatchObject({ status: 410 });

    await svc.stop();
  });
});

describe('mail batch operations', () => {
  it('supports filter dryRun and groups seen/unseen by account in single withMailboxLock with UID array', async () => {
    const clients = new Map<string, FakeImapClient>();
    const svc = new MailService({
      dataDir: tmpDir,
      factory: (opts) => {
        const user = (opts.auth as { user?: string })?.user ?? 'a';
        let c = clients.get(user);
        if (!c) {
          c = new FakeImapClient({
            uidValidity: 200n,
            messages: [
              makeMsg(10, { from: { name: 'Promo', address: 'promo@shop.com' }, date: new Date(1000) }),
              makeMsg(11, { from: { name: 'Promo', address: 'promo@shop.com' }, date: new Date(2000) }),
              makeMsg(12, { from: { name: 'Boss', address: 'boss@work.com' }, date: new Date(5000) }),
            ],
          });
          clients.set(user, c);
        }
        return c;
      },
    });

    const a1 = await svc.createAccount({
      email: 'a1@example.com',
      host: 'imap.example.com',
      port: 993,
      secure: true,
      password: 'pwd',
      proxy: 'none',
    });
    const a2 = await svc.createAccount({
      email: 'a2@example.com',
      host: 'imap.example.com',
      port: 993,
      secure: true,
      password: 'pwd',
      proxy: 'none',
    });

    await svc.syncNow();

    // dryRun 按发件人与 before 过滤计数，不执行修改
    const dry = await svc.batchMessages({
      action: 'archive',
      filter: { fromAddr: 'promo@shop.com', before: 3000 },
      dryRun: true,
    });
    expect(dry).toEqual({ matched: 4, done: 0, errors: [] });
    expect(svc.cache?.archivedCount()).toBe(0);

    // 跨两个账号批量标已读：每个账号只进一次 withMailboxLock，一次传 UID 数组
    const c1 = clients.get('a1@example.com')!;
    const c2 = clients.get('a2@example.com')!;
    const locksBefore1 = c1.lockCalls;
    const locksBefore2 = c2.lockCalls;

    const seenRes = await svc.batchMessages({
      action: 'seen',
      ids: [
        encodeMessageId(a1.id, '200', 10),
        encodeMessageId(a1.id, '200', 11),
        encodeMessageId(a2.id, '200', 12),
      ],
    });
    expect(seenRes).toEqual({ matched: 3, done: 3, errors: [] });
    expect(c1.lockCalls - locksBefore1).toBe(1);
    expect(c2.lockCalls - locksBefore2).toBe(1);
    expect(c1.flagsAddCalls.at(-1)?.range).toEqual([10, 11]);
    expect(c2.flagsAddCalls.at(-1)?.range).toEqual([12]);
    expect(svc.cache?.getMessage(encodeMessageId(a1.id, '200', 10))?.seen).toBe(true);

    // 批量按条件归档
    const archRes = await svc.batchMessages({
      action: 'archive',
      filter: { accountId: a1.id, fromAddr: 'promo@shop.com' },
    });
    expect(archRes).toEqual({ matched: 2, done: 2, errors: [] });
    expect(svc.cache?.archivedCount(a1.id)).toBe(2);

    await svc.stop();
  });
});

describe('mail periodic digest', () => {
  it('sanitizes digest settings and preserves nested defaults', () => {
    const s = sanitizeMailSettings({
      digest: { frequency: 'weekly', hour: 9, minute: 30, weekday: 4, route: null },
    });
    expect(s.digest).toEqual({ frequency: 'weekly', hour: 9, minute: 30, weekday: 4, route: null });

    const invalid = sanitizeMailSettings(
      { digest: { frequency: 'hourly', hour: 25, minute: -1, weekday: 9 } },
      s,
    );
    expect(invalid.digest).toEqual(s.digest);
  });

  it('computes Beijing time daily and weekly triggers and latest completed periods accurately', () => {
    // 北京时间 2026-12-11 07:30:00（周五, weekday=4）= UTC 2026-12-10 23:30:00
    const beforeDaily = Date.UTC(2026, 11, 10, 23, 30, 0);
    const dailyCfg = { frequency: 'daily' as const, hour: 8, minute: 0, weekday: 0, route: null };

    // 07:30 时下一次触发应是今天北京 08:00（UTC 2026-12-11 00:00:00）
    expect(computeNextDigestTriggerMs(beforeDaily, dailyCfg)).toBe(Date.UTC(2026, 11, 11, 0, 0, 0));
    // 最近一个应完成周期是昨天北京 08:00（2026-12-10）
    const p1 = computeLatestCompletedDigestPeriod(beforeDaily, dailyCfg)!;
    expect(p1.periodKey).toBe('daily:2026-12-10');
    expect(p1.periodEnd).toBe(Date.UTC(2026, 11, 10, 0, 0, 0));
    expect(p1.periodStart).toBe(Date.UTC(2026, 11, 9, 0, 0, 0));

    // 北京时间 2026-12-11 08:05:00 = UTC 2026-12-11 00:05:00
    const afterDaily = Date.UTC(2026, 11, 11, 0, 5, 0);
    expect(computeNextDigestTriggerMs(afterDaily, dailyCfg)).toBe(Date.UTC(2026, 11, 12, 0, 0, 0));
    const p2 = computeLatestCompletedDigestPeriod(afterDaily, dailyCfg)!;
    expect(p2.periodKey).toBe('daily:2026-12-11');

    // 每周一 08:00（weekday=0）：2026-12-11 周五 08:05 时，本周一 2026-12-07 08:00 已过，下次是下周一 2026-12-14 08:00
    const weeklyCfg = { frequency: 'weekly' as const, hour: 8, minute: 0, weekday: 0, route: null };
    expect(computeNextDigestTriggerMs(afterDaily, weeklyCfg)).toBe(Date.UTC(2026, 11, 14, 0, 0, 0));
    const pw = computeLatestCompletedDigestPeriod(afterDaily, weeklyCfg)!;
    expect(pw.periodKey).toBe('weekly:2026-12-07');
    expect(pw.periodEnd - pw.periodStart).toBe(7 * 24 * 60 * 60 * 1000);
  });

  it('loads digest prompt from disk and falls back to DEFAULT_AI_DIGEST_PROMPT when missing', () => {
    resetDigestPromptCache();
    const loaded = loadAiDigestPrompt(Date.now());
    expect(loaded).toContain('邮件定期整理指南');

    const fallback = loadAiDigestPrompt(Date.now(), path.join(tmpDir, 'non-existent'));
    expect(fallback).toBe(DEFAULT_AI_DIGEST_PROMPT);
  });

  it('handles JSON parse failures gracefully and supports fenced JSON', () => {
    const validIds = new Set(['a:1:1']);
    const stats = { total: 1, included: 1, filtered: 0 };

    const bad = parseDigestJson('not json at all', validIds, stats);
    expect(bad.content).toBeNull();
    expect(bad.error).toBeTruthy();

    const fenced = parseDigestJson(
      '```json\n{"overview":"概览","highlights":[{"text":"重点","messageIds":["a:1:1","unknown"]}],"groups":[{"title":"工作","items":[{"messageId":"a:1:1","line":"一条要点"},]}]}\n```',
      validIds,
      stats,
    );
    expect(fenced.error).toBeNull();
    expect(fenced.content?.highlights[0]?.messageIds).toEqual(['a:1:1']);
    expect(fenced.content?.groups[0]?.items).toHaveLength(1);
  });

  it('runs catchup once on startup when latest period is missing, flushes AI, marks archived entries, and handles error JSON', async () => {
    vi.useFakeTimers();
    const nowMs = Date.UTC(2026, 11, 11, 1, 0, 0); // 北京 2026-12-11 09:00
    vi.setSystemTime(nowMs);

    const cache = new MailCache(':memory:');
    const id1 = encodeMessageId('acc1', '100', 1);
    const id2 = encodeMessageId('acc1', '100', 2);
    const idPromo = encodeMessageId('acc1', '100', 3);

    // 落在 2026-12-10 08:00 ~ 2026-12-11 08:00 周期内
    const inPeriodDate = Date.UTC(2026, 11, 10, 12, 0, 0);
    cache.upsertMessages([
      {
        id: id1,
        accountId: 'acc1',
        uid: 1,
        uidValidity: '100',
        subject: '重要合同',
        from: { name: 'Alice', address: 'alice@work.com' },
        date: inPeriodDate,
        seen: false,
        flagged: false,
        size: 100,
        hasAttachments: false,
        snippet: '请确认合同',
      },
      {
        id: id2,
        accountId: 'acc1',
        uid: 2,
        uidValidity: '100',
        subject: '未整理邮件',
        from: { name: 'Bob', address: 'bob@work.com' },
        date: inPeriodDate - 1000,
        seen: false,
        flagged: false,
        size: 100,
        hasAttachments: false,
        snippet: '这是片段',
      },
      {
        id: idPromo,
        accountId: 'acc1',
        uid: 3,
        uidValidity: '100',
        subject: '双十二促销',
        from: { name: 'Shop', address: 'shop@promo.com' },
        date: inPeriodDate - 2000,
        seen: false,
        flagged: false,
        size: 100,
        hasAttachments: false,
      },
    ]);
    cache.updateAiResult(id1, {
      category: 'important',
      summary: 'Alice 发来合同待确认',
      importance: 3,
      codes: [],
      facts: [],
      notify: true,
      aiAt: inPeriodDate,
    });
    cache.updateAiResult(idPromo, {
      category: 'promo',
      summary: '促销广告',
      importance: 0,
      codes: [],
      facts: [],
      notify: false,
      aiAt: inPeriodDate,
    });

    const flushSpy = vi.fn(async () => {});
    const fakeAi = { flush: flushSpy } as unknown as MailAi;
    const events: MailDigestEvent[] = [];
    let modelCalls = 0;
    let lastUserPrompt = '';

    const digest = new MailDigest({
      cache,
      ai: fakeAi,
      getSettings: () => ({
        ...DEFAULT_MAIL_SETTINGS,
        digest: { frequency: 'daily', hour: 8, minute: 0, weekday: 0, route: null },
      }),
      onDigest: (ev) => events.push(ev),
      now: () => Date.now(),
      catchupDelayMs: 2000,
      runText: async (_sys, user) => {
        modelCalls++;
        lastUserPrompt = user;
        return JSON.stringify({
          overview: '本期有 2 封有效邮件，1 封广告已过滤。',
          highlights: [{ text: '确认 Alice 合同', messageIds: [id1] }],
          groups: [{ title: '重要事项', items: [{ messageId: id1, line: '合同待确认' }] }],
        });
      },
    });

    digest.start();
    scheduler.startForTest();
    // 2 秒补做定时器触发，只补做最近一个周期 daily:2026-12-11
    await vi.advanceTimersByTimeAsync(2500);
    expect(modelCalls).toBe(1);
    expect(flushSpy).toHaveBeenCalledTimes(1);
    expect(lastUserPrompt).toContain('【未整理】这是片段');
    expect(lastUserPrompt).not.toContain(idPromo);
    expect(events).toHaveLength(1);
    expect(events[0]?.kind).toBe('daily');

    const list = cache.listDigests();
    expect(list).toHaveLength(1);
    expect(list[0]?.periodKey).toBe('daily:2026-12-11');
    expect(list[0]?.status).toBe('ready');

    // 归档 id1 后，读取 digest 详情时实时标记 archived = true
    cache.archiveMessages([id1], Date.now());
    const detail = cache.getDigest(list[0]!.id)!;
    expect(detail.entries.find((e) => e.messageId === id1)?.archived).toBe(true);
    expect(detail.entries.find((e) => e.messageId === id2)?.archived).toBe(false);

    // 再次 start() 不会重复补做已有周期
    digest.stop();
    digest.start();
    await vi.advanceTimersByTimeAsync(2500);
    expect(modelCalls).toBe(1);

    // JSON 解析失败时保存 status=error 而不抛错
    const errDigest = new MailDigest({
      cache,
      ai: fakeAi,
      getSettings: () => DEFAULT_MAIL_SETTINGS,
      now: () => Date.now(),
      runText: async () => 'broken output',
    });
    const failed = await errDigest.runNow('daily');
    expect(failed.status).toBe('error');
    expect(failed.error).toBeTruthy();

    digest.stop();
    cache.close();
  });
});
