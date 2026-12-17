import { DEFAULT_MAIL_SETTINGS } from '@cosyee/shared';
import { expect, it, vi } from 'vitest';
import { ImapPool, MailAi, MailCache, MailSync, type ImapClientLike, type ResolvedMailAccount } from './index.js';

const account: ResolvedMailAccount = {
  id: 'a', label: 'a', email: 'a@example.test', host: 'imap.example.test', port: 993,
  secure: true, user: 'a', password: 'pw', color: '#000000', mailbox: 'Inbox2',
  createdAt: 1, hasWebPassword: false, hasRecoveryCodes: false,
};

async function setup(cleanup: (fn: () => Promise<void>) => void) {
  const cache = new MailCache(':memory:');
  const mailbox = { exists: 1, uidValidity: 7n, uidNext: 101, highestModseq: 10n };
  const flags = vi.fn((_since?: bigint) => {});
  const remote = { messages: 1, uidValidity: 7n, uidNext: 101 };
  const ranges: (string | number[])[] = [];
  const status = vi.fn(async () => ({ ...remote, uidNext: 101 }));
  const probe = vi.fn(() => remote.messages > 1 || remote.uidNext > 101 ? 101 : 100);
  const headers = vi.fn((_range: string | number[]) => {});
  const mailboxOpen = vi.fn(async () => Object.assign(mailbox, {
    exists: remote.messages, uidValidity: remote.uidValidity, uidNext: remote.uidNext,
  }));
  const search = vi.fn(async () => [remote.uidNext - 1]);
  const client: ImapClientLike & { mailboxOpen: typeof mailboxOpen } = {
    usable: true, mailbox, status, mailboxOpen, search,
    async connect() {}, async logout() {}, close() {},
    async getMailboxLock() { return { release() {} }; },
    async *fetch(range, query, options) {
      ranges.push(range);
      if (!query.envelope && !query.flags) {
        expect(query).toEqual({ uid: true });
        expect(options?.uid).toBe(true);
        yield { uid: probe() };
        return;
      }
      if (!query.envelope) {
        flags(options?.changedSince);
        return;
      }
      expect(options?.uid).toBe(true);
      headers(range);
      // UID n:* 可能返回小于 n 的末封邮件，模拟重复响应。
      const uids = Array.isArray(range) ? range : [99, 100, 101, 101];
      for (const uid of uids) yield { uid, envelope: { subject: String(uid) } };
    },
    async fetchOne() { return false; },
    async messageFlagsAdd() { return true; }, async messageFlagsRemove() { return true; },
  };
  const pool = new ImapPool({ factory: () => client });
  const sync = new MailSync({ cache, pool, enablePrefetch: false,
    getAccounts: () => [account], getSettings: () => DEFAULT_MAIL_SETTINGS });
  cleanup(async () => {
    sync.stop();
    await pool.closeAll();
    cache.close();
  });
  expect(await sync.syncNow()).toEqual([{ accountId: 'a', added: 1 }]);
  status.mockClear();
  mailboxOpen.mockClear();
  headers.mockClear();
  ranges.length = 0;
  return { cache, sync, mailbox, remote, ranges, status, search, mailboxOpen, pool, flags, client, probe, headers };
}

it.for([101, 102])('升级前已记录数量增长但漏收，SELECT UIDNEXT=%i 时首轮补齐', async (uidNext, { onTestFinished }) => {
  const { cache, sync, remote, mailbox, mailboxOpen, status, headers } = await setup(onTestFinished);
  cache.upsertSyncState({ ...cache.getSyncState('a')!, totalExists: 2 });
  remote.messages = mailbox.exists = 2;
  remote.uidNext = mailbox.uidNext = uidNext;
  const results = [...await sync.syncNow(), ...await sync.syncNow()];
  expect(results.map(r => r.added)).toEqual([1, 0]);
  expect(cache.getMessage('a:7:101')).toBeTruthy();
  expect(cache.getSyncState('a')).toMatchObject({ totalExists: 2, uidNext: 102 });
  expect(mailboxOpen).toHaveBeenCalledTimes(2);
  expect(status).not.toHaveBeenCalled();
  expect(headers).toHaveBeenCalledTimes(1);
});

it('复用连接时 EXISTS 增长但 UIDNEXT 未变，首次手动刷新补拉且不重复', async ({ onTestFinished }) => {
  const { cache, sync, mailbox, remote, ranges, status, search } = await setup(onTestFinished);
  mailbox.exists = remote.messages = 2;
  const results = [...await sync.syncNow('a'), ...await sync.syncNow()];
  expect(status).not.toHaveBeenCalled();
  expect(results.map(r => r.added)).toEqual([1, 0]);
  expect(cache.getMessage('a:7:101')).toBeTruthy();
  expect(cache.getMessage('a:7:99')).toBeNull();
  expect(cache.getSyncState('a')).toMatchObject({ minUid: 100, uidNext: 102 });
  expect(search).toHaveBeenCalledTimes(1);
  expect(ranges.filter(r => typeof r === 'string')).toEqual(['101:*', '102:*']);
});

it('无新信时仅核对 UID 并刷新标记，不下载末封邮件', async ({ onTestFinished }) => {
  const { sync, ranges, mailboxOpen, headers } = await setup(onTestFinished);
  expect(await sync.syncNow()).toEqual([{ accountId: 'a', added: 0 }]);
  expect(mailboxOpen).toHaveBeenCalledWith('Inbox2');
  expect(ranges).toEqual(['101:*', [100]]);
  expect(headers).not.toHaveBeenCalled();
});

it('定时同步与多次手动刷新重叠时追加一次核实，即使数量不变也能拉新', async ({ onTestFinished }) => {
  const { sync, remote, mailboxOpen, ranges } = await setup(onTestFinished);
  remote.uidNext = 102;
  const scheduled = sync['syncAccounts'](false);
  const [timer, single, all] = await Promise.all([scheduled, sync.syncNow('a'), sync.syncNow()]);
  expect(timer).toEqual([{ accountId: 'a', added: 0 }]);
  expect(single).toEqual([{ accountId: 'a', added: 1 }]);
  expect(all).toEqual(single);
  expect(mailboxOpen).toHaveBeenCalledTimes(1);
  expect(ranges).toEqual([[100], '101:*', [100]]);
});

it('SELECT 失败时返回错误并保留同步进度，重试可恢复', async ({ onTestFinished }) => {
  const { sync, cache, mailboxOpen, remote } = await setup(onTestFinished);
  remote.uidNext = 102;
  mailboxOpen.mockRejectedValueOnce(new Error('select failed'));
  expect(await sync.syncNow()).toEqual([{ accountId: 'a', added: 0, error: expect.stringContaining('select failed') }]);
  expect(cache.getSyncState('a')?.uidNext).toBe(101);
  expect(await sync.syncNow()).toEqual([{ accountId: 'a', added: 1 }]);
  expect(cache.getSyncState('a')?.lastError).toBeNull();
});

it('UID 核对失败时不推进游标，重试能补拉', async ({ onTestFinished }) => {
  const { cache, sync, remote, probe } = await setup(onTestFinished);
  cache.upsertSyncState({ ...cache.getSyncState('a')!, totalExists: 2 });
  remote.messages = 2;
  probe.mockImplementationOnce(() => { throw new Error('probe failed'); });
  expect(await sync.syncNow()).toEqual([{ accountId: 'a', added: 0, error: expect.stringContaining('probe failed') }]);
  expect(cache.getSyncState('a')?.uidNext).toBe(101);
  expect(await sync.syncNow()).toEqual([{ accountId: 'a', added: 1 }]);
});

it('SELECT 发现换代后按首次同步重建', async ({ onTestFinished }) => {
  const { sync, cache, remote, mailboxOpen, search } = await setup(onTestFinished);
  remote.uidValidity = 8n;
  remote.uidNext = 2;
  expect(await sync.syncNow()).toEqual([{ accountId: 'a', added: 1 }]);
  expect(mailboxOpen).toHaveBeenCalledWith('Inbox2');
  expect(search).toHaveBeenCalledTimes(2);
  expect(cache.getMessage('a:7:100')).toBeNull();
  expect(cache.getMessage('a:8:1')).toBeTruthy();
  expect(cache.getSyncState('a')?.uidNext).toBe(2);
});

it('标记部分失败时手动结果保留新增数，下一轮只重试旧标记游标', async ({ onTestFinished }) => {
  const { cache, sync, mailbox, remote, flags, client, ranges } = await setup(onTestFinished);
  client.capabilities = new Map([['CONDSTORE', true]]);
  mailbox.highestModseq = 11n;
  remote.uidNext = 102;
  remote.messages = 2;
  flags.mockImplementationOnce(() => { throw new Error('flags failed'); });

  const [result] = await sync.syncNow('a');
  expect(result).toEqual({ accountId: 'a', added: 1, error: expect.stringContaining('标记刷新失败') });
  expect(cache.getMessage('a:7:101')).toBeTruthy();
  expect(cache.getSyncState('a')).toMatchObject({ uidNext: 102, highestModseq: '10', lastError: result?.error });
  expect(await sync.syncNow()).toEqual([{ accountId: 'a', added: 0 }]);
  expect(flags.mock.calls).toEqual([[10n], [10n]]);
  expect(ranges).toEqual(['101:*', '1:*', '102:*', '1:*']);
  expect(cache.getSyncState('a')).toMatchObject({ uidNext: 102, highestModseq: '11', lastError: null });
});

it('正文识别首封即通知，连续命中合并，慢邮件不会阻塞面板刷新', async ({ onTestFinished }) => {
  const { cache, pool, client, remote } = await setup(onTestFinished);
  const onSynced = vi.fn();
  const sync = new MailSync({ cache, pool, onSynced, prefetchConcurrency: 1,
    getAccounts: () => [account], getSettings: () => DEFAULT_MAIL_SETTINGS });
  let release!: () => void;
  let markWaiting!: () => void;
  const slow = new Promise<void>((resolve) => { release = resolve; });
  const waiting = new Promise<void>((resolve) => { markWaiting = resolve; });
  let callsAfterFirst = 0;
  remote.messages = 7;
  remote.uidNext = 107;
  client.fetch = async function* (_range, query) {
    if (!query.envelope) return;
    for (const uid of [101, 102, 103, 104, 105, 106]) {
      yield { uid, envelope: { subject: uid === 105 ? 'Verification code 123456' : 'Welcome' } };
    }
  };
  client.fetchOne = async (uid) => {
    if (uid === 102) callsAfterFirst = onSynced.mock.calls.length;
    if (uid === 104) {
      markWaiting();
      await slow;
    }
    const text = uid === 104 || uid === 106 ? 'Welcome' : 'Verification code 123456';
    return { source: Buffer.from('Content-Type: text/plain\r\n\r\n' + text) };
  };
  try {
    expect(await sync.syncNow()).toEqual([{ accountId: 'a', added: 6 }]);
    await waiting;
    expect(callsAfterFirst).toBe(2);
    expect(cache.getCounts(['a']).code).toBe(4);
    expect(onSynced.mock.calls).toEqual([['a', 6], ['a', 0]]);
    await vi.waitFor(() => expect(onSynced).toHaveBeenCalledTimes(3));
    expect(onSynced.mock.calls[2]).toEqual(['a', 0]);
  } finally {
    release();
    await sync.waitBackground();
    sync.stop();
  }
  expect(onSynced).toHaveBeenCalledTimes(3);
});

it.for([false, true])('模型先完成，正文只在新增验证码时刷新面板，模型已有码=%s', async (hasCode, { onTestFinished }) => {
  const { cache, pool, client, remote } = await setup(onTestFinished);
  cache.archiveMessages(['a:7:100']);
  const id = 'a:7:101';
  const onSynced = vi.fn();
  const onNotice = vi.fn();
  const runModel = vi.fn(async () => '[]');
  const ai = new MailAi({ cache, getConfig: () => ({ enabled: true, route: null }), runModel, onNotice });
  const enqueue = vi.spyOn(ai, 'enqueue');
  const sync = new MailSync({ cache, pool, ai, onSynced,
    getAccounts: () => [account], getSettings: () => DEFAULT_MAIL_SETTINGS });
  remote.messages = 2;
  remote.uidNext = 102;
  client.fetch = async function* (_range, query) {
    if (query.envelope) yield { uid: 101, envelope: { subject: 'Welcome', date: new Date() } };
  };
  client.fetchOne = async () => {
    // 正文仍在传输时，另一轮整理已经写入分类。
    cache.updateAiResult(id, { category: 'important', summary: '已整理', importance: 2,
      codes: hasCode ? [{ value: '123456', label: '登录' }] : [], facts: [], notify: false, aiAt: Date.now() });
    return { source: Buffer.from('Content-Type: text/plain\r\n\r\nVerification code 123456') };
  };
  try {
    expect(await sync.syncNow()).toEqual([{ accountId: 'a', added: 1 }]);
    await sync.waitBackground();
    await ai.flush();
    expect(cache.getMessage(id)?.ai?.codes).toHaveLength(1);
    expect(onSynced.mock.calls).toEqual(hasCode ? [['a', 1]] : [['a', 1], ['a', 0]]);
    expect(enqueue).toHaveBeenCalledWith([id]);
    if (!hasCode) expect(onSynced.mock.invocationCallOrder[1]).toBeLessThan(enqueue.mock.invocationCallOrder[0]);
    expect(onNotice).toHaveBeenCalledTimes(1);
    await ai.processMessages([id]);
    expect(onNotice).toHaveBeenCalledTimes(1);
    expect(runModel).not.toHaveBeenCalled();
  } finally {
    sync.stop();
    ai.stop();
  }
});
