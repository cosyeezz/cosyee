import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_MAIL_SETTINGS, MAIL_AI_BACKENDS, MAIL_CODE_TTL_MS, type LedgerAccountKind, type MailAiRoute } from '@cosyee/shared';
import { setLedgerSink, type LedgerRequest } from '../ledger/sink.js';
import { NoTranslateAccountError, type TranslateCreateOptions, type TranslateRun } from '../translate/engine.js';
import { sanitizeMailSettings } from '../workspaces.js';
import { matchesCategory } from './cache.js';
import {
  ImapPool,
  MailAi,
  MailCache,
  MailService,
  MailSync,
  computeImapIdleTimeoutMs,
  encodeMessageId,
  extractLocalCodes,
  loadAiTriagePrompt,
  parseAiTriageResponse,
  type ImapClientLike,
  type MailNotice,
  type ResolvedMailAccount,
} from './index.js';

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-mail-csa-'));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

interface MockMsg {
  uid: number;
  subject: string;
  from: { name: string; address: string };
  date: Date;
  flags: Set<string>;
  size: number;
  snippetText?: string;
  source?: Buffer;
  modseq?: bigint;
}

class MockSyncImapClient implements ImapClientLike {
  usable = true;
  capabilities = new Map<string, boolean | number>();
  mailbox: { exists: number; uidValidity: bigint; uidNext?: number; highestModseq?: bigint } | false = false;
  uidValidity: bigint;
  uidNext?: number;
  highestModseq?: bigint;
  messages: MockMsg[];
  fetchCalls: Array<{ range: string | number[]; query: Record<string, unknown>; options?: { uid?: boolean; changedSince?: bigint } }> = [];
  failFlags = false;
  searchCalls = 0;
  connectError: Error | null = null;

  constructor(opts: {
    uidValidity?: bigint;
    uidNext?: number;
    highestModseq?: bigint;
    messages?: MockMsg[];
    capabilities?: string[];
    connectError?: Error | null;
  } = {}) {
    this.uidValidity = opts.uidValidity ?? 100n;
    this.uidNext = opts.uidNext;
    this.highestModseq = opts.highestModseq;
    this.messages = opts.messages ?? [];
    for (const c of opts.capabilities ?? []) this.capabilities.set(c, true);
    this.connectError = opts.connectError ?? null;
  }

  async connect(): Promise<void> {
    if (this.connectError) throw this.connectError;
    this.usable = true;
  }

  async logout(): Promise<void> {
    this.usable = false;
  }

  close(): void {
    this.usable = false;
  }

  async getMailboxLock(): Promise<{ release(): void }> {
    const maxUid = this.messages.reduce((m, x) => Math.max(m, x.uid), 0);
    this.mailbox = {
      exists: this.messages.length,
      uidValidity: this.uidValidity,
      uidNext: this.uidNext ?? (maxUid > 0 ? maxUid + 1 : 1),
      ...(this.highestModseq !== undefined ? { highestModseq: this.highestModseq } : {}),
    };
    return { release: () => {} };
  }

  async status(): Promise<{ messages: number; unseen: number; uidValidity: bigint }> {
    const unseen = this.messages.filter((m) => !m.flags.has('\\Seen')).length;
    return { messages: this.messages.length, unseen, uidValidity: this.uidValidity };
  }

  async *fetch(
    range: string | number[],
    query: Record<string, unknown>,
    options?: { uid?: boolean; changedSince?: bigint },
  ): AsyncIterable<any> {
    this.fetchCalls.push({ range, query, options });
    if (this.failFlags && options?.changedSince) throw new Error('flags failed');
    let selected: MockMsg[] = [];
    if (Array.isArray(range)) {
      const set = new Set(range);
      selected = this.messages.filter((m) => set.has(m.uid));
    } else if (typeof range === 'string') {
      const [sRaw, eRaw] = range.split(':');
      const s = Number(sRaw);
      const e = eRaw === '*' ? Number.MAX_SAFE_INTEGER : Number(eRaw);
      if (options?.uid) {
        selected = this.messages.filter((m) => m.uid >= s && m.uid <= e);
        // IMAP N:* 语义：即使没有 >= N 的邮件，也会返回最大 UID
        if (selected.length === 0 && eRaw === '*' && this.messages.length > 0) {
          const maxMsg = this.messages.reduce((a, b) => (a.uid >= b.uid ? a : b));
          selected = [maxMsg];
        }
      } else {
        selected = this.messages.slice(Math.max(0, s - 1), e);
      }
    }
    if (options?.changedSince !== undefined) {
      selected = selected.filter((m) => (m.modseq ?? 0n) > options.changedSince!);
    }
    for (const m of selected) {
      yield {
        uid: m.uid,
        envelope: { subject: m.subject, from: [m.from], date: m.date },
        flags: new Set(m.flags),
        internalDate: m.date,
        size: m.size,
        bodyStructure: { type: 'text/plain' },
        ...(m.snippetText ? { bodyParts: new Map([['TEXT', Buffer.from(m.snippetText, 'utf8')]]) } : {}),
      };
    }
  }

  async fetchOne(seq: string | number, _query: Record<string, unknown>, options?: { uid?: boolean }): Promise<any> {
    const n = Number(seq);
    const m = options?.uid ? this.messages.find((x) => x.uid === n) : this.messages[n - 1];
    if (!m) return false;
    return {
      uid: m.uid,
      flags: new Set(m.flags),
      internalDate: m.date,
      source:
        m.source ??
        Buffer.from(
          [
            `From: ${m.from.name} <${m.from.address}>`,
            'To: Me <me@example.com>',
            `Subject: ${m.subject}`,
            `Date: ${m.date.toUTCString()}`,
            'Content-Type: text/plain; charset=utf-8',
            '',
            m.snippetText ?? `Body for ${m.subject}`,
          ].join('\r\n'),
          'utf8',
        ),
    };
  }

  async search(): Promise<number[]> {
    this.searchCalls++;
    return this.messages.map((m) => m.uid);
  }

  async messageFlagsAdd(): Promise<boolean> {
    return true;
  }

  async messageFlagsRemove(): Promise<boolean> {
    return true;
  }
}

function makeAccount(id: string, host = 'imap.test'): ResolvedMailAccount {
  return {
    id,
    label: id,
    email: `${id}@test.com`,
    host,
    port: 993,
    secure: true,
    user: `${id}@test.com`,
    password: 'pw',
    color: '#000000',
    mailbox: 'INBOX',
    createdAt: 1,
    hasWebPassword: false,
    hasRecoveryCodes: false,
  };
}

describe('MailCache', () => {
  it('读写、分类计数、all 不含 promo/spam、搜索与 uidValidity 变更清理', () => {
    const cache = new MailCache(':memory:');
    try {
      const base = 1_700_000_000_000;
      const added = cache.upsertMessages([
        { id: 'a:1:1', accountId: 'a', uid: 1, uidValidity: '1', subject: '重要通知', from: { name: 'Alice', address: 'a@x.com' }, date: base + 1000, seen: false, flagged: false, size: 100, hasAttachments: false, snippet: '请确认合同' },
        { id: 'a:1:2', accountId: 'a', uid: 2, uidValidity: '1', subject: '登录验证码', from: { name: 'GitHub', address: 'no@gh.com' }, date: base + 2000, seen: false, flagged: false, size: 100, hasAttachments: false, snippet: '验证码 123456' },
        { id: 'a:1:3', accountId: 'a', uid: 3, uidValidity: '1', subject: '双十一大促', from: { name: 'Shop', address: 'ad@shop.com' }, date: base + 3000, seen: false, flagged: false, size: 100, hasAttachments: false, snippet: '全场五折' },
        { id: 'a:1:4', accountId: 'a', uid: 4, uidValidity: '1', subject: '中奖通知', from: { name: 'Scam', address: 'scam@bad.com' }, date: base + 4000, seen: true, flagged: false, size: 100, hasAttachments: false, snippet: '点击领奖' },
        { id: 'a:1:5', accountId: 'a', uid: 5, uidValidity: '1', subject: '未整理邮件', from: { name: 'Bob', address: 'bob@x.com' }, date: base + 5000, seen: false, flagged: false, size: 100, hasAttachments: false, snippet: 'hello' },
      ]);
      expect(added).toBe(5);

      cache.updateAiResult('a:1:1', { category: 'important', summary: '合同确认', importance: 3, codes: [], facts: [], notify: true, aiAt: base });
      cache.updateAiResult('a:1:2', { category: 'code', summary: 'GitHub 验证码', importance: 3, codes: [{ value: '123456' }], facts: [], notify: true, aiAt: base });
      cache.updateAiResult('a:1:3', { category: 'promo', summary: '促销广告', importance: 0, codes: [], facts: [], notify: false, aiAt: base });
      cache.updateAiResult('a:1:4', { category: 'spam', summary: '诈骗邮件', importance: 0, codes: [], facts: [], notify: false, aiAt: base });

      const counts = cache.getCounts(['a']);
      expect(counts).toEqual({
        all: 3, // important + code + uncategorized（不含 promo/spam）
        important: 1,
        code: 1,
        bill: 0,
        subscription: 0,
        filtered: 2, // promo + spam
      });

      const allRes = cache.listMessages({ accountIds: ['a'], category: 'all', limit: 20 });
      expect(allRes.items.map((i) => i.id)).toEqual(['a:1:5', 'a:1:2', 'a:1:1']);

      const filteredRes = cache.listMessages({ accountIds: ['a'], category: 'filtered', limit: 20 });
      expect(filteredRes.items.map((i) => i.id)).toEqual(['a:1:4', 'a:1:3']);

      // 本地搜索命中 summary 与 snippet
      const qSummary = cache.listMessages({ accountIds: ['a'], q: '合同确认', limit: 20 });
      expect(qSummary.items.map((i) => i.id)).toEqual(['a:1:1']);

      // uidValidity 变更清理该账号数据
      cache.clearAccountData('a');
      expect(cache.listMessages({ accountIds: ['a'], limit: 20 }).total).toBe(0);
    } finally {
      cache.close();
    }
  });

  it('getCounts 支持按搜索词 q 统计且转义 LIKE 通配符', () => {
    const cache = new MailCache(':memory:');
    try {
      const base = 1_700_000_000_000;
      cache.upsertMessages([
        { id: 'a:1:1', accountId: 'a', uid: 1, uidValidity: '1', subject: '100% 电费账单', from: { name: 'Power', address: 'bill@power.com' }, date: base + 1000, seen: false, flagged: false, size: 100, hasAttachments: false, snippet: '请支付本月电费' },
        { id: 'a:1:2', accountId: 'a', uid: 2, uidValidity: '1', subject: '普通通知', from: { name: 'Alice', address: 'alice@x.com' }, date: base + 2000, seen: false, flagged: false, size: 100, hasAttachments: false, snippet: 'hello' },
        { id: 'a:1:3', accountId: 'a', uid: 3, uidValidity: '1', subject: '账单促销活动', from: { name: 'Shop', address: 'ad@shop.com' }, date: base + 3000, seen: false, flagged: false, size: 100, hasAttachments: false, snippet: '返现' },
        { id: 'a:1:4', accountId: 'a', uid: 4, uidValidity: '1', subject: '未分类账单邮件', from: { name: 'Bob', address: 'bob@x.com' }, date: base + 4000, seen: false, flagged: false, size: 100, hasAttachments: false, snippet: 'pending' },
        { id: 'b:1:1', accountId: 'b', uid: 1, uidValidity: '1', subject: '其他账号账单', from: { name: 'Bank', address: 'bank@b.com' }, date: base + 5000, seen: false, flagged: false, size: 100, hasAttachments: false, snippet: '明细' },
      ]);
      cache.updateAiResult('a:1:1', { category: 'bill', summary: '电费账单', importance: 2, codes: [], facts: [], notify: false, aiAt: base });
      cache.updateAiResult('a:1:2', { category: 'important', summary: '账单核对说明', importance: 3, codes: [], facts: [], notify: true, aiAt: base });
      cache.updateAiResult('a:1:3', { category: 'promo', summary: '促销广告', importance: 0, codes: [], facts: [], notify: false, aiAt: base });
      cache.updateAiResult('b:1:1', { category: 'bill', summary: '银行账单', importance: 2, codes: [], facts: [], notify: false, aiAt: base });

      // 按账号 a + 搜索词 "账单"：命中 a:1:1(subject/summary)、a:1:2(summary)、a:1:3(promo)、a:1:4(未分类)
      expect(cache.getCounts(['a'], '账单')).toEqual({
        all: 3,
        important: 1,
        code: 0,
        bill: 1,
        subscription: 0,
        filtered: 1,
      });

      // 不限账号 + 搜索词 "账单"：额外包含 b:1:1
      expect(cache.getCounts(undefined, '账单')).toEqual({
        all: 4,
        important: 1,
        code: 0,
        bill: 2,
        subscription: 0,
        filtered: 1,
      });

      // LIKE 通配符 % 按字面量转义，只命中 a:1:1
      expect(cache.getCounts(['a'], '100%')).toEqual({
        all: 1,
        important: 0,
        code: 0,
        bill: 1,
        subscription: 0,
        filtered: 0,
      });

      // 空白 q 等同不带 q
      expect(cache.getCounts(['a'], '   ')).toEqual(cache.getCounts(['a']));
    } finally {
      cache.close();
    }
  });

  it('matchesCategory 各分类筛选口径与 listMessages 一致', () => {
    // all / undefined：不含 promo 和 spam，包含 null / undefined / 其余分类
    for (const filter of [undefined, 'all'] as const) {
      expect(matchesCategory(null, filter)).toBe(true);
      expect(matchesCategory(undefined, filter)).toBe(true);
      expect(matchesCategory('important', filter)).toBe(true);
      expect(matchesCategory('bill', filter)).toBe(true);
      expect(matchesCategory('social', filter)).toBe(true);
      expect(matchesCategory('promo', filter)).toBe(false);
      expect(matchesCategory('spam', filter)).toBe(false);
    }

    // filtered：仅命中 promo 和 spam
    expect(matchesCategory('promo', 'filtered')).toBe(true);
    expect(matchesCategory('spam', 'filtered')).toBe(true);
    expect(matchesCategory(null, 'filtered')).toBe(false);
    expect(matchesCategory(undefined, 'filtered')).toBe(false);
    expect(matchesCategory('bill', 'filtered')).toBe(false);

    // 具体分类：严格等值匹配
    expect(matchesCategory('bill', 'bill')).toBe(true);
    expect(matchesCategory('important', 'bill')).toBe(false);
    expect(matchesCategory('promo', 'bill')).toBe(false);
    expect(matchesCategory(null, 'bill')).toBe(false);
    expect(matchesCategory(undefined, 'bill')).toBe(false);
    expect(matchesCategory('code', 'code')).toBe(true);
    expect(matchesCategory('subscription', 'subscription')).toBe(true);
  });

  it('MailService 搜索合并 IMAP 结果时按分类过滤，且 counts 仅统计匹配搜索词的缓存邮件', async () => {
    const base = 1_700_000_000_000;
    const client = new MockSyncImapClient({
      uidValidity: 1n,
      messages: [
        { uid: 1, subject: '正文命中账单的归档邮件', from: { name: 'Util', address: 'u@x.com' }, date: new Date(base + 1000), flags: new Set(), size: 100 },
        { uid: 2, subject: '三月电费账单', from: { name: 'Power', address: 'p@x.com' }, date: new Date(base + 2000), flags: new Set(), size: 100 },
        { uid: 3, subject: '账单审批提醒', from: { name: 'Boss', address: 'b@x.com' }, date: new Date(base + 3000), flags: new Set(), size: 100 },
        { uid: 4, subject: '账单分期广告', from: { name: 'Ad', address: 'ad@x.com' }, date: new Date(base + 4000), flags: new Set(), size: 100 },
        { uid: 5, subject: '未分类账单', from: { name: 'New', address: 'n@x.com' }, date: new Date(base + 5000), flags: new Set(), size: 100 },
      ],
    });
    const cache = new MailCache(':memory:');
    const svc = new MailService({
      dataDir: tmpDir,
      cache,
      factory: () => client,
    });
    try {
      const acc = await svc.createAccount({ email: 'search@test.com', host: 'imap.test', port: 993, secure: true, password: 'p' });
      // 首次同步将 uid 1..5 写入本地缓存
      await svc.listMessages({ limit: 50 });

      const id = (uid: number) => encodeMessageId(acc.id, '1', uid);
      // uid 1 的 subject 不含 "电费"，仅靠 IMAP search 返回；将其标为 bill
      cache.updateAiResult(id(1), { category: 'bill', summary: '水费记录', importance: 2, codes: [], facts: [], notify: false, aiAt: base });
      cache.updateAiResult(id(2), { category: 'bill', summary: '电费账单', importance: 2, codes: [], facts: [], notify: false, aiAt: base });
      cache.updateAiResult(id(3), { category: 'important', summary: '电费审批', importance: 3, codes: [], facts: [], notify: true, aiAt: base });
      cache.updateAiResult(id(4), { category: 'promo', summary: '电费满减', importance: 0, codes: [], facts: [], notify: false, aiAt: base });
      // uid 5 保持未分类（category = NULL）

      // 追加一封仅在 IMAP 存在、未入本地缓存的邮件 uid 6
      client.messages.push({
        uid: 6,
        subject: '未缓存电费邮件',
        from: { name: 'Remote', address: 'r@x.com' },
        date: new Date(base + 6000),
        flags: new Set(),
        size: 100,
      });

      // category=bill：保留本地命中的 bill(uid 2) 和 IMAP 补充的已缓存 bill(uid 1)；
      // 过滤掉 important(uid 3)、promo(uid 4)、已缓存未分类(uid 5) 以及未缓存(uid 6)
      const billRes = await svc.listMessages({ q: '电费', category: 'bill' });
      expect(billRes.items.map((i) => i.id)).toEqual([id(2), id(1)]);
      expect(billRes.counts).toEqual({
        all: 2, // 本地命中 "电费" 的 uid 2(bill) + uid 3(important)
        important: 1,
        code: 0,
        bill: 1,
        subscription: 0,
        filtered: 1, // 本地命中 "电费" 的 uid 4(promo)
      });

      // category=all：允许未缓存的 IMAP 结果(uid 6)与未分类缓存(uid 5)加入，仍排除 promo(uid 4)
      const allRes = await svc.listMessages({ q: '电费', category: 'all' });
      expect(allRes.items.map((i) => i.id)).toEqual([id(6), id(5), id(3), id(2), id(1)]);
      expect(allRes.counts).toEqual(billRes.counts);
    } finally {
      await svc.stop();
    }
  });

  it('bodies LRU 淘汰：超出数量上限与字节上限时按 fetchedAt 淘汰最旧记录', () => {
    const cache = new MailCache(':memory:', { maxBodyCount: 3, maxBodyBytes: 500 });
    try {
      cache.putBody({ id: 'm1', accountId: 'a', html: '', text: 'a'.repeat(50), to: [], cc: [], attachments: [], fetchedAt: 100 });
      cache.putBody({ id: 'm2', accountId: 'a', html: '', text: 'b'.repeat(50), to: [], cc: [], attachments: [], fetchedAt: 200 });
      cache.putBody({ id: 'm3', accountId: 'a', html: '', text: 'c'.repeat(50), to: [], cc: [], attachments: [], fetchedAt: 300 });
      // 访问 m1 刷新其 fetchedAt，使 m2 成为最旧
      cache.getBody('m1', 350);
      cache.putBody({ id: 'm4', accountId: 'a', html: '', text: 'd'.repeat(50), to: [], cc: [], attachments: [], fetchedAt: 400 });

      expect(cache.hasBody('m2')).toBe(false);
      expect(cache.hasBody('m1')).toBe(true);
      expect(cache.hasBody('m3')).toBe(true);
      expect(cache.hasBody('m4')).toBe(true);

      // 写入超大正文触发字节上限淘汰
      cache.putBody({ id: 'm5', accountId: 'a', html: '', text: 'e'.repeat(420), to: [], cc: [], attachments: [], fetchedAt: 500 });
      expect(cache.getBodyStats().bytes).toBeLessThanOrEqual(500);
      expect(cache.hasBody('m5')).toBe(true);
      expect(cache.hasBody('m3')).toBe(false);
    } finally {
      cache.close();
    }
  });

  it('200 封规模缓存命中时 listMessages 在 50ms 内返回', async () => {
    const msgs: MockMsg[] = Array.from({ length: 200 }, (_, i) => ({
      uid: i + 1,
      subject: `Message #${i + 1}`,
      from: { name: 'Sender', address: `s${i}@example.com` },
      date: new Date(1_700_000_000_000 + i * 60_000),
      flags: new Set(i % 2 === 0 ? ['\\Seen'] : []),
      size: 512,
    }));
    const client = new MockSyncImapClient({ uidValidity: 1n, messages: msgs });
    const svc = new MailService({
      dataDir: tmpDir,
      factory: () => client,
    });
    try {
      await svc.createAccount({ email: 'perf@test.com', host: 'imap.test', port: 993, secure: true, password: 'p' });
      // 首次同步入库
      await svc.listMessages({ limit: 50 });

      const t0 = performance.now();
      const res = await svc.listMessages({ limit: 50, offset: 0 });
      const elapsedMs = performance.now() - t0;

      expect(res.items).toHaveLength(50);
      expect(res.total).toBe(200);
      expect(elapsedMs).toBeLessThan(50);
    } finally {
      await svc.stop();
    }
  });
});

describe('MailSync 增量同步', () => {
  it('覆盖首次同步、uidNext 增量拉新、CONDSTORE flags 刷新、uidValidity 变更重建与去重', async () => {
    const cache = new MailCache(':memory:');
    const client = new MockSyncImapClient({
      uidValidity: 100n,
      highestModseq: 10n,
      capabilities: ['CONDSTORE'],
      messages: [
        { uid: 1, subject: 'First', from: { name: 'A', address: 'a@x.com' }, date: new Date('2026-12-01T00:00:00Z'), flags: new Set(), size: 100, snippetText: 'Hello snippet one', modseq: 5n },
        { uid: 2, subject: 'Second', from: { name: 'B', address: 'b@x.com' }, date: new Date('2026-12-02T00:00:00Z'), flags: new Set(), size: 100, snippetText: '<p>HTML <b>snippet</b></p>', modseq: 10n },
      ],
    });
    const pool = new ImapPool({ factory: () => client });
    const acc = makeAccount('acc1');
    const syncedEvents: Array<{ accountId: string; added: number }> = [];
    const sync = new MailSync({
      cache,
      pool,
      getAccounts: () => [acc],
      getSettings: () => ({ ...DEFAULT_MAIL_SETTINGS, syncMinutes: 15 }),
      onSynced: (accountId, added) => syncedEvents.push({ accountId, added }),
      enablePrefetch: false,
    });

    try {
      // 1. 首次同步
      const r1 = await sync.syncNow('acc1');
      expect(r1).toEqual([{ accountId: 'acc1', added: 2 }]);
      expect(syncedEvents).toEqual([{ accountId: 'acc1', added: 2 }]);
      expect(cache.getMessage('acc1:100:1')?.snippet).toBe('Hello snippet one');
      expect(cache.getMessage('acc1:100:2')?.snippet).toBe('HTML snippet');
      expect(cache.getSyncState('acc1')?.uidNext).toBe(3);

      // IMAP 空闲超时应为 max(5min, 15+1min) = 16min
      sync.reschedule();
      expect(pool.getIdleTimeoutMs()).toBe(16 * 60_000);
      expect(computeImapIdleTimeoutMs(1)).toBe(5 * 60_000);

      // 2. 增量同步：新增 uid 3，并把 uid 1 标为已读（modseq=15 > 10）
      client.messages[0]!.flags.add('\\Seen');
      client.messages[0]!.modseq = 15n;
      client.messages.push({
        uid: 3,
        subject: 'Third',
        from: { name: 'C', address: 'c@x.com' },
        date: new Date('2026-12-03T00:00:00Z'),
        flags: new Set(),
        size: 120,
        modseq: 16n,
      });
      client.highestModseq = 16n;
      client.fetchCalls = [];

      const r2 = await sync.syncNow('acc1');
      expect(r2).toEqual([{ accountId: 'acc1', added: 1 }]);
      expect(client.fetchCalls.some((c) => c.range === '3:*' && c.options?.uid === true)).toBe(true);
      expect(client.fetchCalls.some((c) => c.options?.changedSince === 10n)).toBe(true);
      expect(cache.getMessage('acc1:100:1')?.seen).toBe(true);
      expect(cache.getMessage('acc1:100:3')?.subject).toBe('Third');

      // 3. uidValidity 变更：清旧数据并重新首次同步
      client.uidValidity = 200n;
      client.messages = [
        { uid: 1, subject: 'Reset Msg', from: { name: 'R', address: 'r@x.com' }, date: new Date('2026-12-05T00:00:00Z'), flags: new Set(), size: 80 },
      ];
      const r3 = await sync.syncNow('acc1');
      expect(r3).toEqual([{ accountId: 'acc1', added: 1 }]);
      expect(cache.getMessage('acc1:100:1')).toBeNull();
      expect(cache.getMessage('acc1:200:1')?.subject).toBe('Reset Msg');
    } finally {
      sync.stop();
      await pool.closeAll();
      cache.close();
    }
  });
});

describe('MailAi 解析、本地验证码规则、通知去重与 24 小时规则', () => {
  it('loadAiTriagePrompt 读取 references/ai-triage.md 且不含大写占位符', () => {
    const prompt = loadAiTriagePrompt();
    expect(prompt.length).toBeGreaterThan(100);
    expect(prompt.length).toBeLessThanOrEqual(3000);
    expect(prompt).not.toMatch(/\{\{[A-Z0-9_]+\}\}/);
  });

  it('JSON 容错解析：支持代码块、尾逗号，单封缺失或非法不影响同批其他邮件', () => {
    const raw = [
      '以下是整理结果：',
      '```json',
      '[',
      '  { "id": "m1", "category": "bill", "summary": "电费账单到期", "importance": 2, "notify": true, "codes": [], "facts": [{ "label": "金额", "value": "¥120" }], },',
      '  { "id": "m2", "category": "invalid_cat", "summary": "坏分类", "importance": 1, "notify": false },',
      '  { "id": "m3", "category": "promo", "summary": "广告", "importance": 9, "notify": false, "codes": [], "facts": [] },',
      ']',
      '```',
    ].join('\n');

    const parsed = parseAiTriageResponse(raw, ['m1', 'm2', 'm3', 'm4']);
    expect(parsed.results.get('m1')).toEqual({
      id: 'm1',
      category: 'bill',
      summary: '电费账单到期',
      importance: 2,
      notify: true,
      codes: [],
      facts: [{ label: '金额', value: '¥120' }],
    });
    // importance 钳制在 0-3
    expect(parsed.results.get('m3')?.importance).toBe(3);
    // m2 分类非法、m4 缺失 -> 写入 errors
    expect(parsed.errors.has('m2')).toBe(true);
    expect(parsed.errors.has('m4')).toBe(true);
    expect(parsed.errors.has('m1')).toBe(false);
  });

  it('本地验证码规则：中英文各 3 个正例 + 3 个反例（订单号/年份/电话号码）', () => {
    // 中文 3 个正例
    expect(extractLocalCodes('登录提醒', '您的登录验证码是 482910，请在 10 分钟内输入。').map((c) => c.value)).toContain('482910');
    expect(extractLocalCodes('动态码通知', '本次操作动态码：A3B9K2，请勿泄露给他人。').map((c) => c.value)).toContain('A3B9K2');
    expect(extractLocalCodes('【某云】安全校验', '您的校验码 839201 正在用于绑定手机。').map((c) => c.value)).toContain('839201');

    // 英文 3 个正例
    expect(extractLocalCodes('GitHub Sign-in', 'Your verification code is 739104. It expires in 15 minutes.').map((c) => c.value)).toContain('739104');
    expect(extractLocalCodes('One-time password', 'Use OTP 9K4M2X to complete your login.').map((c) => c.value)).toContain('9K4M2X');
    expect(extractLocalCodes('Security alert', 'Enter security code: 5518 to verify your device.').map((c) => c.value)).toContain('5518');

    // 3 个反例：订单号、年份、电话号码绝不能误识别
    expect(extractLocalCodes('发货通知', '您的订单号：20261234 已发货，感谢购买。')).toEqual([]);
    expect(extractLocalCodes('年度总结', '2026年年度账单已生成，欢迎回顾 2025-12-31 的精彩瞬间。')).toEqual([]);
    expect(extractLocalCodes('客服回访', '如有任何问题请致电客服电话 400-800-1234 或手机 138-1234-5678。')).toEqual([]);
  });

  it('失败与单封缺失均保留本地验证码，手动和设置变更可恢复整理', async () => {
    const cache = new MailCache(':memory:');
    const runModel = vi.fn(async () => '[]');
    const onProcessed = vi.fn();
    const ai = new MailAi({ cache, getConfig: () => svc.getSettings().ai, runModel, onProcessed });
    const svc: MailService = new MailService({
      dataDir: tmpDir, cache, ai, sync: null,
      factory: () => new MockSyncImapClient({ uidValidity: 1n, messages: [] }),
    });
    try {
      const acc = await svc.createAccount({ email: 'retry@test.com', host: 'imap.test', port: 993, secure: true, password: 'p' });
      const id = encodeMessageId(acc.id, '1', 1);
      const now = Date.now();
      cache.upsertMessages([{
        id, accountId: acc.id, uid: 1, uidValidity: '1', subject: '登录验证码', from: null,
        date: now, seen: true, flagged: false, size: 100, hasAttachments: false,
      }]);
      const body = { id, accountId: acc.id, html: '', text: '验证码 123456', to: [], cc: [], attachments: [], fetchedAt: now };
      cache.putBody(body);
      runModel.mockRejectedValueOnce(new Error('未登录'));
      await ai.processMessages([id]);
      const fields = { aiError: '未登录', localCodes: [{ value: '123456' }] };
      expect(cache.listMessages({ accountIds: [acc.id], limit: 10 }).items[0]).toMatchObject(fields);
      expect(await svc.readMessage(id)).toMatchObject(fields);
      cache.putBody({ ...body, text: '验证码 654321' });
      await ai.processMessages([id]);
      expect(cache.getMessage(id)).toMatchObject({ aiAttempts: 2, aiAt: null, localCodes: [{ value: '654321' }] });
      expect(cache.listPendingAi()).toHaveLength(0);
      svc.retriage(id);
      expect(cache.getMessage(id)).toMatchObject({ aiAttempts: 0, aiErr: null });
      await ai.flush();
      expect(cache.getMessage(id)?.aiAttempts).toBe(1);
      const route = { backend: 'dsh', group: 'dsh', model: 'deepseek', effort: null } satisfies MailAiRoute;
      svc.updateSettings({ ai: { route } });
      await ai.flush();
      expect(cache.getMessage(id)?.aiAttempts).toBe(1);
      svc.updateSettings({ ai: { route } });
      await ai.flush();
      expect(runModel).toHaveBeenCalledTimes(4);
      svc.updateSettings({ ai: { enabled: false } });
      expect(cache.getMessage(id)?.aiAttempts).toBe(0);
      expect(runModel).toHaveBeenCalledTimes(4);
      runModel.mockResolvedValue(JSON.stringify([{ id, category: 'code', summary: '验证', importance: 2 }]));
      svc.updateSettings({ ai: { enabled: true } });
      await ai.flush();
      expect(onProcessed).toHaveBeenCalledWith(acc.id);
      const message = await svc.readMessage(id);
      expect(message.ai?.codes[0]?.value).toBe('654321');
      expect(message.aiError).toBeUndefined();
      expect(message.localCodes).toBeUndefined();
    } finally {
      await svc.stop();
    }
  });

  it('通知去重、24 小时规则、验证码过期过滤、模型关闭兜底与失败仅重试一次', async () => {
    const cache = new MailCache(':memory:');
    const nowMs = Date.UTC(2026, 11, 10, 12, 0, 0);
    const notices: MailNotice[] = [];

    cache.upsertMessages([
      {
        id: 'a:1:1',
        accountId: 'a',
        uid: 1,
        uidValidity: '1',
        subject: '登录验证码',
        from: { name: 'GitHub', address: 'no@gh.com' },
        date: nowMs - 5 * 60_000, // 5 分钟前（24 小时内，未过期）
        seen: false,
        flagged: false,
        size: 100,
        hasAttachments: false,
        snippet: 'Your verification code is 654321',
      },
      {
        id: 'a:1:2',
        accountId: 'a',
        uid: 2,
        uidValidity: '1',
        subject: '历史验证码',
        from: { name: 'Old', address: 'old@x.com' },
        date: nowMs - 30 * 60 * 60_000, // 30 小时前（超过 24 小时，不通知）
        seen: false,
        flagged: false,
        size: 100,
        hasAttachments: false,
        snippet: '验证码 112233',
      },
      {
        id: 'a:1:3',
        accountId: 'a',
        uid: 3,
        uidValidity: '1',
        subject: '已过期验证码',
        from: { name: 'Auth', address: 'auth@x.com' },
        date: nowMs - 2 * 60 * 60_000, // 2 小时前（24 小时内，但超过 15 分钟 TTL）
        seen: false,
        flagged: false,
        size: 100,
        hasAttachments: false,
        snippet: '验证码 998877',
      },
    ]);

    try {
      // 1. 模型关闭时仍走本地验证码规则兜底
      const aiOff = new MailAi({
        cache,
        getConfig: () => ({ enabled: false, route: null }),
        onNotice: (n) => notices.push(n),
        now: () => nowMs,
      });
      await aiOff.processMessages(['a:1:1', 'a:1:2', 'a:1:3']);
      // a:1:2 超过 24 小时不通知；a:1:1 和 a:1:3 触发通知
      expect(notices.map((n) => n.messageId)).toEqual(['a:1:1', 'a:1:3']);
      expect(notices[0]!.kind).toBe('code');
      expect(notices[0]!.code).toBe('654321');
      expect(notices[0]!.expiresAt).toBe(nowMs - 5 * 60_000 + MAIL_CODE_TTL_MS);

      // 再次处理同一封邮件：去重，不重复回调
      await aiOff.processMessages(['a:1:1']);
      expect(notices).toHaveLength(2);

      // listNotices 过滤掉已过期的验证码通知（a:1:3）
      const active = cache.listNotices(nowMs);
      expect(active.map((n) => n.messageId)).toEqual(['a:1:1']);

      // 2. 模型失败时最多重试一次
      const failRun = vi.fn(async () => {
        throw new Error('rate limit');
      });
      const aiFail = new MailAi({
        cache,
        getConfig: () => ({ enabled: true, route: null }),
        runModel: failRun,
        now: () => nowMs,
      });
      await aiFail.processMessages(['a:1:1']);
      expect(cache.getMessage('a:1:1')?.aiAttempts).toBe(1);
      await aiFail.processMessages(['a:1:1']);
      expect(cache.getMessage('a:1:1')?.aiAttempts).toBe(2);
      // 第三次不再重试
      await aiFail.processMessages(['a:1:1']);
      expect(failRun).toHaveBeenCalledTimes(2);
    } finally {
      cache.close();
    }
  });
});

describe('MailAi 指定整理路线', () => {
  const route = { backend: 'dsh', group: 'dsh', model: 'deepseek', effort: null } satisfies MailAiRoute;
  const id = 'a:1:1';
  const now = Date.UTC(2026, 11, 10);
  const body = '请整理这封虚构邮件\n"保留原始 JSON 转义"';
  const output = JSON.stringify([{ id, category: 'important', summary: '整理结果', importance: 3, notify: true }]);
  let cache: MailCache;

  beforeEach(() => {
    cache = new MailCache(':memory:');
    cache.upsertMessages([{
      id, accountId: 'a', uid: 1, uidValidity: '1', subject: '主题', from: null,
      date: now, seen: false, flagged: false, size: 100, hasAttachments: false, snippet: body,
    }]);
  });
  afterEach(() => {
    cache.close();
    setLedgerSink(null);
    vi.useRealTimers();
  });

  function setup(run: (r: TranslateRun, accountId: string) => Promise<{ text: string }>, selected: MailAiRoute = route) {
    const dispose = vi.fn();
    const onNotice = vi.fn();
    const quota = {
      noteFailure: vi.fn((_backend, _account, _model, message: string) => message.includes('额度用尽') ? {} : null),
      noteSuccess: vi.fn(),
    };
    const create = vi.fn((_route: MailAiRoute, opts?: TranslateCreateOptions) => {
      const accountId = ['first', 'second'].find((a) => !opts?.exclude?.includes(a));
      if (!accountId) throw new NoTranslateAccountError('没有可用账号');
      return {
        accountId, ready: Promise.resolve(), exited: new Promise<string>(() => {}),
        oneShot: true, run: (r: TranslateRun) => run(r, accountId), dispose,
      };
    });
    const ai = new MailAi({
      cache, now: () => now, getConfig: () => ({ enabled: true, route: selected }),
      onNotice, factory: { create }, quota,
      accountKind: (backend) => backend === 'codex' || backend === 'claude' ? 'api' : undefined,
    });
    return { ai, create, dispose, onNotice, quota };
  }

  it('完整传递系统提示和邮件 JSON；额度用尽后清理旧运行器、换号、只通知一次', async () => {
    const run = vi.fn(async (r: TranslateRun, account: string) => {
      expect(JSON.parse(r.text.split('\n\n')[1]!)).toEqual([{ id, from: '', subject: '主题', body }]);
      if (account === 'first') throw new Error('账号额度用尽');
      return { text: output };
    });
    const { ai, create, dispose, onNotice, quota } = setup(run);
    await ai.processMessages([id]);
    await ai.processMessages([id]);
    expect(create.mock.calls).toEqual([
      [route, { exclude: [], systemPrompt: loadAiTriagePrompt(now), rawMessage: true, effort: null }],
      [route, { exclude: ['first'], systemPrompt: loadAiTriagePrompt(now), rawMessage: true, effort: null }],
    ]);
    expect(run.mock.calls.map(([, account]) => account)).toEqual(['first', 'second']);
    expect(dispose).toHaveBeenCalledTimes(2);
    expect(dispose.mock.invocationCallOrder[0]).toBeLessThan(create.mock.invocationCallOrder[1]!);
    expect(quota.noteFailure.mock.calls).toEqual([['dsh', 'first', route.model, '账号额度用尽']]);
    expect(quota.noteSuccess.mock.calls).toEqual([['dsh', 'second', route.model]]);
    expect(cache.getMessage(id)?.ai?.summary).toBe('整理结果');
    expect(onNotice).toHaveBeenCalledTimes(1);
  });

  it.each([
    { quotaFailure: true, calls: 2, last: 'second 额度用尽' },
    { quotaFailure: false, calls: 1, last: '普通错误' },
  ])('失败只在额度用尽时换号（$last）', async ({ quotaFailure, calls, last }) => {
    const { ai, dispose, onNotice, quota } = setup(async (_r, account) => {
      throw new Error(quotaFailure ? `${account} 额度用尽` : '普通错误');
    });
    await ai.processMessages([id]);
    expect(dispose).toHaveBeenCalledTimes(calls);
    expect(quota.noteFailure).toHaveBeenCalledTimes(calls);
    expect(quota.noteSuccess).not.toHaveBeenCalled();
    expect(cache.getMessage(id)).toMatchObject({ aiErr: last, aiAttempts: 1 });
    expect(onNotice).not.toHaveBeenCalled();
  });

  it('后续账号创建失败时保留启动错误', async () => {
    const { ai, create, dispose } = setup(async () => { throw new Error('额度用尽'); });
    create.mockImplementationOnce(create.getMockImplementation()!);
    create.mockImplementationOnce(() => { throw new Error('运行器启动失败'); });
    await ai.processMessages([id]);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(cache.getMessage(id)?.aiErr).toBe('运行器启动失败');
  });

  it.each([
    { backend: 'claude', group: 'api', effort: null, timeout: 60_000 },
    { backend: 'claude', group: 'claude', effort: 'high', timeout: 120_000 },
    { backend: 'dsh', group: 'dsh', effort: null, timeout: 120_000 },
  ] as const)('$backend $effort 在 $timeout ms 超时并清理', async ({ timeout, ...selected }) => {
    vi.useFakeTimers();
    const run = vi.fn((r: TranslateRun) => new Promise<{ text: string }>(() => {
      // 模拟未及时响应取消的运行器
      expect(r.signal.aborted).toBe(false);
    }));
    const { ai, create, dispose, quota } = setup(run, { ...selected, model: null });
    const pending = ai.processMessages([id]);
    await vi.advanceTimersByTimeAsync(timeout - 1);
    expect(dispose).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(run.mock.calls[0]![0].signal.aborted).toBe(true);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(1);
    expect(quota.noteFailure).not.toHaveBeenCalled();
    expect(cache.getMessage(id)?.aiErr).toBe('整理超时');
  });

  it('stop 取消后即使收到额度错误也不换号', async () => {
    const { ai, create, dispose, quota } = setup((r) => new Promise((_resolve, reject) => {
      r.signal.addEventListener('abort', () => reject(new Error('额度用尽')), { once: true });
    }));
    const pending = ai.processMessages([id]);
    ai.stop();
    await pending;
    expect(create).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(quota.noteFailure).not.toHaveBeenCalled();
    expect(quota.noteSuccess).not.toHaveBeenCalled();
  });

  const accountKinds = [
    ['claude', 'kiro', 'kiro', 'kiro'],
    ['codex', 'codex', undefined, 'api'],
    ['agy', 'agy', undefined, 'subscription'],
    ['codebuddy', 'codebuddy', undefined, 'subscription'],
    ['dsh', 'dsh', undefined, 'api'],
    ['pi', 'pi', undefined, 'api'],
    ['kirocli', 'kirocli', undefined, 'kiro'],
  ] as const;
  it.each(accountKinds)('%s 用量记为正确账号类型', async (backend, group, reported, expected) => {
    const rows = new Map<string, LedgerRequest>();
    setLedgerSink({ record: (r) => rows.set(`${r.backend}:${r.id}`, r), snapshot: () => {} });
    const { ai } = setup(async (r) => {
      const point = { id: 'usage', turn: 0, input: 10, create: 0, read: 0, rate: 0, output: 2 };
      const meta = { backend, accountKind: reported as LedgerAccountKind | undefined };
      r.onUsage?.(point, meta);
      r.onUsage?.({ ...point, output: 4 }, meta);
      return { text: output };
    }, { backend, group, model: null, effort: null });
    await ai.processMessages([id]);
    expect([...rows.values()]).toEqual([expect.objectContaining({
      id: 'mail:usage', backend, account: 'first', accountKind: expected, layer: 'mail', output: 4,
    })]);
  });
});

describe('sanitizeMailSettings 校验', () => {
  it('校验 syncMinutes、ai.route、msClientId 与 msTenant', () => {
    const clean = sanitizeMailSettings({
      syncMinutes: 15,
      remoteImages: false,
      ai: { enabled: true, route: { backend: 'claude', group: 'claude', model: 'haiku' } },
      msClientId: '  12345678-1234-1234-1234-123456789abc  ',
      msTenant: '  Organizations ',
    });
    expect(clean).toEqual({
      syncMinutes: 15,
      remoteImages: false,
      ai: { enabled: true, route: { backend: 'claude', group: 'claude', model: 'haiku', effort: null } },
      digest: DEFAULT_MAIL_SETTINGS.digest,
      msClientId: '12345678-1234-1234-1234-123456789abc',
      msTenant: 'organizations',
    });

    // 非法值回退默认
    const invalid = sanitizeMailSettings({
      syncMinutes: 7, // 不在 MAIL_SYNC_CHOICES 中
      ai: { enabled: false, route: { backend: 'codex', group: 'claude', model: 'haiku' } }, // backend 与 group 不一致
      msClientId: 'not-a-guid',
      msTenant: 'invalid tenant!',
    });
    expect(invalid.syncMinutes).toBe(DEFAULT_MAIL_SETTINGS.syncMinutes);
    expect(invalid.ai.enabled).toBe(false);
    expect(invalid.ai.route).toBeNull();
    expect(invalid.msClientId).toBe('');
    expect(invalid.msTenant).toBe('');

    // 保留合法 Claude effort（支持 claude / api / kiro 组），非法 effort 落回 null
    const withEffort = sanitizeMailSettings({
      ai: { enabled: true, route: { backend: 'claude', group: 'api', model: 'sonnet', effort: 'high' } },
    });
    expect(withEffort.ai.route).toEqual({ backend: 'claude', group: 'api', model: 'sonnet', effort: 'high' });

    const badEffort = sanitizeMailSettings({
      ai: { enabled: true, route: { backend: 'claude', group: 'kiro', model: 'sonnet', effort: 'ultra' } },
    });
    expect(badEffort.ai.route).toEqual({ backend: 'claude', group: 'kiro', model: 'sonnet', effort: null });

    // backend 与 group 一致的非 Claude 路线也保留
    const nonClaude = sanitizeMailSettings({
      ai: { enabled: true, route: { backend: 'codex', group: 'codex', model: 'gpt-5', effort: 'high' } },
    });
    expect(nonClaude.ai.route).toEqual({ backend: 'codex', group: 'codex', model: 'gpt-5', effort: 'high' });
    expect(MAIL_AI_BACKENDS).toEqual(expect.arrayContaining(['claude', 'codex', 'agy', 'codebuddy', 'dsh', 'pi', 'kirocli']));
    expect(MAIL_AI_BACKENDS).toHaveLength(7);

    // 旧格式（缺 effort 字段）兼容补 null
    const legacy = sanitizeMailSettings({
      ai: { enabled: true, route: { backend: 'claude', group: 'claude', model: 'opus' } },
    });
    expect(legacy.ai.route).toEqual({ backend: 'claude', group: 'claude', model: 'opus', effort: null });

    // 域名 tenant 合法
    expect(sanitizeMailSettings({ msTenant: 'contoso.onmicrosoft.com' }).msTenant).toBe('contoso.onmicrosoft.com');
  });
});

describe('邮件同步进度', () => {
  function message(uid: number): MockMsg {
    return { uid, subject: String(uid), from: { name: 'A', address: 'a@example.org' },
      date: new Date(), flags: new Set(), size: 10, modseq: 10n };
  }

  async function setup() {
    const cache = new MailCache(':memory:');
    const client = new MockSyncImapClient({ messages: [1, 2, 3, 4, 5].map(message),
      highestModseq: 10n, capabilities: ['CONDSTORE'] });
    const pool = new ImapPool({ factory: () => client });
    const acc = makeAccount('a');
    const sync = new MailSync({ cache, pool, initialLimit: 2, enablePrefetch: false,
      getAccounts: () => [acc], getSettings: () => DEFAULT_MAIL_SETTINGS });
    await sync.syncNow();
    return { cache, client, acc, sync, close: async () => {
      sync.stop();
      await pool.closeAll();
      cache.close();
    } };
  }

  it('D01 标记失败后保留进度并补齐，新邮件照常入库', async () => {
    const { cache, client, sync, close } = await setup();
    try {
      client.messages[3]!.flags.add('\\Seen');
      client.messages[3]!.modseq = client.highestModseq = 11n;
      client.messages.push(message(6));
      client.failFlags = true;
      await sync.syncNow();
      expect(cache.getMessage('a:100:6')).toBeTruthy();
      expect(cache.getSyncState('a')).toMatchObject({ uidNext: 7, highestModseq: '10', lastError: expect.any(String) });
      client.failFlags = false;
      await sync.syncNow();
      expect(cache.getMessage('a:100:4')?.seen).toBe(true);
      expect(cache.getSyncState('a')).toMatchObject({ highestModseq: '11', lastError: null });
    } finally { await close(); }
  });

  it('D02 部分归档、全部归档和跨页墓碑保留扫描边界，换代重置', async () => {
    const { cache, client, acc, sync, close } = await setup();
    try {
      for (const id of ['a:100:4', 'a:100:5']) {
        cache.archiveMessages([id]);
        await sync.syncNow();
        expect.soft(cache.getSyncState('a')?.minUid).toBe(4);
      }
      expect(await sync.fetchOlder(acc, 2)).toBe(2);
      cache.archiveMessages(['a:100:2', 'a:100:3']);
      await sync.syncNow();
      expect(cache.getSyncState('a')?.minUid).toBe(2);
      expect(await sync.fetchOlder(acc, 2)).toBe(1);
      client.uidValidity = 200n;
      await sync.syncNow();
      expect(cache.getSyncState('a')?.minUid).toBe(4);
    } finally { await close(); }
  });

  it('D03 增量与翻页串行后同步进度不回退', async () => {
    const { cache, client, acc, sync, close } = await setup();
    try {
      const lock = client.getMailboxLock.bind(client);
      let tail = Promise.resolve();
      client.getMailboxLock = async () => {
        const previous = tail;
        let release!: () => void;
        tail = new Promise<void>((resolve) => { release = resolve; });
        await previous;
        await lock();
        return { release };
      };
      client.messages.push(message(6));
      client.highestModseq = 12n;
      await Promise.all([sync.syncNow(), sync.fetchOlder(acc, 2)]);
      expect(cache.getSyncState('a')).toMatchObject({ uidNext: 7, highestModseq: '12', minUid: 2 });
      await Promise.all([sync.fetchOlder(acc, 1), sync.fetchOlder(acc, 1)]);
      expect(client.searchCalls).toBe(3);
    } finally { await close(); }
  });
});
