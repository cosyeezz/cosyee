import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fault, type DriverEvent, type DriverProcess, type EngineDriver } from '../../contract.js';
import { testDriverStart } from '../../testing/specFixture.js';
import { cosyeeTools, FakeCli, turn } from '../acp/fake.js';
import { createPiAdapter } from './index.js';
import { createPiDriver } from './driver.js';
import { extension } from './extension.js';

let f: FakeCli;
let driver: EngineDriver;
let spawned: { args: readonly string[]; env: Record<string, string | undefined> }[] = [];
const children: ReturnType<typeof spawn>[] = [];
const emit = (event: DriverEvent) => f.events.push(event);
const ended = (n = 1) => vi.waitFor(() => expect(f.events.filter(e => e.kind === 'turn.end')).toHaveLength(n), { interval: 5 });
it('助手消息按响应编号记账，推理已含在输出内，重放不重记', async () => {
  const d = await f.adapter.createDriver(f.ctx);
  try {
    const spec = await f.spec();
    const s = await d.start(spec, emit);
    f.intercept = m => m.type === 'prompt';
    const input = turn();
    await s.prompt(input);
    f.child.reply(f.child.input.at(-1)!);
    const send = (usage: Record<string, number>, responseId?: string, role = 'assistant') =>
      f.child.send({ type: 'message_end', message: { role, responseId, usage } });
    send({ input: 100, cacheRead: 300, cacheWrite: 100, output: 50, reasoning: 20 }, 'resp1');
    send({ input: 100 }, 'resp1');
    send({ input: 10, output: 1 });
    send({ input: 20, output: 1 });
    send({ input: 1 }, 'user', 'user');
    send({ input: 0, output: 5 }, 'output-only');
    f.child.send({ type: 'agent_settled' });
    await ended();
    const prefix = `pi:${spec.sessionId}:`;
    expect(f.events.filter(e => e.kind === 'usage').map(e => e.data)).toMatchObject([
      { requestId: prefix + 'resp1', input: 100, cacheRead: 300, cacheWrite: 100, output: 50, reasoning: 20 },
      { requestId: `pi-anon:${spec.sessionId}:${input.turnId}:1`, input: 10, output: 1, cacheRead: null, cacheWrite: null },
      { requestId: `pi-anon:${spec.sessionId}:${input.turnId}:2`, input: 20, output: 1, cacheRead: null, cacheWrite: null },
      { requestId: prefix + 'output-only', input: 0, output: 5, reasoning: null },
    ]);
  } finally { await d.dispose(); }
});

async function usageMessages(messages: Record<string, unknown>[]) {
  const d = await f.adapter.createDriver(f.ctx);
  try {
    const spec = await f.spec();
    const s = await d.start(spec, emit);
    f.intercept = m => m.type === 'prompt';
    await s.prompt({ ...turn(), turnId: 't1' });
    f.child.reply(f.child.input.at(-1)!);
    for (const message of messages) f.child.send({ type: 'message_end', message: { role: 'assistant', ...message } });
    f.child.send({ type: 'agent_settled' });
    await ended();
    return { session: spec.sessionId, points: f.events.filter(e => e.kind === 'usage').map(e => e.data) };
  } finally { await d.dispose(); }
}

it('用量补齐：空用量不占响应编号，完整值只发一次', async () => {
  const { session, points } = await usageMessages([
    { responseId: 'partial', usage: {} },
    { responseId: 'partial', usage: { input: 0, output: 0, cost: { total: 0 } } },
    { responseId: 'partial', usage: { input: 37, output: 9 } },
    { responseId: 'partial', usage: { input: 37, output: 9 } },
  ]);
  expect(points).toMatchObject([{ requestId: `pi:${session}:partial`, input: 37, output: 9 }]);
});

it('用量编号：空 responseId 回落到 message.id，不因时间变化重复记账', async () => {
  const { session, points } = await usageMessages([100, 101].map(timestamp => ({
    responseId: '', id: 'valid', timestamp, usage: { input: 13 },
  })));
  expect(points).toMatchObject([{ requestId: `pi:${session}:valid`, input: 13 }]);
});

it('用量重放：无编号只合并同轮同时间戳同用量，缺时间戳逐笔记', async () => {
  const usage = { input: 17, output: 2 };
  const { points } = await usageMessages([
    { timestamp: 101, usage }, { timestamp: 102, usage }, { timestamp: 101, usage: { output: 2, input: 17 } },
    { timestamp: 101, usage: { ...usage, cacheRead: 3 } }, { timestamp: 101, usage: { ...usage, reasoning: 1 } },
    { timestamp: 101, usage: { ...usage, cost: { total: 0.5 } } }, { usage }, { usage },
  ]);
  expect(points).toMatchObject([
    { input: 17 }, { input: 17 }, { cacheRead: 3 }, { reasoning: 1 },
    { amounts: [{ unit: 'usd', value: 0.5 }] }, { input: 17 }, { input: 17 },
  ]);
  expect(new Set(points.map(p => p.requestId)).size).toBe(7);
});

it('用量键：匿名请求和形如轮号加序号的正式响应不相撞', async () => {
  const { session, points } = await usageMessages([
    { usage: { input: 17 } }, { responseId: 't1:1', usage: { input: 31 } },
  ]);
  expect(points.map(p => p.requestId)).toEqual([`pi-anon:${session}:t1:1`, `pi:${session}:t1:1`]);
});

const trace = async () => (await readFile(path.join(f.root, 'rpc.jsonl'), 'utf8')).trim().split('\n').map(s => JSON.parse(s));

beforeEach(() => {
  f = new FakeCli('pi');
  children.length = 0;
  spawned = [];
  // 原版 fake-pi 运行驱动刚生成的扩展。进程只读临时账号，且只终止本例启动的假进程。
  driver = createPiDriver({ ...f.ctx, spawn(command, args, o) {
    const child = spawn(command, args, { windowsHide: true, cwd: o?.cwd, env: {
      SystemRoot: process.env.SystemRoot, TEMP: f.root, TMP: f.root, HOME: f.root, USERPROFILE: f.root, ...o?.env,
    } });
    children.push(child);
    spawned.push({ args, env: { ...o?.env } });
    const exited: DriverProcess['exited'] = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
    return { child, pid: child.pid!, exited, async stop() { if (child.exitCode == null) child.kill(); await exited; } };
  } }, { command: process.execPath, args: [fileURLToPath(new URL('../../testing/fake-pi.mjs', import.meta.url))] });
});
afterEach(async () => { await driver.dispose(); f.cleanup(); });

it('原版 fake-pi 扩展保留锁定的写工具，渲染思考/正文/工具进度，记录真实用量和上下文', async () => {
  const spec = await f.spec();
  spec.resources.tools = { disableCategories: ['edit'] };
  const s = await driver.start(spec, emit);
  const visible = (await s.inventory()).tools.filter(t => t.visible).map(t => t.name);
  expect(visible).toEqual(['read', 'bash', 'edit', 'write']);
  const input = turn('hello');
  await s.prompt(input);
  await ended();
  expect(f.events).toContainEqual(expect.objectContaining({ kind: 'turn.end', data: expect.objectContaining({ outcome: 'ok', text: 'hello' }) }));
  expect(f.events).toContainEqual(expect.objectContaining({ kind: 'usage',
    data: expect.objectContaining({ input: 8, output: 4, cacheRead: null, turnId: input.turnId }) }));
  expect(await s.context!()).toMatchObject({ usedTokens: 12, windowTokens: 10000, estimated: true });
  const frames = f.events.filter(e => e.kind === 'message').map(e => e.data);
  expect(frames).toContainEqual(expect.objectContaining({ type: 'tool_progress' }));
  expect(JSON.stringify(frames)).toContain('thinking_delta');
  expect(JSON.stringify(frames)).toContain('file_path');
  await s.compact!({ focus: '重点' });
  expect((await trace()).find(c => c.type === 'compact').customInstructions).toBe('重点');
  expect(await s.context!()).toBeNull();
  const fork = await s.fork!({ dropTurns: 0 });
  expect(fork.id).toMatch(/\.clone$/);
  expect(s.native?.id).toBe('session.jsonl');
  expect((await s.rewind!({ dropTurns: 1 })).id).toMatch(/\.fork$/);
});

it('原版 fake-pi 计划审批时禁止编辑及 shell 写入，批准后结束，限额错误分类', async () => {
  const spec = await f.spec();
  spec.resources.cosyeeTools = cosyeeTools;
  const s = await driver.start(spec, emit);
  await s.prompt(turn('plan'));
  await vi.waitFor(() => expect(f.events.some(e => e.kind === 'request')).toBe(true));
  const req = f.events.find(e => e.kind === 'request')!;
  expect(req.data.kind).toBe('plan');
  expect((await trace()).filter(m => m.toolName).map(m => m.blocked)).toEqual([true, true, false, true]);
  expect(await s.reply(req.data.requestId, { kind: 'approve' })).toEqual({ ok: true });
  await ended();
  await s.prompt(turn('limit'));
  await ended(2);
  expect(f.events.filter(e => e.kind === 'turn.end').at(-1)?.data.error?.code).toBe('QUOTA_EXCEEDED');
});

it('主会话普通停止允许 abort 迟于 500ms 应答，原进程仍可继续', async () => {
  const session = await driver.start(await f.spec(), emit);
  await session.prompt(turn('hold'));
  const stdin = children.at(-1)!.stdin!;
  stdin.cork();
  const release = setTimeout(() => stdin.uncork(), 650);
  try { await session.interrupt(); }
  finally { clearTimeout(release); stdin.uncork(); }
  await session.prompt(turn());
  await ended(2);
  expect(f.events.filter(e => e.kind === 'turn.end').map(e => e.data.outcome)).toEqual(['interrupted', 'ok']);
});

it('委派关闭前 abort 在 500ms 内应答，不提前结束进程', async () => {
  const spec = await f.spec({ kind: 'delegate' });
  const session = await driver.start(spec, emit);
  const child = children.at(-1)!;
  await session.prompt(turn('hold'));
  const start = Date.now();
  await session.interrupt({ fastCancel: true });
  expect(Date.now() - start).toBeLessThan(500);
  expect(child.exitCode).toBeNull();
  expect(child.stdin?.writableEnded).toBe(false);
  await session.prompt(turn());
  await ended(2);
  expect(f.events.filter(e => e.kind === 'turn.end').map(e => e.data.outcome)).toEqual(['interrupted', 'ok']);
});

it('原版 fake-pi 取消只收尾一次，同一会话可继续', async () => {
  const s = await driver.start(await f.spec(), emit);
  await s.prompt(turn('hold'));
  await s.interrupt();
  await s.prompt(turn());
  await ended(2);
  expect(f.events.filter(e => e.kind === 'turn.end').map(e => e.data.outcome)).toEqual(['interrupted', 'ok']);
});

it('Pi 适配器仅路由 takeReminders/returnReminders，缺 sessionId 报 UNSUPPORTED，未配置时返回空', async () => {
  const takeReminders = vi.fn(async (accountId: string, sessionId: string) => [`提醒:${accountId}:${sessionId}`]);
  const returnReminders = vi.fn(async () => {});
  const adapter = createPiAdapter({ ...f.options, takeReminders, returnReminders });
  expect(await adapter.hostCall!('takeReminders', {}, { accountId: 'a', sessionId: 'session' }))
    .toEqual(['提醒:a:session']);
  expect(takeReminders).toHaveBeenCalledWith('a', 'session');
  await expect(adapter.hostCall!('takeReminders', {}, { accountId: 'a' })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  expect(await adapter.hostCall!('returnReminders', {}, { accountId: 'a', sessionId: 'session' })).toBeNull();
  expect(returnReminders).toHaveBeenCalledWith('a', 'session');
  await expect(adapter.hostCall!('returnReminders', {}, { accountId: 'a' })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  const bare = createPiAdapter({ ...f.options });
  expect(await bare.hostCall!('takeReminders', {}, { accountId: 'a', sessionId: 'session' })).toEqual([]);
  expect(await bare.hostCall!('returnReminders', {}, { accountId: 'a', sessionId: 'session' })).toBeNull();
  await expect(adapter.hostCall!('unknown', {}, { accountId: 'a' })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
});

it('每轮开始经宿主取一次压缩后纪要提醒，仅拼进下一轮普通输入', async () => {
  const calls: unknown[] = [];
  let pending = ['【纪要】\n- 保留结论'];
  vi.spyOn(f.ctx.host, 'call').mockImplementation(async (op, _payload, o) => {
    if (op === 'prepare' || op === 'noteModels' || op === 'noteAuth' || op === 'checkDir') return null;
    calls.push([op, o?.sessionId]);
    if (op !== 'takeReminders') throw new Error('unexpected ' + op);
    const out = pending;
    pending = [];
    return out;
  });
  const s = await driver.start(await f.spec(), emit);
  await s.prompt(turn('hello'));
  await ended();
  const prompts = async () => (await trace()).filter(c => c.type === 'prompt');
  expect((await prompts()).at(-1)?.message).toBe('【纪要】\n- 保留结论\n\nhello');
  await s.prompt(turn('again'));
  await ended(2);
  const all = await prompts();
  expect(all).toHaveLength(2);
  expect(all[1].message).toBe('again');
  expect(calls).toEqual([['takeReminders', 'session'], ['takeReminders', 'session']]);
});

it('提醒取出后 requireIdle 失败会归还宿主，下一正常回合仍收到且成功后不重复', async () => {
  const reminder = '【纪要】\n- 保留结论';
  let pending = [reminder];
  const calls: string[] = [];
  let first = true;
  let firstInFlight = false;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let firstStarted!: () => void;
  const started = new Promise<void>(resolve => { firstStarted = resolve; });
  vi.spyOn(f.ctx.host, 'call').mockImplementation(async (op, _payload, o) => {
    calls.push(`${op}:${o?.sessionId}`);
    if (op === 'takeReminders') {
      if (first) {
        first = false;
        firstInFlight = true;
        firstStarted();
        await gate;
        firstInFlight = false;
        const out = pending;
        pending = [];
        return out;
      }
      if (firstInFlight) return [];
      const out = pending;
      pending = [];
      return out;
    }
    if (op === 'returnReminders') {
      if (!pending.includes(reminder)) pending.push(reminder);
      return null;
    }
    throw new Error('unexpected ' + op);
  });
  const s = await driver.start(await f.spec(), emit);
  const p1 = s.prompt(turn('first')).then(() => null, (e) => e);
  await started;
  const p2 = s.prompt(turn('hold'));
  await vi.waitFor(() => expect(f.events.filter(e => e.kind === 'turn.start')).toHaveLength(1), { interval: 5 });
  release();
  expect(await p1).toMatchObject({ code: 'CONFLICT' });
  expect(pending).toEqual([reminder]);
  await p2;
  await s.interrupt();
  await ended();
  await s.prompt(turn('hello'));
  await ended(2);
  const prompts = async () => (await trace()).filter(c => c.type === 'prompt');
  let all = await prompts();
  expect(all.map(p => p.message)).toEqual(['hold', `${reminder}\n\nhello`]);
  expect(pending).toEqual([]);
  await s.prompt(turn('again'));
  await ended(3);
  all = await prompts();
  expect(all.map(p => p.message)).toEqual(['hold', `${reminder}\n\nhello`, 'again']);
  expect(calls.filter(c => c.startsWith('returnReminders'))).toHaveLength(1);
  expect(calls.filter(c => c.startsWith('takeReminders'))).toHaveLength(4);
});

it.each(['异步拒绝', '同步抛错'])('rpc prompt %s时提醒归还宿主，下一正常回合仍收到且成功后不重复', async mode => {
  const sync = mode === '同步抛错';
  const reminder = '【纪要】\n- RPC 失败保留';
  let pending = [reminder];
  const calls: string[] = [];
  vi.spyOn(f.ctx.host, 'call').mockImplementation(async (op, _payload, o) => {
    calls.push(`${op}:${o?.sessionId}`);
    if (op === 'takeReminders') {
      const out = pending;
      pending = [];
      return out;
    }
    if (op === 'returnReminders') {
      if (!pending.includes(reminder)) pending.push(reminder);
      return null;
    }
    throw new Error('unexpected ' + op);
  });
  const s = await driver.start(await f.spec(), emit);
  const rpc = (s as any).rpc;
  const original = rpc.request.bind(rpc);
  let failPrompt = true;
  const request = vi.spyOn(rpc, 'request').mockImplementation((...args: any[]) => {
    const [method, ...rest] = args;
    if (method === 'prompt' && failPrompt) {
      failPrompt = false;
      if (sync) throw fault('TRANSPORT_LOST', 'CLI 输入积压');
      return Promise.reject(fault('ENGINE_UNAVAILABLE', 'prompt 失败'));
    }
    return original(method, ...rest);
  });
  try {
    const first = s.prompt(turn('first'));
    if (sync) {
      await expect(first).rejects.toMatchObject({ code: 'TRANSPORT_LOST' });
      expect(f.events.some(e => e.kind === 'turn.start')).toBe(false);
    } else {
      await first;
      await ended();
      expect(f.events.find(e => e.kind === 'turn.end')?.data).toMatchObject({ outcome: 'error' });
      expect(pending).toEqual([reminder]);
    }
    await s.prompt(turn('hello'));
    await ended(sync ? 1 : 2);
    await s.prompt(turn('again'));
    await ended(sync ? 2 : 3);
  } finally {
    request.mockRestore();
  }
  const prompts = (await trace()).filter(c => c.type === 'prompt');
  expect(prompts.map(p => p.message)).toEqual([`${reminder}\n\nhello`, 'again']);
  expect(pending).toEqual([]);
  expect(calls.filter(c => c.startsWith('returnReminders'))).toHaveLength(1);
});

it('压缩回合与 ephemeral 回合不取提醒，提醒留给下一个普通回合', async () => {
  const calls: unknown[] = [];
  let pending = ['【纪要】\n- 留给下一轮'];
  vi.spyOn(f.ctx.host, 'call').mockImplementation(async (op, _payload, o) => {
    if (op === 'prepare' || op === 'noteModels' || op === 'noteAuth' || op === 'checkDir') return null;
    calls.push([op, o?.sessionId]);
    if (op !== 'takeReminders') throw new Error('unexpected ' + op);
    const out = pending;
    pending = [];
    return out;
  });
  const spec = await f.spec();
  const eph = await driver.start(testDriverStart('pi', { ...spec, spec: undefined, sessionId: 'ephemeral-session', ephemeral: true }), emit);
  await eph.prompt(turn('ephemeral turn'));
  await ended();
  await eph.close();
  expect(calls).toEqual([]);
  expect(pending).toEqual(['【纪要】\n- 留给下一轮']);

  const s = await driver.start({ ...spec, sessionId: 'compact-session' }, emit);
  await s.prompt(turn('/compact'));
  await ended(2);
  expect(calls).toEqual([]);
  expect(pending).toEqual(['【纪要】\n- 留给下一轮']);

  await s.prompt(turn('hello'));
  await ended(3);
  expect(calls).toEqual([['takeReminders', 'compact-session']]);
  expect((await trace()).filter(c => c.type === 'prompt').at(-1)?.message)
    .toBe('【纪要】\n- 留给下一轮\n\nhello');
});

it('旧主会话定位转为账号内相对文件名，UUID 委派使用旧提示旁档', async () => {
  const spec = await f.spec();
  const file = path.join(f.root, 'old.jsonl');
  await writeFile(file, '[]');
  const adapter = createPiAdapter({ ...f.options, legacySessions: f.root, legacy: async () => ({
    accountId: 'a', cwd: f.root, native: { kind: 'file', id: file },
  }) });
  const old = await adapter.adopt!('old');
  expect(old?.native).toEqual({ kind: 'file', id: 'old.jsonl' });
  const session = await driver.start({ ...spec, native: old!.native }, emit);
  await session.close();
  expect((await trace())[0].sessionFile).toBe(path.join(f.home, 'sessions', 'old.jsonl'));
  await mkdir(path.join(f.home, 'prompts'));
  await writeFile(path.join(f.home, 'prompts', 'previous.md'), 'saved');
  const s = await driver.start({ ...spec, systemPrompt: '', native: { kind: 'uuid', id: 'previous' } }, emit);
  expect(s.native).toEqual({ kind: 'uuid', id: 'previous' });
  expect((await trace()).some(c => c.prompt === 'saved')).toBe(true);
  expect((await adapter.site('a', 'sandbox')).mounts).toEqual([{ host: f.home, guest: '/home/engine/.pi/agent', mode: 'rw', create: false }]);
});

it('协议级扩展 UI confirm/select/input/editor 按 id 取消，未知事件不泄露为消息', async () => {
  const d = await f.adapter.createDriver(f.ctx);
  try {
    await d.start(await f.spec(), emit);
    const methods = ['confirm', 'select', 'input', 'editor'];
    methods.forEach((method, id) => f.child.send({ type: 'extension_ui_request', method, id }));
    expect(f.child.input.filter(m => m.type === 'extension_ui_response')).toEqual(
      methods.map((_, id) => ({ type: 'extension_ui_response', id, cancelled: true })));
  } finally { await d.dispose(); }
});

it('Pi 认证失败回写 noteAuth(false) 并报 AUTH_REQUIRED；非认证错误不标失登；成功回写 noteAuth(true)', async () => {
  const notes: unknown[] = [];
  vi.spyOn(f.ctx.host, 'call').mockImplementation(async (op, payload) => {
    if (op === 'noteAuth') notes.push(payload);
    return null;
  });
  const d = await f.adapter.createDriver(f.ctx);
  try {
    const s = await d.start(await f.spec(), emit);
    f.intercept = m => m.type === 'prompt';

    await s.prompt(turn('auth-fail'));
    f.child.reply(f.child.input.at(-1)!);
    f.child.send({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: '401 Unauthorized: invalid x-api-key', content: [] } });
    f.child.send({ type: 'agent_settled' });
    await ended(1);
    expect(f.events.filter(e => e.kind === 'turn.end').at(-1)?.data).toMatchObject({ outcome: 'error', error: { code: 'AUTH_REQUIRED' } });
    expect(notes).toEqual([{ ok: false, message: '401 Unauthorized: invalid x-api-key' }]);

    await s.prompt(turn('server-fail'));
    f.child.reply(f.child.input.at(-1)!);
    f.child.send({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: '500 overloaded', content: [] } });
    f.child.send({ type: 'agent_settled' });
    await ended(2);
    const errEnd = f.events.filter(e => e.kind === 'turn.end').at(-1)?.data;
    expect(errEnd?.outcome).toBe('error');
    expect(errEnd?.error?.code).not.toBe('AUTH_REQUIRED');
    expect(notes).toHaveLength(1);

    await s.prompt(turn('ok'));
    f.child.reply(f.child.input.at(-1)!);
    f.child.send({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'done' }] } });
    f.child.send({ type: 'agent_settled' });
    await ended(3);
    expect(notes).toEqual([{ ok: false, message: '401 Unauthorized: invalid x-api-key' }, { ok: true }]);
  } finally { await d.dispose(); }
});

it('原版 fake-pi 的计划模式、提问和计划审批经同一私有管道往返', async () => {
  const spec = await f.spec();
  spec.resources.cosyeeTools = cosyeeTools;
  const s = await driver.start(spec, emit);
  const child = children.at(-1)!;
  expect((await s.inventory()).mcp).toContainEqual(expect.objectContaining({
    name: 'cosyee', state: 'connected',
    toolIds: expect.arrayContaining(['mcp__cosyee__AskUserQuestion', 'mcp__cosyee__ExitPlanMode']),
  }));
  await s.prompt(turn('hold'));
  const send = (cmd: object) => child.stdin!.write(JSON.stringify(cmd) + '\n');
  const waitFor = <T extends DriverEvent['kind']>(kind: T, n = 1) => vi.waitFor(() =>
    expect(f.events.filter(e => e.kind === kind)).toHaveLength(n), { interval: 5 });

  send({ type: 'test_call_tool', id: 'enter', name: 'EnterPlanMode', args: {} });
  await vi.waitFor(() => expect(f.events).toContainEqual(expect.objectContaining({
    kind: 'settings', data: { permissionMode: 'plan' } })), { interval: 5 });

  const question = { question: '选哪个', options: [{ label: '甲' }, { label: '乙' }] };
  send({ type: 'test_call_tool', id: 'ask', name: 'AskUserQuestion', args: { questions: [question] } });
  await waitFor('request');
  const ask = f.events.find(e => e.kind === 'request')!;
  expect(ask.data).toMatchObject({ kind: 'question', questions: [question] });
  expect(await s.reply(ask.data.requestId, { kind: 'answer', answers: { 选哪个: '甲' } })).toEqual({ ok: true });
  await waitFor('request.closed');

  send({ type: 'test_call_tool', id: 'plan', name: 'ExitPlanMode', args: { plan: '先读文件' } });
  await waitFor('request', 2);
  const plan = f.events.filter(e => e.kind === 'request')[1];
  expect(plan.data).toMatchObject({ kind: 'plan', plan: '先读文件' });
  expect(await s.reply(plan.data.requestId, { kind: 'approve' })).toEqual({ ok: true });
  await vi.waitFor(() => expect(f.events.filter(e => e.kind === 'request.closed')).toHaveLength(2), { interval: 5 });
  expect(f.events).toContainEqual(expect.objectContaining({ kind: 'settings', data: { permissionMode: 'auto' } }));
});

it('Pi 模型档位动态读取并合并账号自定义能力；非推理模型无强度选项', async () => {
  await setCapabilities({
    one: { levels: ['high', 'off', 'ultra'], defaultEffort: 'high', effortDescriptions: { high: '高' } },
    two: { levels: ['low', 'max'], defaultEffort: 'max' },
  });
  const spec = await f.spec();
  const models = await driver.models(spec.account);
  const one = models.find(m => m.id === 'test/one')!;
  expect(one).toMatchObject({
    efforts: ['high', 'none'], defaultEffort: 'high',
    effortDescriptions: { high: '高' }, unsupportedEfforts: ['ultra'],
  });
  const two = models.find(m => m.id === 'test/two')!;
  expect(two).toMatchObject({ efforts: ['low'], unsupportedEfforts: ['max'] });
  expect(two.defaultEffort).toBeUndefined();
  expect(models.find(m => m.id === 'test/plain')!.efforts).toEqual([]);
});

it('Pi 驱动在没有能力快照时从 models.json 推导旧账号能力', async () => {
  await writeFile(path.join(f.home, 'models.json'), JSON.stringify({
    providers: {
      'cosyee-custom': {
        baseUrl: 'https://example.test/v1',
        models: [{
          id: 'one', reasoning: true,
          thinkingLevelMap: { off: 'off', minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: null },
        }],
      },
    },
  }));
  const models = await driver.models((await f.spec()).account);
  expect(models.find(m => m.id === 'test/one')).toMatchObject({ efforts: ['none', 'low', 'high'] });
});

it('Pi 配置切模型/设档回读并上报；不支持报错；刷新后重读能力；恢复时校验', async () => {
  await setCapabilities({
    one: { levels: ['high', 'off'] },
    two: { levels: ['high'] },
  });
  const spec = await f.spec();
  const s = await driver.start(spec, emit);
  settingsClear();
  const first = await s.configure({ effort: 'low' });
  expect(first.effort?.error?.code).toBe('UNSUPPORTED');
  expect(f.events.filter(e => e.kind === 'settings').some(e => (e.data as any).effort === 'low')).toBe(false);

  // 刷新能力后，已有会话下一次配置重读，不再沿用旧的能力缓存
  await setCapabilities({
    one: { levels: ['low', 'high'] },
    two: { levels: ['high'] },
  });
  settingsClear();
  const next = await s.configure({ model: 'test/two', effort: 'high' });
  expect(next.model?.error).toBeUndefined();
  expect(next.effort).toMatchObject({ effective: 'now', actual: 'high' });
  expect(f.events.filter(e => e.kind === 'settings').at(-1)?.data).toMatchObject({ model: 'test/two', effort: 'high' });
  const traceRows = await trace();
  const types = traceRows.map(c => c.type);
  expect(types).toContain('set_model');
  expect(types).toContain('set_thinking_level');
  expect(types.slice(types.lastIndexOf('set_thinking_level') + 1)).toContain('get_state');
  const bad = await s.configure({ effort: 'max' });
  expect(bad.effort?.error?.code).toBe('UNSUPPORTED');
  await s.close();

  const badRestore = { ...(await f.spec()), model: 'test/one', effort: 'xhigh' };
  await expect(driver.start(badRestore, emit)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  const goodRestore = { ...(await f.spec()), model: 'test/two', effort: 'high' };
  const restored = await driver.start(goodRestore, emit);
  expect(f.events.filter(e => e.kind === 'settings').at(-1)?.data).toMatchObject({ model: 'test/two', effort: 'high' });
  await restored.close();

  const plainSpec = { ...(await f.spec()), model: 'test/plain' };
  const plain = await driver.start(plainSpec, emit);
  const plainResult = await plain.configure({ effort: 'low' });
  expect(plainResult.effort?.error?.code).toBe('UNSUPPORTED');
  settingsClear();
  const noneResult = await plain.configure({ effort: 'none' });
  expect(noneResult.effort).toMatchObject({ effective: 'now', actual: 'none' });
  expect(f.events.filter(e => e.kind === 'settings').at(-1)?.data).toMatchObject({ model: 'test/plain', effort: 'none' });
  await plain.close();
});

it('Pi 回读发现设置未生效时报错，不假成功', async () => {
  const spec = await f.spec();
  spec.account.env = { ...spec.account.env, FAKE_PI_IGNORE_LEVEL: '1' };
  const s = await driver.start(spec, emit);
  const result = await s.configure({ effort: 'high' });
  expect(result.effort?.error?.code).toBe('UNSUPPORTED');
  expect(f.events.filter(e => e.kind === 'settings').some(e => (e.data as any).effort === 'high')).toBe(false);
  await s.close();
});

async function writeDriverCustomModel(thinkingLevelMap: Record<string, string | null>) {
  await writeFile(path.join(f.home, 'models.json'), JSON.stringify({
    providers: {
      'cosyee-custom': {
        name: 'custom', api: 'openai-completions', baseUrl: 'https://example.test/v1',
        models: [{ id: 'm1', name: 'M1', reasoning: true, contextWindow: 10000, input: ['text'], thinkingLevelMap }],
      },
    },
  }));
}

it('空闲配置发现 models.json 新增档位时安全重载并实际可用，不重启进程', async () => {
  await writeDriverCustomModel({ off: 'off', minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: null });
  const spec = { ...(await f.spec()), model: 'cosyee-custom/m1', effort: 'low' };
  const s = await driver.start(spec, emit);
  expect(f.events.filter(e => e.kind === 'settings').at(-1)?.data).toMatchObject({
    model: 'cosyee-custom/m1', effort: 'low',
  });
  const childCount = children.length;

  await writeDriverCustomModel({
    off: 'off', minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: null, turbo: 'turbo',
  });
  const before = (await trace()).length;
  const result = await s.configure({ effort: 'turbo' as any });
  expect(result.effort).toMatchObject({ effective: 'now', actual: 'turbo' });
  expect(f.events.filter(e => e.kind === 'settings').at(-1)?.data).toMatchObject({
    model: 'cosyee-custom/m1', effort: 'turbo',
  });
  expect(children.length).toBe(childCount);
  const commands = (await trace()).slice(before).map(c => c.type === 'prompt' ? `prompt:${c.message}` : c.type);
  expect(commands).toEqual(expect.arrayContaining([
    'get_commands', 'prompt:/cosyee-reload-models', 'set_model', 'get_state',
  ]));
  await s.close();
});

it('无法安全重载模型时明确提示需要重新打开会话', async () => {
  await writeDriverCustomModel({ off: 'off', minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: null });
  const spec = { ...(await f.spec()), model: 'cosyee-custom/m1', effort: 'low' };
  spec.account.env = { ...spec.account.env, FAKE_PI_NO_RELOAD_COMMAND: '1' };
  const s = await driver.start(spec, emit);
  await writeDriverCustomModel({
    off: 'off', minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: null, turbo: 'turbo',
  });
  const result = await s.configure({ effort: 'turbo' as any });
  expect(result.effort?.error).toMatchObject({ code: 'UNSUPPORTED' });
  expect(result.effort?.error?.message).toContain('重新打开会话');
  await s.close();
});

function settingsClear() {
  for (let i = f.events.length - 1; i >= 0; i--) {
    if (f.events[i]!.kind === 'settings') f.events.splice(i, 1);
  }
}

async function setCapabilities(caps: Record<string, {
  levels: string[];
  defaultEffort?: string;
  effortDescriptions?: Record<string, string>;
}>) {
  const models = Object.keys(caps).map(id => ({ id, name: id, reasoning: true, contextWindow: 10000 }));
  await writeFile(path.join(f.home, 'models.json'), JSON.stringify({
    providers: {
      'cosyee-custom': { name: 'custom', api: 'openai-completions', baseUrl: 'https://example.test/v1', models },
    },
  }));
  await writeFile(path.join(f.home, 'pi-capabilities.json'), JSON.stringify({
    version: 1, baseUrl: 'https://example.test/v1', models: caps,
  }));
}

it.each(['正常', '无回查工具', '宿主异常'])('Pi 大结果：%s，模型按需换文字，界面始终显示原文和图片', async mode => {
  const spec = await f.spec();
  if (mode !== '无回查工具') spec.resources.cosyeeTools.push({ name: 'tool_result_search', category: 'other', description: '回查', inputSchema: {} });
  const toolResult = vi.fn<NonNullable<typeof f.ctx.host.toolResult>>(async () => {
    if (mode === '宿主异常') throw new Error('offline');
    return { content: [{ type: 'text', text: '摘要' }] };
  });
  f.ctx.host.toolResult = toolResult;
  const s = await driver.start(spec, emit);
  await s.prompt(turn('large-result'));
  await ended();
  const original = { type: 'text', text: 'x'.repeat(1800) };
  const image = { type: 'image', data: 'AA==', mimeType: 'image/png' };
  expect(toolResult).toHaveBeenCalledTimes(mode === '无回查工具' ? 0 : 1);
  expect((await trace()).find(row => row.modelContent)?.modelContent).toEqual([
    mode === '正常' ? { type: 'text', text: '摘要' } : original, image,
  ]);
  const frames = f.events.filter(e => e.kind === 'message').map(e => e.data);
  expect(frames).toContainEqual(expect.objectContaining({ type: 'user', message: expect.objectContaining({ content: [
    expect.objectContaining({ type: 'tool_result', tool_use_id: 'read1', content: [original, image] }),
  ] }) }));
});

it.each(['成功', '失败'])('启动进程前先请宿主补全模型能力，补全%s都照常启动', async result => {
  const order: string[] = [];
  vi.spyOn(f.ctx.host, 'call').mockImplementation(async op => {
    if (op !== 'prepare') return null;
    order.push('prepare:' + spawned.length);
    if (result === '失败') throw new Error('network');
    return null;
  });
  const s = await driver.start(await f.spec(), emit);
  expect(order).toEqual(['prepare:0']);
  expect(spawned).toHaveLength(1);
  await s.prompt(turn('hello'));
  await ended();
});

it('停用的自带工具在启动参数里排除，默认启用清单按会话类型去掉它们', async () => {
  const launch = async (kind: 'chat' | 'delegate') => {
    const spec = await f.spec({ kind, sessionId: kind, resources: { revision: '1', tools: { disable: ['ls'] }, skills: [], mcp: [], cosyeeTools: [] } });
    const s = await driver.start(spec, emit);
    const { args, env } = spawned.at(-1)!;
    await s.close();
    return { exclude: args[args.indexOf('--exclude-tools') + 1].split(','), active: JSON.parse(env.COSYEE_PI_BOOT_ACTIVE_NATIVE!) };
  };
  const chat = await launch('chat');
  expect(chat.exclude).toContain('ls');
  expect(chat.active).toEqual(['read', 'bash', 'edit', 'write']);
  const delegate = await launch('delegate');
  expect(delegate.exclude).toContain('ls');
  expect(delegate.active).toEqual(expect.arrayContaining(['read', 'grep', 'find', 'bash']));
  expect(delegate.active).not.toContain('ls');
});

it('运行中停用工具立即拦住调用，已列出的工具清单不变', async () => {
  const spec = await f.spec();
  spec.resources.cosyeeTools = cosyeeTools;
  const s = await driver.start(spec, emit);
  const rpc = (s as unknown as { rpc: { request(type: string, params: object): Promise<any> } }).rpc;
  const listed = () => rpc.request('test_state_tools', {});
  const gate = (toolName: string) => rpc.request('test_gate', { toolName });
  const before = await listed();
  const name = 'EnterPlanMode';
  expect(before.activeTools).toContain(name);
  expect([await gate(name), await gate('ls')]).toEqual([{}, {}]);
  const resources = { ...spec.resources, tools: { disable: ['mcp__cosyee__' + name, 'ls'] } };
  expect((await s.configure({ resources })).tools).toEqual({ effective: 'next-start', enforced: true });
  const block = { block: true, reason: '工具已禁用' };
  expect([await gate(name), await gate('ls')]).toEqual([block, block]);
  expect(await rpc.request('test_call_tool', { name })).toEqual({ ok: false, error: '工具未启用' });
  expect(await listed()).toEqual(before);
});

it('发给模型的工具按固定顺序排列，各家请求格式都适用，缓存标记留在最后一个', async () => {
  const file = path.join(f.root, 'extension.mjs');
  await writeFile(file, extension);
  const { reorderProviderPayload } = await import(/* @vite-ignore */ pathToFileURL(file).href);
  const order = ['read', 'bash', 'mcp__cosyee__delegate', 'Skill'];
  const names = ['other', 'Skill', 'delegate', 'BASH', 'read'];
  const sorted = ['read', 'BASH', 'delegate', 'Skill', 'other'];
  const cases: [(n: string) => object, (tools: object[]) => any, (p: any) => string[]][] = [
    [name => ({ type: 'function', function: { name } }), tools => ({ tools }), p => p.tools.map((t: any) => t.function.name)],
    [name => ({ name }), tools => ({ tools }), p => p.tools.map((t: any) => t.name)],
    [name => ({ name }), t => ({ config: { tools: [{ functionDeclarations: t }] } }),
      p => p.config.tools[0].functionDeclarations.map((t: any) => t.name)],
    [name => ({ toolSpec: { name } }), tools => ({ toolConfig: { tools } }), p => p.toolConfig.tools.map((t: any) => t.toolSpec.name)],
    [name => ({ name }), tools => ({ context: { tools } }), p => p.context.tools.map((t: any) => t.name)],
  ];
  for (const [make, wrap, read] of cases) {
    const payload = wrap(names.map(make));
    expect(read(reorderProviderPayload(payload, order))).toEqual(sorted);
    const once = JSON.stringify(payload);
    expect(JSON.stringify(reorderProviderPayload(payload, order))).toBe(once);
  }
  const cache_control = { type: 'ephemeral' };
  const cached = reorderProviderPayload({ model: 'm', tools: [{ name: 'bash' }, { name: 'read', cache_control }] }, order);
  expect(cached).toEqual({ model: 'm', tools: [{ name: 'read' }, { name: 'bash', cache_control }] });
  expect(reorderProviderPayload({ tools: [{ name: 'b' }, { name: 'a' }] }, [])).toEqual({ tools: [{ name: 'b' }, { name: 'a' }] });
});

it.each([true, false])('不常用的工具只在能检索时才先不启用（tool_search=%s），检索后把实际启用的名单报给宿主', async search => {
  const direct = 'mcp__cosyee__record_decision', deferred = 'mcp__cosyee__vault_get';
  const file = path.join(f.root, 'extension.mjs');
  await writeFile(file, extension);
  const requests: { method: string; params: any }[] = [];
  const pipe = process.platform === 'win32' ? '\\\\.\\pipe\\cosyee-ext-' + randomUUID() : path.join(f.root, 'ext.sock');
  const server = createServer(socket => {
    createInterface({ input: socket }).on('line', line => {
      const { id, method, params } = JSON.parse(line);
      requests.push({ method, params });
      const result = method !== 'tools/list' ? {} : { tools: [direct, deferred].map(name => ({
        name, description: name, inputSchema: { type: 'object' }, exposure: name === direct ? 'direct' : 'deferred' })) };
      socket.write(JSON.stringify({ id, result }) + '\n');
    });
  });
  await new Promise<void>(resolve => server.listen(pipe, resolve));
  vi.stubEnv('COSYEE_PI_PIPE', pipe);
  const registered = new Map(['read', ...(search ? ['tool_search'] : [])].map(name => [name, { name } as { name: string; exposure?: string }]));
  let active = ['read'];
  const hooks = new Map<string, (event?: object) => Promise<unknown>>();
  try {
    const { default: load } = await import(/* @vite-ignore */ pathToFileURL(file).href);
    load({
      on: (name: string, run: (event?: object) => Promise<unknown>) => hooks.set(name, run),
      registerTool: (tool: { name: string }) => registered.set(tool.name, tool),
      getAllTools: () => [...registered.values()], getActiveTools: () => active, setActiveTools: (names: string[]) => { active = names; },
    });
    await hooks.get('session_start')!();
    expect([...active].sort()).toEqual([direct, 'read', search ? 'tool_search' : deferred].sort());
    expect(registered.get(deferred)!.exposure).toBe(search ? 'deferred' : 'direct');
    expect(requests.at(-1)).toMatchObject({ method: 'ready', params: { activeTools: active } });
    active = [...active, deferred];
    await hooks.get('tool_result')!({ toolName: 'tool_search', toolCallId: 't', content: [], isError: false });
    expect(requests.at(-1)).toEqual({ method: 'activeTools', params: { names: active } });
  } finally {
    await hooks.get('session_shutdown')?.();
    vi.unstubAllEnvs();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
