import { describe, expect, it } from 'vitest';
import { preferContextWindow, resolveContextWindow, type EngineContextUsage, type EngineModel } from '@cosyee/shared';
import type { DriverContext, DriverEvent, DriverStart } from '../contract.js';
import { ClaudeSession } from './claude/session.js';
import { CodexSession, codexAutoCompactLimit, configFor } from './codex/driver.js';
import { AgySession } from './agy/driver.js';
import { PiSession } from './pi/driver.js';
import { AcpSession } from './acp/driver.js';
import { AgyUsageAdapter } from './agy/usage.js';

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

    // 先收到实测 200k
    priv.tokens({
      last: { totalTokens: 20_000, inputTokens: 18_000, outputTokens: 2_000 },
      total: { totalTokens: 20_000, inputTokens: 18_000, outputTokens: 2_000 },
      modelContextWindow: 200_000,
    });
    await s.rewind({ dropTurns: 1 });
    events.length = 0;

    // 回退后收到缺 modelContextWindow 的 tokens：不再残留回退前的 200k，而是按目录 400k 解析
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

    // 先收到实测 200k
    priv.tokens({
      last: { totalTokens: 20_000, inputTokens: 18_000, outputTokens: 2_000 },
      total: { totalTokens: 20_000, inputTokens: 18_000, outputTokens: 2_000 },
      modelContextWindow: 200_000,
    });
    await s.rewind({ dropTurns: 1 });
    events.length = 0;

    // 回退后收到缺 modelContextWindow 的 tokens：不再残留回退前的 200k，而是按目录 400k 解析
    priv.tokens({
      last: { totalTokens: 5_000, inputTokens: 4_000, outputTokens: 1_000 },
      total: { totalTokens: 5_000, inputTokens: 4_000, outputTokens: 1_000 },
    });
    const ctx = events.find(e => e.kind === 'context')?.data as EngineContextUsage | undefined;
    expect(ctx?.windowTokens).toBe(400_000);
    expect(ctx?.windowSource).toBe('catalog');
  });
});
