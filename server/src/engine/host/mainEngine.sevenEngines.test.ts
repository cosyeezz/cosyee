import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createEngineSessionState,
  type EngineContextUsage,
  type EngineEvent,
  type EngineModel,
  type EngineSessionInfo,
  type EngineSessionState,
  type EngineType,
  type EngineUsage,
  type MainEngineId,
} from '@cosyee/shared';
import type { DriverContext, DriverEvent, DriverStart } from '../contract.js';
import { testDriverStart } from '../testing/specFixture.js';
import { ClaudeSession } from '../adapters/claude/session.js';
import { CodexSession } from '../adapters/codex/driver.js';
import { AgySession } from '../adapters/agy/driver.js';
import { AgyUsage } from '../adapters/agy/usage.js';
import { PiSession } from '../adapters/pi/driver.js';
import { AcpSession } from '../adapters/acp/driver.js';
import { createV2MainEngine, type V2MainOptions } from './mainEngine.js';

type FakeEngineSession = Awaited<ReturnType<V2MainOptions['open']>>;

const MODEL = 'claude-opus-4-6';
const CODEX_MODEL = 'gpt-5.4';
const CATALOG_400K = (id: string): EngineModel[] => [
  { id, label: id, efforts: [], contextWindow: 400_000 },
  { id: 'new-model-500k', label: 'New500k', efforts: [], contextWindow: 500_000 },
  { id: 'unknown-model', label: 'Unknown', efforts: [] },
];

function fakeCtx(): DriverContext {
  return {
    machine: 'local',
    host: { call: async () => undefined },
  } as unknown as DriverContext;
}

function fakeSpec(engine: EngineType, model: string): DriverStart {
  return testDriverStart(engine, {
    sessionId: `sess-7e-${randomUUID()}`,
    kind: 'chat',
    cwd: os.tmpdir(),
    model,
    account: { accountId: 'acc-1', home: os.tmpdir(), env: {} },
    resources: { revision: '1', tools: { disable: [], disableCategories: [] }, cosyeeTools: [], mcp: [], skills: [] },
    systemPrompt: '',
  });
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

/**
 * 把真实适配器产生的 DriverEvent('context') 接到真实 createV2MainEngine → Compaction 链路。
 */
async function mountThroughMainEngine(engine: MainEngineId, model: string) {
  const sessionId = `sess-7e-${engine}-${randomUUID()}`;
  let seq = 0;
  const queue: EngineEvent[] = [];
  let ended: unknown[] = [];
  let wake: (() => void) | undefined;
  let closed = false;
  let compactCalls = 0;
  let processed = 0;
  const flush = async () => {
    const target = seq;
    await vi.waitFor(() => expect(processed).toBeGreaterThanOrEqual(target), { interval: 5, timeout: 2000 });
  };
  const hostContexts: EngineContextUsage[] = [];
  const rawContexts: EngineContextUsage[] = [];

  const push = (ev: Omit<EngineEvent, 'seq' | 'ts' | 'sessionId'>) => {
    queue.push({ ...ev, seq: ++seq, ts: Date.now(), sessionId } as EngineEvent);
    wake?.();
    wake = undefined;
  };
  const emit = (e: DriverEvent) => {
    if (e.kind === 'context') {
      rawContexts.push(e.data);
      push({ kind: 'context', data: e.data } as never);
    }
  };

  const info = {
    sessionId,
    account: { accountId: 'acc-1', type: engine },
    cwd: os.tmpdir(),
    status: 'idle',
    capabilities: { compact: true },
  } as unknown as EngineSessionInfo;

  const session = {
    sessionId,
    state: (): EngineSessionState => createEngineSessionState(),
    info: async () => info,
    history: async () => ({ entries: [], range: { startLine: 1, endLine: 0 }, totalLines: 0 }),
    messages: async () => ({ items: [], nextCursor: undefined }),
    events: async function* (_after?: number, opts?: { signal?: AbortSignal }) {
      while (!closed && !opts?.signal?.aborted) {
        if (!queue.length) {
          await new Promise<void>(resolve => {
            wake = resolve;
            opts?.signal?.addEventListener('abort', () => resolve(), { once: true });
          });
          continue;
        }
        const event = queue.shift()!;
        yield event;
        processed = event.seq;
      }
    },
    send: async () => ({ state: 'started' as const, turnId: 't1', messageId: 'm1' }),
    invoke: async (cap: string, op: string) => {
      if (cap === 'compact' && op === 'start') compactCalls++;
      return {};
    },
    configure: async () => ({}),
    interrupt: async () => false,
    reply: async () => ({ ok: true }),
    close: async () => { closed = true; wake?.(); },
  } as unknown as FakeEngineSession;

  const main = createV2MainEngine({
    engine,
    accountId: 'acc-1',
    open: async () => session,
    nativeId: () => undefined,
    onContext: u => hostContexts.push(u),
    compactAllowed: () => true,
    init: {
      sessionId,
      cwd: os.tmpdir(),
      config: { model, effort: 'low' },
      hooks: {
        onStatus: () => {},
        onEvent: () => {},
        onSettings: () => {},
        onTurnEnd: (info: { turnEvents: unknown[] }) => { ended = info.turnEvents; },
        onExit: () => {},
      },
    } as never,
  });
  cleanups.push(async () => { closed = true; wake?.(); main.shutdown(); });

  void main.loadSession?.();
  push({ kind: 'snapshot', data: { state: createEngineSessionState(), turnMessages: [] } } as never);
  push({ kind: 'turn.start', turnId: 't0', data: { turnId: 't0', messageIds: ['m0'], startedBy: 'message', startedAt: Date.now() } } as never);
  push({ kind: 'turn.end', turnId: 't0', data: { outcome: 'ok' } } as never);
  await flush();

  return {
    emit,
    rawContexts,
    hostContexts,
    push, ended: () => ended, snapshot: () => main.snapshot(),
    getCompactCalls: () => compactCalls,
    flush,
  };
}

it('快照接实时事件越过十万条，快照和结束回调都只保留有序尾部', async () => {
  const h = await mountThroughMainEngine('claude', MODEL);
  const turn = { turnId: 'long', messageIds: ['m'], startedBy: 'message', startedAt: Date.now() };
  const turnMessages = Array.from({ length: 100001 }, (_, n) => ({ type: 'stream_event', n }));
  h.push({ kind: 'snapshot', data: { state: { ...createEngineSessionState(), turn }, turnMessages } } as never);
  const last = { type: 'assistant', message: { id: 'last', content: [{ type: 'text', text: '正文' }] } };
  h.push({ kind: 'message', turnId: 'long', data: last } as never);
  await h.flush();
  const events = h.snapshot().events;
  h.push({ kind: 'turn.end', turnId: 'long', data: { outcome: 'ok' } } as never);
  await h.flush();
  for (const rows of [events, h.ended()]) {
    expect(rows).toHaveLength(100000);
    expect(rows[0]).toEqual(turnMessages[2]);
    expect(rows.at(-1)).toEqual(last);
  }
});

describe('七引擎上下文窗口与压缩触发真实链路对照（项5：真实适配器 → mainEngine → Compaction）', () => {
  it('Claude：首次实测 / 实测后不带窗口 / 只有目录 / 换模型后', async () => {
    // 1. 首次实测 200k（基线 12f2d5aa6：window=200000, 触发线=180000）
    // 2. 实测后 assistant 不带窗口（基线退回目录 400k 触发线 360000；现在保持实测 200k，触发线 180000：179999 不触发，180000 触发）
    const h1 = await mountThroughMainEngine('claude', MODEL);
    const s1 = new ClaudeSession(fakeCtx(), fakeSpec('claude', MODEL), h1.emit);
    const p1 = s1 as unknown as {
      cli: { request(op: string): Promise<Record<string, unknown>> };
      models: EngineModel[];
      turn: { id: string; interrupted: boolean };
      lastContext: EngineContextUsage | null;
      lastWindow: { tokens: number | null; source: string } | null;
      assistant(msg: Record<string, unknown>, usage: EngineUsage | null): void;
    };
    p1.models = CATALOG_400K(MODEL);
    p1.cli = {
      request: async (op: string) => {
        if (op === 'get_context_usage') return { totalTokens: 50_000, maxTokens: 200_000 };
        if (op === 'get_settings') return { applied: { model: 'new-model-500k' } };
        return {};
      },
    };
    p1.turn = { id: 't1', interrupted: false };

    const first = await s1.context();
    expect(first).toMatchObject({ windowTokens: 200_000, windowSource: 'measured', percent: 25 });

    // 触发线前一个 token（179999）：不触发
    p1.assistant({ message: { content: [] } }, { requestId: 'r1', scope: 'main', at: 1, model: MODEL, input: 179_999, output: 0, cacheRead: 0, cacheWrite: 0 });
    await h1.flush();
    expect(h1.rawContexts.at(-1)).toMatchObject({ windowTokens: 200_000, windowSource: 'measured' });
    expect(h1.rawContexts.at(-1)!.percent).toBeCloseTo(89.9995, 3);
    expect(h1.getCompactCalls()).toBe(0);

    // 到触发线（180000）：触发
    p1.assistant({ message: { content: [] } }, { requestId: 'r2', scope: 'main', at: 2, model: MODEL, input: 180_000, output: 0, cacheRead: 0, cacheWrite: 0 });
    await h1.flush();
    expect(h1.rawContexts.at(-1)).toMatchObject({ windowTokens: 200_000, windowSource: 'measured', percent: 90 });
    expect(h1.getCompactCalls()).toBe(1);

    // 4. 换模型后：清旧实测，按新模型目录（500k）发一次 context（保留已知用量 180k）
    await s1.configure({ model: 'new-model-500k' });
    expect(p1.lastWindow).toEqual({ tokens: 500_000, source: 'catalog' });
    expect(p1.lastContext).toMatchObject({ usedTokens: 180_000, windowTokens: 500_000, windowSource: 'catalog' });

    // 3. 只有目录 400k（基线 12f2d5aa6：window=400000, 触发线=360000；359999 不触发，360000 触发）
    const hCat = await mountThroughMainEngine('claude', MODEL);
    const sCat = new ClaudeSession(fakeCtx(), fakeSpec('claude', MODEL), hCat.emit);
    const pCat = sCat as unknown as typeof p1;
    pCat.models = CATALOG_400K(MODEL);
    pCat.turn = { id: 't1', interrupted: false };
    pCat.assistant({ message: { content: [] } }, { requestId: 'c1', scope: 'main', at: 1, model: MODEL, input: 359_999, output: 0, cacheRead: 0, cacheWrite: 0 });
    await hCat.flush();
    expect(hCat.rawContexts.at(-1)).toMatchObject({ windowTokens: 400_000, windowSource: 'catalog' });
    expect(hCat.getCompactCalls()).toBe(0);
    pCat.assistant({ message: { content: [] } }, { requestId: 'c2', scope: 'main', at: 2, model: MODEL, input: 360_000, output: 0, cacheRead: 0, cacheWrite: 0 });
    await hCat.flush();
    expect(hCat.rawContexts.at(-1)).toMatchObject({ windowTokens: 400_000, windowSource: 'catalog', percent: 90 });
    expect(hCat.getCompactCalls()).toBe(1);
  });

  it('Codex：首次实测 / 实测后不带窗口 / 只有目录（仅展示不触发）/ 换模型后', async () => {
    // 1 & 2. 首次实测 200k（基线：window=200000, compactAt=945000, 触发线=180000）；
    // 实测后缺 modelContextWindow（基线为 null 不触发；现在保持实测 200k，触发线=180000）
    const h1 = await mountThroughMainEngine('codex', CODEX_MODEL);
    const s1 = new CodexSession(fakeCtx(), fakeSpec('codex', CODEX_MODEL), h1.emit, {} as never, CATALOG_400K(CODEX_MODEL), undefined, () => {});
    const p1 = s1 as unknown as {
      native: { kind: string; id: string };
      tokens(u: Record<string, unknown>): void;
      lastWindow: { tokens: number | null; source: string } | null;
    };
    p1.native = { kind: 'thread', id: 'thr-1' };
    p1.tokens({ last: { totalTokens: 50_000, inputTokens: 50_000, outputTokens: 0 }, total: { totalTokens: 50_000, inputTokens: 50_000, outputTokens: 0 }, modelContextWindow: 200_000 });
    await h1.flush();
    expect(h1.rawContexts.at(-1)).toMatchObject({ windowTokens: 200_000, windowSource: 'measured', percent: 25, compactAt: 945_000 });
    expect(h1.getCompactCalls()).toBe(0);

    // 实测后不带窗口：179999 不触发，180000 触发
    p1.tokens({ last: { totalTokens: 179_999, inputTokens: 179_999, outputTokens: 0 }, total: { totalTokens: 179_999, inputTokens: 179_999, outputTokens: 0 } });
    await h1.flush();
    expect(h1.rawContexts.at(-1)).toMatchObject({ windowTokens: 200_000, windowSource: 'measured' });
    expect(h1.getCompactCalls()).toBe(0);

    p1.tokens({ last: { totalTokens: 180_000, inputTokens: 180_000, outputTokens: 0 }, total: { totalTokens: 180_000, inputTokens: 180_000, outputTokens: 0 } });
    await h1.flush();
    expect(h1.rawContexts.at(-1)).toMatchObject({ windowTokens: 200_000, windowSource: 'measured', percent: 90 });
    expect(h1.getCompactCalls()).toBe(1);

    // 4. 换模型后（Codex 在下一轮 prompt 生效）：旧实测窗口清零
    await s1.configure({ model: 'new-model-500k' });
    (p1 as unknown as {
      lease: { rpc: { call(m: string, p?: unknown): Promise<Record<string, unknown>> } };
      history: { turn(id: string): void };
      reminders(): Promise<string[]>;
    }).lease = { rpc: { call: async () => ({ turn: { id: 't2' } }) } };
    (p1 as unknown as { history: { turn(id: string): void } }).history = { turn: () => {} };
    (p1 as unknown as { reminders(): Promise<string[]> }).reminders = async () => [];
    await s1.prompt({ turnId: 't2', messages: [{ messageId: 'm2', source: 'user', content: [{ type: 'text', text: 'hi' }] }] });
    expect(p1.lastWindow).toEqual({ tokens: 500_000, source: 'catalog' });

    // 3. 只有目录 400k（基线：window=null 不触发；现在展示 400k catalog，但 mainEngine 不触发 onContext 与自动压缩）
    const hCat = await mountThroughMainEngine('codex', CODEX_MODEL);
    const sCat = new CodexSession(fakeCtx(), fakeSpec('codex', CODEX_MODEL), hCat.emit, {} as never, CATALOG_400K(CODEX_MODEL), undefined, () => {});
    const pCat = sCat as unknown as typeof p1;
    pCat.native = { kind: 'thread', id: 'thr-2' };
    pCat.tokens({ last: { totalTokens: 390_000, inputTokens: 390_000, outputTokens: 0 }, total: { totalTokens: 390_000, inputTokens: 390_000, outputTokens: 0 } });
    await hCat.flush();
    expect(hCat.rawContexts.at(-1)).toMatchObject({ windowTokens: 400_000, windowSource: 'catalog', percent: 97.5 });
    expect(hCat.hostContexts).toHaveLength(0);
    expect(hCat.getCompactCalls()).toBe(0);
  });

  it('Pi：首次实测 / 实测后不带窗口 / 只有目录 / 换模型后', async () => {
    // 1 & 2. 首次实测 200k -> 实测后 record 不带窗口保持 200k（基线退回目录 400k 触发线 360000；现在保持 200k 触发线 180000）
    const h1 = await mountThroughMainEngine('pi', MODEL);
    const s1 = new PiSession(fakeCtx(), { command: 'pi' }, fakeSpec('pi', MODEL), h1.emit, os.tmpdir());
    const p1 = s1 as unknown as {
      models: EngineModel[];
      rpc: { request(op: string, params?: unknown): Promise<Record<string, unknown>> };
      record(u: Record<string, unknown>, mid?: string): void;
      lastWindow: { tokens: number | null; source: string } | null;
    };
    p1.models = CATALOG_400K(MODEL);
    p1.rpc = { request: async () => ({ contextUsage: { tokens: 50_000, contextWindow: 200_000 } }) };

    const first = await s1.context();
    expect(first).toMatchObject({ windowTokens: 200_000, windowSource: 'measured', percent: 25 });

    p1.record({ input: 179_999, output: 0, cacheRead: 0, cacheWrite: 0 }, 'm1');
    await h1.flush();
    expect(h1.rawContexts.at(-1)).toMatchObject({ windowTokens: 200_000, windowSource: 'measured' });
    expect(h1.getCompactCalls()).toBe(0);

    p1.record({ input: 180_000, output: 0, cacheRead: 0, cacheWrite: 0 }, 'm2');
    await h1.flush();
    expect(h1.rawContexts.at(-1)).toMatchObject({ windowTokens: 200_000, windowSource: 'measured', percent: 90 });
    expect(h1.getCompactCalls()).toBe(1);

    // 4. 换模型后清空旧实测窗口（Pi 模型 id 为 provider/model 格式）
    p1.models = [
      ...CATALOG_400K(MODEL),
      { id: 'anthropic/new-model-500k', label: 'New500k', efforts: [], contextWindow: 500_000 },
    ];
    p1.rpc = {
      request: async (op: string) => {
        if (op === 'get_state') return { model: { provider: 'anthropic', id: 'new-model-500k' }, thinkingLevel: 'off' };
        return {};
      },
    };
    await s1.apply({ model: 'anthropic/new-model-500k' });
    expect(p1.lastWindow).toBeNull();

    // 3. 只有目录 400k（基线：window=400000, 触发线=360000）
    const hCat = await mountThroughMainEngine('pi', MODEL);
    const sCat = new PiSession(fakeCtx(), { command: 'pi' }, fakeSpec('pi', MODEL), hCat.emit, os.tmpdir());
    const pCat = sCat as unknown as typeof p1;
    pCat.models = CATALOG_400K(MODEL);
    pCat.record({ input: 359_999, output: 0, cacheRead: 0, cacheWrite: 0 }, 'c1');
    await hCat.flush();
    expect(hCat.rawContexts.at(-1)).toMatchObject({ windowTokens: 400_000, windowSource: 'catalog' });
    expect(hCat.getCompactCalls()).toBe(0);
    pCat.record({ input: 360_000, output: 0, cacheRead: 0, cacheWrite: 0 }, 'c2');
    await hCat.flush();
    expect(hCat.rawContexts.at(-1)).toMatchObject({ windowTokens: 400_000, windowSource: 'catalog', percent: 90 });
    expect(hCat.getCompactCalls()).toBe(1);
  });

  it('Agy：首次实测 / 实测后不带窗口 / 无实测走推断（基线即触发）/ 换模型后', async () => {
    // 1 & 2. 首次实测 200k（基线：window=200000, 触发线=180000）；实测后缺 size 仍保持 200k
    const h1 = await mountThroughMainEngine('agy', MODEL);
    const s1 = new AgySession(fakeCtx(), fakeSpec('agy', MODEL), h1.emit, { cli: { command: 'agy' } }, () => {});
    const p1 = s1 as unknown as {
      native: { kind: string; id: string };
      turn: { turnId: string; messages: unknown[] };
      meter: AgyUsage;
      lastWindow: { tokens: number | null; source: string } | null;
      watch(): void;
      settle(): void;
    };
    p1.native = { kind: 'session', id: 's1' };
    p1.turn = { turnId: 't1', messages: [] };
    p1.meter = new AgyUsage({ sessionId: 'acc-1:s1', model: MODEL });
    p1.watch = p1.settle = () => {};

    s1.update('session/update', { sessionId: 's1', update: { sessionUpdate: 'usage_update', used: 50_000, size: 200_000 } });
    await h1.flush();
    expect(h1.rawContexts.at(-1)).toMatchObject({ windowTokens: 200_000, windowSource: 'measured', percent: 25 });
    expect(h1.getCompactCalls()).toBe(0);

    // 显式零窗口是无效采样，不等于缺省；不能触发压缩。
    s1.update('session/update', { sessionId: 's1', update: { sessionUpdate: 'usage_update', used: 190_000, size: 0 } });
    await h1.flush();
    expect(h1.rawContexts.at(-1)).toMatchObject({ usedTokens: 50_000, percent: 25 });
    expect(h1.getCompactCalls()).toBe(0);

    // 实测后不带 size：179999 不触发，180000 触发
    p1.meter = new AgyUsage({ sessionId: 'acc-1:s1', model: MODEL });
    s1.update('session/update', { sessionId: 's1', update: { sessionUpdate: 'usage_update', used: 179_999 } });
    await h1.flush();
    expect(h1.rawContexts.at(-1)).toMatchObject({ windowTokens: 200_000, windowSource: 'measured' });
    expect(h1.getCompactCalls()).toBe(0);

    p1.meter = new AgyUsage({ sessionId: 'acc-1:s1', model: MODEL });
    s1.update('session/update', { sessionId: 's1', update: { sessionUpdate: 'usage_update', used: 180_000 } });
    await h1.flush();
    expect(h1.rawContexts.at(-1)).toMatchObject({ windowTokens: 200_000, windowSource: 'measured', percent: 90 });
    expect(h1.getCompactCalls()).toBe(1);

    // 4. 换模型后（Agy 在 sync() 下发 set_model 时生效）：清空旧实测窗口
    await s1.configure({ model: 'gemini-4-hydrogen' });
    (p1 as unknown as {
      rpc: { call(m: string, p?: unknown): Promise<Record<string, unknown>> };
      sync(force?: boolean): Promise<void>;
    }).rpc = { call: async () => ({}) };
    await (p1 as unknown as { sync(force?: boolean): Promise<void> }).sync();
    expect(p1.lastWindow).toEqual({ tokens: 1_000_000, source: 'inferred' });

    // 3. Agy 无实测且无目录，按模型名推断 1_000_000（gemini-4-hydrogen 基线：window=1000000, 触发线=900000）
    const hInf = await mountThroughMainEngine('agy', 'gemini-4-hydrogen');
    const sInf = new AgySession(fakeCtx(), fakeSpec('agy', 'gemini-4-hydrogen'), hInf.emit, { cli: { command: 'agy' } }, () => {});
    const pInf = sInf as unknown as typeof p1;
    pInf.native = { kind: 'session', id: 's2' };
    pInf.turn = { turnId: 't2', messages: [] };
    pInf.meter = new AgyUsage({ sessionId: 'acc-1:s2', model: 'gemini-4-hydrogen' });
    pInf.watch = pInf.settle = () => {};
    sInf.update('session/update', { sessionId: 's2', update: { sessionUpdate: 'usage_update', used: 899_999 } });
    await hInf.flush();
    expect(hInf.rawContexts.at(-1)).toMatchObject({ windowTokens: 1_000_000, windowSource: 'inferred' });
    expect(hInf.getCompactCalls()).toBe(0);
    sInf.update('session/update', { sessionId: 's2', update: { sessionUpdate: 'usage_update', used: 900_000 } });
    await hInf.flush();
    expect(hInf.rawContexts.at(-1)).toMatchObject({ windowTokens: 1_000_000, windowSource: 'inferred', percent: 90 });
    expect(hInf.getCompactCalls()).toBe(1);
  });

  for (const type of ['dsh', 'codebuddy'] as const) {
    it(`ACP (${type})：首次实测 / 实测后不带窗口 / 只有目录 / 换模型后`, async () => {
      // 1 & 2. 首次实测 200k -> 后续不带 size 保持 200k（基线退回目录 400k 触发线 360000；现在保持 200k 触发线 180000）
      const h1 = await mountThroughMainEngine(type, MODEL);
      const s1 = new AcpSession(type, fakeCtx(), { command: type }, fakeSpec(type, MODEL), h1.emit, os.tmpdir());
      const p1 = s1 as unknown as {
        turn?: { turnId: string; messages: unknown[] };
        models: EngineModel[];
        rpc: { request(m: string, p?: unknown): Promise<Record<string, unknown>> };
        activity(): void;
        set(k: string, v: string): Promise<void>;
        update(u: Record<string, unknown>): void;
      };
      p1.turn = { turnId: 't1', messages: [] };
      p1.models = CATALOG_400K(MODEL);
      p1.activity = () => {};
      p1.rpc = { request: async () => ({}) };
      p1.set = async () => {};

      p1.update({ sessionUpdate: 'usage_update', used: 50_000, size: 200_000 });
      await h1.flush();
      expect(h1.rawContexts.at(-1)).toMatchObject({ windowTokens: 200_000, windowSource: 'measured', percent: 25 });
      expect(h1.getCompactCalls()).toBe(0);

      p1.update({ sessionUpdate: 'usage_update', used: 179_999 });
      await h1.flush();
      expect(h1.rawContexts.at(-1)).toMatchObject({ windowTokens: 200_000, windowSource: 'measured' });
      expect(h1.getCompactCalls()).toBe(0);

      p1.update({ sessionUpdate: 'usage_update', used: 180_000 });
      await h1.flush();
      expect(h1.rawContexts.at(-1)).toMatchObject({ windowTokens: 200_000, windowSource: 'measured', percent: 90 });
      expect(h1.getCompactCalls()).toBe(1);

      // 4. 换模型后：不再读到旧 200k，按新模型目录 500k 解析
      p1.turn = undefined;
      await s1.apply({ model: 'new-model-500k' });
      await h1.flush();
      expect(await s1.context()).toMatchObject({ windowTokens: 500_000, windowSource: 'catalog', percent: 36 });

      // 3. 只有目录 400k（基线：window=400000, 触发线=360000）
      const hCat = await mountThroughMainEngine(type, MODEL);
      const sCat = new AcpSession(type, fakeCtx(), { command: type }, fakeSpec(type, MODEL), hCat.emit, os.tmpdir());
      const pCat = sCat as unknown as typeof p1;
      pCat.turn = { turnId: 't1', messages: [] };
      pCat.models = CATALOG_400K(MODEL);
      pCat.activity = () => {};
      pCat.update({ sessionUpdate: 'usage_update', used: 359_999 });
      await hCat.flush();
      expect(hCat.rawContexts.at(-1)).toMatchObject({ windowTokens: 400_000, windowSource: 'catalog' });
      expect(hCat.getCompactCalls()).toBe(0);
      pCat.update({ sessionUpdate: 'usage_update', used: 360_000 });
      await hCat.flush();
      expect(hCat.rawContexts.at(-1)).toMatchObject({ windowTokens: 400_000, windowSource: 'catalog', percent: 90 });
      expect(hCat.getCompactCalls()).toBe(1);
    });
  }

  it('ACP (kirocli)：首次实测 / 实测后不带 breakdown / 无缓存无 breakdown（未知）/ 换模型后', async () => {
    // 1 & 2. 首次实测 200k（breakdown 反推 200k，compactAt=160000，基线与现在触发线均为 152000 = 160000 * 0.95）
    const h1 = await mountThroughMainEngine('kirocli', MODEL);
    const s1 = new AcpSession('kirocli', fakeCtx(), { command: 'kirocli' }, fakeSpec('kirocli', MODEL), h1.emit, os.tmpdir());
    const p1 = s1 as unknown as {
      turn?: { turnId: string; messages: unknown[] };
      models: EngineModel[];
      windows?: { learn(m: string, w: number): void; get(m: string): number | undefined };
      compactAt?: number;
      activity(): void;
      set(k: string, v: string): Promise<void>;
      update(u: Record<string, unknown>): void;
    };
    const cache = new Map<string, number>();
    p1.turn = { turnId: 't1', messages: [] };
    p1.models = CATALOG_400K(MODEL);
    p1.activity = () => {};
    p1.set = async () => {};
    p1.windows = { learn: (m, w) => cache.set(m, w), get: m => cache.get(m) };

    p1.update({
      sessionUpdate: '_kiro',
      _meta: { kiro: { kind: 'context_usage', usagePercentage: 25, breakdown: { a: { tokens: 50_000, percent: 25 } } } },
    });
    await h1.flush();
    expect(h1.rawContexts.at(-1)).toMatchObject({ windowTokens: 200_000, windowSource: 'measured', percent: 25, compactAt: 160_000 });
    expect(h1.getCompactCalls()).toBe(0);

    // 实测后不带 breakdown：75.9995% -> Math.round(200000 * 0.759995) = 151_999 (阈值 152_000 - 1) 不触发；76% -> 152_000 触发
    p1.update({ sessionUpdate: '_kiro', _meta: { kiro: { kind: 'context_usage', usagePercentage: 75.9995 } } });
    await h1.flush();
    expect(h1.rawContexts.at(-1)).toMatchObject({ usedTokens: 151_999, windowTokens: 200_000, windowSource: 'measured', compactAt: 160_000 });
    expect(h1.getCompactCalls()).toBe(0);

    p1.update({ sessionUpdate: '_kiro', _meta: { kiro: { kind: 'context_usage', usagePercentage: 76 } } });
    await h1.flush();
    expect(h1.rawContexts.at(-1)).toMatchObject({ usedTokens: 152_000, windowTokens: 200_000, windowSource: 'measured', percent: 76, compactAt: 160_000 });
    expect(h1.getCompactCalls()).toBe(1);

    // 4. 换模型后：旧窗口与 compactAt 清空（新模型无缓存 -> 未知）
    p1.turn = undefined;
    await s1.apply({ model: 'new-model-500k' });
    await h1.flush();
    const afterSwitch = await s1.context();
    expect(afterSwitch?.windowTokens).toBeNull();
    expect(afterSwitch?.percent).toBeNull();
    expect(afterSwitch?.compactAt).toBeUndefined();

    // 3. 无 breakdown 且无缓存（即使目录有 400k，Kiro 基线与现在均不走目录推断，返回 null 且不触发压缩）
    const hEmpty = await mountThroughMainEngine('kirocli', MODEL);
    const sEmpty = new AcpSession('kirocli', fakeCtx(), { command: 'kirocli' }, fakeSpec('kirocli', MODEL), hEmpty.emit, os.tmpdir());
    const pEmpty = sEmpty as unknown as typeof p1;
    pEmpty.turn = { turnId: 't1', messages: [] };
    pEmpty.models = CATALOG_400K(MODEL);
    pEmpty.activity = () => {};
    pEmpty.windows = { learn: () => {}, get: () => undefined };
    pEmpty.update({ sessionUpdate: '_kiro', _meta: { kiro: { kind: 'context_usage', usagePercentage: 95 } } });
    await hEmpty.flush();
    expect(hEmpty.rawContexts.at(-1)).toMatchObject({ windowTokens: null, percent: 95 });
    expect(hEmpty.getCompactCalls()).toBe(0);
  });
});
