import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MailAi } from './ai.js';
import { MailCache } from './cache.js';
import { MailService } from './service.js';

describe('本地验证码优先展示', () => {
  let cache: MailCache;
  const mail = {
    id: 'a:1:1', accountId: 'a', uid: 1, uidValidity: '1', subject: '登录', from: null,
    date: Date.now(), seen: false, flagged: false, size: 100, hasAttachments: false,
  };
  const first = '482639';
  const query = { category: 'code', limit: 10 } as const;

  beforeEach(() => {
    cache = new MailCache(':memory:');
  });
  afterEach(() => {
    cache.close();
    vi.useRealTimers();
  });

  it('主题和片段首屏可见，聚合筛选与计数一致，12 秒后分类保留本地结果', async () => {
    vi.useFakeTimers();
    const items = [
      { ...mail, subject: '验证码 ' + first },
      { ...mail, accountId: 'b', id: 'b:1:1', snippet: 'Verification code ' + first },
    ];
    const onNotice = vi.fn();
    const runModel = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 12_000));
      return JSON.stringify(items.map(({ id }, i) => ({
        id, category: 'important', summary: '已整理', importance: 2,
        codes: i ? [] : [{ value: first }, { value: '328901' }],
      })));
    });
    const ai = new MailAi({ cache, getConfig: () => ({ enabled: true, route: null }), runModel, onNotice });
    expect(cache.upsertMessages(items)).toBe(2);
    expect(cache.upsertMessages(items)).toBe(0);
    expect(cache.listMessages({ limit: 10 }).items.map((item) => item.ai?.codes[0]?.value)).toEqual([first, first]);
    cache.putBody({
      id: 'b:1:1', accountId: 'b', html: '', text: '验证码 926314',
      to: [], cc: [], attachments: [], fetchedAt: mail.date,
    });
    expect(cache.getMessage('b:1:1')?.localCodes?.[0]?.value).toBe(first);
    expect(cache.listPendingAi()).toHaveLength(2);
    expect(cache.queryMessageIds({ category: 'code', accountId: 'b' })).toEqual(['b:1:1']);
    expect(cache.getCounts(['a']).code).toBe(1);
    const pending = ai.processMessages(items.map((item) => item.id));
    await vi.advanceTimersByTimeAsync(11_999);
    expect(runModel).toHaveBeenCalledTimes(1);
    expect(onNotice).toHaveBeenCalledTimes(2);
    expect(cache.listMessages(query).total).toBe(2);
    expect(cache.getMessage(mail.id)?.ai).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(cache.listPendingAi()).toHaveLength(0);
    expect(cache.getMessage(mail.id)?.ai?.codes.map((code) => code.value)).toEqual([first, '328901']);
    expect(cache.listMessages(query).total).toBe(2);
    expect(cache.getCounts()).toMatchObject({ code: 2, important: 2, all: 2 });
    expect(onNotice).toHaveBeenCalledTimes(2);
  });

  it('模型等待期间补到的正文验证码不会被空结果覆盖', async () => {
    cache.upsertMessages([mail]);
    const onNotice = vi.fn();
    const ai = new MailAi({
      cache, getConfig: () => ({ enabled: true, route: null }), onNotice,
      runModel: async () => JSON.stringify([{ id: mail.id, category: 'important', summary: '安全提醒', importance: 2 }]),
    });
    const pending = ai.processMessages([mail.id]);
    cache.putBody({
      id: mail.id, accountId: 'a', html: '', text: '验证码 ' + first,
      to: [], cc: [], attachments: [], fetchedAt: mail.date,
    });
    await pending;
    expect(cache.getMessage(mail.id)?.ai?.codes[0]?.value).toBe(first);
    expect(onNotice).toHaveBeenCalledTimes(1);
  });

  it('模型先完成时，预取正文只补验证码，入队后刷新并通知一次', async () => {
    cache.upsertMessages([mail]);
    const onProcessed = vi.fn();
    const onNotice = vi.fn();
    const runModel = vi.fn(async () => JSON.stringify([{
      id: mail.id, category: 'important', summary: '安全提醒', importance: 2,
      facts: [{ label: '操作', value: '登录' }], notify: false, codes: [],
    }]));
    const ai = new MailAi({ cache, getConfig: () => ({ enabled: true, route: null }), runModel, onProcessed, onNotice });
    await ai.processMessages([mail.id]);
    const before = cache.getMessage(mail.id)!;
    expect(before.ai?.codes).toHaveLength(0);
    expect(onNotice).not.toHaveBeenCalled();
    onProcessed.mockClear();

    const body = { id: mail.id, accountId: 'a', html: '', text: '验证码 ' + first, to: [], cc: [], attachments: [], fetchedAt: mail.date };
    cache.putBody(body);
    const after = cache.getMessage(mail.id)!;
    expect(after.ai?.codes).toHaveLength(1);
    expect({ ...after, ai: { ...after.ai, codes: [] } }).toEqual(before);
    expect(cache.listMessages(query).items[0]?.ai).toEqual(after.ai);
    expect(cache.getCounts().code).toBe(1);
    expect(cache.queryMessageIds({ category: 'code' })).toEqual([mail.id]);
    ai.enqueue([mail.id]);
    await ai.flush();
    expect(onProcessed).toHaveBeenCalledWith(mail.accountId);
    expect(onNotice).toHaveBeenCalledWith(expect.objectContaining({ kind: 'code', messageId: mail.id }));
    cache.putBody({ ...body, text: '验证码 ' + first.split('').reverse().join('') });
    await ai.processMessages([mail.id]);
    expect(cache.getMessage(mail.id)?.ai).toEqual(after.ai);
    expect(onNotice).toHaveBeenCalledTimes(1);
    expect(runModel).toHaveBeenCalledTimes(1);
  });

  it('已通知的账单在正文补码后保留原通知，不重复广播', async () => {
    cache.upsertMessages([mail]);
    const onNotice = vi.fn();
    const runModel = vi.fn(async () => JSON.stringify([{
      id: mail.id, category: 'bill', summary: '账单提醒', importance: 2, notify: true, codes: [],
    }]));
    const ai = new MailAi({ cache, getConfig: () => ({ enabled: true, route: null }), runModel, onNotice });
    await ai.processMessages([mail.id]);
    const original = cache.listNotices(mail.date);
    expect(original).toMatchObject([{ kind: 'bill' }]);
    cache.putBody({
      id: mail.id, accountId: 'a', html: '', text: '验证码 ' + first,
      to: [], cc: [], attachments: [], fetchedAt: mail.date,
    });
    ai.enqueue([mail.id]);
    await ai.flush();
    expect(cache.listMessages(query).items[0]?.ai?.category).toBe('bill');
    expect(cache.listNotices(mail.date)).toEqual(original);
    expect(onNotice).toHaveBeenCalledTimes(1);
    expect(runModel).toHaveBeenCalledTimes(1);
  });

  it('验证码筛选归档仅匹配明确分类，保留含码邮件展示、已读筛选与显式归档', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-code-archive-'));
    const svc = new MailService({ dataDir, cache, sync: null, ai: null, digest: null });
    try {
      const categories = ['code', 'important', 'bill', null, 'code', 'code'] as const;
      const rows = categories.map((_, i) => {
        const accountId = i === 4 ? 'b' : 'a';
        return {
          ...mail, accountId, uid: i + 1, id: accountId + ':1:' + (i + 1),
          date: mail.date + (i === 5 ? 1 : 0), snippet: '验证码 ' + first,
        };
      });
      cache.upsertMessages(rows);
      categories.forEach((category, i) => {
        if (category) cache.updateAiResult(rows[i].id, {
          category, summary: '已整理', importance: 2, codes: [{ value: first }], facts: [], notify: false, aiAt: mail.date,
        });
      });
      expect(cache.listMessages(query).total).toBe(6);
      expect(cache.getCounts().code).toBe(6);
      const filter = { category: 'code', accountId: 'a', before: mail.date + 1 } as const;
      expect(await svc.batchMessages({ action: 'seen', filter, dryRun: true })).toMatchObject({ matched: 4 });
      expect(await svc.batchMessages({ action: 'archive', filter, dryRun: true })).toEqual({ matched: 1, done: 0, errors: [] });
      expect(cache.listMessages(query).total).toBe(6);
      expect(await svc.batchMessages({ action: 'archive', filter })).toEqual({ matched: 1, done: 1, errors: [] });
      expect(cache.isArchived(rows[0].id)).toBe(true);
      expect(cache.getCounts().code).toBe(5);
      for (const row of rows.slice(1)) expect(cache.getMessage(row.id)).toBeTruthy();
      const ids = [rows[1].id, rows[2].id];
      expect(await svc.batchMessages({ action: 'archive', ids })).toEqual({ matched: 2, done: 2, errors: [] });
      for (const id of ids) expect(cache.isArchived(id)).toBe(true);
    } finally {
      await svc.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('已分类邮件的验证码超出正文预览时由队列补识别，不再请求模型', async () => {
    cache.upsertMessages([mail]);
    cache.updateAiResult(mail.id, {
      category: 'important', summary: '安全提醒', importance: 2, codes: [], facts: [], notify: false, aiAt: mail.date,
    });
    cache.putBody({
      id: mail.id, accountId: 'a', html: '', text: ' '.repeat(20_000) + '验证码 ' + first,
      to: [], cc: [], attachments: [], fetchedAt: mail.date,
    });
    const runModel = vi.fn(async () => '[]');
    const onNotice = vi.fn();
    const ai = new MailAi({ cache, getConfig: () => ({ enabled: true, route: null }), runModel, onNotice });
    await ai.processMessages([mail.id]);
    expect(cache.getMessage(mail.id)?.ai?.codes).toHaveLength(1);
    expect(onNotice).toHaveBeenCalledTimes(1);
    expect(runModel).not.toHaveBeenCalled();
  });

  it('关闭模型时第 51 封淘汰首条通知，重新处理首封仍去重，清理账号后重置', async () => {
    const messages = Array.from({ length: 51 }, (_, i) => ({
      ...mail, uid: i + 1, id: 'a:1:' + (i + 1), subject: '验证码 ' + first,
    }));
    cache.upsertMessages(messages);
    const onNotice = vi.fn();
    const opts = { cache, getConfig: () => ({ enabled: false, route: null }), onNotice, now: () => mail.date };
    const ai = new MailAi(opts);
    await ai.processMessages(messages.map(({ id }) => id));
    ai.stop();
    expect(onNotice).toHaveBeenCalledTimes(51);
    expect(cache.listNotices(mail.date, 100)).toHaveLength(50);
    expect(cache.listNotices(mail.date, 100).some((item) => item.messageId === mail.id)).toBe(false);
    const restarted = new MailAi(opts);
    await restarted.processMessages([mail.id]);
    expect(onNotice).toHaveBeenCalledTimes(51);
    expect(cache.hasNoticeForMessage(mail.id)).toBe(true);
    cache.clearAccountData(mail.accountId);
    expect(cache.hasNoticeForMessage(mail.id)).toBe(false);
    cache.upsertMessages([messages[0]]);
    await restarted.processMessages([mail.id]);
    expect(onNotice).toHaveBeenCalledTimes(52);
    cache.clearAccount(mail.accountId);
    expect(cache.hasNoticeForMessage(mail.id)).toBe(false);
  });

  it.each([false, true])('正文预取后可见，重复处理只通知一次，模型启用 %s', async (enabled) => {
    const runModel = vi.fn(async () => { throw new Error('offline'); });
    const onNotice = vi.fn();
    const onProcessed = vi.fn();
    const ai = new MailAi({ cache, getConfig: () => ({ enabled, route: null }), runModel, onProcessed, onNotice });
    cache.upsertMessages([mail]);
    expect(cache.listMessages(query).total).toBe(0);
    cache.putBody({
      id: mail.id, accountId: 'a', text: '', html: '<p>验证码 ' + first + '</p>',
      to: [], cc: [], attachments: [], fetchedAt: mail.date,
    });
    expect(cache.listMessages(query).items[0]?.ai?.codes[0]?.value).toBe(first);
    await ai.processMessages([mail.id]);
    await ai.processMessages([mail.id]);
    expect(onProcessed).toHaveBeenCalledWith('a');
    expect(onNotice).toHaveBeenCalledTimes(1);
    expect(runModel).toHaveBeenCalledTimes(enabled ? 2 : 0);
    expect(cache.listMessages(query).items[0]?.ai?.codes[0]?.value).toBe(first);
  });
});
