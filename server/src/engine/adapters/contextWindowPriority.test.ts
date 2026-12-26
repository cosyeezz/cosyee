import { mkdtemp, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { preferContextWindow, resolveContextWindow, type EngineContextUsage, type EngineModel, type EngineUsage } from '@cosyee/shared';
import type { DriverContext, DriverEvent, DriverStart } from '../contract.js';
import { ClaudeSession } from './claude/session.js';
import { CodexSession, codexAutoCompactLimit, configFor } from './codex/driver.js';
import { AgySession } from './agy/driver.js';
import { PiSession } from './pi/driver.js';
import { AcpSession } from './acp/driver.js';
import { AgyUsageAdapter } from './agy/usage.js';
import { pluginEntries } from './dsh/plugin.js';

function fakeCtx(): DriverContext {
  return {
    machine: 'local',
    host: { call: async () => undefined },
  } as unknown as DriverContext;
}

function fakeSpec(model: string): DriverStart {
  return {
    sessionId: 'sess-1',
    kind: 'chat',
    cwd: '/tmp',
    model,
    account: { accountId: 'acc-1', home: '/tmp', env: {} },
    resources: { tools: { disable: [], disableCategories: [] }, cosyeeTools: [], mcp: [], skills: [] },
  } as unknown as DriverStart;
}

describe('preferContextWindow 优先级守卫', () => {
  it('高优先级（measured > catalog > inferred > unknown）不被低优先级覆盖', () => {
    const measured = resolveContextWindow({ measured: 200_000 });
    const catalog = resolveContextWindow({ catalog: 500_000 });
    const inferred = resolveContextWindow({ model: 'claude-opus-4-6' }); // 1_000_000
    expect(preferContextWindow(measured, catalog)).toEqual(measured);
    expect(preferContextWindow(measured, inferred)).toEqual(measured);
    expect(preferContextWindow(catalog, inferred)).toEqual(catalog);
    expect(preferContextWindow(inferred, catalog)).toEqual(catalog);
    expect(preferContextWindow(catalog, measured)).toEqual(measured);
    expect(preferContextWindow(measured, { tokens: 250_000, source: 'measured' })).toEqual({ tokens: 250_000, source: 'measured' });
  });
});

describe('ClaudeSession：实测窗口不被 result/assistant 的目录或推断值覆盖', () => {
  it('先收到实测 200k，再收到无匹配 modelUsage 的 result 时保持 200k 且不多发 context 事件', async () => {
    const events: DriverEvent[] = [];
    const cli = {
      request: async (op: string) => op === 'get_context_usage'
        ? { totalTokens: 50_000, maxTokens: 200_000 }
        : {},
      stop: async () => {},
    };
    const spec = fakeSpec('claude-opus-4-6'); // contextWindowOf -> 1_000_000
    const s = new ClaudeSession(fakeCtx(), spec, e => events.push(e));
    const priv = s as unknown as {
      cli: typeof cli;
      turn: { id: string; interrupted: boolean; text?: string };
      lastContext: EngineContextUsage | null;
      assistant(msg: Record<string, unknown>, usage: Record<string, unknown> | null): void;
      result(msg: Record<string, unknown>): void;
      armIdle(): void;
    };
    priv.cli = cli;
    priv.armIdle = () => {};

    // 1. 先从 get_context_usage 拿到实测 200k
    const ctx = await s.context();
    expect(ctx?.windowTokens).toBe(200_000);
    expect(ctx?.windowSource).toBe('measured');

    // 2. 回合中 assistant 用量上报（只有目录/推断 1M）：不能覆盖已实测的 200k
    priv.turn = { id: 't1', interrupted: false, text: 'hi' };
    events.length = 0;
    priv.assistant(
      { message: { content: [] } },
      { requestId: 'r1', input: 60_000, output: 1_000, model: 'claude-opus-4-6', scope: 'main', at: Date.now() },
    );
    const afterAssistant = events.filter(e => e.kind === 'context');
    expect(afterAssistant).toHaveLength(1);
    expect((afterAssistant[0]!.data as EngineContextUsage).windowTokens).toBe(200_000);
    expect((afterAssistant[0]!.data as EngineContextUsage).windowSource).toBe('measured');

    // 3. 收到 result，modelUsage 键与 spec.model 不匹配（缺实测）：保持 200k 且不多发 context 事件
    events.length = 0;
    priv.result({
      subtype: 'success',
      is_error: false,
      result: 'done',
      modelUsage: { 'claude-opus-4-6-20260101': { contextWindow: 1_000_000 } },
    });
    expect(events.filter(e => e.kind === 'context')).toHaveLength(0);
    expect(priv.lastContext?.windowTokens).toBe(200_000);
    expect(priv.lastContext?.windowSource).toBe('measured');
  });

  it('项2：result() 缺实测窗口时即使 lastContext.windowTokens 为空也不以目录/推断值补发 context 事件', () => {
    const events: DriverEvent[] = [];
    const spec = fakeSpec('claude-opus-4-6');
    const s = new ClaudeSession(fakeCtx(), spec, e => events.push(e));
    const priv = s as unknown as {
      turn: { id: string; interrupted: boolean; text?: string };
      lastContext: EngineContextUsage | null;
      lastWindow: unknown;
      result(msg: Record<string, unknown>): void;
      armIdle(): void;
    };
    priv.armIdle = () => {};
    priv.turn = { id: 't2', interrupted: false, text: 'ok' };
    priv.lastContext = { usedTokens: 10_000, windowTokens: null, percent: null, estimated: true, asOf: Date.now() };
    priv.lastWindow = null;

    priv.result({
      subtype: 'success',
      is_error: false,
      result: 'done',
      modelUsage: { 'other-model-id': { contextWindow: 1_000_000 } },
    });
    expect(events.filter(e => e.kind === 'context')).toHaveLength(0);
    expect(priv.lastContext?.windowTokens).toBeNull();
  });

  it('项1：configure 切到不同模型时清空 lastWindow 与 lastContext，set_model 失败或切到同模型时不清，且 compact_boundary 不回写旧窗口', async () => {
    const events: DriverEvent[] = [];
    let failSetModel = false;
    let appliedModel = 'claude-opus-4-6';
    const cli = {
      request: async (op: string, params?: Record<string, unknown>) => {
        if (op === 'get_context_usage') return { totalTokens: 50_000, maxTokens: 200_000 };
        if (op === 'set_model') {
          if (failSetModel) throw new Error('set_model failed');
          appliedModel = String(params?.model ?? appliedModel);
          return {};
        }
        if (op === 'get_settings') return { applied: { model: appliedModel } };
        return {};
      },
      stop: async () => {},
    };
    const spec = fakeSpec('claude-opus-4-6');
    const s = new ClaudeSession(fakeCtx(), spec, e => events.push(e));
    const priv = s as unknown as {
      cli: typeof cli;
      models: EngineModel[];
      lastContext: EngineContextUsage | null;
      lastWindow: { tokens: number | null; source: string } | null;
      system(msg: Record<string, unknown>): void;
    };
    priv.cli = cli;
    priv.models = [
      { id: 'claude-opus-4-6', label: 'Opus', efforts: [], contextWindow: 1_000_000 },
      { id: 'claude-sonnet-4-6', label: 'Sonnet', efforts: [], contextWindow: 1_000_000 },
    ];

    // 先建立实测 200k 窗口
    await s.context();
    expect(priv.lastWindow?.tokens).toBe(200_000);
    expect(priv.lastContext?.windowTokens).toBe(200_000);

    // 1. 切到同一模型：不清
    await s.configure({ model: 'claude-opus-4-6' });
    expect(priv.lastWindow?.tokens).toBe(200_000);
    expect(priv.lastContext?.windowTokens).toBe(200_000);

    // 2. set_model 失败：不清
    failSetModel = true;
    const failed = await s.configure({ model: 'claude-sonnet-4-6' });
    expect(failed.model?.error).toBeDefined();
    expect(priv.lastWindow?.tokens).toBe(200_000);
    expect(priv.lastContext?.windowTokens).toBe(200_000);

    // 3. 正常切到不同模型：清空 lastWindow 和 lastContext
    failSetModel = false;
    const switched = await s.configure({ model: 'claude-sonnet-4-6' });
    expect(switched.model?.error).toBeUndefined();
    expect(switched.model?.actual).toBe('claude-sonnet-4-6');
    expect(priv.lastWindow).toBeNull();
    expect(priv.lastContext).toBeNull();

    // 4. 新一轮上报前收到 compact_boundary：不得把旧模型的 200k 写回
    events.length = 0;
    priv.system({ subtype: 'compact_boundary', compact_metadata: { post_tokens: 12_000 } });
    const ctxEv = events.find(e => e.kind === 'context')?.data as EngineContextUsage | undefined;
    expect(ctxEv?.windowTokens).toBeNull();
    expect(priv.lastWindow).toBeNull();
  });
});

describe('CodexSession：compactAt 与命令行参数一致且实测窗口不被后续缺失覆盖', () => {
  it('目录窗口与模型推断不同时，命令行 model_auto_compact_token_limit 等于上报的 compactAt', () => {
    const spec = fakeSpec('gpt-5.4'); // contextWindowOf('gpt-5.4') = 272_000
    const catalog: EngineModel[] = [{ id: 'gpt-5.4', label: 'GPT-5.4', efforts: [], contextWindow: 400_000 }];
    const cfg = configFor(spec, '');
    const events: DriverEvent[] = [];
    const s = new CodexSession(fakeCtx(), spec, e => events.push(e), {} as never, catalog, undefined, () => {});
    const expectedLimit = codexAutoCompactLimit('gpt-5.4');
    expect(expectedLimit).toBeDefined();
    expect(cfg.model_auto_compact_token_limit).toBe(expectedLimit);

    // 触发一次 contextUpdate，验证上报的 compactAt 与命令行参数完全一致
    const priv = s as unknown as { native: { kind: string; id: string }; tokens(u: Record<string, unknown>): void };
    priv.native = { kind: 'thread', id: 'thr-1' };
    priv.tokens({
      last: { totalTokens: 10_000, inputTokens: 8_000, outputTokens: 2_000 },
      total: { totalTokens: 10_000, inputTokens: 8_000, outputTokens: 2_000 },
      modelContextWindow: 272_000,
    });
    const ctxEvent = events.find(e => e.kind === 'context');
    expect((ctxEvent?.data as EngineContextUsage).compactAt).toBe(cfg.model_auto_compact_token_limit);
  });

  it('tokens() 先收到实测 modelContextWindow，后续缺失时保持实测不被目录/推断覆盖', () => {
    const spec = fakeSpec('gpt-5.4');
    const catalog: EngineModel[] = [{ id: 'gpt-5.4', label: 'GPT-5.4', efforts: [], contextWindow: 400_000 }];
    const events: DriverEvent[] = [];
    const s = new CodexSession(fakeCtx(), spec, e => events.push(e), {} as never, catalog, undefined, () => {});
    const priv = s as unknown as { native: { kind: string; id: string }; tokens(u: Record<string, unknown>): void };
    priv.native = { kind: 'thread', id: 'thr-1' };

    priv.tokens({
      last: { totalTokens: 20_000, inputTokens: 18_000, outputTokens: 2_000 },
      total: { totalTokens: 20_000, inputTokens: 18_000, outputTokens: 2_000 },
      modelContextWindow: 200_000,
    });
    priv.tokens({
      last: { totalTokens: 30_000, inputTokens: 25_000, outputTokens: 5_000 },
      total: { totalTokens: 30_000, inputTokens: 25_000, outputTokens: 5_000 },
    });
    const ctxEvents = events.filter(e => e.kind === 'context').map(e => e.data as EngineContextUsage);
    expect(ctxEvents).toHaveLength(2);
    expect(ctxEvents[0]!.windowTokens).toBe(200_000);
    expect(ctxEvents[1]!.windowTokens).toBe(200_000);
    expect(ctxEvents[1]!.windowSource).toBe('measured');
  });

  it('项3：rewind() 清空上下文时同步清空 lastWindow，后续缺实测时不残留回退前的实测窗口', async () => {
    const spec = fakeSpec('gpt-5.4');
    const catalog: EngineModel[] = [{ id: 'gpt-5.4', label: 'GPT-5.4', efforts: [], contextWindow: 400_000 }];
    const events: DriverEvent[] = [];
    const s = new CodexSession(fakeCtx(), spec, e => events.push(e), {} as never, catalog, undefined, () => {});
    const priv = s as unknown as {
      native: { kind: string; id: string };
      lease: { rpc: { call(m: string, p: unknown): Promise<Record<string, unknown>> } };
      point(at: unknown): Promise<{ target: string; previous: string }>;
      tokens(u: Record<string, unknown>): void;
    };
    priv.native = { kind: 'thread', id: 'thr-1' };
    priv.point = async () => ({ target: 'turn-1', previous: 'turn-0' });
    priv.lease = { rpc: { call: async () => ({ thread: { id: 'thr-1' } }) } };

    priv.tokens({
      last: { totalTokens: 20_000, inputTokens: 18_000, outputTokens: 2_000 },
      total: { totalTokens: 20_000, inputTokens: 18_000, outputTokens: 2_000 },
      modelContextWindow: 200_000,
    });
    await s.rewind({ dropTurns: 1 });
    events.length = 0;

    priv.tokens({
      last: { totalTokens: 5_000, inputTokens: 4_000, outputTokens: 1_000 },
      total: { totalTokens: 5_000, inputTokens: 4_000, outputTokens: 1_000 },
    });
    const ctx = events.find(e => e.kind === 'context')?.data as EngineContextUsage | undefined;
    expect(ctx?.windowTokens).toBe(400_000);
    expect(ctx?.windowSource).toBe('catalog');
  });
});

describe('AgySession / PiSession / AcpSession：低优先级不覆盖已有实测窗口', () => {
  it('AgySession：usage_update 先带实测 size，后续缺 size 时不回退覆盖为模型推断值', () => {
    const spec = fakeSpec('claude-opus-4-6'); // inferred = 1_000_000
    const events: DriverEvent[] = [];
    const s = new AgySession(fakeCtx(), spec, e => events.push(e), { cli: { command: 'agy' } }, () => {});
    const priv = s as unknown as {
      native: { kind: string; id: string };
      turn: { turnId: string; messages: unknown[] };
      meter: AgyUsageAdapter;
      watch(): void;
      settle(): void;
    };
    priv.native = { kind: 'session', id: 's1' };
    priv.turn = { turnId: 't1', messages: [] };
    priv.meter = new AgyUsageAdapter({ sessionId: 'acc-1:s1', model: 'claude-opus-4-6' });
    priv.watch = () => {};
    priv.settle = () => {};

    s.update('session/update', { sessionId: 's1', update: { sessionUpdate: 'usage_update', used: 40_000, size: 200_000 } });
    // 新一轮 meter 重置，且后续 usage_update 缺 size
    priv.meter = new AgyUsageAdapter({ sessionId: 'acc-1:s1', model: 'claude-opus-4-6' });
    s.update('session/update', { sessionId: 's1', update: { sessionUpdate: 'usage_update', used: 50_000, size: 0 } });

    const ctxEvents = events.filter(e => e.kind === 'context').map(e => e.data as EngineContextUsage);
    expect(ctxEvents).toHaveLength(2);
    expect(ctxEvents[0]!.windowTokens).toBe(200_000);
    expect(ctxEvents[1]!.windowTokens).toBe(200_000);
    expect(ctxEvents[1]!.windowSource).toBe('measured');
  });

  it('PiSession：context() 拿到实测窗口后，record() 不以目录/推断窗口覆盖', async () => {
    const spec = fakeSpec('claude-opus-4-6');
    const events: DriverEvent[] = [];
    const s = new PiSession(fakeCtx(), { command: 'pi' }, spec, e => events.push(e), '/tmp');
    const priv = s as unknown as {
      rpc: { request(op: string): Promise<Record<string, unknown>> };
      models: EngineModel[];
      record(u: Record<string, unknown>, mid?: string): void;
    };
    priv.models = [{ id: 'claude-opus-4-6', label: 'Opus', efforts: [], contextWindow: 1_000_000 }];
    priv.rpc = {
      request: async () => ({ contextUsage: { tokens: 30_000, contextWindow: 256_000 } }),
    };

    const ctx = await s.context();
    expect(ctx?.windowTokens).toBe(256_000);
    expect(ctx?.windowSource).toBe('measured');

    events.length = 0;
    priv.record({ input: 35_000, output: 1_000, cacheRead: 0, cacheWrite: 0 }, 'm1');
    const ctxEvent = events.find(e => e.kind === 'context')?.data as EngineContextUsage;
    expect(ctxEvent.windowTokens).toBe(256_000);
    expect(ctxEvent.windowSource).toBe('measured');
  });

  it('AcpSession：usage_update 先带实测 size，后续缺 size 时保持实测窗口不被目录/推断覆盖', () => {
    const spec = fakeSpec('claude-opus-4-6');
    const events: DriverEvent[] = [];
    const s = new AcpSession('codebuddy', fakeCtx(), { command: 'codebuddy' }, spec, e => events.push(e), '/tmp');
    const priv = s as unknown as {
      turn: { turnId: string; messages: unknown[] };
      models: EngineModel[];
      activity(): void;
      update(u: Record<string, unknown>): void;
    };
    priv.turn = { turnId: 't1', messages: [] };
    priv.models = [{ id: 'claude-opus-4-6', label: 'Opus', efforts: [], contextWindow: 1_000_000 }];
    priv.activity = () => {};

    priv.update({ sessionUpdate: 'usage_update', used: 20_000, size: 200_000 });
    priv.update({ sessionUpdate: 'usage_update', used: 30_000 });

    const ctxEvents = events.filter(e => e.kind === 'context').map(e => e.data as EngineContextUsage);
    expect(ctxEvents).toHaveLength(2);
    expect(ctxEvents[0]!.windowTokens).toBe(200_000);
    expect(ctxEvents[1]!.windowTokens).toBe(200_000);
    expect(ctxEvents[1]!.windowSource).toBe('measured');
  });

  it('项2：result() 中的 modelUsage.contextWindow 按 catalog 处理，不覆盖已有的实测 200k；无实测时按目录更新为 1M', async () => {
    // 场景 A：已有实测 200k 时，result() 给出 modelUsage 1M 不得覆盖实测 200k
    const spec1 = fakeSpec('claude-opus-4-6');
    const events1: DriverEvent[] = [];
    const s1 = new ClaudeSession(fakeCtx(), spec1, e => events1.push(e));
    const priv1 = s1 as unknown as {
      cli: { request(op: string, params?: unknown): Promise<Record<string, unknown>> };
      turn: { id: string; interrupted: boolean };
      models: EngineModel[];
      assistant(msg: Record<string, unknown>, usage: EngineUsage | null): void;
      result(msg: Record<string, unknown>): void;
    };
    priv1.models = [{ id: 'claude-opus-4-6', label: 'Opus', efforts: [], contextWindow: 400_000 }];
    priv1.cli = { request: async () => ({ totalTokens: 50_000, maxTokens: 200_000 }) };
    priv1.turn = { id: 't1', interrupted: false };

    await s1.context();
    priv1.assistant({ message: { content: [] } }, {
      requestId: 'r1', scope: 'main', at: Date.now(), model: 'claude-opus-4-6',
      input: 100_000, output: 1_000, cacheRead: 0, cacheWrite: 0,
    });
    priv1.result({ subtype: 'success', result: 'ok', modelUsage: { 'claude-opus-4-6': { contextWindow: 1_000_000 } } });
    const last1 = events1.filter(e => e.kind === 'context').at(-1)?.data as EngineContextUsage;
    expect(last1.windowTokens).toBe(200_000);
    expect(last1.windowSource).toBe('measured');

    // 场景 B：未收到实测窗口时，result() 给出 modelUsage 1M 按目录更新（与基线 12f2d5aa6 一致）
    const spec2 = fakeSpec('claude-opus-4-6');
    const events2: DriverEvent[] = [];
    const s2 = new ClaudeSession(fakeCtx(), spec2, e => events2.push(e));
    const priv2 = s2 as unknown as {
      turn: { id: string; interrupted: boolean };
      models: EngineModel[];
      assistant(msg: Record<string, unknown>, usage: EngineUsage | null): void;
      result(msg: Record<string, unknown>): void;
    };
    priv2.models = [{ id: 'claude-opus-4-6', label: 'Opus', efforts: [], contextWindow: 400_000 }];
    priv2.turn = { id: 't2', interrupted: false };
    priv2.assistant({ message: { content: [] } }, {
      requestId: 'r2', scope: 'main', at: Date.now(), model: 'claude-opus-4-6',
      input: 190_000, output: 0, cacheRead: 0, cacheWrite: 0,
    });
    priv2.result({ subtype: 'success', result: 'ok', modelUsage: { 'claude-opus-4-6': { contextWindow: 1_000_000 } } });
    const last2 = events2.filter(e => e.kind === 'context').at(-1)?.data as EngineContextUsage;
    expect(last2.windowTokens).toBe(1_000_000);
    expect(last2.windowSource).toBe('catalog');
  });

  it('项1：Claude 别名（sonnet/opus/opus[1m]）收到 CLI 完整名不误清实测窗口；主动换模型必清，换同一模型不清，重启 CLI 后仍正确', async () => {
    for (const [alias, full] of [
      ['sonnet', 'claude-sonnet-4-6'],
      ['opus', 'claude-opus-4-6'],
      ['opus[1m]', 'claude-opus-4-6[1m]'],
    ] as const) {
      const spec = fakeSpec(alias);
      const events: DriverEvent[] = [];
      const s = new ClaudeSession(fakeCtx(), spec, e => events.push(e));
      const priv = s as unknown as {
        cli: { request(op: string, params?: unknown): Promise<Record<string, unknown>> };
        models: EngineModel[];
        turn: { id: string; interrupted: boolean };
        lastContext: EngineContextUsage | null;
        lastWindow: { tokens: number | null; source: string } | null;
        assistant(msg: Record<string, unknown>, usage: EngineUsage | null): void;
        refreshSettings(clear?: boolean): Promise<unknown>;
      };
      priv.models = [
        { id: alias, label: alias, efforts: [], contextWindow: 400_000 },
        { id: full, label: full, efforts: [], contextWindow: 400_000 },
        { id: 'claude-haiku-4-5', label: 'Haiku', efforts: [], contextWindow: 200_000 },
      ];
      let reported: string = full;
      priv.cli = {
        request: async (op: string, params?: unknown) => {
          if (op === 'get_context_usage') return { totalTokens: 50_000, maxTokens: 200_000 };
          if (op === 'set_model') {
            const m = (params as { model?: string })?.model;
            if (m === 'claude-haiku-4-5') reported = 'claude-haiku-4-5';
            else reported = full;
            return {};
          }
          if (op === 'apply_flag_settings') return {};
          if (op === 'get_settings') return { applied: { model: reported, ultracode: false } };
          return {};
        },
      };
      priv.turn = { id: 't1', interrupted: false };

      await s.context();
      // 首次 get_settings 返回完整名，不应误清实测 200k
      await s.configure({ ultracode: false });
      expect(priv.lastContext?.windowTokens).toBe(200_000);
      expect(priv.lastWindow?.tokens).toBe(200_000);

      // 主动把别名换成同一模型的全名，也不清
      await s.configure({ model: full });
      expect(priv.lastContext?.windowTokens).toBe(200_000);
      expect(priv.lastWindow?.tokens).toBe(200_000);

      // 模拟重启 CLI 进程后再次 refreshSettings 返回同一模型，不清
      priv.cli = { ...priv.cli };
      await priv.refreshSettings();
      expect(priv.lastContext?.windowTokens).toBe(200_000);
      expect(priv.lastWindow?.tokens).toBe(200_000);

      // 主动切换到不同模型，必须清空
      await s.configure({ model: 'claude-haiku-4-5' });
      expect(priv.lastContext).toBeNull();
      expect(priv.lastWindow).toBeNull();
    }

    // 首次改模型时还没有收到过 CLI 报告（lastReportedModel === undefined）：请求的模型与原 spec.model 不同就清，相同不清
    const sFirst = new ClaudeSession(fakeCtx(), fakeSpec('sonnet'), () => {});
    const pFirst = sFirst as unknown as {
      cli: { request(op: string): Promise<Record<string, unknown>> };
      models: EngineModel[];
      lastContext: EngineContextUsage | null;
      lastWindow: { tokens: number | null; source: string } | null;
    };
    pFirst.models = [
      { id: 'sonnet', label: 'Sonnet', efforts: [], contextWindow: 400_000 },
      { id: 'opus', label: 'Opus', efforts: [], contextWindow: 1_000_000 },
    ];
    pFirst.cli = {
      request: async (op: string) => {
        if (op === 'get_context_usage') return { totalTokens: 50_000, maxTokens: 200_000 };
        if (op === 'get_settings') return { applied: { model: 'claude-sonnet-4-6' } };
        return {};
      },
    };
    await sFirst.context();
    await sFirst.configure({ model: 'sonnet' });
    expect(pFirst.lastWindow?.tokens).toBe(200_000);

    const sFirstDiff = new ClaudeSession(fakeCtx(), fakeSpec('sonnet'), () => {});
    const pFirstDiff = sFirstDiff as unknown as typeof pFirst;
    pFirstDiff.models = pFirst.models;
    pFirstDiff.cli = {
      request: async (op: string) => {
        if (op === 'get_context_usage') return { totalTokens: 50_000, maxTokens: 200_000 };
        if (op === 'get_settings') return { applied: { model: 'claude-opus-4-6' } };
        return {};
      },
    };
    await sFirstDiff.context();
    await sFirstDiff.configure({ model: 'opus' });
    expect(pFirstDiff.lastWindow).toBeNull();
    expect(pFirstDiff.lastContext).toBeNull();
  });

  it('项3：ACP 切换模型后不再读到旧窗口、百分比与 compactAt；CodeBuddy 续接重设同一模型不清', async () => {
    for (const type of ['dsh', 'codebuddy', 'kirocli'] as const) {
      const spec = fakeSpec('claude-opus-4-6');
      const events: DriverEvent[] = [];
      const s = new AcpSession(type, fakeCtx(), { command: type }, spec, e => events.push(e), '/tmp');
      const priv = s as unknown as {
        turn?: { turnId: string; messages: unknown[] };
        models: EngineModel[];
        rpc: { request(m: string, p?: unknown): Promise<Record<string, unknown>> };
        windows?: { learn(): void; get(m: string): number | undefined };
        compactAt?: number;
        activity(): void;
        set(k: string, v: string): Promise<void>;
        update(u: Record<string, unknown>): void;
      };
      priv.turn = { turnId: 't1', messages: [] };
      priv.models = [
        { id: 'claude-opus-4-6', label: 'Opus', efforts: [], contextWindow: 400_000 },
        { id: 'new-with-catalog', label: 'NewCat', efforts: [], contextWindow: 500_000 },
        { id: 'unknown-model', label: 'Unknown', efforts: [] },
      ];
      priv.activity = () => {};
      priv.rpc = { request: async () => ({}) };
      priv.set = async () => {};
      priv.windows = { learn: () => {}, get: (m: string) => (m === 'claude-opus-4-6' ? 200_000 : undefined) };

      if (type === 'kirocli') {
        priv.update({
          sessionUpdate: '_kiro',
          _meta: { kiro: { kind: 'context_usage', usagePercentage: 25, breakdown: { a: { tokens: 50_000, percent: 25 } } } },
        });
      } else {
        priv.update({ sessionUpdate: 'usage_update', used: 50_000, size: 200_000 });
        if (type === 'dsh') priv.compactAt = 150_000;
      }
      expect((await s.context())?.windowTokens).toBe(200_000);

      // 同模型重设（尤其 CodeBuddy 续接）：不清空窗口和 compactAt
      priv.turn = undefined;
      await s.apply({ model: 'claude-opus-4-6' });
      expect((await s.context())?.windowTokens).toBe(200_000);
      if (type === 'kirocli') expect(priv.compactAt).toBe(160_000);
      if (type === 'dsh') expect(priv.compactAt).toBe(150_000);

      // 切换到有目录的新模型：旧实测 200k 和旧 compactAt 清空
      await s.apply({ model: 'new-with-catalog' });
      const afterCat = await s.context();
      expect(priv.compactAt).toBeUndefined();
      expect(afterCat?.compactAt).toBeUndefined();
      if (type === 'kirocli') {
        expect(afterCat?.windowTokens).toBeNull();
        expect(afterCat?.percent).toBeNull();
      } else {
        expect(afterCat?.windowTokens).toBe(500_000);
        expect(afterCat?.windowSource).toBe('catalog');
        expect(afterCat?.percent).toBe(10);
      }

      // 切换到无目录无推断的未知模型：窗口与百分比均为 null
      await s.apply({ model: 'unknown-model' });
      const afterUnknown = await s.context();
      expect(afterUnknown?.windowTokens).toBeNull();
      expect(afterUnknown?.percent).toBeNull();
      expect(afterUnknown?.compactAt).toBeUndefined();
    }
  });

  it('项3（dsh plugin.ts）：按“服务商+模型+压缩线”判断重报，两模型压缩线相同时仍重新上报', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'cosyee-dsh-plugin-'));
    try {
      await pluginEntries(dir, { pipe: 'test-pipe', shaping: false });
      const code = await readFile(path.join(dir, 'cosyee.dsh-compact-limit.mjs'), 'utf8');
      const reported: Array<{ event: string; data: unknown }> = [];
      const body = code
        .replace(/^import \{ report \} from .*$/m, '')
        .replace(/^export const /gm, 'const ')
        .replace(/^export function apply/m, 'function apply') + '\nreturn { apply };';
      const mod = new Function('report', body)((event: string, data: unknown) => reported.push({ event, data })) as {
        apply(ctx: unknown): void;
      };
      let handler: ((session: unknown, event: unknown) => void) | undefined;
      mod.apply({
        compaction: { config: { thresholdRatio: 0.8, headroomTokens: 10_000 } },
        llm: {
          resolveModelInfo: async () => ({ context: { contextWindow: 200_000 }, defaultMaxTokens: 10_000 }),
        },
        on: (_ev: string, fn: (session: unknown, event: unknown) => void) => { handler = fn; },
      });
      const makeSession = (provider: string, model: string) => ({
        requestHeader: () => ({ config: { provider, model } }),
      });
      handler!(makeSession('deepseek-official', 'model-a'), { type: 'assistant/message' });
      await new Promise(r => setTimeout(r, 20));
      // 同一服务商、同一模型、同一压缩线：不重复上报
      handler!(makeSession('deepseek-official', 'model-a'), { type: 'assistant/message' });
      await new Promise(r => setTimeout(r, 20));
      // 切换到另一模型，压缩线数值相同（160_000）：必须重新上报
      handler!(makeSession('deepseek-official', 'model-b'), { type: 'assistant/message' });
      await new Promise(r => setTimeout(r, 20));
      // 切换到另一服务商，模型名和压缩线相同：必须重新上报
      handler!(makeSession('deepseek-account', 'model-b'), { type: 'assistant/message' });
      await new Promise(r => setTimeout(r, 20));

      expect(reported).toEqual([
        { event: 'limit', data: { compactAt: 160_000 } },
        { event: 'limit', data: { compactAt: 160_000 } },
        { event: 'limit', data: { compactAt: 160_000 } },
      ]);
    } finally {
      // 按安全规则保留临时目录或仅在测试内清理系统临时目录；此处使用 fs.rm 清理本用例建的 tmp 子目录
      const { rm } = await import('node:fs/promises');
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('项3（运行层 lastContext 与 resetContext）：模型切换后不再沿用旧 windowTokens 与 compactAt', async () => {
    const { configure } = await import('../runtime/operations.js');
    const published: Array<{ kind: string; data: unknown }> = [];
    let savedLastContext: EngineContextUsage | undefined = {
      usedTokens: 50_000,
      windowTokens: 200_000,
      percent: 25,
      estimated: true,
      compactAt: 150_000,
      asOf: 1000,
    };
    const fakeSession = {
      record: {
        revision: 1,
        model: 'old-model',
        account: { accountId: 'acc-1', type: 'dsh' },
        cwd: os.tmpdir(),
        lastContext: savedLastContext as EngineContextUsage | undefined,
      },
      current: { context: savedLastContext as EngineContextUsage | undefined, turn: undefined },
      live: {
        configure: async () => ({ model: { effective: 'now', actual: 'new-model' } }),
      },
      busy: false,
      restart: false,
      engine: {
        has: () => false,
        models: async () => [{ id: 'old-model', efforts: [] }, { id: 'new-model', efforts: [] }],
      },
      registry: {
        placement: {
          driver: async () => ({
            account: { accountId: 'acc-1' },
            driver: { models: async () => [{ id: 'old-model', efforts: [] }, { id: 'new-model', efforts: [] }] },
          }),
        },
      },
      stream: {
        publish: (kind: string, data: unknown) => {
          published.push({ kind, data });
          if (kind === 'context') fakeSession.current.context = data as EngineContextUsage;
        },
      },
      saveConfiguration: (_r: unknown, fn: (saved: { revision: number; model?: string }) => void) => {
        fn(fakeSession.record);
      },
      changed: () => {},
      // 复用真实 Session.prototype.syncModelContext / resetContext
      saveContext() {
        savedLastContext = fakeSession.current.context;
        fakeSession.record.lastContext = savedLastContext;
      },
    };
    const { Session } = await import('../runtime/session.js');
    (fakeSession as Record<string, unknown>).syncModelContext = Session.prototype.syncModelContext;
    (fakeSession as Record<string, unknown>).resetContext = Session.prototype.resetContext;

    await configure(fakeSession as never, { model: 'new-model' });
    expect(fakeSession.current.context?.windowTokens).toBeNull();
    expect(fakeSession.current.context?.percent).toBeNull();
    expect(fakeSession.current.context?.compactAt).toBeUndefined();
    expect(fakeSession.record.lastContext?.windowTokens).toBeNull();
    expect(fakeSession.record.lastContext?.compactAt).toBeUndefined();

    // 随后 resetContext() 也不得复活旧 windowTokens 或旧 compactAt
    (fakeSession as unknown as { resetContext(n?: number | null): void }).resetContext(10_000);
    expect(fakeSession.current.context?.windowTokens).toBeNull();
    expect(fakeSession.current.context?.compactAt).toBeUndefined();
  });
});
