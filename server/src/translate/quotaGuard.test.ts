import { describe, expect, it, vi } from 'vitest';
import { MailAi } from '../mail/ai.js';
import { MailCache } from '../mail/cache.js';
import { TabsAi } from '../tabs/ai.js';
import { VaultAi } from '../vault/ai.js';
import { runAuxiliaryText } from './auxiliaryText.js';
import {
  StaleTranslateAccountError, TranslateEngine, type TranslateQuotaHooks, type TranslateRunnerFactory,
} from './engine.js';

const route = { backend: 'pi', group: 'pi', model: null, effort: null } as const;
const paths = ['翻译', '辅助文本', '邮件', '标签', '备忘录'] as const;
type Caller = typeof paths[number];

// 走各调用方的公开入口。标签和备忘录按原契约在失败时回落本地结果。
async function invoke(caller: Caller, factory: TranslateRunnerFactory, quota?: TranslateQuotaHooks) {
  const deps = { factory, quota, getConfig: () => ({ enabled: true, route }) };
  switch (caller) {
    case '翻译': {
      const engine = new TranslateEngine({ ...deps, log: () => {} });
      engine.applyConfig({ route, warm: false, target: 'zh', alt: 'en' });
      try {
        const result = await engine.translate({ lang: 'zh', text: 'hi', signal: new AbortController().signal, onDelta: () => {} });
        return result.text;
      } finally { engine.dispose(); }
    }
    case '辅助文本':
      return (await runAuxiliaryText(deps, { route, systemPrompt: 'test', userMessage: 'hi', onUsage: () => {} })).text;
    case '邮件': {
      const cache = new MailCache(':memory:');
      try { return await new MailAi({ ...deps, cache }).runText('test', 'hi', route); }
      finally { cache.close(); }
    }
    case '标签': {
      const result = await new TabsAi(deps).classify({
        categories: ['ok'], items: [{ id: 'item', title: 'test', url: 'about:blank' }],
      });
      return result.categoryById.item ?? 'fallback';
    }
    case '备忘录': {
      const ai = new VaultAi({ ...deps, service: {
        listItems: () => [{
          id: 'ok', rev: 1, title: 'test', note: '', types: ['note'], tags: [], params: {}, custom: {},
          ui: {}, uses: 0, local: {}, del: null, mergedInto: null, createdHlc: '1', updatedHlc: '1',
        }],
        getItem: () => null,
        putItem: () => { throw new Error('不应写入'); },
      } });
      const result = await ai.search({ q: 'test' });
      return result.fallback ? 'fallback' : result.ids[0];
    }
  }
}

type Guard = '同代' | '换代' | '异常' | '未注入';
function fixture(caller: Caller, guard: Guard, error?: Error) {
  const order: string[] = [];
  const quota = {
    noteFailure: vi.fn(() => { order.push('failure'); return true; }),
    noteSuccess: vi.fn(() => { order.push('success'); }),
  };
  const create = vi.fn<TranslateRunnerFactory['create']>((_, opts) => {
    const accountId = opts?.exclude?.length ? 'second' : 'first';
    let done = false;
    let disposed = false;
    const accountCurrent = () => {
      if (disposed) return false;
      if (!done || accountId === 'second') return true;
      order.push('check');
      if (guard === '异常') throw new Error('synthetic');
      return guard === '同代';
    };
    return {
      accountId, oneShot: true, ready: Promise.resolve(), exited: new Promise<string>(() => {}),
      ...(guard === '未注入' ? {} : { accountCurrent }),
      async run() {
        order.push(accountId);
        await Promise.resolve();
        done = true;
        if (error && accountId === 'first') throw error;
        return { text: caller === '标签' ? '{"item":"ok"}' : caller === '备忘录' ? '["ok"]' : 'ok' };
      },
      dispose() { disposed = true; order.push('dispose'); },
    };
  });
  return { order, quota, create, run: () => invoke(caller, { create }, quota) };
}

describe.each(paths)('%s 额度写入', caller => {
  it.each(['换代', '异常'] as const)('成功时守卫%s，保留结果和释放，不清额度', async guard => {
    const f = fixture(caller, guard);
    await expect(f.run()).resolves.toBe('ok');
    expect(f.order).toEqual(['first', 'check', 'dispose']);
    expect(f.quota.noteSuccess).not.toHaveBeenCalled();
  });

  it.each(['换代', '异常', '明确失效'] as const)('失败时%s，不写额度或误换号，保留原错误或本地回落', async kind => {
    const error = kind === '明确失效' ? new StaleTranslateAccountError() : new Error('quota');
    const f = fixture(caller, kind === '明确失效' ? '同代' : kind, error);
    if (caller === '标签' || caller === '备忘录') await expect(f.run()).resolves.toBe('fallback');
    else await expect(f.run()).rejects.toBe(error);
    expect(f.create).toHaveBeenCalledOnce();
    expect(f.quota.noteFailure).not.toHaveBeenCalled();
    expect(f.quota.noteSuccess).not.toHaveBeenCalled();
    expect(f.order).toEqual(kind === '明确失效' ? ['first', 'dispose'] : ['first', 'check', 'dispose']);
  });

  it.each(['同代', '未注入'] as const)('%s 时按原规则换号、记成功，每个对象只释放一次', async guard => {
    const f = fixture(caller, guard, new Error('quota'));
    await expect(f.run()).resolves.toBe('ok');
    expect(f.create).toHaveBeenCalledTimes(2);
    expect(f.create.mock.calls[1]![1]?.exclude).toEqual(['first']);
    expect(f.quota.noteFailure.mock.calls).toEqual([['pi', 'first', null, 'quota']]);
    expect(f.quota.noteSuccess.mock.calls).toEqual([['pi', 'second', null]]);
    expect(f.order.filter(x => x !== 'check')).toEqual(['first', 'failure', 'dispose', 'second', 'success', 'dispose']);
  });

  it('未配置额度记忆时不额外复核账号', async () => {
    const f = fixture(caller, '异常');
    await expect(invoke(caller, { create: f.create })).resolves.toBe('ok');
    expect(f.order).toEqual(['first', 'dispose']);
  });
});

it.each(['翻译', '辅助文本'] as const)('%s 保留异常携带的账号归属', async caller => {
  const f = fixture(caller, '同代', Object.assign(new Error('quota'), { accountId: 'reported' }));
  await expect(f.run()).resolves.toBe('ok');
  expect(f.quota.noteFailure.mock.calls).toEqual([['pi', 'reported', null, 'quota']]);
  expect(f.create.mock.calls[1]![1]?.exclude).toEqual(['reported']);
});

it.each([true, false])('辅助文本换代后仍上报原用量并释放，取消=%s', async cancel => {
  const abort = new AbortController();
  const onUsage = vi.fn();
  const dispose = vi.fn();
  const quota = { noteSuccess: vi.fn(), noteFailure: vi.fn() };
  const point = { id: 'test', turn: 0, input: 10, create: 0, read: 0, rate: 0, output: 2 };
  let current = true;
  const factory: TranslateRunnerFactory = { create: () => ({
    accountId: 'first', oneShot: true, ready: Promise.resolve(), exited: new Promise<string>(() => {}),
    accountCurrent: () => current, dispose,
    async run(req) {
      current = false;
      req.onUsage?.(point, { backend: 'pi', account: 'first' });
      if (cancel) abort.abort();
      if (req.signal.aborted) throw new Error('已取消');
      return { text: 'ok' };
    },
  }) };
  const result = runAuxiliaryText({ factory, quota }, {
    route, systemPrompt: 'test', userMessage: 'hi', signal: abort.signal, onUsage,
  });
  if (cancel) await expect(result).rejects.toThrow('已取消');
  else await expect(result).resolves.toMatchObject({ accountId: 'first', text: 'ok' });
  expect(onUsage).toHaveBeenCalledOnce();
  expect(onUsage).toHaveBeenCalledWith(expect.objectContaining({ accountId: 'first', point }));
  expect(quota.noteSuccess).not.toHaveBeenCalled();
  expect(quota.noteFailure).not.toHaveBeenCalled();
  expect(dispose).toHaveBeenCalledOnce();
});
