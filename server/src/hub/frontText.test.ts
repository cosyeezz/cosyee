import { createRequire } from 'node:module';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { TranslateRun, TranslateRunner } from '../translate/engine.js';
import { createFrontTextPort, type FrontTextBinding, type FrontTextDeps } from './frontText.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
let db: import('node:sqlite').DatabaseSync;
const request = { id: 'one', at: 100, text: '  什么是单元测试？\n' };
const answer = { kind: 'answer', text: '验证一个独立单元的行为。' };
const point = { id: 'm', turn: 1, input: 4, create: 0, read: 0, rate: 0 };
const meta = { backend: 'codex', account: 'fixed' } as const;

beforeEach(() => { db = new DatabaseSync(':memory:'); });
afterEach(() => { db.close(); vi.useRealTimers(); });

function setup() {
  const binding: FrontTextBinding = { backend: 'codex', group: 'codex', model: 'chosen', accountId: 'fixed',
    generation: 3, placement: 'host', machine: 'local', tools: false };
  const controller = new AbortController();
  const current = vi.fn(() => true);
  const run = vi.fn(async (r: TranslateRun) => {
    r.onUsage?.(point, meta);
    return { text: JSON.stringify(answer) };
  });
  const runner: TranslateRunner = { oneShot: false, accountId: 'fixed', accountGeneration: 3, accountFamily: 'codex',
    accountCurrent: current, ready: Promise.resolve(), exited: new Promise<string>(() => {}), run, dispose: vi.fn() };
  const create = vi.fn(() => runner);
  const deps: FrontTextDeps = { binding, authorize: () => ({ ...binding }), textFactory: vi.fn(() => ({ create })),
    systemPrompt: '合成前台系统段', signal: controller.signal, timeoutMs: 1000, onUsage: vi.fn() };
  return { deps, controller, current, run, runner, create };
}

it('只传原文和受信系统段；同号并发、重建端口和查证不重复请求', async () => {
  const { deps, run, runner, create } = setup();
  const port = createFrontTextPort(db, deps);
  expect(await port.inspect(request)).toBe('unknown');
  const first = port.answer(request);
  expect(await port.answer(request)).toBe('unknown');
  const expected = { ...answer, id: request.id };
  expect(await first).toEqual(expected);
  const reopened = createFrontTextPort(db, deps);
  expect(await reopened.inspect(request)).toEqual(expected);
  expect(await reopened.answer(request)).toEqual(expected);
  expect(await reopened.answer({ ...request, text: '另一个问题' })).toBe('unknown');
  expect(await reopened.inspect({ ...request, at: 101 })).toBe('unknown');
  const step = { backend: 'codex', group: 'codex', model: 'chosen' };
  expect(deps.textFactory).toHaveBeenCalledWith('fixed');
  expect(create).toHaveBeenCalledWith(step, { systemPrompt: deps.systemPrompt, rawMessage: true });
  expect(run).toHaveBeenCalledTimes(1);
  expect(run.mock.calls[0]![0].text).toBe(request.text);
  expect(deps.onUsage).toHaveBeenCalledWith('one', { step, point, meta, accountId: 'fixed' });
  expect(runner.dispose).toHaveBeenCalledTimes(1);
});

it('开发请求也只接收澄清，不解读指令为开工', async () => {
  const { deps, run } = setup();
  const clarify = { kind: 'clarify', text: '要修改哪个工作空间？' };
  run.mockResolvedValue({ text: JSON.stringify(clarify) });
  expect(await createFrontTextPort(db, deps).answer({ ...request, text: '帮我改一下' })).toEqual({ id: 'one', ...clarify });
});

it.each([['new', '未创建开发任务'], ['supplement', '没有发给负责人']])('无执行入口时 %s 不产生任务回执，重开沿用原答复', async (kind, notice) => {
  const { deps, run } = setup();
  run.mockResolvedValue({ text: JSON.stringify({ kind }) });
  const result = await createFrontTextPort(db, deps).answer(request);
  expect(result).toEqual({ id: request.id, kind: 'answer', intent: kind, text: expect.stringContaining(notice) });
  expect(await createFrontTextPort(db, deps).inspect(request)).toEqual(result);
  expect(run).toHaveBeenCalledTimes(1);
});

it.each(['', 'ok', '{"kind":"new","workspaceId":"local"}', '{"kind":"supplement","itemId":1}', '{"kind":"create","text":"开工"}', '{"kind":"answer","text":" "}',
  '{"kind":"answer","text":"ok","id":"two"}'])('无效输出不作答也不重试：%s', async text => {
  const { deps, run } = setup();
  run.mockResolvedValue({ text });
  const port = createFrontTextPort(db, deps);
  expect(await port.answer(request)).toBe('unknown');
  expect(await port.answer(request)).toBe('unknown');
  expect(run).toHaveBeenCalledTimes(1);
});

it('不选默认路线，不以未获授权或已取消的身份预热', async () => {
  const { deps, create, controller } = setup();
  for (const patch of [{ accountId: '' }, { model: '' }, { generation: 0 }, { group: 'pi' as const }]) {
    expect(() => createFrontTextPort(db, { ...deps, binding: { ...deps.binding, ...patch } })).toThrow();
  }
  expect(await createFrontTextPort(db, { ...deps, authorize: () => undefined }).answer(request)).toBe('unknown');
  controller.abort();
  expect(await createFrontTextPort(db, deps).answer({ ...request, id: 'two' })).toBe('unknown');
  expect(create).not.toHaveBeenCalled();
});

it.each([{ accountId: 'other' }, { accountGeneration: 4 }, { accountCurrent: undefined }, { accountFamily: 'pi' }])(
  '预热后实际账号不符不投递：%j', async patch => {
    const { deps, runner, run } = setup();
    Object.assign(runner, patch);
    expect(await createFrontTextPort(db, deps).answer(request)).toBe('unknown');
    expect(run).not.toHaveBeenCalled();
    expect(runner.dispose).toHaveBeenCalledOnce();
  });

it.each(['代次', '位置', '用量身份', '额度失败'])('调用后%s异常保留实际用量，不换号不重发', async reason => {
  const { deps, current, run, create } = setup();
  const actual = reason === '用量身份' ? { ...meta, account: 'other' } : meta;
  run.mockImplementation(async r => {
    r.onUsage?.(point, actual);
    if (reason === '代次') current.mockReturnValue(false);
    if (reason === '位置') deps.authorize = () => undefined;
    if (reason === '额度失败') throw new Error('quota');
    return { text: JSON.stringify(answer) };
  });
  const port = createFrontTextPort(db, deps);
  expect(await port.answer(request)).toBe('unknown');
  expect(await port.inspect(request)).toBe('unknown');
  expect(await createFrontTextPort(db, deps).answer(request)).toBe('unknown');
  expect(create).toHaveBeenCalledOnce();
  expect(deps.onUsage).toHaveBeenCalledWith('one', expect.objectContaining({ point, meta: actual, accountId: actual.account }));
});

it('预热超时不等待引擎，释放 runner', async () => {
  vi.useFakeTimers();
  const { deps, runner, run } = setup();
  Object.assign(runner, { ready: new Promise<void>(() => {}) });
  const pending = createFrontTextPort(db, deps).answer(request);
  await vi.advanceTimersByTimeAsync(deps.timeoutMs);
  expect(await pending).toBe('unknown');
  expect(run).not.toHaveBeenCalled();
  expect(runner.dispose).toHaveBeenCalledOnce();
});

it('中途取消通知引擎，迟到答复不能入库', async () => {
  const { deps, controller, run, runner } = setup();
  let late!: () => void;
  run.mockImplementation(() => new Promise(resolve => {
    late = () => resolve({ text: JSON.stringify(answer) });
    controller.abort();
  }));
  const port = createFrontTextPort(db, deps);
  expect(await port.answer(request)).toBe('unknown');
  expect(run.mock.calls[0]![0].signal.aborted).toBe(true);
  late();
  expect(await port.inspect(request)).toBe('unknown');
  expect(runner.dispose).toHaveBeenCalledOnce();
});

it('同号估算可修正，失败可重放，只抑制上次成功的完全相同帧', async () => {
  const { deps, run } = setup();
  const usage = vi.fn().mockImplementationOnce(() => { throw new Error('busy'); });
  deps.onUsage = usage;
  run.mockImplementation(async r => {
    const estimate = { ...point, estimated: true as const, output: 2 };
    r.onUsage?.(estimate, meta);
    r.onUsage?.(estimate, meta);
    r.onUsage?.({ ...estimate }, { ...meta });
    r.onUsage?.({ ...point, output: 8 }, meta);
    r.onUsage?.({ ...point, output: 8 }, meta);
    return { text: JSON.stringify(answer) };
  });
  const port = createFrontTextPort(db, deps);
  expect(await port.answer(request)).toEqual({ ...answer, id: request.id });
  await port.stop();
  expect(usage.mock.calls.map(([, info]) => info.point.output)).toEqual([2, 2, 8]);
});

it('并发操作使用相同点号，各自独立记账', async () => {
  const { deps, create, runner } = setup();
  create.mockImplementation(() => ({ ...runner }));
  const port = createFrontTextPort(db, deps);
  await Promise.all([port.answer(request), port.answer({ ...request, id: 'two' })]);
  await port.stop();
  expect(deps.onUsage).toHaveBeenCalledTimes(2);
  for (const id of ['one', 'two']) expect(deps.onUsage).toHaveBeenCalledWith(id, expect.objectContaining({ point }));
});

it('创建 runner 时重入 stop 也须等待关闭，关闭失败只拒绝停止回执', async () => {
  const { deps, create, runner, run } = setup();
  const port = createFrontTextPort(db, deps);
  const error = new Error('close failed');
  let reject!: (error: Error) => void;
  const close = vi.fn(() => new Promise<void>((_, fail) => { reject = fail; }));
  Object.assign(runner, { stop: close });
  create.mockImplementation(() => { void port.stop(); return runner; });
  expect(await port.answer(request)).toBe('unknown');
  expect(run).not.toHaveBeenCalled();
  const stopped = port.stop();
  expect(port.stop()).toBe(stopped);
  reject(error);
  await expect(stopped).rejects.toBe(error);
  expect(close).toHaveBeenCalledOnce();
  expect(await port.inspect(request)).toBe('unknown');
  expect(await port.answer({ ...request, id: 'later' })).toBe('unknown');
  expect(create).toHaveBeenCalledOnce();
});

it('不响应取消的运行有等待上限，超时后不再交付用量或写答复', async () => {
  vi.useFakeTimers();
  const { deps, run, controller } = setup();
  run.mockImplementation(() => {
    controller.abort();
    return new Promise(() => {});
  });
  const port = createFrontTextPort(db, deps);
  expect(await port.answer(request)).toBe('unknown');
  const usage = run.mock.calls[0]![0].onUsage!;
  usage(point, meta);
  usage(point, meta);
  const check = expect(port.stop()).rejects.toThrow(/^前台停止超时$/);
  await vi.advanceTimersByTimeAsync(5500);
  await check;
  usage({ ...point, id: 'late' }, meta);
  expect(deps.onUsage).toHaveBeenCalledOnce();
  expect(await port.inspect(request)).toBe('unknown');
});
