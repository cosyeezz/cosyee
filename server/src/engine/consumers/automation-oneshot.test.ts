import { afterEach, expect, it, vi } from 'vitest';
import type { EngineEvent } from '@cosyee/shared';
import { fixture as createRuntimeFixture } from '../runtime/fake-adapter.js';
import { drainCleanup } from '../runtime/cancellation.js';
import { createMockFixture } from '../testing/mock-engine.js';
import { executeAgent, type AutomationPayload } from './automation.js';
import { oneShot } from './oneshot.js';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function tick(ms = 10) { return new Promise((resolve) => setTimeout(resolve, ms)); }
async function waitUntil(check: () => boolean | Promise<boolean>, ms = 1500) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await tick(2);
  }
  throw new Error('等待超时');
}

it('自动化新建会话：拼接任务提示、无人值守、只读资源并返回摘要', async () => {
  const f = createMockFixture();
  cleanups.push(() => f.dispose());
  f.script([{ kind: 'text', text: '任务完成' }, { kind: 'end' }]);
  const sessions: [string, string | undefined][] = [];
  const ac = new AbortController();
  const payload: AutomationPayload = {
    kind: 'agent', prompt: '检查日报', cwd: f.cwd, backend: f.type,
    session: 'new', readOnly: true, model: 'small',
  };
  const result = await executeAgent(payload, {
    id: 'run-9', taskName: '日报', number: 3, signal: ac.signal,
    onSession: (id, accountId) => sessions.push([id, accountId]),
  }, { registry: f.registry, toolkitCommand: 'cosyee-tool' });
  expect(result).toMatchObject({ status: 'ok', output: '任务完成', summary: '任务完成', accountId: 'first' });
  expect(result.sessionId).toBeTruthy();
  expect(sessions).toEqual([[result.sessionId, 'first']]);
  const request = (await f.lastRequest())!;
  expect(request.tools).not.toContain('Edit');
  expect(request.tools).not.toContain('AskUserQuestion');
  expect(request.tools).not.toContain('ExitPlanMode');
  const content = request.messages[0].content.map((c) => c.type === 'text' ? c.text : '').join('');
  expect(content).toContain('检查日报');
  expect(content).toContain('定时任务「日报」');
  expect(content).toContain('runId=run-9');
  expect(content).toContain('cosyee-tool schedule report --run run-9');
  const info = await (await f.registry.session(result.sessionId!)).info();
  expect(info.kind).toBe('automation');
  expect(info.status).toBe('idle');
  const raw = await f.registry.session(result.sessionId!) as any;
  expect(raw.options).toMatchObject({ unattended: true, ephemeral: false });
});

it('自动化复用会话：校验绑定与目录，配置模型强度后沿用原会话', async () => {
  const f = createMockFixture();
  cleanups.push(() => f.dispose());
  f.script([{ kind: 'text', text: '第一次' }, { kind: 'end' }]);
  const base: AutomationPayload = {
    kind: 'agent', prompt: '初次', cwd: f.cwd, backend: f.type, session: 'new',
  };
  const first = await executeAgent(base, {
    id: 'r1', taskName: '任务', number: 1, signal: new AbortController().signal, onSession: () => {},
  }, { registry: f.registry, toolkitCommand: 'tool' });
  expect(first.status).toBe('ok');
  f.script([{ kind: 'text', text: '第二次' }, { kind: 'end' }]);
  const onSession = vi.fn();
  const reused = await executeAgent({
    ...base, session: 'reuse', sessionId: first.sessionId, prompt: '继续', model: 'large', effort: 'high',
  }, {
    id: 'r2', taskName: '任务', number: 2, backendAccount: 'first',
    signal: new AbortController().signal, onSession,
  }, { registry: f.registry, toolkitCommand: 'tool' });
  expect(reused).toMatchObject({ status: 'ok', output: '第二次', sessionId: first.sessionId, accountId: 'first' });
  expect(onSession.mock.calls).toEqual([[first.sessionId, 'first']]);
  expect(await f.lastRequest()).toMatchObject({ model: 'large', effort: 'high' });
  expect((await f.registry.session(first.sessionId!)).sessionId).toBe(first.sessionId);

  // 指定后端账号与会话实际账号不一致时报错
  const mismatch = await executeAgent({
    ...base, session: 'reuse', sessionId: first.sessionId, prompt: 'x',
  }, {
    id: 'r3', taskName: '任务', number: 3, backendAccount: 'second',
    signal: new AbortController().signal, onSession: () => {},
  }, { registry: f.registry, toolkitCommand: 'tool' });
  expect(mismatch.status).toBe('fail');
  expect(mismatch.summary).toContain('不一致');

  // 工作目录不一致报错
  const wrongCwd = await executeAgent({
    ...base, cwd: '/other/dir', session: 'reuse', sessionId: first.sessionId, prompt: 'x',
  }, {
    id: 'r4', taskName: '任务', number: 4,
    signal: new AbortController().signal, onSession: () => {},
  }, { registry: f.registry, toolkitCommand: 'tool' });
  expect(wrongCwd.status).toBe('fail');
  expect(wrongCwd.summary).toContain('工作目录');
});

it('自动化指定坏账号直接失败，不悄悄回落；失败摘要与取消行为', async () => {
  const f = createMockFixture();
  cleanups.push(() => f.dispose());
  const payload: AutomationPayload = {
    kind: 'agent', prompt: 'x', cwd: f.cwd, backend: f.type, session: 'new', account: 'disabled',
  };
  const run = {
    id: 'r', taskName: 't', number: 1, signal: new AbortController().signal, onSession: () => {},
  };
  const bad = await executeAgent(payload, run, { registry: f.registry, toolkitCommand: 'tool' });
  expect(bad).toMatchObject({ status: 'fail' });
  expect(bad.summary).toContain('不可用');
  expect(bad.sessionId).toBeUndefined();

  f.script([{ kind: 'fail', code: 'TIMEOUT' }]);
  const failed = await executeAgent({ ...payload, account: undefined }, run, {
    registry: f.registry, toolkitCommand: 'tool',
  });
  expect(failed.status).toBe('fail');
  expect(failed.summary).toBeTruthy();

  const ac = new AbortController();
  ac.abort('已取消');
  await expect(executeAgent({ ...payload, account: undefined }, { ...run, signal: ac.signal }, {
    registry: f.registry, toolkitCommand: 'tool',
  })).rejects.toBe('已取消');
});

it('自动化长错误摘要截断，回合错误返回 fail', async () => {
  const f = createMockFixture();
  cleanups.push(() => f.dispose());
  f.script([{ kind: 'fail', code: 'AUTH_REQUIRED' }]);
  const result = await executeAgent({
    kind: 'agent', prompt: 'x', cwd: f.cwd, backend: f.type, session: 'new',
  }, {
    id: 'r', taskName: 't', number: 1, signal: new AbortController().signal, onSession: () => {},
  }, { registry: f.registry, toolkitCommand: 'tool' });
  expect(result.status).toBe('fail');
  expect((result.summary ?? '').length).toBeLessThanOrEqual(500);
});

it.each([
  { mode: 'new', failure: 'none' },
  { mode: 'reuse', failure: 'none' }, // 首次复用还没有 sessionId，也走 open。
  { mode: 'new', failure: 'remove' },
  { mode: 'new', failure: 'both' },
] as const)('自动化 open 返回前取消：删除新会话，失败时兜底关闭（$mode，failure=$failure）', async ({ mode, failure }) => {
  const f = createRuntimeFixture();
  cleanups.push(() => f.dispose());
  const engine = await f.registry.get(f.type);
  const session = await engine.open({ cwd: f.cwd, kind: 'automation', unattended: true });
  expect(f.registry.store.get(session.sessionId)?.kind).toBe('automation');
  const remove = vi.spyOn(session, 'remove');
  const close = vi.spyOn(session, 'close');
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  if (failure !== 'none') remove.mockRejectedValueOnce(new Error('删除失败'));
  if (failure === 'both') close.mockRejectedValueOnce(new Error('关闭失败'));
  const ac = new AbortController();
  const onSession = vi.fn();
  vi.spyOn(engine, 'open').mockImplementationOnce(async () => {
    ac.abort('取消新建');
    return session;
  });

  await expect(executeAgent({
    kind: 'agent', prompt: 'x', cwd: f.cwd, backend: f.type, session: mode,
  }, {
    id: 'r', taskName: 't', number: 1, signal: ac.signal, onSession,
  }, { registry: f.registry, toolkitCommand: 'tool' })).rejects.toBe('取消新建');
  await drainCleanup(f.registry, 1000);
  expect(onSession).not.toHaveBeenCalled();
  if (failure === 'none') {
    expect(f.registry.store.get(session.sessionId)).toBeUndefined();
    expect(await f.registry.sessions()).toEqual([]);
    expect(close).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  } else {
    expect(close).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls.map(([, message]) => message)).toEqual(
      failure === 'both' ? ['删除失败', '关闭失败'] : ['删除失败'],
    );
  }
  expect(remove).toHaveBeenCalledTimes(1);
});

it.each(['resume', 'configure'])('自动化 %s 返回前取消：只关闭迟到的复用绑定，不删除或回写', async (stage) => {
  const f = createMockFixture();
  cleanups.push(() => f.dispose());
  const engine = await f.registry.get(f.type);
  const session = await engine.open({ cwd: f.cwd, kind: 'automation', unattended: true, model: 'small' });
  const remove = vi.spyOn(session, 'remove');
  const close = vi.spyOn(session, 'close');
  const configure = vi.spyOn(session, 'configure');
  const ac = new AbortController();
  const onSession = vi.fn();
  if (stage === 'resume') {
    vi.spyOn(f.registry, 'session').mockImplementationOnce(async () => {
      ac.abort('取消复用');
      return session;
    });
  } else {
    configure.mockImplementationOnce(async () => {
      ac.abort('取消复用');
      return { revision: 1, fields: {} };
    });
  }

  await expect(executeAgent({
    kind: 'agent', prompt: 'x', cwd: f.cwd, backend: f.type, session: 'reuse', sessionId: session.sessionId, model: 'large',
  }, {
    id: 'r', taskName: 't', number: 1, signal: ac.signal, onSession,
  }, { registry: f.registry, toolkitCommand: 'tool' })).rejects.toBe('取消复用');
  await drainCleanup(f.registry, 1000);
  expect(remove).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledTimes(stage === 'resume' ? 1 : 0);
  expect(onSession).not.toHaveBeenCalled();
  expect(configure).toHaveBeenCalledTimes(stage === 'resume' ? 0 : 1);
});

it('自动化运行中 abort 中断回合并重抛取消原因', async () => {
  const f = createMockFixture();
  cleanups.push(() => f.dispose());
  f.script([{ kind: 'gate', id: 'hold' }, { kind: 'end' }]);
  const ac = new AbortController();
  let sessionId: string | undefined;
  const task = executeAgent({
    kind: 'agent', prompt: '运行中取消', cwd: f.cwd, backend: f.type, session: 'new',
  }, {
    id: 'run-abort', taskName: '取消', number: 1, signal: ac.signal,
    onSession: (id) => { sessionId = id; },
  }, { registry: f.registry, toolkitCommand: 'tool' });
  await waitUntil(async () => {
    if (!sessionId) return false;
    const session = await f.registry.session(sessionId).catch(() => undefined);
    return !!session?.state().turn;
  });
  const session = await f.registry.session(sessionId!);
  expect(session.state().turn?.messageIds).toContain('run-abort');
  ac.abort('停止自动化');
  await expect(task).rejects.toBe('停止自动化');
  await waitUntil(() => session.state().turn === null);
  expect(session.state().queue).toEqual([]);
});

it('oneShot 按路线回退，成功返回文本并关闭临时会话', async () => {
  const f = createMockFixture();
  cleanups.push(() => f.dispose());
  f.script([{ kind: 'text', text: '答案' }, { kind: 'end' }]);
  const deltas: string[] = [];
  const infos: string[] = [];
  const result = await oneShot(f.registry, {
    cwd: f.cwd, content: [{ type: 'text', text: '问题' }],
    routes: [
      { type: f.type, accountId: 'disabled' },
      { type: f.type, accountId: 'second', model: 'small' },
    ],
    onDelta: (part) => deltas.push(part),
    onSession: (info) => infos.push(info.account.accountId),
  });
  expect(result).toMatchObject({ text: '答案', info: { account: { accountId: 'second' } } });
  expect(deltas).toEqual(['答案']);
  expect(infos).toEqual(['second']);
  await expect(f.registry.session(result.info.sessionId)).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND' });
  expect((await f.lastRequest())?.tools).toEqual([]);
});

it('oneShot 输出首个增量后失败不回退到下一路线', async () => {
  const f = createMockFixture();
  cleanups.push(() => f.dispose());
  f.script([{ kind: 'text', text: '部分' }, { kind: 'fail', code: 'TRANSPORT_LOST' }]);
  let sessions = 0;
  await expect(oneShot(f.registry, {
    cwd: f.cwd, content: [{ type: 'text', text: '问题' }],
    routes: [{ type: f.type, accountId: 'first' }, { type: f.type, accountId: 'second' }],
    onSession: () => { sessions++; },
  })).rejects.toMatchObject({ code: 'TRANSPORT_LOST' });
  expect(sessions).toBe(1);
});

it('oneShot 超时、调用方取消与 close 后清理', async () => {
  const f = createMockFixture();
  cleanups.push(() => f.dispose());
  f.script([{ kind: 'gate', id: 'never' }, { kind: 'end' }]);
  let sessionId: string | undefined;
  await expect(oneShot(f.registry, {
    cwd: f.cwd, content: [{ type: 'text', text: '慢' }], timeoutMs: 40,
    routes: [{ type: f.type, accountId: 'first' }],
    onSession: (info) => { sessionId = info.sessionId; },
  })).rejects.toMatchObject({ code: 'TIMEOUT' });
  expect(sessionId).toBeTruthy();
  await expect(f.registry.session(sessionId!)).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND' });

  const ac = new AbortController();
  ac.abort('手动取消');
  let opened = false;
  await expect(oneShot(f.registry, {
    cwd: f.cwd, content: [{ type: 'text', text: 'x' }], signal: ac.signal,
    routes: [{ type: f.type }],
    onSession: () => { opened = true; },
  })).rejects.toBe('手动取消');
  expect(opened).toBe(false);
  await tick();
});

const assistantFrame = (text: string) => ({
  type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] },
});
const deltaFrame = (text: string) => ({
  type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } },
});

async function oneShotWithFrames(frames: unknown[], end: { text?: string; omit?: boolean } = { omit: true }) {
  const f = createMockFixture();
  cleanups.push(() => f.dispose());
  const engine = await f.registry.get(f.type);
  const originalOpen = engine.open.bind(engine);
  vi.spyOn(engine, 'open').mockImplementation(async (options) => {
    const session = await originalOpen(options);
    const originalEvents = session.events.bind(session);
    vi.spyOn(session, 'events').mockImplementation(((after?: any, o?: any) => (async function* () {
      let replaced = false;
      for await (const event of originalEvents(after, o) as AsyncIterable<EngineEvent>) {
        if (event.kind === 'message' && (event.data as any)?.type === 'assistant' && !replaced) {
          replaced = true;
          for (const frame of frames) yield { ...event, data: frame } as EngineEvent;
          continue;
        }
        if (event.kind === 'turn.end') {
          const data = { ...event.data };
          if (end.omit) delete (data as any).text;
          else if (end.text !== undefined) (data as any).text = end.text;
          yield { ...event, data } as EngineEvent;
          continue;
        }
        yield event;
      }
    })()) as any);
    return session;
  });
  f.script([{ kind: 'text', text: '占位' }, { kind: 'end' }]);
  const deltas: string[] = [];
  const result = await oneShot(f.registry, {
    cwd: f.cwd, content: [{ type: 'text', text: '问题' }],
    routes: [{ type: f.type, accountId: 'first', model: 'small' }],
    onDelta: (part) => deltas.push(part),
  });
  return { result, deltas };
}

it('oneShot 多个完整帧只输出一次，delta 与完整帧不重复累加', async () => {
  const multi = await oneShotWithFrames([assistantFrame('一'), assistantFrame('二')]);
  expect(multi.deltas).toEqual(['一']);
  expect(multi.result.text).toBe('一');

  const fullAfterDelta = await oneShotWithFrames([
    deltaFrame('你'), deltaFrame('好'), assistantFrame('你好'),
  ]);
  expect(fullAfterDelta.deltas).toEqual(['你', '好']);
  expect(fullAfterDelta.result.text).toBe('你好');

  const deltaAfterFull = await oneShotWithFrames([
    assistantFrame('完整'), deltaFrame('追加'),
  ]);
  expect(deltaAfterFull.deltas).toEqual(['完整']);
  expect(deltaAfterFull.result.text).toBe('完整');
});

it('oneShot 空 end.text 回退到已累计文本', async () => {
  const empty = await oneShotWithFrames([deltaFrame('你'), deltaFrame('好')], { text: '' });
  expect(empty.deltas).toEqual(['你', '好']);
  expect(empty.result.text).toBe('你好');
});

it('oneShot 增量后完整帧只补发前缀剩余并作为空 end.text 回退', async () => {
  const prefix = await oneShotWithFrames([deltaFrame('你'), assistantFrame('你好')], { text: '' });
  expect(prefix.deltas).toEqual(['你', '好']);
  expect(prefix.result.text).toBe('你好');

  const same = await oneShotWithFrames([
    deltaFrame('你'), deltaFrame('好'), assistantFrame('你好'), deltaFrame('多余'),
  ], { text: '' });
  expect(same.deltas).toEqual(['你', '好']);
  expect(same.result.text).toBe('你好');

  // 完整帧与已输出增量不是前缀关系：不追加完整帧，最终以首个完整帧为准。
  const divergent = await oneShotWithFrames([deltaFrame('你'), assistantFrame('您好')], { text: '' });
  expect(divergent.deltas).toEqual(['你']);
  expect(divergent.result.text).toBe('您好');

  const endWins = await oneShotWithFrames([deltaFrame('你'), assistantFrame('你好')], { text: '最终' });
  expect(endWins.deltas).toEqual(['你', '好']);
  expect(endWins.result.text).toBe('最终');
});
