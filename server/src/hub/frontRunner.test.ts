import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { expect, it, onTestFinished, vi } from 'vitest';
import { fault } from '../engine/contract.js';
import { StartAttempt } from '../engine/runtime/startAttempt.js';
import type { Binding } from '../engine/consumers/session.js';
import { runTurn } from '../engine/consumers/turn.js';
import { createEngineRunnerFactory } from '../engine/host/oneshotRunner.js';
import { createKit } from '../engine/host/oneshotTestKit.js';
import { createEngineTextFactory } from '../translate/engineText.js';
import { createFrontTextPort, type FrontTextBinding, type FrontTextDeps } from './frontText.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
const request = { id: 'front-one', text: '  如何验证？\n', at: 100 };
const answer = { kind: 'answer', text: '逐条核对。' };

function setup(hooks: Pick<import('../engine/host/oneshotTestKit.js').KitEngineOptions, 'beforePromptStart' | 'beforePromptReturn' | 'failedStartClose'> = {}) {
  const db = new DatabaseSync(':memory:');
  onTestFinished(() => db.close());
  const kit = createKit([{ ...hooks, type: 'codex', accounts: [{ id: 'first' }, { id: 'target' }] }]);
  onTestFinished(() => kit.dispose());
  const binding: FrontTextBinding = { backend: 'codex', group: 'codex', model: 'small', accountId: 'target',
    generation: 7, machine: 'local', placement: 'host', tools: false };
  const state = { granted: true, generation: 7 };
  const controller = new AbortController();
  const onUsage = vi.fn();
  const deps: FrontTextDeps = {
    binding, systemPrompt: '合成前台系统段', timeoutMs: 5000, signal: controller.signal, onUsage,
    textFactory: pin => createEngineTextFactory({
      registry: () => kit.registry, cwd: tmpdir(), candidates: () => ['first', 'target'], cliInstalled: () => true,
      executionGeneration: (backend, id) => backend === 'codex' && id === 'target' ? state.generation : undefined,
      accountKind: (_, id) => id === 'target' ? 'api' : 'subscription',
    }, pin),
    authorize(runner) {
      if (!state.granted) return undefined;
      if (!runner) return binding;
      // 每个用例独占一个 kit。host 来自测试注册中心的固定路由，不能据此证明生产位置或 CLI 隔离。
      const start = kit.starts[0];
      if (!start || kit.starts.length !== 1 || start.type !== 'codex' || start.accountId !== runner.accountId ||
          !start.model || !runner.accountGeneration) return undefined;
      const { resources, spec } = start.spec;
      if (spec.account.machine !== 'local' || !spec.launch.textOnly || resources.tools.only?.length !== 0 ||
          resources.skills.length || resources.mcp.length || resources.cosyeeTools.length) return undefined;
      return { backend: start.type, group: 'codex', model: start.model, accountId: start.accountId,
        generation: runner.accountGeneration, machine: spec.account.machine, placement: 'host', tools: false };
    },
  };
  const open = (signal = controller.signal) => createFrontTextPort(db, { ...deps, signal });
  return { kit, state, controller, onUsage, open };
}

it('前台固定非默认账号，原文进入同一无工具临时会话，按实际模型记账，原号只读答复', async () => {
  const { kit, open, onUsage } = setup();
  kit.plan('codex', 'target', ctx => {
    ctx.usage({ requestId: 'usage-one', model: 'large', input: 5, output: 2 });
    ctx.assistant(JSON.stringify(answer));
    ctx.ok();
  });
  const expected = { id: request.id, ...answer };
  expect(await open().answer(request)).toEqual(expected);
  expect(await open().answer(request)).toEqual(expected);
  expect(kit.counts).toMatchObject({ open: 1, warm: 1, start: 1, prompt: 1, close: 1 });
  const start = kit.starts[0]!;
  expect(start.spec).toMatchObject({
    account: { accountId: 'target' }, model: 'small', systemPrompt: '合成前台系统段',
    spec: { persistence: 'ephemeral', account: { type: 'codex', machine: 'local', accountId: 'target' },
      launch: { textOnly: true }, policy: { interactive: false, nativeAgents: false } },
    resources: { tools: { only: [], unattended: true }, skills: [], mcp: [], cosyeeTools: [] },
  });
  expect(kit.prompts).toMatchObject([{ sessionId: start.sessionId, accountId: 'target',
    content: [{ type: 'text', text: request.text }] }]);
  expect(kit.sessions).toMatchObject([{ sessionId: start.sessionId, closed: true }]);
  expect(onUsage).toHaveBeenCalledOnce();
  expect(onUsage).toHaveBeenCalledWith(request.id, {
    step: { backend: 'codex', group: 'codex', model: 'small' }, accountId: 'target',
    meta: { backend: 'codex', account: 'target', accountKind: 'api' },
    point: expect.objectContaining({ id: 'usage-one', model: 'large', input: 5, output: 2 }),
  });
});

it.each(['撤权', '换代'])('预热中%s，恢复授权后原号也不投递', async reason => {
  const { kit, state, open } = setup();
  const gate = kit.holdNextStart('codex');
  const pending = open().answer(request);
  try {
    await gate.entered;
    if (reason === '撤权') state.granted = false;
    else state.generation++;
  } finally { gate.release(); }
  expect(await pending).toBe('unknown');
  await vi.waitFor(() => expect(kit.sessions[0]?.closed).toBe(true));
  state.granted = true;
  state.generation = 7;
  expect(await open().answer(request)).toBe('unknown');
  expect(kit.counts).toMatchObject({ open: 1, warm: 1, start: 1, prompt: 0 });
});

it('驱动收到原文后取消，关闭会话；新信号重建端口也不重发', async () => {
  const { kit, controller, open } = setup();
  kit.plan('codex', 'target', () => queueMicrotask(() => controller.abort()));
  expect(await open().answer(request)).toBe('unknown');
  expect(controller.signal.aborted).toBe(true);
  await vi.waitFor(() => expect(kit.sessions[0]?.closed).toBe(true));
  const reopened = open(new AbortController().signal);
  expect(await reopened.inspect(request)).toBe('unknown');
  expect(await reopened.answer(request)).toBe('unknown');
  expect(kit.counts).toMatchObject({ open: 1, start: 1, prompt: 1 });
  expect(kit.prompts[0]?.accountId).toBe('target');
});

it('ready 前停止不投递，等迟到启动关闭；两次停止共用回执', async () => {
  const { kit, open } = setup();
  const gate = kit.holdNextStart('codex');
  const port = open();
  const result = port.answer(request);
  await gate.entered;
  const stopped = port.stop();
  const done = vi.fn();
  void stopped.then(done, done);
  try {
    expect(port.stop()).toBe(stopped);
    expect(await result).toBe('unknown');
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(done).not.toHaveBeenCalled();
    expect(kit.counts).toMatchObject({ warm: 1, close: 0, prompt: 0 });
  } finally { gate.release(); }
  expect(await stopped).toEqual([{ id: request.id, send: 'not-started', turnEvidence: 'unknown' }]);
  expect(kit.counts).toMatchObject({ prompt: 0, close: 1 });
  expect(kit.sessions[0]?.closed).toBe(true);
  expect(await port.inspect(request)).toBe('unknown');
});

it.each(['clean', 'error', 'unconfirmed'] as const)('预热失败且迟到句柄回收 %s，业务未知，停止按清理结果回执', async phase => {
  const cleanup = promptGate();
  const close = vi.fn(async () => {
    await cleanup.hold();
    if (phase === 'error') throw fault('INTERNAL', '迟到句柄关闭失败');
  });
  const { kit, open } = setup({ failedStartClose: close });
  const gate = kit.holdNextStart('codex');
  const port = open();
  const result = port.answer(request);
  await gate.entered;
  const stopped = port.stop();
  const done = vi.fn();
  void stopped.then(done, done);
  const original = StartAttempt.prototype.cleanupExited;
  const exit = phase === 'unconfirmed' ? vi.spyOn(StartAttempt.prototype, 'cleanupExited')
    .mockImplementation(async function (this: StartAttempt) { await original.call(this); return false; }) : undefined;
  try {
    gate.release();
    expect(await result).toBe('unknown');
    await cleanup.entered;
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(done).not.toHaveBeenCalled();
    cleanup.release();
    if (phase === 'clean') expect(await stopped).toEqual([{ id: request.id, send: 'not-started', turnEvidence: 'unknown' }]);
    else await expect(stopped).rejects.toThrow(phase === 'error' ? /迟到句柄关闭失败/ : /未确认退出/);
    expect(close).toHaveBeenCalledOnce();
    expect(kit.counts).toMatchObject({ prompt: 0, close: 1 });
    expect(await port.inspect(request)).toBe('unknown');
  } finally { cleanup.release(); exit?.mockRestore(); }
});

it('runner 预热挂起到 5000ms 拒绝停止并提交关闭，迟到驱动仍回收', async () => {
  const { kit } = setup();
  const gate = kit.holdNextStart('codex');
  const runner = createEngineRunnerFactory({ registry: kit.registry, cwd: tmpdir() }).create({ backend: 'codex' });
  try {
    await gate.entered;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const check = expect(runner.stop()).rejects.toThrow(/^单轮会话停止超时$/);
    await vi.advanceTimersByTimeAsync(4999);
    expect(kit.counts.close).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(kit.counts.close).toBe(1);
    await check;
  } finally {
    vi.useRealTimers();
    gate.release();
  }
  await vi.waitFor(() => expect(kit.sessions[0]?.closed).toBe(true));
  expect(kit.counts.prompt).toBe(0);
});

it('原号尚在队列，只撤队，不中断其他回合', async () => {
  const ac = new AbortController();
  const unqueue = vi.fn(async () => true);
  const interrupt = vi.fn();
  const evidence = vi.fn();
  const binding = { info: { epoch: 'test', lastSeq: 0 }, session: {
    send: async () => ({ state: 'queued' }), unqueue, interrupt,
    async *events(_: unknown, { signal }: { signal: AbortSignal }) {
      if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    },
  } } as unknown as Binding;
  await expect(runTurn(binding, { messageId: request.id, content: [] }, {
    signal: ac.signal, drainUsage: true, onStopEvidence: evidence,
    onSendState(state) { if (state === 'sent') ac.abort(); },
  })).rejects.toMatchObject({ name: 'AbortError' });
  expect(unqueue.mock.calls).toEqual([[request.id]]);
  expect(interrupt).not.toHaveBeenCalled();
  expect(evidence.mock.calls).toEqual([['pending'], ['withdrawn']]);
});

it('游标过期后的 history 等待可取消，不用别的回合证明本次停止', async () => {
  const ac = new AbortController();
  const evidence = vi.fn();
  const state = { queue: [], turn: null, lastTurn: { messageIds: ['other'], outcome: 'ok' } };
  const binding = { info: {}, session: {
    send: async () => ({ state: 'duplicate' }), unqueue: async () => false, state: () => state,
    async *events() { yield { kind: 'snapshot', data: { state } }; },
    history() {
      queueMicrotask(() => ac.abort());
      return new Promise(() => {});
    },
  } } as unknown as Binding;
  await expect(runTurn(binding, { messageId: request.id, content: [] }, {
    signal: ac.signal, drainUsage: true, onStopEvidence: evidence,
  })).rejects.toMatchObject({ name: 'AbortError' });
  expect(evidence.mock.calls).toEqual([['pending'], ['unknown']]);
});

it('取消后仍从原回合收一次尾部用量，业务保持未知', async () => {
  const { kit, open, onUsage } = setup();
  const port = open();
  let started!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  kit.plan('codex', 'target', ctx => {
    ctx.onInterrupt(() => {
      ctx.usage({ requestId: 'tail', input: 7, at: 100 });
      ctx.usage({ requestId: 'tail', input: 7, at: 100 });
    });
    started();
  });
  const result = port.answer(request);
  await entered;
  await new Promise<void>(resolve => setImmediate(resolve));
  const stopped = port.stop();
  expect(await result).toBe('unknown');
  expect(await stopped).toEqual([{ id: request.id, send: 'sent', turnEvidence: 'interrupted' }]);
  expect(onUsage).toHaveBeenCalledOnce();
  expect(onUsage).toHaveBeenCalledWith(request.id, expect.objectContaining({ point: expect.objectContaining({ id: 'tail' }) }));
  expect(await port.inspect(request)).toBe('unknown');
  expect(await open().answer(request)).toBe('unknown');
  expect(kit.counts.prompt).toBe(1);
});

it('取消和自然完成竞争，以原回合终态为准，不把 close 当作中断', async () => {
  const { kit, open } = setup();
  const port = open();
  kit.plan('codex', 'target', ctx => {
    setImmediate(() => {
      ctx.ok(JSON.stringify(answer));
      void port.stop();
    });
  });
  expect(await port.answer(request)).toBe('unknown');
  expect(await port.stop()).toEqual([{ id: request.id, send: 'sent', turnEvidence: 'completed' }]);
  expect(await port.inspect(request)).toBe('unknown');
});

it('turn.end 后同一回合的最终用量在关闭前仍能覆盖估算', async () => {
  const { kit, open, onUsage } = setup();
  kit.plan('codex', 'target', ctx => {
    const usage = { requestId: 'late', turnId: ctx.turnId, input: 4, at: 100 };
    ctx.usage({ ...usage, estimated: true, output: 1 });
    ctx.ok(JSON.stringify(answer));
    ctx.usage({ ...usage, output: 9 });
    ctx.usage({ ...usage, output: 9 });
  });
  const port = open();
  expect(await port.answer(request)).toEqual({ id: request.id, ...answer });
  await port.stop();
  expect(onUsage.mock.calls.map(([, info]) => info.point.output)).toEqual([1, 9]);
  expect(kit.counts.close).toBe(1);
});

function promptGate() {
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { entered, release, hold() { enter(); return wait; } };
}

it.each(['beforeStart', 'afterStart'] as const)('驱动回执未返回，%s 停止按原回合中断并排空', async phase => {
  const start = promptGate(), receipt = promptGate();
  const { kit, open, onUsage } = setup({ beforePromptStart: start.hold, beforePromptReturn: receipt.hold });
  const port = open();
  const interrupted = vi.fn();
  kit.plan('codex', 'target', ctx => {
    ctx.usage({ requestId: 'first', input: 2 });
    ctx.onInterrupt(() => {
      interrupted();
      ctx.usage({ requestId: 'tail', input: 3 });
      queueMicrotask(() => ctx.usage({ requestId: 'final', turnId: ctx.turnId, input: 4 }));
    });
  });
  const result = port.answer(request);
  try {
    await start.entered;
    if (phase === 'afterStart') { start.release(); await receipt.entered; }
    const stopped = port.stop();
    expect(await result).toBe('unknown');
    start.release();
    await receipt.entered;
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(interrupted).toHaveBeenCalledOnce();
    expect(kit.sessions[0]?.closed).toBe(false);
    expect(onUsage.mock.calls.map(([, info]) => info.point.id)).toEqual(['first', 'tail', 'final']);
    receipt.release();
    expect(await stopped).toEqual([{ id: request.id, send: 'sent', turnEvidence: 'interrupted' }]);
    expect(kit.counts).toMatchObject({ prompt: 1, close: 1 });
    expect(kit.sessions[0]?.closed).toBe(true);
    expect(await port.inspect(request)).toBe('unknown');
  } finally { start.release(); receipt.release(); }
});

it('回执阻塞但已自然结束，取消仍收集原终态及尾帧', async () => {
  const gate = promptGate();
  const { kit, open, onUsage } = setup({ beforePromptReturn: gate.hold });
  kit.plan('codex', 'target', ctx => {
    ctx.ok(JSON.stringify(answer));
    ctx.usage({ requestId: 'final', turnId: ctx.turnId, input: 4 });
  });
  const port = open();
  const result = port.answer(request);
  await gate.entered;
  const stopped = port.stop();
  try {
    expect(await result).toBe('unknown');
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(onUsage).toHaveBeenCalledOnce();
  } finally { gate.release(); }
  expect(await stopped).toEqual([{ id: request.id, send: 'sent', turnEvidence: 'completed' }]);
});

it.each(['late', 'hung'] as const)('驱动无回合无回执 %s，排空到限才排队关闭，超时不冒充成功', async phase => {
  const gate = promptGate();
  const { kit, open, onUsage } = setup({ beforePromptStart: gate.hold });
  const port = open();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const result = port.answer(request);
    await gate.entered;
    const stopped = port.stop();
    const settled = vi.fn();
    void stopped.then(settled, settled);
    const check = phase === 'hung' ? expect(stopped).rejects.toThrow(/^前台停止超时$/)
      : expect(stopped).resolves.toEqual([{ id: request.id, send: 'sending', turnEvidence: 'unknown' }]);
    expect(await result).toBe('unknown');
    await vi.advanceTimersByTimeAsync(1499);
    expect(kit.counts.close).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(kit.counts.close).toBe(1);
    expect(kit.sessions[0]?.closed).toBe(false);
    if (phase === 'hung') {
      // 5000ms 仅 runner.stop 拒绝；running 还在等串行关闭，前台屏障仍须等到 5500ms。
      await vi.advanceTimersByTimeAsync(3500);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(499);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toHaveBeenCalledOnce();
    } else gate.release();
    await check;
  } finally { vi.useRealTimers(); gate.release(); }
  await vi.waitFor(() => expect(kit.sessions[0]?.closed).toBe(true));
  expect(kit.counts).toMatchObject({ prompt: 1, close: 1 });
  expect(onUsage).not.toHaveBeenCalled();
  expect(await port.inspect(request)).toBe('unknown');
});

function intercept(method: 'open' | 'info' | 'close') {
  const fixture = setup();
  const { kit } = fixture;
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  onTestFinished(() => release());
  const get = kit.registry.get.bind(kit.registry);
  const error = new Error('close failed');
  vi.spyOn(kit.registry, 'get').mockImplementation(async (...params) => {
    const engine = await get(...params);
    return new Proxy(engine, { get(target, key) {
      if (key !== 'open') return Reflect.get(target, key);
      return async (...options: Parameters<typeof target.open>) => {
        const session = await target.open(...options);
        if (method === 'open') { enter(); await gate; }
        return new Proxy(session, { get(current, field) {
          if (field !== method) return Reflect.get(current, field);
          if (field === 'close') return async () => { await current.close(); throw error; };
          return async () => { enter(); await gate; throw new Error('迟到拒绝'); };
        } });
      };
    } });
  });
  return { ...fixture, entered, release, error };
}

it.each(['open', 'info'] as const)('%s 阻塞时停止，已取得的句柄立即关闭，迟到的补关', async method => {
  const { kit, entered, release, open } = intercept(method);
  const port = open();
  const result = port.answer(request);
  await entered;
  const stopped = port.stop();
  expect(await result).toBe('unknown');
  if (method === 'open') {
    expect(kit.counts.close).toBe(0);
    release();
  }
  try {
    expect(await stopped).toEqual([{ id: request.id, send: 'not-started', turnEvidence: 'unknown' }]);
    expect(kit.counts).toMatchObject({ close: 1, prompt: 0 });
  } finally { release(); }
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(kit.counts.close).toBe(1);
  expect(await port.inspect(request)).toBe('unknown');
});

it('同次 runner.stop 共用真实 close 的拒绝，不重复关闭', async () => {
  const { kit, error } = intercept('close');
  const runner = createEngineRunnerFactory({ registry: kit.registry, cwd: tmpdir() }).create({ backend: 'codex' });
  await runner.ready;
  const stopped = runner.stop();
  expect(runner.stop()).toBe(stopped);
  await expect(stopped).rejects.toBe(error);
  expect(kit.counts.close).toBe(1);
});
