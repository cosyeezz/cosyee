import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MailAi } from './ai.js';
import { MailCache } from './cache.js';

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
