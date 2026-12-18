import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { CachePoint, SubagentRoute } from '@cosyee/shared';
import { QuotaMemory } from '../../delegate/quota.js';
import type { TranslateQuotaHooks } from '../../translate/engine.js';
import type { AuxiliaryTextUsageInfo } from '../../translate/auxiliaryText.js';
import { createKit } from './oneshotTestKit.js';
import { createEngineRunnerFactory } from './oneshotRunner.js';
import { createEngineOneShot, runAuxiliaryText } from './auxiliary.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function tempCwd() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oneshot-aux-more-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function route(backend: string, group?: string, model = 'small'): SubagentRoute {
  return { backend, ...(group !== undefined ? { group } : {}), model, effort: null } as unknown as SubagentRoute;
}

function tick(ms = 5) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function waitFor(check: () => boolean, ms = 1500) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await tick();
  }
  throw new Error('等待超时');
}

describe('host/auxiliary 路线链与首增量', () => {
  const fallbackRoute = () => ({
    backend: 'primary', model: 'small', effort: null,
    fallbacks: [{ group: 'claude', model: 'small', effort: null }],
  }) as unknown as SubagentRoute;

  function makeFallbackDeps() {
    const kit = createKit([
      { type: 'primary', accounts: [{ id: 'p1', group: 'pgroup', isDefault: true }] },
      { type: 'claude', accounts: [{ id: 'c1', group: 'claude', isDefault: true }] },
    ]);
    cleanups.push(() => kit.dispose());
    const cwd = tempCwd();
    return { kit, deps: { registry: kit.registry, cwd } };
  }

  it('首增量前失败：切到 fallback 路线并返回备用结果', async () => {
    const { kit, deps } = makeFallbackDeps();
    kit.plan('primary', 'p1', (ctx) => { ctx.fail('ENGINE_UNAVAILABLE', '主路线挂了'); });
    kit.plan('claude', 'c1', (ctx) => { ctx.assistant('备用结果'); ctx.ok('备用结果'); });
    const out = await runAuxiliaryText(deps, {
      route: fallbackRoute(), systemPrompt: 'sys', userMessage: '原文',
    });
    expect(out.text).toBe('备用结果');
    expect(out.step.backend).toBe('claude');
    expect(out.accountId).toBe('c1');
    expect(kit.prompts.map((p) => p.type)).toEqual(['primary', 'claude']);
  });

  it('首个非空增量后失败：不切换路线，直接抛原错误（备用路线零 prompt）', async () => {
    const { kit, deps } = makeFallbackDeps();
    kit.plan('primary', 'p1', (ctx) => {
      ctx.delta('半截');
      ctx.fail('ENGINE_UNAVAILABLE', '中途挂了');
    });
    kit.plan('claude', 'c1', (ctx) => { ctx.assistant('备用'); ctx.ok('备用'); });
    await expect(runAuxiliaryText(deps, {
      route: fallbackRoute(), systemPrompt: 'sys', userMessage: '原文',
    })).rejects.toThrow('中途挂了');
    expect(kit.prompts.map((p) => p.type)).toEqual(['primary']);
    expect(kit.starts.filter((s) => s.type === 'claude')).toHaveLength(0);
  });

  it('validate 返回 null / 空串 / 缺省空白：换下一路线，主路线只试一次', async () => {
    const cases: Array<{ name: string; raw: string; validate?: (raw: string) => string | null; expected: string }> = [
      { name: 'null', raw: 'RAW', validate: (raw) => (raw === 'RAW' ? null : raw), expected: '备用-好' },
      { name: '空串', raw: 'RAW', validate: (raw) => (raw === 'RAW' ? '' : raw), expected: '备用-好' },
      { name: '缺省 trim 后为空', raw: '   ', expected: '备用-好' },
    ];
    for (const c of cases) {
      const { kit, deps } = makeFallbackDeps();
      kit.plan('primary', 'p1', (ctx) => { ctx.assistant(c.raw); ctx.ok(c.raw); });
      kit.plan('claude', 'c1', (ctx) => { ctx.assistant('备用-好'); ctx.ok('备用-好'); });
      const out = await runAuxiliaryText(deps, {
        route: fallbackRoute(), systemPrompt: 'sys', userMessage: '原文',
        ...(c.validate ? { validate: c.validate } : {}),
      });
      expect(out.text, c.name).toBe(c.expected);
      expect(out.step.backend, c.name).toBe('claude');
      expect(kit.prompts.filter((p) => p.type === 'primary'), c.name).toHaveLength(1);
      expect(kit.prompts.filter((p) => p.type === 'claude'), c.name).toHaveLength(1);
    }
  });

  it('validate 正常清洗返回值并 trim 缺省输出', async () => {
    const kit = createKit([{ type: 'clean', accounts: [{ id: 'a', group: 'g' }] }]);
    cleanups.push(() => kit.dispose());
    const deps = { registry: kit.registry, cwd: tempCwd() };
    kit.plan('clean', 'a', (ctx) => { ctx.assistant('  <x>标题</x>  '); ctx.ok('  <x>标题</x>  '); });
    const out = await runAuxiliaryText(deps, {
      route: route('clean', 'g'), systemPrompt: 'sys', userMessage: 'u',
      validate: (raw) => raw.replace(/<\/?x>/g, '').trim(),
    });
    expect(out.text).toBe('标题');
    expect(out.accountId).toBe('a');
  });
});

describe('host/auxiliary 额度、超时与取消', () => {
  it('同候选额度用尽：记额度并换下一个账号，不切路线', async () => {
    const kit = createKit([{
      type: 'codebuddy',
      accounts: [
        { id: 'a', group: 'codebuddy', isDefault: true },
        { id: 'b', group: 'codebuddy' },
      ],
    }]);
    cleanups.push(() => kit.dispose());
    const cwd = tempCwd();
    const failed: Array<[string, string, string | null | undefined, string]> = [];
    const succeeded: Array<[string, string, string | null | undefined]> = [];
    const quota: TranslateQuotaHooks = {
      noteFailure(backend, accountId, model, message) {
        failed.push([backend, accountId, model, message]);
        return { backend, accountId };
      },
      noteSuccess(backend, accountId, model) {
        succeeded.push([backend, accountId, model]);
      },
    };
    kit.plan('codebuddy', 'a', (ctx) => { ctx.fail('QUOTA_EXCEEDED', 'quota exceeded'); });
    kit.plan('codebuddy', 'b', (ctx) => { ctx.assistant('账号b'); ctx.ok('账号b'); });
    const out = await runAuxiliaryText({ registry: kit.registry, cwd, quota }, {
      route: route('codebuddy', 'codebuddy'), systemPrompt: 'sys', userMessage: 'u',
    });
    expect(out.text).toBe('账号b');
    expect(out.accountId).toBe('b');
    expect(out.step.backend).toBe('codebuddy');
    expect(kit.prompts.map((p) => p.accountId)).toEqual(['a', 'b']);
    expect(failed).toEqual([['codebuddy', 'a', 'small', 'quota exceeded']]);
    expect(succeeded).toEqual([['codebuddy', 'b', 'small']]);
  });

  it('非额度错误（未输出增量）不做同候选换号', async () => {
    const kit = createKit([{
      type: 'codebuddy',
      accounts: [
        { id: 'a', group: 'codebuddy', isDefault: true },
        { id: 'b', group: 'codebuddy' },
      ],
    }]);
    cleanups.push(() => kit.dispose());
    const cwd = tempCwd();
    let failures = 0;
    const quota: TranslateQuotaHooks = {
      noteFailure() { failures++; return null; },
      noteSuccess() {},
    };
    kit.plan('codebuddy', 'a', (ctx) => { ctx.fail('INTERNAL', '普通错误'); });
    kit.plan('codebuddy', 'b', (ctx) => { ctx.assistant('不该到这里'); ctx.ok('不该到这里'); });
    await expect(runAuxiliaryText({ registry: kit.registry, cwd, quota }, {
      route: route('codebuddy', 'codebuddy'), systemPrompt: 'sys', userMessage: 'u',
    })).rejects.toThrow('普通错误');
    expect(failures).toBe(1);
    expect(kit.prompts.map((p) => p.accountId)).toEqual(['a']);
  });

  it('超时：handler 不结束时抛「辅助请求超时」；带 fallback 时换下一路线成功', async () => {
    {
      const kit = createKit([{ type: 'hang', accounts: [{ id: 'a', group: 'g' }] }]);
      const cwd = tempCwd();
      kit.plan('hang', 'a', async () => { await new Promise<void>(() => {}); });
      const started = Date.now();
      await expect(runAuxiliaryText({ registry: kit.registry, cwd }, {
        route: route('hang', 'g'), systemPrompt: 'sys', userMessage: 'u', timeoutMs: 30,
      })).rejects.toThrow('辅助请求超时');
      expect(Date.now() - started).toBeLessThan(1000);
      expect(kit.prompts).toHaveLength(1);
      await kit.dispose();
    }
    {
      const kit = createKit([
        { type: 'primary', accounts: [{ id: 'p1', group: 'pgroup', isDefault: true }] },
        { type: 'claude', accounts: [{ id: 'c1', group: 'claude', isDefault: true }] },
      ]);
      cleanups.push(() => kit.dispose());
      const cwd = tempCwd();
      kit.plan('primary', 'p1', async () => { await new Promise<void>(() => {}); });
      kit.plan('claude', 'c1', (ctx) => { ctx.assistant('超时后备用'); ctx.ok('超时后备用'); });
      const out = await runAuxiliaryText({ registry: kit.registry, cwd }, {
        route: {
          backend: 'primary', model: 'small', effort: null,
          fallbacks: [{ group: 'claude', model: 'small', effort: null }],
        } as unknown as SubagentRoute,
        systemPrompt: 'sys', userMessage: 'u', timeoutMs: 200,
      });
      expect(out.text).toBe('超时后备用');
      expect(out.step.backend).toBe('claude');
      expect(kit.prompts.map((p) => p.type)).toEqual(['primary', 'claude']);
    }
  });

  it('父 signal：预先取消不建会话；运行中取消抛「已取消」', async () => {
    const preKit = createKit([{ type: 'pre', accounts: [{ id: 'a', group: 'g' }] }]);
    cleanups.push(() => preKit.dispose());
    const pre = new AbortController();
    pre.abort();
    await expect(runAuxiliaryText({ registry: preKit.registry, cwd: tempCwd() }, {
      route: route('pre', 'g'), systemPrompt: 'sys', userMessage: 'u', signal: pre.signal,
    })).rejects.toThrow('已取消');
    expect(preKit.counts).toMatchObject({ open: 0, warm: 0, start: 0, prompt: 0 });

    const kit = createKit([{ type: 'run', accounts: [{ id: 'a', group: 'g' }] }]);
    cleanups.push(() => kit.dispose());
    const ac = new AbortController();
    kit.plan('run', 'a', async () => { await new Promise<void>(() => {}); });
    const p = runAuxiliaryText({ registry: kit.registry, cwd: tempCwd() }, {
      route: route('run', 'g'), systemPrompt: 'sys', userMessage: 'u', signal: ac.signal,
    });
    await waitFor(() => kit.prompts.length === 1);
    ac.abort();
    await expect(p).rejects.toThrow('已取消');
    expect(kit.prompts).toHaveLength(1);
  });
});

describe('host/auxiliary 用量、未知引擎与分组', () => {
  it('用量回调：映射 main 缓存点与账号类型，回调抛错不影响结果', async () => {
    const kit = createKit([{ type: 'usage', accounts: [{ id: 'a', group: 'api', isDefault: true }] }]);
    cleanups.push(() => kit.dispose());
    const cwd = tempCwd();
    kit.plan('usage', 'a', (ctx) => {
      ctx.usage({ requestId: 'req-sub', scope: 'subagent', input: 1, output: 1, cacheRead: 0, cacheWrite: 0 });
      ctx.usage({
        requestId: 'req-1', scope: 'main', input: 10, output: 5, cacheRead: 40, cacheWrite: 50,
        cacheWrite1h: 30, model: 'small', at: 1000, estimated: true,
      });
      ctx.assistant('用量结果');
      ctx.ok('用量结果');
    });
    const got: AuxiliaryTextUsageInfo[] = [];
    const out = await runAuxiliaryText({ registry: kit.registry, cwd }, {
      route: route('usage', 'api'), systemPrompt: 'sys', userMessage: 'u',
      onUsage: (info) => { got.push(info); throw new Error('记账炸了'); },
    });
    expect(out.text).toBe('用量结果');
    expect(out.accountId).toBe('a');
    expect(got).toHaveLength(1);
    expect(got[0]!.point).toEqual({
      id: 'req-1', turn: 0, input: 10, create: 50, read: 40, rate: 40,
      output: 5, model: 'small', create1h: 30, at: 1000, estimated: true,
    } satisfies CachePoint);
    expect(got[0]!.accountId).toBe('a');
    expect(got[0]!.step).toMatchObject({ backend: 'usage', group: 'api', model: 'small' });
    expect(got[0]!.meta).toEqual({ backend: 'usage', account: 'a', accountKind: 'api' });
  });

  it('未知引擎：factory / runAuxiliaryText / createEngineOneShot 均无引擎名分支', async () => {
    const kit = createKit([{ type: 'unseen', accounts: [{ id: 'u1', group: 'u' }] }]);
    cleanups.push(() => kit.dispose());
    const cwd = tempCwd();
    kit.plan('unseen', 'u1', (ctx) => { ctx.assistant('runner-ok'); ctx.ok('runner-ok'); });
    kit.plan('unseen', 'u1', (ctx) => { ctx.assistant('aux-ok'); ctx.ok('aux-ok'); });
    kit.plan('unseen', 'u1', (ctx) => {
      ctx.usage({ requestId: 'u-req', scope: 'main', input: 2, cacheWrite: 3, cacheRead: 1, at: 5 });
      ctx.assistant('oneshot-ok'); ctx.ok('oneshot-ok');
    });
    const factory = createEngineRunnerFactory({ registry: kit.registry, cwd });
    const runner = factory.create(route('unseen', 'u'));
    await runner.ready;
    const deltas: string[] = [];
    const runOut = await runner.run({
      lang: 'zh', text: '原文', signal: new AbortController().signal, onDelta: (d) => deltas.push(d),
    });
    expect(runOut.text).toBe('runner-ok');
    expect(deltas).toEqual(['runner-ok']);

    const auxOut = await runAuxiliaryText({ registry: kit.registry, cwd }, {
      route: route('unseen', 'u'), systemPrompt: 'sys', userMessage: 'u',
    });
    expect(auxOut.text).toBe('aux-ok');

    const points: CachePoint[] = [];
    const fn = createEngineOneShot({ registry: kit.registry, cwd, type: 'unseen' }, 'small', 5000, (point, meta) => {
      points.push(point);
      expect(meta).toEqual({ backend: 'unseen', account: 'u1' });
      throw new Error('记账炸了');
    });
    await expect(fn('sys', 'user', new AbortController().signal)).resolves.toBe('oneshot-ok');
    expect(points).toHaveLength(1);
    expect(points[0]).toMatchObject({ id: 'u-req', input: 2, create: 3, read: 1, rate: (1 / 6) * 100, at: 5 });

    const before = kit.counts.open;
    const ac = new AbortController();
    ac.abort();
    await expect(fn('sys', 'user', ac.signal)).rejects.toThrow('已取消');
    expect(kit.counts.open).toBe(before);
    expect(kit.prompts).toHaveLength(3);
  });

  it('分组严格：路线指定组无账号时直接报错，不回落其他组', async () => {
    const kit = createKit([{
      type: 'claude',
      accounts: [{ id: 'sub', group: 'claude', isDefault: true, state: 'ready' }],
    }]);
    cleanups.push(() => kit.dispose());
    const cwd = tempCwd();
    await expect(runAuxiliaryText({ registry: kit.registry, cwd }, {
      route: route('claude', 'api'), systemPrompt: 'sys', userMessage: 'u',
    })).rejects.toThrow('没有可用的 api 账号');
    expect(kit.counts).toMatchObject({ open: 0, prompt: 0 });
    expect(kit.prompts).toHaveLength(0);
  });
});
