import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import type { EngineContextUsage, EngineEvent, EngineSessionInfo, EngineSessionState } from '@cosyee/shared';
import { createEngineSessionState } from '@cosyee/shared';
import { createV2MainEngine, type V2MainOptions } from './mainEngine.js';

type MainEngineId = V2MainOptions['engine'];
type FakeEngineSession = Awaited<ReturnType<V2MainOptions['open']>>;

function createFakeSession(sessionId: string, engine: MainEngineId, onCompact: () => void) {
  let seq = 0;
  const queue: EngineEvent[] = [];
  let wake: (() => void) | undefined;
  let closed = false;
  const push = (ev: Omit<EngineEvent, 'seq' | 'ts' | 'sessionId'>) => {
    const full = { ...ev, seq: ++seq, ts: Date.now(), sessionId } as EngineEvent;
    queue.push(full);
    wake?.();
    wake = undefined;
  };
  const cwd = os.tmpdir();
  const info = {
    sessionId,
    account: { accountId: 'acc-1', type: engine },
    cwd,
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
        yield queue.shift()!;
      }
    },
    send: async () => ({ state: 'started' as const, turnId: 't1', messageId: 'm1' }),
    invoke: async (cap: string, op: string) => {
      if (cap === 'compact' && op === 'start') onCompact();
      return {};
    },
    configure: async () => ({}),
    interrupt: async () => false,
    reply: async () => ({ ok: true }),
    close: async () => { closed = true; wake?.(); },
  } as unknown as FakeEngineSession;

  return { session, push, close: () => { closed = true; wake?.(); } };
}

async function bootMain(engine: MainEngineId) {
  const sessionId = `sess-inferred-${randomUUID()}`;
  const contexts: EngineContextUsage[] = [];
  const statusErrors: string[] = [];
  let compactCalls = 0;
  const fake = createFakeSession(sessionId, engine, () => { compactCalls++; });
  const main = createV2MainEngine({
    engine,
    accountId: 'acc-1',
    open: async () => fake.session,
    nativeId: () => undefined,
    onContext: (u) => contexts.push(u),
    compactAllowed: () => true,
    init: {
      sessionId,
      cwd: os.tmpdir(),
      config: { model: engine === 'agy' ? 'gemini-4-hydrogen' : 'claude-opus-4-6', effort: 'low' },
      hooks: {
        onStatus: (_s: string, err?: string) => { if (err) statusErrors.push(err); },
        onEvent: () => {},
        onSettings: () => {},
        onTurnEnd: () => {},
        onExit: () => {},
      },
    } as never,
  });

  // 触发会话打开并让 ran = true（完成一个回合）
  void main.loadSession?.();
  fake.push({
    kind: 'snapshot',
    data: { state: createEngineSessionState(), turnMessages: [] },
  } as never);
  fake.push({ kind: 'turn.start', turnId: 't1', data: { turnId: 't1', messageIds: ['m1'], startedBy: 'message', startedAt: Date.now() } } as never);
  fake.push({ kind: 'turn.end', turnId: 't1', data: { outcome: 'ok' } } as never);
  await new Promise(r => setTimeout(r, 40));
  expect(statusErrors).toEqual([]);

  return {
    main,
    fake,
    contexts,
    getCompactCalls: () => compactCalls,
    async pushContext(ctx: Omit<EngineContextUsage, 'asOf'>) {
      fake.push({ kind: 'context', data: { ...ctx, asOf: Date.now() } } as never);
      await new Promise(r => setTimeout(r, 30));
    },
  };
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

describe('createV2MainEngine：推断窗口守卫（项7a）', () => {
  it('非 Agy 引擎收到 inferred 窗口时：不触发 onContext 也不触发自动压缩', async () => {
    const h = await bootMain('claude');
    cleanups.push(async () => { h.fake.close(); h.main.shutdown(); });

    await h.pushContext({
      usedTokens: 950_000,
      windowTokens: 1_000_000,
      percent: 95,
      estimated: true,
      compactAt: 800_000,
      windowSource: 'inferred',
    });
    expect(h.contexts).toHaveLength(0);
    expect(h.getCompactCalls()).toBe(0);
  });

  it('Agy 引擎收到 inferred 窗口时：仍触发 onContext 与自动压缩', async () => {
    const h = await bootMain('agy');
    cleanups.push(async () => { h.fake.close(); h.main.shutdown(); });

    await h.pushContext({
      usedTokens: 950_000,
      windowTokens: 1_000_000,
      percent: 95,
      estimated: true,
      compactAt: 800_000,
      windowSource: 'inferred',
    });
    expect(h.contexts).toHaveLength(1);
    expect(h.getCompactCalls()).toBe(1);
  });

  it('非 Agy 引擎收到 measured 或 catalog 窗口时：正常触发 onContext 与自动压缩', async () => {
    const hMeasured = await bootMain('claude');
    cleanups.push(async () => { hMeasured.fake.close(); hMeasured.main.shutdown(); });
    await hMeasured.pushContext({
      usedTokens: 190_000,
      windowTokens: 200_000,
      percent: 95,
      estimated: false,
      compactAt: 160_000,
      windowSource: 'measured',
    });
    expect(hMeasured.contexts).toHaveLength(1);
    expect(hMeasured.getCompactCalls()).toBe(1);

    const hCatalog = await bootMain('claude');
    cleanups.push(async () => { hCatalog.fake.close(); hCatalog.main.shutdown(); });
    await hCatalog.pushContext({
      usedTokens: 250_000,
      windowTokens: 272_000,
      percent: 92,
      estimated: false,
      compactAt: 200_000,
      windowSource: 'catalog',
    });
    expect(hCatalog.contexts).toHaveLength(1);
    expect(hCatalog.getCompactCalls()).toBe(1);
  });

  it('项4：Codex 引擎收到 catalog 窗口时仅用于展示，不触发 onContext 也不触发自动压缩；measured 正常触发', async () => {
    const h = await bootMain('codex');
    cleanups.push(async () => { h.fake.close(); h.main.shutdown(); });

    await h.pushContext({
      usedTokens: 390_000,
      windowTokens: 400_000,
      percent: 97.5,
      estimated: false,
      compactAt: 945_000,
      windowSource: 'catalog',
    });
    expect(h.contexts).toHaveLength(0);
    expect(h.getCompactCalls()).toBe(0);

    await h.pushContext({
      usedTokens: 190_000,
      windowTokens: 200_000,
      percent: 95,
      estimated: false,
      compactAt: 945_000,
      windowSource: 'measured',
    });
    expect(h.contexts).toHaveLength(1);
    expect(h.getCompactCalls()).toBe(1);
  });

  it('非 Agy 引擎收到 usedTokens 为 null（清空上下文）时：仍调用 onContext 清除旧值', async () => {
    const h = await bootMain('claude');
    cleanups.push(async () => { h.fake.close(); h.main.shutdown(); });

    await h.pushContext({
      usedTokens: null,
      windowTokens: null,
      percent: null,
      estimated: false,
      windowSource: 'inferred',
    });
    expect(h.contexts).toHaveLength(1);
    expect(h.contexts[0]!.usedTokens).toBeNull();
    expect(h.getCompactCalls()).toBe(0);
  });
});
