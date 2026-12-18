import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fault, type DriverEvent, type DriverProcess, type EngineDriver } from '../../contract.js';
import { cosyeeTools, FakeCli, turn } from '../acp/fake.js';
import { createPiAdapter } from './index.js';
import { createPiDriver } from './driver.js';

let f: FakeCli;
let driver: EngineDriver;
const children: ReturnType<typeof spawn>[] = [];
const emit = (event: DriverEvent) => f.events.push(event);
const ended = (n = 1) => vi.waitFor(() => expect(f.events.filter(e => e.kind === 'turn.end')).toHaveLength(n), { interval: 5 });
const trace = async () => (await readFile(path.join(f.root, 'rpc.jsonl'), 'utf8')).trim().split('\n').map(s => JSON.parse(s));

beforeEach(() => {
  f = new FakeCli('pi');
  children.length = 0;
  // 原版 fake-pi 运行驱动刚生成的扩展。进程只读临时账号，且只终止本例启动的假进程。
  driver = createPiDriver({ ...f.ctx, spawn(command, args, o) {
    const child = spawn(command, args, { windowsHide: true, cwd: o?.cwd, env: {
      SystemRoot: process.env.SystemRoot, TEMP: f.root, TMP: f.root, HOME: f.root, USERPROFILE: f.root, ...o?.env,
    } });
    children.push(child);
    const exited: DriverProcess['exited'] = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
    return { child, pid: child.pid!, exited, async stop() { if (child.exitCode == null) child.kill(); await exited; } };
  } }, { command: process.execPath, args: [fileURLToPath(new URL('../../pi/fake-pi.mjs', import.meta.url))] });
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
    calls.push([op, o?.sessionId]);
    if (op !== 'takeReminders') throw new Error('unexpected ' + op);
    const out = pending;
    pending = [];
    return out;
  });
  const spec = await f.spec();
  const eph = await driver.start({ ...spec, sessionId: 'ephemeral-session', ephemeral: true }, emit);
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
