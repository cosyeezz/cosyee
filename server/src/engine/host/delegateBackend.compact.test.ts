import { getEventListeners } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CachePoint } from '@cosyee/shared';
import { BackendError, type BackendCompactOptions } from '../../delegate/backend.js';
import { classifyFailure } from '../../delegate/failure.js';
import { fault, type DriverEvent, type DriverSession, type DriverStart, type EngineAdapter } from '../contract.js';
import { fakeAdapter } from '../runtime/fake-adapter.js';
import { createHostTestRegistry } from '../runtime/testing.js';
import { createDelegateBackends, type GenericDelegateBackend } from './delegateBackend.js';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type CompactHook = (
  payload: { focus?: string },
  emit: (event: DriverEvent) => void,
  sessionId: string,
) => Promise<void> | void;

function setup(
  compact?: CompactHook,
  opts: { compactDisabledReason?: string; removeCompactCap?: boolean; closeWaitMs?: number } = {},
) {
  const f = fakeAdapter('local', true);
  const calls = {
    starts: [] as DriverStart[],
    compacts: [] as { focus?: string; sessionId: string }[],
    closes: 0,
  };
  const capabilities = opts.removeCompactCap
    ? f.adapter.capabilities.filter((item) => item.id !== 'compact')
    : opts.compactDisabledReason
      ? f.adapter.capabilities.map((item) =>
          item.id === 'compact' ? { ...item, disabledReason: opts.compactDisabledReason } : item)
      : f.adapter.capabilities;
  const adapter: EngineAdapter = {
    ...f.adapter,
    capabilities,
    async createDriver(ctx) {
      const driver = await f.adapter.createDriver(ctx);
      return {
        ...driver,
        async start(spec: DriverStart, emit: (event: DriverEvent) => void) {
          calls.starts.push(spec);
          const session = await driver.start(spec, emit);
          const wrapped: DriverSession = {
            ...session,
            ...(compact
              ? {
                  async compact(payload: { focus?: string }) {
                    calls.compacts.push({ ...(payload?.focus ? { focus: payload.focus } : {}), sessionId: spec.sessionId });
                    await compact(payload ?? {}, emit, spec.sessionId);
                  },
                }
              : {}),
            async close(o) {
              calls.closes++;
              await session.close(o);
            },
          };
          return wrapped;
        },
      };
    },
  };
  const registry = createHostTestRegistry([adapter]);
  const dir = createDelegateBackends(registry, opts.closeWaitMs === undefined ? {} : { closeWaitMs: opts.closeWaitMs });
  cleanups.push(async () => {
    dir.dispose();
    await registry.dispose();
  });
  return {
    f,
    registry,
    dir,
    calls,
    async backend(): Promise<GenericDelegateBackend> {
      const backend = await dir.get(f.type);
      if (!backend) throw new Error('没有找到默认后端');
      return backend;
    },
  };
}

async function newSession(backend: GenericDelegateBackend, f: ReturnType<typeof setup>['f']) {
  let sessionId = '';
  f.script([{ kind: 'text', text: '先建个会话' }, { kind: 'end' }]);
  const result = await backend.run({
    cwd: f.cwd,
    prompt: '建会话',
    signal: new AbortController().signal,
    onSession: (id) => { sessionId = id; },
  });
  expect(sessionId).toBeTruthy();
  return { sessionId, accountId: result.accountId! };
}

function compactOptions(
  f: ReturnType<typeof setup>['f'],
  sessionId: string,
  accountId: string,
  signal: AbortSignal,
  overrides: Partial<BackendCompactOptions> = {},
): BackendCompactOptions {
  return { cwd: f.cwd, sessionId, accountId, signal, ...overrides };
}

function tick(ms = 10) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function barrier() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  return { wait, release };
}

async function waitFor(check: () => boolean, ms = 1000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await tick(2);
  }
  throw new Error('等待超时');
}

describe('GenericDelegateBackend compact', () => {
  it('恢复空闲会话、调 compact.start、转发更新/用量/告警并返回压缩前后 token', async () => {
    let seenFocus: string | undefined;
    let seenSessionId = '';
    const ctx = setup((payload, emit, sessionId) => {
      seenFocus = payload.focus;
      seenSessionId = sessionId;
      emit({ kind: 'context', data: { usedTokens: 2000, windowTokens: 128000, percent: 1.56, estimated: false, asOf: 1 } });
      emit({ kind: 'compaction', data: { phase: 'running', trigger: 'manual', beforeTokens: 2000 } });
      emit({ kind: 'notice', data: { level: 'warn', code: 'compact', message: '压缩进度提示' } });
      emit({ kind: 'usage', data: {
        requestId: 'cmp-1', at: 10, scope: 'compaction', model: 'one',
        input: 100, output: 20, cacheRead: 50, cacheWrite: 10,
        amounts: [{ unit: 'credit', value: 2 }],
      } });
      emit({ kind: 'message', data: { type: 'assistant', message: {
        model: 'one', role: 'assistant', content: [{ type: 'text', text: '压缩摘要' }],
      } } });
      emit({ kind: 'compaction', data: { phase: 'done', trigger: 'manual', beforeTokens: 2000, afterTokens: 320 } });
    });
    const { f, calls } = ctx;
    const backend = await ctx.backend();
    const { sessionId, accountId } = await newSession(backend, f);

    const updates: unknown[] = [];
    const usages: { point: CachePoint; window: number | null }[] = [];
    const warns: string[] = [];
    const closesBefore = calls.closes;
    const result = await backend.compact(compactOptions(f, sessionId, accountId, new AbortController().signal, {
      instructions: '保留进度与路径',
      onUpdate: (u) => { updates.push(u); },
      onUsage: (point, window) => { usages.push({ point, window }); },
      onWarn: (message) => { warns.push(message); },
    }));

    expect(result).toEqual({ ok: true, before: 2000, after: 320 });
    expect(seenFocus).toBe('保留进度与路径');
    expect(seenSessionId).toBe(sessionId);
    expect(calls.compacts).toEqual([{ focus: '保留进度与路径', sessionId }]);
    expect(warns).toEqual(['压缩进度提示']);
    expect(usages).toEqual([{
      point: {
        id: 'cmp-1', turn: 0, input: 100, output: 20, create: 10, read: 50, rate: 31.25,
        at: 10, model: 'one', credits: 2,
      },
      window: 128000,
    }]);
    expect(updates).toContainEqual(expect.objectContaining({ sessionUpdate: 'agent_message_chunk' }));
    expect(updates).toContainEqual(expect.objectContaining({
      sessionUpdate: 'compact_boundary', trigger: 'manual', before: 2000, after: 320,
    }));
    expect(calls.closes - closesBefore).toBe(1);

    // 压缩后会话仍可续接
    f.script([{ kind: 'text', text: '压缩后继续' }, { kind: 'end' }]);
    const resumed = await backend.run({ cwd: f.cwd, prompt: '继续', sessionId, signal: new AbortController().signal });
    expect(resumed).toMatchObject({ response: '压缩后继续', sessionId, accountId });
  });

  it('instructions 为空时不带 focus；compaction failed 返回 ok:false 与 detail', async () => {
    const ctx = setup((payload, emit) => {
      expect(payload).toEqual({ operationId: expect.any(String) });
      emit({ kind: 'compaction', data: { phase: 'running', trigger: 'manual', beforeTokens: 900 } });
      emit({ kind: 'compaction', data: {
        phase: 'failed', trigger: 'manual', beforeTokens: 900, afterTokens: null,
        error: fault('INTERNAL', '摘要生成失败', { retryable: false }).error,
      } });
    });
    const { f } = ctx;
    const backend = await ctx.backend();
    const { sessionId, accountId } = await newSession(backend, f);
    const result = await backend.compact(compactOptions(f, sessionId, accountId, new AbortController().signal));
    expect(result).toEqual({ ok: false, detail: '摘要生成失败', before: 900 });
  });

  it('未声明 compact 或声明 disabledReason 时不调用引擎，直接返回 ok:false', async () => {
    const without = setup(undefined, { removeCompactCap: true });
    const backend1 = await without.backend();
    const s1 = await newSession(backend1, without.f);
    expect(await backend1.compact(compactOptions(without.f, s1.sessionId, s1.accountId, new AbortController().signal)))
      .toEqual({ ok: false, detail: '模拟驱动 不支持宿主压缩' });
    expect(without.calls.compacts).toHaveLength(0);

    const disabled = setup(undefined, { compactDisabledReason: '当前版本过低' });
    const backend2 = await disabled.backend();
    const s2 = await newSession(backend2, disabled.f);
    expect(await backend2.compact(compactOptions(disabled.f, s2.sessionId, s2.accountId, new AbortController().signal)))
      .toEqual({ ok: false, detail: '当前版本过低' });
    expect(disabled.calls.compacts).toHaveLength(0);
  });

  it('cwd 不一致、会话不存在、invoke 立即失败都返回 ok:false，不挂起', async () => {
    const mismatched = setup((_payload, emit) => {
      emit({ kind: 'compaction', data: { phase: 'done', trigger: 'manual' } });
    });
    const backend1 = await mismatched.backend();
    const s1 = await newSession(backend1, mismatched.f);
    expect(await backend1.compact(compactOptions(mismatched.f, s1.sessionId, s1.accountId,
      new AbortController().signal, { cwd: mismatched.f.cwd + '-other' })))
      .toEqual({ ok: false, detail: '委派续接目录不一致' });
    expect(mismatched.calls.compacts).toHaveLength(0);

    const missing = await backend1.compact(compactOptions(mismatched.f, 'missing-session', s1.accountId,
      new AbortController().signal));
    expect(missing.ok).toBe(false);
    expect(missing.detail).toBeTruthy();

    const rejecting = setup(() => {
      throw fault('UNSUPPORTED', '引擎拒绝压缩');
    });
    const backend2 = await rejecting.backend();
    const s2 = await newSession(backend2, rejecting.f);
    const failed = await backend2.compact(compactOptions(rejecting.f, s2.sessionId, s2.accountId,
      new AbortController().signal));
    expect(failed).toEqual({ ok: false, detail: '引擎拒绝压缩' });
  });

  it('已取消或压缩中 abort 抛 BackendError 已取消，并清理会话与监听', async () => {
    let entered!: () => void;
    const enteredP = new Promise<void>((resolve) => { entered = resolve; });
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const ctx = setup(async (_payload, emit) => {
      emit({ kind: 'compaction', data: { phase: 'running', trigger: 'manual' } });
      entered();
      await held;
      emit({ kind: 'compaction', data: { phase: 'done', trigger: 'manual' } });
    });
    const { f } = ctx;
    const backend = await ctx.backend();
    const { sessionId, accountId } = await newSession(backend, f);

    const preAborted = new AbortController();
    preAborted.abort();
    const preError = await backend.compact(compactOptions(f, sessionId, accountId, preAborted.signal))
      .catch((error) => error);
    expect(preError).toBeInstanceOf(BackendError);
    expect((preError as BackendError).message).toBe('已取消');

    const ac = new AbortController();
    const closesBefore = ctx.calls.closes;
    const pending = backend.compact(compactOptions(f, sessionId, accountId, ac.signal));
    await enteredP;
    ac.abort();
    const error = await pending.catch((e) => e);
    expect(error).toBeInstanceOf(BackendError);
    expect((error as BackendError).message).toBe('已取消');
    expect((error as BackendError).sessionId).toBe(sessionId);
    expect((error as BackendError).accountId).toBe(accountId);
    release();
    await waitFor(() => ctx.calls.closes > closesBefore);
    expect(ctx.calls.closes - closesBefore).toBe(1);
  });

  it('compact.start 已返回但没有任何 compaction 事件，5 分钟后立即超时且不等待 close', async () => {
    let entered!: () => void;
    const enteredP = new Promise<void>((resolve) => { entered = resolve; });
    const ctx = setup(() => { entered(); });
    const backend = await ctx.backend();
    const { sessionId, accountId } = await newSession(backend, ctx.f);
    const held = ctx.f.holdClose(sessionId);
    const closesBefore = ctx.calls.closes;
    const ac = new AbortController();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const pending = backend.compact(compactOptions(ctx.f, sessionId, accountId, ac.signal));
    try {
      await enteredP;
      await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
      expect(await Promise.race([pending, '等待中'])).toBe('等待中');
      await vi.advanceTimersByTimeAsync(1);
      expect(await Promise.race([pending, '等待中'])).toEqual({ ok: false, detail: '上下文压缩超时' });
      await held.entered;
      expect(ctx.calls.closes - closesBefore).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      ac.abort();
      vi.useRealTimers();
      held.release();
      await pending.catch(() => {});
    }
  });

  it.each<[string, CompactHook]>([
    ['驱动默认接受压缩', (_payload, emit) => {
      emit({ kind: 'compaction', data: { phase: 'done', trigger: 'manual' } });
    }],
    ['驱动忙时抛 CONFLICT', () => {
      throw fault('CONFLICT', '驱动会话正在执行中');
    }],
  ])('run 进行中 compact 返回占用且不 resume、不 close（%s）', async (_name, hook) => {
    const ctx = setup(hook);
    const backend = await ctx.backend();
    const { sessionId, accountId } = await newSession(backend, ctx.f);
    ctx.f.script([{ kind: 'gate', id: 'running' }, { kind: 'text', text: '运行结果' }, { kind: 'end' }]);
    const closesBefore = ctx.calls.closes;
    const runP = backend.run({
      cwd: ctx.f.cwd, prompt: '运行中', sessionId, accountId, signal: new AbortController().signal,
    });
    try {
      const session = await ctx.registry.session(sessionId);
      await waitFor(() => !!session.state().turn);
      const lookup = vi.spyOn(ctx.registry, 'session');
      const result = await backend.compact(compactOptions(ctx.f, sessionId, accountId, new AbortController().signal));
      expect(result).toEqual({ ok: false, detail: '会话正在执行中，无法压缩' });
      expect(lookup).not.toHaveBeenCalled();
      lookup.mockRestore();
      expect(ctx.calls.compacts).toHaveLength(0);
      expect(ctx.calls.closes - closesBefore).toBe(0);
      expect(session.state().turn).not.toBeNull();
    } finally {
      ctx.f.release('running');
      await runP.catch(() => {});
    }
    await expect(runP).resolves.toMatchObject({
      stopReason: 'end_turn', response: '运行结果', sessionId, accountId,
    });
    expect(ctx.calls.compacts).toHaveLength(0);
    expect(ctx.calls.closes - closesBefore).toBe(1);
  });

  it('compact 执行中拒绝同会话 run；压缩完成后释放占用并可续接', async () => {
    let entered!: () => void;
    const enteredP = new Promise<void>((resolve) => { entered = resolve; });
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const ctx = setup(async (_payload, emit) => {
      emit({ kind: 'compaction', data: { phase: 'running', trigger: 'manual' } });
      entered();
      await held;
      emit({ kind: 'compaction', data: { phase: 'done', trigger: 'manual' } });
    });
    const backend = await ctx.backend();
    const { sessionId, accountId } = await newSession(backend, ctx.f);
    const closesBefore = ctx.calls.closes;
    const compactP = backend.compact(compactOptions(ctx.f, sessionId, accountId, new AbortController().signal));
    let runP: Promise<unknown> | undefined;
    try {
      await enteredP;
      const startsBefore = ctx.calls.starts.length;
      const lookup = vi.spyOn(ctx.registry, 'session');
      runP = backend.run({
        cwd: ctx.f.cwd, prompt: '压缩中运行', sessionId, accountId, signal: new AbortController().signal,
      });
      const outcome = await Promise.race([
        runP.then(
          (value) => ({ value, error: undefined }),
          (error) => ({ value: undefined, error }),
        ),
        tick(50).then(() => null),
      ]);
      expect(outcome).not.toBeNull();
      const error = outcome!.error;
      expect(error).toBeInstanceOf(BackendError);
      expect(error).toMatchObject({ message: '该 conversation_id 正在执行中', sessionId, accountId });
      expect(lookup).not.toHaveBeenCalled();
      lookup.mockRestore();
      expect(ctx.calls.starts).toHaveLength(startsBefore);
      expect(ctx.calls.closes - closesBefore).toBe(0);
      release();
      await expect(compactP).resolves.toEqual({ ok: true });
      expect(ctx.calls.closes - closesBefore).toBe(1);

      ctx.f.script([{ kind: 'text', text: '压缩后续接' }, { kind: 'end' }]);
      await expect(backend.run({
        cwd: ctx.f.cwd, prompt: '压缩后继续', sessionId, accountId, signal: new AbortController().signal,
      })).resolves.toMatchObject({
        stopReason: 'end_turn', response: '压缩后续接', sessionId, accountId,
      });
      expect(ctx.calls.closes - closesBefore).toBe(2);
    } finally {
      release();
      await compactP.catch(() => {});
      if (runP) await runP.catch(() => {});
    }
  });

  it('超时后 close 挂起期间 run 等待，放行后正常续接且不出现 SESSION_CLOSED', async () => {
    let entered!: () => void;
    const enteredP = new Promise<void>((resolve) => { entered = resolve; });
    const ctx = setup(() => { entered(); }, { closeWaitMs: 1000 });
    const backend = await ctx.backend();
    const { sessionId, accountId } = await newSession(backend, ctx.f);
    const held = ctx.f.holdClose(sessionId);
    const closesBefore = ctx.calls.closes;
    const ac = new AbortController();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const compactP = backend.compact(compactOptions(ctx.f, sessionId, accountId, ac.signal));
    let runP: ReturnType<GenericDelegateBackend['run']> | undefined;
    try {
      await enteredP;
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await expect(compactP).resolves.toEqual({ ok: false, detail: '上下文压缩超时' });
      await held.entered;
      vi.useRealTimers();
      ctx.f.script([{ kind: 'text', text: '超时后续接' }, { kind: 'end' }]);
      runP = backend.run({
        cwd: ctx.f.cwd, prompt: '超时后续接', sessionId, accountId, signal: new AbortController().signal,
      });
      const early = await Promise.race([
        runP.then(
          (value) => ({ value, error: undefined }),
          (error) => ({ value: undefined, error }),
        ),
        tick(10).then(() => null),
      ]);
      expect(early).toBeNull();
      held.release();
      await expect(runP).resolves.toMatchObject({
        stopReason: 'end_turn', response: '超时后续接', sessionId, accountId,
      });
      expect(ctx.calls.closes - closesBefore).toBe(2);
    } finally {
      ac.abort();
      vi.useRealTimers();
      held.release();
      await compactP.catch(() => {});
      if (runP) await runP.catch(() => {});
    }
  });

  it('取消后 close 挂起期间 run 等待，放行后正常续接且不出现 SESSION_CLOSED', async () => {
    let entered!: () => void;
    const enteredP = new Promise<void>((resolve) => { entered = resolve; });
    let releaseCompact!: () => void;
    const compactHeld = new Promise<void>((resolve) => { releaseCompact = resolve; });
    const ctx = setup(async (_payload, emit) => {
      emit({ kind: 'compaction', data: { phase: 'running', trigger: 'manual' } });
      entered();
      await compactHeld;
    }, { closeWaitMs: 1000 });
    const backend = await ctx.backend();
    const { sessionId, accountId } = await newSession(backend, ctx.f);
    const held = ctx.f.holdClose(sessionId);
    const closesBefore = ctx.calls.closes;
    const ac = new AbortController();
    const compactP = backend.compact(compactOptions(ctx.f, sessionId, accountId, ac.signal));
    let runP: ReturnType<GenericDelegateBackend['run']> | undefined;
    try {
      await enteredP;
      ac.abort();
      await expect(compactP).rejects.toMatchObject({ message: '已取消' });
      releaseCompact();
      await held.entered;
      ctx.f.script([{ kind: 'text', text: '取消后续接' }, { kind: 'end' }]);
      runP = backend.run({
        cwd: ctx.f.cwd, prompt: '取消后续接', sessionId, accountId, signal: new AbortController().signal,
      });
      const early = await Promise.race([
        runP.then(
          (value) => ({ value, error: undefined }),
          (error) => ({ value: undefined, error }),
        ),
        tick(10).then(() => null),
      ]);
      expect(early).toBeNull();
      held.release();
      await expect(runP).resolves.toMatchObject({
        stopReason: 'end_turn', response: '取消后续接', sessionId, accountId,
      });
      expect(ctx.calls.closes - closesBefore).toBe(2);
    } finally {
      ac.abort();
      releaseCompact();
      held.release();
      await compactP.catch(() => {});
      if (runP) await runP.catch(() => {});
    }
  });

  it('在途 close 超过等待上限时 run 返回 CONFLICT 并释放占用，close 完成后可续接', async () => {
    const ctx = setup(() => {}, { closeWaitMs: 30 });
    const backend = await ctx.backend();
    const { sessionId, accountId } = await newSession(backend, ctx.f);
    const held = ctx.f.holdClose(sessionId);
    const closesBefore = ctx.calls.closes;
    const ac = new AbortController();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const compactP = backend.compact(compactOptions(ctx.f, sessionId, accountId, ac.signal));
    let firstP: ReturnType<GenericDelegateBackend['run']> | undefined;
    let secondP: ReturnType<GenericDelegateBackend['run']> | undefined;
    try {
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await expect(compactP).resolves.toEqual({ ok: false, detail: '上下文压缩超时' });
      await held.entered;
      vi.useRealTimers();
      firstP = backend.run({
        cwd: ctx.f.cwd, prompt: '等待关闭', sessionId, accountId, signal: new AbortController().signal,
      });
      const first = await Promise.race([
        firstP.then(
          (value) => ({ value, error: undefined }),
          (error) => ({ value: undefined, error }),
        ),
        tick(200).then(() => null),
      ]);
      expect(first).not.toBeNull();
      expect(first!.error).toBeInstanceOf(BackendError);
      expect(first!.error).toMatchObject({ message: '等待会话关闭超时，无法继续该会话', sessionId, accountId });
      expect(ctx.calls.closes - closesBefore).toBe(1);

      ctx.f.script([{ kind: 'text', text: '放行后成功' }, { kind: 'end' }]);
      secondP = backend.run({
        cwd: ctx.f.cwd, prompt: '放行后成功', sessionId, accountId, signal: new AbortController().signal,
      });
      const early = await Promise.race([
        secondP.then(
          (value) => ({ value, error: undefined }),
          (error) => ({ value: undefined, error }),
        ),
        tick(5).then(() => null),
      ]);
      expect(early).toBeNull();
      held.release();
      await expect(secondP).resolves.toMatchObject({
        stopReason: 'end_turn', response: '放行后成功', sessionId, accountId,
      });
      expect(ctx.calls.closes - closesBefore).toBe(2);

      ctx.f.script([{ kind: 'text', text: '关闭后再续接' }, { kind: 'end' }]);
      await expect(backend.run({
        cwd: ctx.f.cwd, prompt: '关闭后再续接', sessionId, accountId, signal: new AbortController().signal,
      })).resolves.toMatchObject({
        stopReason: 'end_turn', response: '关闭后再续接', sessionId, accountId,
      });
      expect(ctx.calls.closes - closesBefore).toBe(3);
    } finally {
      ac.abort();
      vi.useRealTimers();
      held.release();
      await compactP.catch(() => {});
      if (firstP) await firstP.catch(() => {});
      if (secondP) await secondP.catch(() => {});
    }
  });

  it('compact 入口遇到在途 close 时等待，close 放行后正常压缩', async () => {
    let callsCount = 0;
    const ctx = setup((_payload, emit) => {
      callsCount++;
      if (callsCount > 1) emit({ kind: 'compaction', data: { phase: 'done', trigger: 'manual' } });
    }, { closeWaitMs: 1000 });
    const backend = await ctx.backend();
    const { sessionId, accountId } = await newSession(backend, ctx.f);
    const held = ctx.f.holdClose(sessionId);
    const closesBefore = ctx.calls.closes;
    const ac = new AbortController();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const first = backend.compact(compactOptions(ctx.f, sessionId, accountId, ac.signal));
    let second: ReturnType<GenericDelegateBackend['compact']> | undefined;
    try {
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await expect(first).resolves.toEqual({ ok: false, detail: '上下文压缩超时' });
      await held.entered;
      vi.useRealTimers();
      second = backend.compact(compactOptions(ctx.f, sessionId, accountId, new AbortController().signal));
      const early = await Promise.race([
        second.then(
          (value) => ({ value, error: undefined }),
          (error) => ({ value: undefined, error }),
        ),
        tick(10).then(() => null),
      ]);
      expect(early).toBeNull();
      expect(ctx.calls.compacts).toHaveLength(1);
      held.release();
      await expect(second).resolves.toEqual({ ok: true });
      expect(ctx.calls.compacts).toHaveLength(2);
      expect(ctx.calls.closes - closesBefore).toBe(2);
    } finally {
      ac.abort();
      vi.useRealTimers();
      held.release();
      await first.catch(() => {});
      if (second) await second.catch(() => {});
    }
  });

  it('compact 入口等待在途 close 超过上限时返回 ok:false 并释放占用', async () => {
    let callsCount = 0;
    const ctx = setup((_payload, emit) => {
      callsCount++;
      if (callsCount > 1) emit({ kind: 'compaction', data: { phase: 'done', trigger: 'manual' } });
    }, { closeWaitMs: 30 });
    const backend = await ctx.backend();
    const { sessionId, accountId } = await newSession(backend, ctx.f);
    const held = ctx.f.holdClose(sessionId);
    const closesBefore = ctx.calls.closes;
    const ac = new AbortController();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const first = backend.compact(compactOptions(ctx.f, sessionId, accountId, ac.signal));
    let second: ReturnType<GenericDelegateBackend['compact']> | undefined;
    let runP: ReturnType<GenericDelegateBackend['run']> | undefined;
    try {
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await expect(first).resolves.toEqual({ ok: false, detail: '上下文压缩超时' });
      await held.entered;
      vi.useRealTimers();
      second = backend.compact(compactOptions(ctx.f, sessionId, accountId, new AbortController().signal));
      const failed = await Promise.race([
        second.then(
          (value) => ({ value, error: undefined }),
          (error) => ({ value: undefined, error }),
        ),
        tick(200).then(() => null),
      ]);
      expect(failed).not.toBeNull();
      expect(failed!.value).toEqual({ ok: false, detail: '等待会话关闭超时，无法压缩' });
      expect(ctx.calls.compacts).toHaveLength(1);
      expect(ctx.calls.closes - closesBefore).toBe(1);

      ctx.f.script([{ kind: 'text', text: '关闭后运行' }, { kind: 'end' }]);
      runP = backend.run({
        cwd: ctx.f.cwd, prompt: '关闭后运行', sessionId, accountId, signal: new AbortController().signal,
      });
      const early = await Promise.race([
        runP.then(
          (value) => ({ value, error: undefined }),
          (error) => ({ value: undefined, error }),
        ),
        tick(5).then(() => null),
      ]);
      expect(early).toBeNull();
      held.release();
      await expect(runP).resolves.toMatchObject({
        stopReason: 'end_turn', response: '关闭后运行', sessionId, accountId,
      });
      expect(ctx.calls.closes - closesBefore).toBe(2);
    } finally {
      ac.abort();
      vi.useRealTimers();
      held.release();
      await first.catch(() => {});
      if (second) await second.catch(() => {});
      if (runP) await runP.catch(() => {});
    }
  });

  it('同键先后登记两次 close，旧 Promise 结算不能提前放行 run', async () => {
    const ctx = setup();
    const backend = await ctx.backend();
    const { sessionId, accountId } = await newSession(backend, ctx.f);
    const older = barrier();
    const newer = barrier();
    // 公开入口的 busy 和等待会阻止这种重叠，只借用登记方法构造防御性分支。
    const probe = backend as unknown as { trackClosing(id: string, close: Promise<void>): void };
    probe.trackClosing(sessionId, older.wait);
    probe.trackClosing(sessionId, newer.wait);
    older.release();
    await older.wait;

    const lookup = vi.spyOn(ctx.registry, 'session');
    ctx.f.script([{ kind: 'text', text: '新关闭完成' }, { kind: 'end' }]);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const pending = backend.run({
      cwd: ctx.f.cwd, prompt: '检查关闭顺序', sessionId, accountId, signal: new AbortController().signal,
    });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(lookup).not.toHaveBeenCalled();
      expect(await Promise.race([pending, '等待中'])).toBe('等待中');
      newer.release();
      await expect(pending).resolves.toMatchObject({
        stopReason: 'end_turn', response: '新关闭完成', sessionId, accountId,
      });
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      newer.release();
      lookup.mockRestore();
      vi.useRealTimers();
      await pending.catch(() => {});
    }
  });

  describe.each(['compact', 'run'])('%s 等待在途 close', (method) => {
    it.each(['正常放行', '等待超时', '等待中取消', '入口预取消'])('%s 后立即清理计时器和两层监听', async (path) => {
      // 模拟驱动仍在处理 compact.start，取消后的 close 排在它后面，尚未进入驱动。
      const blocked = barrier();
      const ctx = setup((_payload, emit) => {
        if (ctx.calls.compacts.length === 1) return blocked.wait;
        emit({ kind: 'compaction', data: { phase: 'done', trigger: 'manual' } });
      });
      const backend = await ctx.backend();
      const { sessionId, accountId } = await newSession(backend, ctx.f);
      const closesBefore = ctx.calls.closes;
      const initial = new AbortController();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const first = backend.compact(compactOptions(ctx.f, sessionId, accountId, initial.signal));
      cleanups.push(async () => {
        initial.abort();
        blocked.release();
        await first.catch(() => {});
        vi.useRealTimers();
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(ctx.calls.compacts).toHaveLength(1);
      const cancelled = first.catch((error: unknown) => error);
      initial.abort();
      await vi.advanceTimersByTimeAsync(0);
      expect(await Promise.race([cancelled, '等待中'])).toMatchObject({ message: '已取消', sessionId, accountId });
      expect(ctx.calls.closes).toBe(closesBefore);
      expect(vi.getTimerCount()).toBe(0);

      const ac = new AbortController();
      const preAborted = path === '入口预取消';
      if (preAborted) ac.abort();
      const lookup = vi.spyOn(ctx.registry, 'session');
      const schedule = vi.spyOn(globalThis, 'setTimeout');
      const clear = vi.spyOn(globalThis, 'clearTimeout');
      const add = vi.spyOn(ac.signal, 'addEventListener');
      const remove = vi.spyOn(ac.signal, 'removeEventListener');
      const before = getEventListeners(ac.signal, 'abort');
      const call = (signal: AbortSignal) => method === 'compact'
        ? backend.compact(compactOptions(ctx.f, sessionId, accountId, signal))
        : backend.run({ cwd: ctx.f.cwd, prompt: '继续执行', sessionId, accountId, signal });
      ctx.f.script([{ kind: 'text', text: '继续成功' }, { kind: 'end' }]);
      const pending = call(ac.signal);
      const settled = pending.then(() => true, () => true);
      let retry: ReturnType<typeof call> | undefined;
      try {
        const listeners = getEventListeners(ac.signal, 'abort');
        expect(listeners).toHaveLength(preAborted ? 0 : 2);
        expect(schedule).toHaveBeenCalledTimes(preAborted ? 0 : 1);
        expect(vi.getTimerCount()).toBe(preAborted ? 0 : 1);
        const waitTimer = schedule.mock.results[0]?.value;
        if (preAborted) {
          expect(add).not.toHaveBeenCalled();
        } else {
          await vi.advanceTimersByTimeAsync(path === '等待超时' ? 29_999 : 0);
          expect(await Promise.race([settled, false])).toBe(false);
          expect(lookup).not.toHaveBeenCalled();
          if (path === '正常放行') blocked.release();
          if (path === '等待中取消') ac.abort();
        }
        await vi.advanceTimersByTimeAsync(path === '等待超时' ? 1 : 0);
        expect(await Promise.race([settled, false])).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
        expect(getEventListeners(ac.signal, 'abort')).toEqual(before);
        // 超时会自然移除定时器，abort 也会自动摘掉 once 监听。逐个核对显式清理的对象。
        if (!preAborted) expect(clear.mock.calls.some(([timer]) => timer === waitTimer)).toBe(true);
        for (const listener of listeners) expect(remove).toHaveBeenCalledWith('abort', listener);

        if (path !== '正常放行') {
          if (path === '等待超时' && method === 'compact') {
            await expect(pending).resolves.toEqual({ ok: false, detail: '等待会话关闭超时，无法压缩' });
          } else {
            await expect(pending).rejects.toBeInstanceOf(BackendError);
            const message = path === '等待超时' ? '等待会话关闭超时，无法继续该会话' : '已取消';
            await expect(pending).rejects.toMatchObject(preAborted && method === 'run'
              ? { message } : { message, sessionId, accountId });
            if (path === '等待超时') {
              expect(classifyFailure({ backend: ctx.f.type, message, now: Date.now() }).kind).toBe('fatal');
            }
          }
          expect(lookup).not.toHaveBeenCalled();
          expect(ctx.calls.compacts).toHaveLength(1);
          expect(ctx.calls.closes).toBe(closesBefore);
          // 同键重入要拿到 busy，但仍受原 close 约束。
          retry = call(new AbortController().signal);
          const outcome = retry.catch((error: unknown) => error);
          await vi.advanceTimersByTimeAsync(0);
          expect(await Promise.race([outcome, '等待中'])).toBe('等待中');
          expect(lookup).not.toHaveBeenCalled();
          expect(vi.getTimerCount()).toBe(1);
          blocked.release();
        }
        await expect(retry ?? pending).resolves.toMatchObject(method === 'compact'
          ? { ok: true } : { stopReason: 'end_turn', response: '继续成功', sessionId, accountId });
        expect(lookup).toHaveBeenCalledTimes(1);
        expect(ctx.calls.closes - closesBefore).toBe(2);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        ac.abort();
        blocked.release();
        await Promise.allSettled([pending, retry]);
        remove.mockRestore();
        add.mockRestore();
        clear.mockRestore();
        schedule.mockRestore();
        lookup.mockRestore();
      }
    });
  });

  it('同一 tick 两个 compact 只有一个生效，另一个返回占用', async () => {
    const ctx = setup((_payload, emit) => {
      emit({ kind: 'compaction', data: { phase: 'done', trigger: 'manual' } });
    });
    const backend = await ctx.backend();
    const { sessionId, accountId } = await newSession(backend, ctx.f);
    const closesBefore = ctx.calls.closes;
    const first = backend.compact(compactOptions(ctx.f, sessionId, accountId, new AbortController().signal));
    const second = backend.compact(compactOptions(ctx.f, sessionId, accountId, new AbortController().signal));
    await expect(second).resolves.toEqual({ ok: false, detail: '会话正在执行中，无法压缩' });
    await expect(first).resolves.toEqual({ ok: true });
    expect(ctx.calls.compacts).toHaveLength(1);
    expect(ctx.calls.closes - closesBefore).toBe(1);
  });

  it('正常路径 holdClose 期间 run 返回 CONFLICT，不出现 SESSION_CLOSED 且旧会话不多关一次', async () => {
    const ctx = setup((_payload, emit) => {
      emit({ kind: 'compaction', data: { phase: 'done', trigger: 'manual' } });
    });
    const backend = await ctx.backend();
    const { sessionId, accountId } = await newSession(backend, ctx.f);
    const held = ctx.f.holdClose(sessionId);
    const closesBefore = ctx.calls.closes;
    const compactP = backend.compact(compactOptions(ctx.f, sessionId, accountId, new AbortController().signal));
    let runP: ReturnType<GenericDelegateBackend['run']> | undefined;
    try {
      await held.entered;
      expect(ctx.calls.closes - closesBefore).toBe(1);
      runP = backend.run({
        cwd: ctx.f.cwd, prompt: '关闭中运行', sessionId, accountId, signal: new AbortController().signal,
      });
      const outcome = await Promise.race([
        runP.then(
          (value) => ({ value, error: undefined }),
          (error) => ({ value: undefined, error }),
        ),
        tick(50).then(() => null),
      ]);
      expect(outcome).not.toBeNull();
      expect(outcome!.error).toBeInstanceOf(BackendError);
      expect(outcome!.error).toMatchObject({ message: '该 conversation_id 正在执行中', sessionId, accountId });
      expect(ctx.calls.closes - closesBefore).toBe(1);
    } finally {
      held.release();
      await compactP.catch(() => {});
      if (runP) await runP.catch(() => {});
    }
    await expect(compactP).resolves.toEqual({ ok: true });
    expect(ctx.calls.closes - closesBefore).toBe(1);
    ctx.f.script([{ kind: 'text', text: '压缩完成后续接' }, { kind: 'end' }]);
    await expect(backend.run({
      cwd: ctx.f.cwd, prompt: '压缩后续接', sessionId, accountId, signal: new AbortController().signal,
    })).resolves.toMatchObject({
      stopReason: 'end_turn', response: '压缩完成后续接', sessionId, accountId,
    });
    expect(ctx.calls.closes - closesBefore).toBe(2);
  });
});
