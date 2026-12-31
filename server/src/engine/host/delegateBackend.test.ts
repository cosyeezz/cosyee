import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CachePoint } from '@cosyee/shared';
import { BackendError } from '../../delegate/backend.js';
import { classifyFailure } from '../../delegate/failure.js';
import type { SyncedMcp } from '../../delegate/mcpSync.js';
import { fault, type EngineAdapter, type EngineSession } from '../contract.js';
import type { ConformanceFixture, ScriptStep } from '../conformance/fixture.js';
import { FakeCli } from '../adapters/acp/fake.js';
import { createKiroCliAdapter } from '../adapters/kirocli/index.js';
import { createHostTestRegistry } from '../runtime/testing.js';
import { createMockFixture } from '../testing/mock-engine.js';
import { createKit } from './oneshotTestKit.js';
import {
  cachePointFromUsage,
  createDelegateBackend,
  createDelegateBackends,
  DelegateEventTranslator,
  normalizeFailureMessage,
  toBackendError,
  type GenericDelegateBackend,
} from './delegateBackend.js';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function tick(ms = 10) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(check: () => boolean | Promise<boolean>, ms = 1500) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await tick(2);
  }
  throw new Error('等待超时');
}

function setup() {
  const f = createMockFixture();
  cleanups.push(() => f.dispose());
  return f;
}

async function setupBackend() {
  const f = setup();
  const dir = createDelegateBackends(f.registry);
  cleanups.push(() => dir.dispose());
  const backend = await dir.get(f.type);
  if (!backend) throw new Error('没有找到默认后端');
  return { f, dir, backend };
}

function textContent(text: string) {
  return [{ type: 'text' as const, text }];
}

async function waitPrompt(f: ConformanceFixture, text: string) {
  await waitFor(async () => {
    const request = await f.lastRequest();
    return !!request?.messages.some((m) => m.content.some((c) => c.type === 'text' && c.text === text));
  });
}

async function captureError(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('预期失败但没有抛错');
}

function signal() {
  return new AbortController().signal;
}

function makeUnseenAdapter(type: string, label = '新引擎') {
  return { type, label, icon: 'test' } as unknown as EngineAdapter;
}

function unseenEngine(f: ConformanceFixture, type: string) {
  return f.registry.get(type) as unknown as Promise<{ scripts: ScriptStep[][]; sessions: Map<string, EngineSession> }>;
}

describe('D1 目录', () => {
  it('list/byId/get、可用性、模型与缓存，以及 watch 自动加入新注册引擎', async () => {
    const f = setup();
    const dir = createDelegateBackends(f.registry);
    cleanups.push(() => dir.dispose());

    const list = await dir.list();
    expect(list.map((b) => b.id)).toEqual(['scripted']);
    const backend = dir.byId(f.type);
    expect(backend).not.toBeNull();
    expect(await dir.get(f.type)).toBe(backend);
    expect(await dir.get('missing')).toBeNull();
    expect(backend!.label).toBe('模拟引擎');
    expect(backend!.available()).toBe(true);
    expect(backend!.availability()).toEqual({ ok: true });
    expect(backend!.accountAvailability('first')).toEqual({ ok: true });
    expect(backend!.accountAvailability('disabled').ok).toBe(false);

    const models = await backend!.models({ cwd: f.cwd });
    expect(models.models).toEqual([
      { value: 'small', displayName: 'small', images: true, efforts: ['low', 'high'], defaultEffort: 'low', isDefault: true },
      { value: 'large', displayName: 'large', images: true, efforts: ['low', 'high'], defaultEffort: 'low' },
    ]);
    expect(models.current).toEqual({ model: 'small', effort: 'low' });
    expect(typeof models.at).toBe('number');
    expect(backend!.cachedModels()).toEqual(models);
    expect(backend!.cachedModels('first')).toEqual(models);
    const copy = backend!.cachedModels()!;
    copy.models.pop();
    expect(backend!.cachedModels()!.models).toHaveLength(2);
    const second = await backend!.models({ cwd: f.cwd, accountId: 'second' });
    expect(backend!.cachedModels('second')).toEqual(second);

    const unregister = f.registry.register(makeUnseenAdapter('unseen'));
    cleanups.push(() => unregister());
    await waitFor(() => dir.byId('unseen') !== null);
    const unseenBackend = dir.byId('unseen')!;
    expect(unseenBackend.label).toBe('新引擎');
    expect(await dir.get('unseen')).toBe(unseenBackend);
    const engine = await unseenEngine(f, 'unseen');
    engine.scripts.push([{ kind: 'text', text: '来自新引擎' }, { kind: 'end' }]);
    const result = await unseenBackend.run({ cwd: f.cwd, prompt: '你好', signal: signal() });
    expect(result).toMatchObject({
      stopReason: 'end_turn',
      response: '来自新引擎',
      accountId: 'first',
      toolCalls: 0,
    });
    expect(result.sessionId).toBeTruthy();

    const unregisterTmp = f.registry.register(makeUnseenAdapter('tmp', '临时引擎'));
    await waitFor(() => dir.byId('tmp') !== null);
    const tmp = dir.byId('tmp')!;
    await unregisterTmp();
    await waitFor(() => !tmp.available());
    expect(tmp.availability().ok).toBe(false);
  });

  it('createDelegateBackend 可单独按类型创建，未知类型保持不可用', async () => {
    const f = setup();
    const backend = await createDelegateBackend(f.registry, f.type);
    expect(backend.label).toBe('模拟引擎');
    expect(backend.available()).toBe(true);
    expect(backend.accountAvailability('first').ok).toBe(true);
    const missing = await createDelegateBackend(f.registry, 'nope');
    expect(missing.available()).toBe(false);
    expect(missing.availability().ok).toBe(false);
  });

  it('availability 与 accountAvailability 顺序：引擎不可用原因优先于账号不存在与未登录', async () => {
    const f = setup();
    const backend = await createDelegateBackend(f.registry, f.type);
    const base = (await f.registry.list()).find((d) => d.type === f.type)!;
    const ready = { ref: { machine: 'local', type: f.type, accountId: 'ready' }, label: '就绪', state: 'ready' as const, isDefault: true };
    const unauth = { ref: { machine: 'local', type: f.type, accountId: 'unauth' }, label: '未登录', state: 'auth-required' as const, isDefault: false };
    const off = { ref: { machine: 'local', type: f.type, accountId: 'off' }, label: '停用', state: 'disabled' as const, isDefault: false };
    backend.update({ ...base, available: true, reason: undefined }, [ready, unauth, off]);
    expect(backend.availability()).toEqual({ ok: true });
    expect(backend.accountAvailability('ready')).toEqual({ ok: true });
    expect(backend.accountAvailability('unauth')).toEqual({ ok: false, reason: '账号未登录' });
    expect(backend.accountAvailability('off')).toEqual({ ok: false, reason: '账号已停用' });
    expect(backend.accountAvailability('absent')).toEqual({ ok: false, reason: '账号不存在' });
    backend.update(
      { ...base, available: false, reason: 'Codex CLI 版本过低（0.144.0，需要 0.145.0 或更新），请升级' },
      [ready, unauth, off],
    );
    expect(backend.availability()).toEqual({ ok: false, reason: 'Codex CLI 版本过低（0.144.0，需要 0.145.0 或更新），请升级' });
    expect(backend.accountAvailability('absent')).toEqual({ ok: false, reason: 'Codex CLI 版本过低（0.144.0，需要 0.145.0 或更新），请升级' });
    expect(backend.accountAvailability('unauth')).toEqual({ ok: false, reason: 'Codex CLI 版本过低（0.144.0，需要 0.145.0 或更新），请升级' });
  });
});

describe('D2 新会话', () => {
  it('建会话、账号/模型回调、MCP 两种传输与 routeAccountId', async () => {
    const { f, backend } = await setupBackend();
    f.script([{ kind: 'text', text: '你好' }, { kind: 'end' }]);
    const sessions: [string, string | undefined][] = [];
    const models: { model: string; effort?: string | null }[] = [];
    const updates: unknown[] = [];
    const mcpServers: SyncedMcp[] = [
      { name: 's1', type: 'stdio' as const, command: 'node', args: ['a.js'], env: { K: 'V' } },
      { name: 's2', type: 'http' as const, url: 'http://x', headers: { H: '1' } },
      { name: 's3', type: 'sse' as const, url: 'http://y', headers: {} },
    ];
    const result = await backend.run({
      cwd: f.cwd,
      prompt: '做点事',
      systemPrompt: '提示词',
      defaults: { model: 'large', effort: 'high' },
      mcpServers,
      signal: signal(),
      onSession: (sessionId, accountId) => { sessions.push([sessionId, accountId]); },
      onModel: (m) => { models.push(m); },
      onUpdate: (u) => { updates.push(u); },
    });
    expect(result).toMatchObject({
      stopReason: 'end_turn',
      response: '你好',
      accountId: 'first',
      toolCalls: 0,
    });
    expect(sessions).toEqual([[result.sessionId, 'first']]);
    expect(models).toEqual([{ model: 'large', effort: 'high' }]);
    expect(updates).toContainEqual({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '你好' },
    });

    const session = await f.registry.session(result.sessionId) as unknown as { options: Record<string, any> };
    expect(session.options).toMatchObject({
      cwd: f.cwd,
      kind: 'delegate',
      unattended: true,
      ephemeral: false,
      systemPrompt: '提示词',
      model: 'large',
      effort: 'high',
      account: { accountId: 'first' },
    });
    expect(session.options.resources).toEqual({
      mcp: {
        add: [
          { name: 's1', transport: 'stdio', command: 'node', args: ['a.js'], env: { K: 'V' } },
          { name: 's2', transport: 'http', url: 'http://x', headers: { H: '1' } },
          { name: 's3', transport: 'sse', url: 'http://y', headers: {} },
        ],
      },
    });

    f.script([{ kind: 'text', text: '二号' }, { kind: 'end' }]);
    const secondSessions: [string, string | undefined][] = [];
    const second = await backend.run({
      cwd: f.cwd,
      prompt: '换账号',
      routeAccountId: 'second',
      signal: signal(),
      onSession: (sessionId, accountId) => { secondSessions.push([sessionId, accountId]); },
    });
    expect(second).toMatchObject({ response: '二号', accountId: 'second' });
    expect(secondSessions).toEqual([[second.sessionId, 'second']]);
    const secondSession = await f.registry.session(second.sessionId) as unknown as { options: Record<string, any> };
    expect(secondSession.options.account).toMatchObject({ accountId: 'second' });

    // 旧的 o.account 不再给新引擎兜底：无 routeAccountId 时交给引擎默认账号
    f.script([{ kind: 'end' }]);
    const fallback = await backend.run({
      cwd: f.cwd,
      prompt: '旧账号字段',
      account: { id: 'second', dir: null },
      signal: signal(),
    });
    expect(fallback.accountId).toBe('first');
  });
});

describe('D3 续接', () => {
  it('同会话 configure 更新模型/强度/系统提示，cwd 不一致带 sessionId 与 accountId 报错', async () => {
    const { f, backend } = await setupBackend();
    f.script([{ kind: 'text', text: '一' }, { kind: 'end' }]);
    const first = await backend.run({ cwd: f.cwd, prompt: '开始', signal: signal() });
    expect(first.response).toBe('一');

    const mismatch = await captureError(backend.run({
      cwd: '/other/dir',
      prompt: '目录不对',
      sessionId: first.sessionId,
      signal: signal(),
    }));
    expect(mismatch).toBeInstanceOf(BackendError);
    const mismatchError = mismatch as BackendError;
    expect(mismatchError.sessionId).toBe(first.sessionId);
    expect(mismatchError.accountId).toBe('first');

    f.script([{ kind: 'text', text: '二' }, { kind: 'end' }]);
    const models: { model: string; effort?: string | null }[] = [];
    const sessions: [string, string | undefined][] = [];
    const second = await backend.run({
      cwd: f.cwd,
      prompt: '继续',
      sessionId: first.sessionId,
      resume: { model: 'large', effort: 'high' },
      systemPrompt: '更新',
      signal: signal(),
      onSession: (sessionId, accountId) => { sessions.push([sessionId, accountId]); },
      onModel: (m) => { models.push(m); },
    });
    expect(second).toMatchObject({
      stopReason: 'end_turn',
      response: '二',
      sessionId: first.sessionId,
      accountId: 'first',
      toolCalls: 0,
    });
    expect(sessions).toEqual([[first.sessionId, 'first']]);
    expect(models.at(-1)).toEqual({ model: 'large', effort: 'high' });

    const engine = await f.registry.get(f.type) as unknown as { sessions: Map<string, unknown> };
    expect(engine.sessions.size).toBe(1);
    const session = await f.registry.session(first.sessionId) as unknown as { options: Record<string, any> };
    expect(session.options).toMatchObject({ model: 'large', effort: 'high', systemPrompt: '更新' });
    const request = await f.lastRequest();
    expect(request).toMatchObject({ model: 'large', effort: 'high', systemPrompt: '更新' });
  });

  it.each(['完成', '抛错', '取消'])('同一会话拒绝并发 run，首轮%s后可续接', async (outcome) => {
    const { f, backend } = await setupBackend();
    f.script([
      { kind: 'gate', id: 'busy' },
      outcome === '抛错' ? { kind: 'fail', code: 'INVALID_ARGUMENT' } : { kind: 'text', text: '首轮结果' },
      { kind: 'end' },
    ]);
    let sessionId = '';
    const ac = new AbortController();
    const first = backend.run({
      cwd: f.cwd, prompt: '首轮', signal: ac.signal,
      onSession: (id) => { sessionId = id; },
    });
    await waitPrompt(f, '首轮');
    const session = await f.registry.session(sessionId);
    const close = vi.spyOn(session, 'close');
    const options = { cwd: f.cwd, sessionId, signal: signal() };
    try {
      const second = backend.run({ ...options, prompt: '并发续接' });
      // 首轮还停在 gate，后到者必须立即失败，不能入队等首轮结束。
      const error = await Promise.race([second.catch((e) => e), tick(0)]);
      expect(error).toBeInstanceOf(BackendError);
      expect(error).toMatchObject({ message: '该子会话正在执行中', sessionId, accountId: 'first' });
      expect(classifyFailure({ backend: f.type, message: error.message, now: Date.now() }).kind).toBe('fatal');
      expect(close).not.toHaveBeenCalled();
      expect(session.state().queue).toHaveLength(0);
    } finally {
      if (outcome === '取消') ac.abort();
      await f.release('busy');
      await first.catch(() => {});
    }
    if (outcome === '完成') {
      await expect(first).resolves.toMatchObject({ stopReason: 'end_turn', response: '首轮结果', sessionId });
    } else {
      await expect(first).rejects.toMatchObject({ message: outcome === '取消' ? '已取消' : '模型请求失败', sessionId });
    }
    expect(close).toHaveBeenCalledTimes(1);
    f.script([{ kind: 'text', text: '继续成功' }, { kind: 'end' }]);
    await expect(backend.run({ ...options, prompt: '继续' })).resolves.toMatchObject({ sessionId, response: '继续成功' });
  });

  it('同一会话从续接开始到 close 完成前都拒绝其他 run', async () => {
    const { f, backend } = await setupBackend();
    const { sessionId, accountId } = await backend.run({ cwd: f.cwd, prompt: '新建', signal: signal() });
    const held = await f.holdClose!(sessionId);
    const options = { cwd: f.cwd, sessionId, accountId, signal: signal() };
    const lookup = vi.spyOn(f.registry, 'session');
    const first = backend.run({ ...options, prompt: '继续' });
    try {
      const second = backend.run({ ...options, prompt: '同时续接' }).catch((e) => e);
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(await second).toMatchObject({ message: '该子会话正在执行中', sessionId, accountId });
      await held.entered;
      const third = backend.run({ ...options, prompt: '关闭中续接' }).catch((e) => e);
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(await third).toMatchObject({ message: '该子会话正在执行中', sessionId, accountId });
    } finally {
      await held.release();
      await first;
    }
  });
});

describe('D4 只读与工具限制', () => {
  it('readOnly 禁用 edit 类工具并拒绝 Edit、放行 Read', async () => {
    const { f, backend } = await setupBackend();
    f.script([
      { kind: 'tool', name: 'Edit', input: { file_path: '/x.ts' }, result: 'edited' },
      { kind: 'tool', name: 'Read', input: { path: '/x.ts' }, result: 'readok' },
      { kind: 'end' },
    ]);
    const updates: any[] = [];
    await backend.run({
      cwd: f.cwd,
      prompt: '只读任务',
      readOnly: true,
      signal: signal(),
      onUpdate: (u) => { updates.push(u); },
    });
    const toolEnds = updates.filter((u) => u.sessionUpdate === 'tool_call_update');
    expect(toolEnds.find((u) => u.rawOutput === '工具已禁用')).toMatchObject({
      status: 'failed',
      rawOutput: '工具已禁用',
    });
    expect(toolEnds.find((u) => u.rawOutput === 'readok')).toMatchObject({
      status: 'completed',
      rawOutput: 'readok',
    });
    const request = await f.lastRequest();
    expect(request!.tools).not.toContain('Edit');
    expect(request!.tools).toContain('Read');
  });

  it('tools 白名单与 disallowedTools 限制传给引擎', async () => {
    const { f, backend } = await setupBackend();
    f.script([{ kind: 'end' }]);
    await backend.run({ cwd: f.cwd, prompt: '白名单', tools: ['Read'], signal: signal() });
    const only = await f.lastRequest();
    expect(only!.tools).toContain('Read');
    expect(only!.tools).not.toContain('Edit');
    expect(only!.tools).not.toContain('Shell');

    f.script([{ kind: 'end' }]);
    await backend.run({ cwd: f.cwd, prompt: '禁用 Shell', disallowedTools: ['Shell'], signal: signal() });
    const denied = await f.lastRequest();
    expect(denied!.tools).toContain('Read');
    expect(denied!.tools).toContain('Edit');
    expect(denied!.tools).not.toContain('Shell');
  });
});

describe('D5 事件形状与纯函数', () => {
  it('tool + text 剧本输出完整 update 字段', async () => {
    const { f, backend } = await setupBackend();
    f.script([
      { kind: 'tool', name: 'Edit', input: { file_path: '/a.ts' }, result: 'ok' },
      { kind: 'text', text: '完成' },
      { kind: 'end' },
    ]);
    const updates: any[] = [];
    const result = await backend.run({
      cwd: f.cwd,
      prompt: '改文件',
      signal: signal(),
      onUpdate: (u) => { updates.push(u); },
    });
    expect(result.toolCalls).toBe(1);
    const call = updates.find((u) => u.sessionUpdate === 'tool_call');
    expect(call).toMatchObject({
      sessionUpdate: 'tool_call',
      name: 'Edit',
      title: 'Edit',
      kind: 'edit',
      status: 'in_progress',
      rawInput: { file_path: '/a.ts' },
      locations: [{ path: '/a.ts' }],
    });
    expect(typeof call.toolCallId).toBe('string');
    expect(call.toolCallId.length).toBeGreaterThan(0);
    expect(updates).toContainEqual({
      sessionUpdate: 'tool_call_update',
      toolCallId: call.toolCallId,
      status: 'completed',
      rawOutput: 'ok',
    });
    expect(updates).toContainEqual({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '完成' },
    });
  });

  it('DelegateEventTranslator：流式去重、thinking、tool_result 归一化与 result 帧', () => {
    const tr = new DelegateEventTranslator();
    const start = tr.push({
      type: 'stream_event',
      event: { type: 'message_start', message: { id: 'm1', model: 'small' } },
    });
    expect(start.model).toBe('small');
    const delta1 = tr.push({
      type: 'stream_event',
      api_message_id: 'm1',
      event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '你' } },
    });
    expect(delta1.updates).toEqual([
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '你' } },
    ]);
    const delta2 = tr.push({
      type: 'stream_event',
      api_message_id: 'm1',
      event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '好' } },
    });
    expect(delta2.updates).toEqual([
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '好' } },
    ]);
    tr.push({ type: 'stream_event', event: { type: 'message_stop' } });
    const full = tr.push({
      type: 'assistant',
      message: { id: 'm1', model: 'small', content: [{ type: 'text', text: '你好' }] },
    });
    expect(full.updates).toEqual([]);
    expect(tr.seenText).toBe('你好');
    expect(tr.finalText).toBe('你好');

    // 无消息 id 时按 pending 文本去重
    const pending = new DelegateEventTranslator();
    pending.push({
      type: 'stream_event',
      event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '无编号' } },
    });
    const noIdAssistant = pending.push({
      type: 'assistant',
      message: { content: [{ type: 'text', text: '无编号' }] },
    });
    expect(noIdAssistant.updates).toEqual([]);
    expect(pending.seenText).toBe('无编号');

    // thinking 流式去重与补发
    const thinking = new DelegateEventTranslator();
    const thinkDelta = thinking.push({
      type: 'stream_event',
      api_message_id: 'm2',
      event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: '想' } },
    });
    expect(thinkDelta.updates).toEqual([
      { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '想' } },
    ]);
    expect(thinking.push({
      type: 'assistant',
      message: { id: 'm2', content: [{ type: 'thinking', thinking: '想' }] },
    }).updates).toEqual([]);
    const thinkFull = thinking.push({
      type: 'assistant',
      message: { id: 'm3', content: [{ type: 'thinking', thinking: '想更多' }] },
    });
    expect(thinkFull.updates).toEqual([
      { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '想更多' } },
    ]);

    // tool_result 数组归一化与状态
    const toolResult = thinking.push({
      type: 'user',
      message: {
        content: [{
          type: 'tool_result', tool_use_id: 't1', is_error: true,
          content: [{ type: 'text', text: 'a' }, 'b', { type: 'text', text: 'c' }],
        }],
      },
    });
    expect(toolResult.updates).toEqual([{
      sessionUpdate: 'tool_call_update',
      toolCallId: 't1',
      status: 'failed',
      rawOutput: 'a\nb\nc',
    }]);
    expect(thinking.toolCalls).toBe(1);

    // result 帧 stopReason / response / finalText
    const resultTr = new DelegateEventTranslator();
    resultTr.push({
      type: 'assistant',
      message: { id: 'r1', content: [{ type: 'text', text: '正文' }] },
    });
    const resultStep = resultTr.push({
      type: 'result', subtype: 'success', stop_reason: 'max_tokens', result: '',
    });
    expect(resultStep.result).toEqual({
      stopReason: 'max_tokens',
      response: '正文',
      isError: false,
    });
    expect(resultTr.result).toEqual(resultStep.result);
    const normalStop = new DelegateEventTranslator().push({
      type: 'result', subtype: 'success', stop_reason: 'tool_use', result: '完成',
    });
    expect(normalStop.result).toEqual({ stopReason: 'end_turn', response: '完成', isError: false });
    const errorResult = new DelegateEventTranslator().push({
      type: 'result', subtype: 'error_during_execution', errors: ['出错了'],
    });
    expect(errorResult.result).toMatchObject({
      stopReason: 'end_turn',
      isError: true,
      errorMessage: '出错了',
    });
  });

  it.each([
    { field: 'text', update: 'agent_message_chunk' },
    { field: 'thinking', update: 'agent_thought_chunk' },
  ])('无 id 的 $field 在 message_stop 后仍去重，消费后清空', ({ field, update }) => {
    const tr = new DelegateEventTranslator();
    tr.push({ type: 'stream_event', event: { type: 'message_start', message: {} } });
    const delta = tr.push({
      type: 'stream_event',
      event: { type: 'content_block_delta', delta: { type: field + '_delta', [field]: '流式' } },
    });
    tr.push({ type: 'stream_event', event: { type: 'message_stop' } });
    const full = { type: 'assistant', message: { content: [{ type: field, [field]: '流式' }] } };
    expect(delta.updates).toEqual([{ sessionUpdate: update, content: { type: 'text', text: '流式' } }]);
    expect(tr.push(full).updates).toEqual([]);
    expect(tr.finalText).toBe(field === 'text' ? '流式' : '');
    expect(tr.push(full).updates).toEqual(delta.updates);
  });

  it('无 id 的完整帧补发不同内容，下一条 message_start 清除上一条的去重记录', () => {
    const tr = new DelegateEventTranslator();
    const start = { type: 'stream_event', event: { type: 'message_start', message: {} } };
    tr.push(start);
    tr.push({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '草稿' } } });
    tr.push({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: '思考' } } });
    tr.push({ type: 'stream_event', event: { type: 'message_stop' } });
    expect(tr.push({ type: 'assistant', message: { content: textContent('定稿') } }).updates).toEqual([
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '定稿' } },
    ]);
    tr.push(start);
    expect(tr.push({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: '思考' }] } }).updates).toEqual([
      { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '思考' } },
    ]);
  });

  it('tool_use 种类、locations、compact_boundary 与 cosyee_user 忽略', () => {
    const tr = new DelegateEventTranslator();
    expect(tr.push({ type: 'cosyee_user', id: 'u1', text: 'hi' }).updates).toEqual([]);
    const tool = tr.push({
      type: 'assistant',
      message: {
        id: 'm1',
        content: [
          { type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'ls' } },
          { type: 'tool_use', id: 'b2', name: 'Read', input: { path: '/x' } },
          { type: 'tool_use', id: 'b3', name: 'Write', input: { notebook_path: '/n.ipynb' } },
        ],
      },
    });
    expect(tool.updates[0]).toMatchObject({ name: 'Bash', kind: 'execute', rawInput: { command: 'ls' } });
    expect(tool.updates[1]).toMatchObject({ name: 'Read', kind: 'read' });
    expect(tool.updates[1]).not.toHaveProperty('locations');
    expect(tool.updates[2]).toMatchObject({
      name: 'Write', kind: 'edit', locations: [{ path: '/n.ipynb' }],
    });
    const boundary = tr.push({
      type: 'system', subtype: 'compact_boundary',
      compact_metadata: { trigger: 'auto', pre_tokens: 100, post_tokens: 20 },
    });
    expect(boundary.updates).toEqual([{
      sessionUpdate: 'compact_boundary', trigger: 'auto', before: 100, after: 20,
    }]);
  });

  it.each([
    [6135, 15000, 0, 151, 15000 / 21135 * 100],
    [100, 300, 100, 50, 60],
    [100, 800, 0, 15, 800 / 900 * 100],
    [50, 950, 0, 40, 95],
    [30, 970, 0, 20, 97],
  ])('逐请求缓存率包含读写与未缓存输入，不含输出：%i / %i / %i', (input, cacheRead, cacheWrite, output, rate) => {
    expect(cachePointFromUsage({ requestId: 'r', scope: 'main', at: 1, model: 'm', input, cacheRead, cacheWrite, output }))
      .toEqual({ id: 'r', turn: 0, at: 1, model: 'm', input, read: cacheRead, create: cacheWrite, output, rate });
  });

  it('cachePointFromUsage：数值、rate、credits、model、estimated 与全空跳过', () => {
    expect(cachePointFromUsage({
      requestId: 'r1', scope: 'main', at: 123, model: 'small',
      input: 100, output: 20, cacheWrite: 50, cacheRead: 850, cacheWrite1h: 10,
    })).toEqual<CachePoint>({
      id: 'r1', turn: 0, input: 100, create: 50, read: 850, rate: 85, at: 123,
      output: 20, model: 'small', create1h: 10,
    });
    expect(cachePointFromUsage({
      requestId: 'r2', scope: 'main', at: 1, model: 'small',
      input: null, output: null, cacheRead: null, cacheWrite: null,
    })).toBeNull();
    expect(cachePointFromUsage({
      requestId: 'r3', scope: 'main', at: 1,
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
    })).toBeNull();
    expect(cachePointFromUsage({
      requestId: 'r4', scope: 'main', at: 2, model: 'big', estimated: true,
      input: null, output: null, cacheRead: null, cacheWrite: null,
      amounts: [{ unit: 'credit', value: 3 }],
    })).toEqual({
      id: 'r4', turn: 0, input: 0, create: 0, read: 0, rate: 0, at: 2,
      model: 'big', estimated: true, credits: 3,
    });
  });
});

describe('D6 故障码', () => {
  it('各引擎错误码映射到 classifyFailure 的 kind、resetsAt，并保留 sessionId/accountId', async () => {
    const { f, backend } = await setupBackend();
    const now = Date.now();
    const retryAt = now + 60_000;
    const cases: {
      code: string;
      retryAt?: number;
      kind: string;
      resetsAt?: number | null;
      message?: string;
    }[] = [
      { code: 'QUOTA_EXCEEDED', retryAt, kind: 'quota', resetsAt: retryAt },
      { code: 'RATE_LIMITED', retryAt, kind: 'rate_limit', resetsAt: retryAt },
      { code: 'CONCURRENCY_LIMITED', retryAt, kind: 'rate_limit', resetsAt: retryAt },
      { code: 'AUTH_REQUIRED', kind: 'auth', resetsAt: null },
      { code: 'ACCOUNT_UNAVAILABLE', kind: 'auth', resetsAt: null },
      { code: 'ACCOUNT_NOT_FOUND', kind: 'auth', resetsAt: null },
      { code: 'ENGINE_UNAVAILABLE', kind: 'transient', resetsAt: null },
      { code: 'TIMEOUT', kind: 'transient', resetsAt: null },
      { code: 'TRANSPORT_LOST', kind: 'transient', resetsAt: null },
      { code: 'CANCELLED', kind: 'cancelled', resetsAt: null, message: '已取消' },
      { code: 'MODEL_UNAVAILABLE', kind: 'fatal', resetsAt: null, message: '模型请求失败' },
      { code: 'INVALID_ARGUMENT', kind: 'fatal', resetsAt: null, message: '模型请求失败' },
    ];
    for (const item of cases) {
      f.script([{ kind: 'fail', code: item.code, ...(item.retryAt !== undefined ? { retryAt: item.retryAt } : {}) }]);
      const error = await captureError(backend.run({ cwd: f.cwd, prompt: item.code, signal: signal() }));
      expect(error).toBeInstanceOf(BackendError);
      const backendError = error as BackendError;
      expect(backendError.sessionId).toBeTruthy();
      expect(backendError.accountId).toBe('first');
      if (item.message !== undefined) expect(backendError.message).toBe(item.message);
      const classified = classifyFailure({ backend: f.type, message: backendError.message, now });
      expect(classified.kind, item.code).toBe(item.kind);
      if (item.resetsAt !== undefined) expect(classified.resetsAt, item.code).toBe(item.resetsAt);
    }
  });

  it('纯函数：claude、agy 的 quota 消息格式可被 failure.ts 识别', () => {
    const now = 1_800_000_000_000;
    const claudeAt = now + 3_600_000;
    const claude = normalizeFailureMessage(
      'claude', { code: 'QUOTA_EXCEEDED', message: '上游错误', retryAt: claudeAt }, now,
    );
    expect(claude).toContain(`usage limit reached|${claudeAt}`);
    expect(classifyFailure({ backend: 'claude', message: claude, now })).toMatchObject({
      kind: 'quota', resetsAt: claudeAt,
    });
    const claudeNoReset = normalizeFailureMessage('claude', { code: 'QUOTA_EXCEEDED', message: '上游错误' }, now);
    expect(claudeNoReset).toContain('usage limit reached');
    expect(classifyFailure({ backend: 'claude', message: claudeNoReset, now })).toMatchObject({
      kind: 'quota', resetsAt: null,
    });

    const agyAt = now + 90_000;
    const agy = normalizeFailureMessage(
      'agy', { code: 'QUOTA_EXCEEDED', message: '上游错误', retryAt: agyAt }, now,
    );
    expect(agy).toContain('额度已用完');
    expect(agy).toContain('约 1m30s 后重置');
    expect(classifyFailure({
      backend: 'agy', message: agy, model: 'gemini-2.5-pro', now,
    })).toMatchObject({ kind: 'quota', resetsAt: agyAt, pool: 'gemini' });
    const agyNoReset = normalizeFailureMessage('agy', { code: 'QUOTA_EXCEEDED', message: '上游错误' }, now);
    expect(agyNoReset).toContain('额度已用完');
    expect(agyNoReset).not.toContain('后重置');
    expect(classifyFailure({
      backend: 'agy', message: agyNoReset, model: 'claude-opus', now,
    })).toMatchObject({ kind: 'quota', resetsAt: null });

    const to = toBackendError(
      { code: 'ENGINE_UNAVAILABLE', message: '引擎出错', retryable: false },
      'scripted',
      { sessionId: 's1', accountId: 'a1', now },
    );
    expect(to.message).toContain('503 service unavailable');
    expect(to.sessionId).toBe('s1');
    expect(to.accountId).toBe('a1');
  });
});

describe('委派停滞看门狗', () => {
  afterEach(() => { vi.useRealTimers(); });
  it.each(['发送尚未确认', '发送已受理，未观察到开轮'])('Pi 超时区分%s，且不重复发送', async stage => {
    const f = setup();
    const unregister = f.registry.register(makeUnseenAdapter('pi'));
    cleanups.push(() => unregister());
    const backend = await createDelegateBackend(f.registry, 'pi');
    const engine = await unseenEngine(f, 'pi');
    vi.useFakeTimers();
    const send = vi.fn<EngineSession['send']>(async () => {
      if (stage === '发送尚未确认') return new Promise<never>(() => {});
      return { state: 'queued' as const };
    });
    const result = captureError(backend.run({ cwd: f.cwd, prompt: '不能泄漏的正文', signal: signal(),
      onSession(id) { engine.sessions.get(id)!.send = send; } }));
    await vi.advanceTimersByTimeAsync(15 * 60_000 - 1);
    expect(send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toMatchObject({ message: `Pi 超过 15 分钟没有输出，已停止（本次尝试：${stage}）` });
    expect(send).toHaveBeenCalledTimes(1);
  });
  it.each([false, true])('Pi 以最后活动为准，超时只报告本次尝试的阶段，收到文本=%s', async received => {
    const f = setup();
    const unregister = f.registry.register(makeUnseenAdapter('pi'));
    cleanups.push(() => unregister());
    const backend = await createDelegateBackend(f.registry, 'pi');
    const engine = await unseenEngine(f, 'pi');
    engine.scripts.push([{ kind: 'gate', id: 'wait' }]);
    vi.useFakeTimers();
    let sid = '';
    const result = captureError(backend.run({ cwd: f.cwd, prompt: '执行', signal: signal(), onSession(id) { sid = id; } }));
    await vi.advanceTimersByTimeAsync(14 * 60_000);
    const session = await f.registry.session(sid) as unknown as { emit(kind: string, data: unknown): void; live: boolean };
    if (received) session.emit('message', { type: 'assistant', message: { content: [{ type: 'text', text: '开始' }] } });
    await vi.advanceTimersByTimeAsync((received ? 15 : 1) * 60_000 - 1);
    expect(session.live).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    const stage = received ? '最近输出：文本' : '已观察到开轮，未收到输出';
    expect(await result).toMatchObject({ message: `Pi 超过 15 分钟没有输出，已停止（本次尝试：${stage}）`, sessionId: sid, accountId: 'first' });
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each(['首包', '输出', '工具', '取消', '正常结束', '问答', '压缩'])('%s', async mode => {
    const { f, backend } = await setupBackend();
    vi.useFakeTimers();
    const ac = new AbortController();
    let sid = '';
    f.script([{ kind: 'gate', id: 'wait' }, { kind: 'end' }]);
    const result = backend.run({ cwd: f.cwd, prompt: '执行', signal: ac.signal,
      onSession(id) { sid = id; } }).catch(e => e);
    await vi.advanceTimersByTimeAsync(0);
    const session = await f.registry.session(sid) as unknown as { emit(kind: string, data: unknown): void; live: boolean };
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(119_999);
    if (mode === '正常结束') {
      await f.release('wait');
      expect(await result).toMatchObject({ stopReason: 'end_turn' });
    } else if (mode === '问答' || mode === '压缩' || mode === '取消') {
      if (mode === '问答') session.emit('request', { kind: 'question', requestId: 'p', questions: [], at: Date.now() });
      if (mode === '压缩') session.emit('compaction', { phase: 'running' });
      if (mode !== '取消') await vi.advanceTimersByTimeAsync(31 * 60_000);
      expect(session.live).toBe(true);
      ac.abort();
      expect(await result).toMatchObject({ message: '已取消' });
    } else {
      if (mode !== '首包') {
        const block = mode === '工具' ? { type: 'tool_use', id: 't', name: 'Read' } : { type: 'text', text: '开始' };
        session.emit('message', { type: 'assistant', message: { content: [block] } });
        await vi.advanceTimersByTimeAsync((mode === '工具' ? 30 : 10) * 60_000 - 1);
      }
      expect(session.live).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      const error = await result;
      expect(error).toMatchObject({ sessionId: sid, accountId: 'first' });
      expect(error.message).toContain(mode === '工具' ? '30 分钟内' : mode === '输出' ? '10 分钟内' : '120s 内');
      expect(classifyFailure({ backend: 'codex', message: error.message, now: Date.now() }).kind).toBe('transient');
    }
    expect(session.live).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('D7 abort 与 stop', () => {
  it('abort 期间拒绝为已取消、不再迟到回调、会话可续接', async () => {
    const { f, backend } = await setupBackend();
    f.script([{ kind: 'gate', id: 'g' }, { kind: 'text', text: '迟到' }, { kind: 'end' }]);
    const updates: unknown[] = [];
    let sid = '';
    const models: unknown[] = [];
    const ac = new AbortController();
    const running = backend.run({
      cwd: f.cwd,
      prompt: '取消测试',
      signal: ac.signal,
      onSession: (id) => { sid = id; },
      onUpdate: (u) => { updates.push(u); },
      onModel: (m) => { models.push(m); },
    });
    await waitPrompt(f, '取消测试');
    const beforeUpdates = updates.length;
    const beforeModels = models.length;
    ac.abort();
    const error = await captureError(running);
    expect(error).toBeInstanceOf(BackendError);
    expect((error as BackendError).message).toBe('已取消');
    expect((error as BackendError).sessionId).toBe(sid);
    expect((error as BackendError).accountId).toBe('first');
    await tick(15);
    expect(updates.length).toBe(beforeUpdates);
    expect(models.length).toBe(beforeModels);
    const session = await f.registry.session(sid) as unknown as { live: boolean; state(): any };
    expect(session.live).toBe(false);
    expect(session.state().lastTurn?.outcome).toBe('interrupted');

    f.script([{ kind: 'text', text: '续上' }, { kind: 'end' }]);
    const resumed = await backend.run({
      cwd: f.cwd,
      prompt: '继续',
      sessionId: sid,
      signal: signal(),
    });
    expect(resumed).toMatchObject({
      stopReason: 'end_turn',
      response: '续上',
      sessionId: sid,
      accountId: 'first',
    });
  });

  it('stop 中断运行并返回 stopReason=cancelled', async () => {
    const { f, backend } = await setupBackend();
    f.script([{ kind: 'gate', id: 'g2' }, { kind: 'end' }]);
    let sid = '';
    const running = backend.run({
      cwd: f.cwd,
      prompt: '停止测试',
      signal: signal(),
      onSession: (id) => { sid = id; },
    });
    await waitPrompt(f, '停止测试');
    const stopped = await backend.stop(sid);
    expect(stopped?.stopReason).toBe('cancelled');
    const result = await running;
    expect(result.stopReason).toBe('cancelled');
    expect(result.sessionId).toBe(sid);
  });

  it('gate 期间 steer 插话、queue 排队', async () => {
    const { f, backend } = await setupBackend();
    f.script([{ kind: 'gate', id: 'g3' }, { kind: 'end' }]);
    let sid = '';
    const ac = new AbortController();
    const running = backend.run({
      cwd: f.cwd,
      prompt: '插话测试',
      signal: ac.signal,
      onSession: (id) => { sid = id; },
    });
    await waitPrompt(f, '插话测试');
    const steered = await backend.steer(sid, '插话');
    expect(steered).toMatchObject({ state: 'steered' });
    const request = await f.lastRequest();
    expect(request!.messages.some((m) =>
      m.content.some((c) => c.type === 'text' && c.text === '插话'))).toBe(true);
    const queued = await backend.queue(sid, '排队');
    expect(queued).toMatchObject({ state: 'queued' });
    const session = await f.registry.session(sid);
    expect(session.state().queue.some((q) =>
      q.content.some((c) => c.type === 'text' && c.text === '排队'))).toBe(true);
    ac.abort();
    await captureError(running);
  });
});

describe('独立 Claude 账号：模型钩子', () => {
  it('GenericDelegateBackend(claude).models 经 cliModelList 钩子在独立账号取不到时安全返回，不触发本机', async () => {
    const kit = createKit([{ type: 'claude', accounts: [{ id: 'iso1' }] }]);
    cleanups.push(() => kit.dispose());
    const cliModelList = vi.fn(async () => null);
    const dir = createDelegateBackends(kit.registry, {
      claude: {
        apiConfigFor: () => null,
        cliModelList,
        accountLabel: () => 'VM Claude',
        subagentAccountId: () => 'iso1',
        useAccount: () => ({ release() {} }),
      },
    });
    cleanups.push(() => dir.dispose());
    const backend = await dir.get('claude');
    expect(backend).toBeDefined();
    const list = await backend!.models({ cwd: os.tmpdir(), refresh: true, accountId: 'iso1' });
    expect(cliModelList).toHaveBeenCalledWith('iso1', true);
    expect(Array.isArray(list.models)).toBe(true);
    expect(kit.starts).toHaveLength(0);
  });

  it('Kiro 令牌被服务端拒绝与宿主取令牌失败：报错均带账号备注名并归类为 auth', async () => {
    const f = new FakeCli('kirocli');
    cleanups.push(() => f.cleanup());
    let failHostToken = false;
    const tokenCalls: string[] = [];
    const adapter = createKiroCliAdapter({
      ...f.options,
      accounts: async () => [
        { id: 'kiro-smoke', label: 'Kiro 冒烟', home: f.home, isDefault: true, state: 'ready' },
      ],
      instances: {
        async forAccount() {
          return {
            url: 'local',
            credentialId: 1,
            async quota() { return []; },
            async apiKey() { return null; },
            async accessToken() {
              tokenCalls.push(failHostToken ? 'fail' : 'ok');
              if (failHostToken) throw fault('AUTH_REQUIRED', 'Kiro 登录已过期或凭据不可用');
              return {
                accessToken: 'FAKE-ACCESS-TOKEN',
                expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
                authMethod: 'IdC' as const,
                provider: 'BuilderId',
              };
            },
          };
        },
      },
    });
    const registry = createHostTestRegistry([adapter], {
      machine: 'local',
      workRoot: f.root,
      spawn: f.ctx.spawn,
      skills: [],
      mcp: [],
    });
    cleanups.push(() => registry.dispose());
    const backend = await createDelegateBackend(registry, 'kirocli');

    // 1. 宿主返回假令牌后，kiro-cli 调远端被服务端拒绝（AccessDeniedException）
    f.intercept = (m, child) => {
      if (m.method !== 'session/prompt') return false;
      const reqId = 9001;
      child.send({ jsonrpc: '2.0', id: reqId, method: '_kiro/auth/getAccessToken', params: {} });
      void waitFor(() => child.input.some(msg => msg.id === reqId && !msg.method)).then(() => {
        child.send({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'AccessDeniedException: invalid token' } });
      });
      return true;
    };
    const rejected = await captureError(backend.run({
      cwd: f.root,
      prompt: 'hi',
      signal: signal(),
    }));
    expect(tokenCalls).toEqual(['ok']);
    expect(rejected).toBeInstanceOf(BackendError);
    expect((rejected as BackendError).accountId).toBe('kiro-smoke');
    expect((rejected as BackendError).message).toMatch(/^Kiro 账号「Kiro 冒烟」的凭据不可用（Kiro 拒绝了令牌，或连不上 Kiro 服务）：请在左下角账号菜单「管理账号」里检查这个 Kiro 账号和 kiro\.rs/);
    expect(classifyFailure({ backend: 'kirocli', message: (rejected as BackendError).message }).kind).toBe('auth');

    // 2. 宿主取令牌失败（host/kiro.ts 抛 AUTH_REQUIRED）
    failHostToken = true;
    f.intercept = (m, child) => {
      if (m.method !== 'session/prompt') return false;
      const reqId = 9002;
      child.send({ jsonrpc: '2.0', id: reqId, method: '_kiro/auth/getAccessToken', params: {} });
      void waitFor(() => child.input.some(msg => msg.id === reqId && !msg.method)).then(() => {
        const reply = child.input.find(msg => msg.id === reqId && !msg.method);
        child.send({
          jsonrpc: '2.0',
          id: m.id,
          error: { code: -32000, message: `authentication required: ${String(reply?.error?.message ?? '')}` },
        });
      });
      return true;
    };
    const hostFailed = await captureError(backend.run({
      cwd: f.root,
      prompt: 'hi',
      signal: signal(),
    }));
    expect(tokenCalls).toEqual(['ok', 'fail']);
    expect(hostFailed).toBeInstanceOf(BackendError);
    expect((hostFailed as BackendError).accountId).toBe('kiro-smoke');
    expect((hostFailed as BackendError).message).toMatch(/^Kiro 账号「Kiro 冒烟」的凭据不可用/);
    expect(classifyFailure({ backend: 'kirocli', message: (hostFailed as BackendError).message }).kind).toBe('auth');

    // 3. 其他 ACP 后端（agy / codebuddy / dsh）AUTH_REQUIRED 同样保留账号备注名且归类为 auth
    const agyMsg = normalizeFailureMessage('agy', { code: 'AUTH_REQUIRED', message: '登录已失效，请重新登录' }, Date.now(), { id: 'a1', label: '工作号' });
    expect(agyMsg).toMatch(/^Antigravity 账号「工作号」未登录/);
    expect(classifyFailure({ backend: 'agy', message: agyMsg }).kind).toBe('auth');

    const cbMsg = normalizeFailureMessage('codebuddy', { code: 'AUTH_REQUIRED', message: '登录已失效，请重新登录' }, Date.now(), { id: 'c1', label: 'CB号' });
    expect(cbMsg).toMatch(/^CodeBuddy 账号「CB号」未登录/);
    expect(classifyFailure({ backend: 'codebuddy', message: cbMsg }).kind).toBe('auth');

    const dshMsg = normalizeFailureMessage('dsh', { code: 'AUTH_REQUIRED', message: '登录已失效，请重新登录' }, Date.now(), { id: 'd1', label: 'DS号' });
    expect(dshMsg).toMatch(/^DeepSeek 账号「DS号」未登录或凭据已失效/);
    expect(classifyFailure({ backend: 'dsh', message: dshMsg }).kind).toBe('auth');
  });

  it('非 Claude 委派通过 ResourcePolicy.tuning 把 delegateTuning 透传到驱动启动配置', async () => {
    const { setDelegateTuning, getDelegateTuning } = await import('../../delegate/tuning.js');
    const prev = getDelegateTuning();
    const f = new FakeCli('kirocli');
    cleanups.push(() => f.cleanup());
    const registry = createHostTestRegistry([f.adapter], {
      machine: 'local',
      workRoot: f.root,
      spawn: f.ctx.spawn,
      skills: [],
      mcp: [],
    });
    cleanups.push(() => registry.dispose());
    try {
      setDelegateTuning({
        extraDenied: { kirocli: ['custom_deny_tool'] },
        allowed: { kirocli: ['update_session_information', 'invoke_sub_agent'] },
      });
      const backend = await createDelegateBackend(registry, 'kirocli');
      await backend.run({ cwd: f.root, prompt: 'hi', signal: signal() });
      const req = f.child.input.find(m => m.method === 'session/new');
      const excluded = req?.params?._meta?.kiro?.customAgents?.[0]?.excludedTools as string[];
      expect(excluded).toContain('custom_deny_tool');
      expect(excluded).not.toContain('update_session_information');
      expect(excluded).toContain('invoke_sub_agent');
    } finally {
      setDelegateTuning(prev);
    }
  });
});
