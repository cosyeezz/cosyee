import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fault, type DriverEvent, type DriverProcess, type EngineDriver } from '../../contract.js';
import { cosyeeTools, FakeCli, turn } from '../acp/fake.js';
import { createPiAdapter } from './index.js';
import { createPiDriver } from './driver.js';
import { piCancelClose } from './cancelClose.js';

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
  const spec = await f.spec();
  spec.kind = 'delegate';
  const session = await driver.start(spec, emit);
  const child = children.at(-1)!;
  await session.prompt(turn('hold'));
  const start = Date.now();
  await piCancelClose.run(spec.sessionId, () => session.interrupt());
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
