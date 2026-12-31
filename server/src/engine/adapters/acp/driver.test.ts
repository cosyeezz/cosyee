import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { zstdCompressSync } from 'node:zlib';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import type { EngineUsage } from '@cosyee/shared';
import type { DriverEvent, DriverStart, EngineDriver } from '../../contract.js';
import { testDriverStart } from '../../testing/specFixture.js';
import { createAcpDriver } from './driver.js';
import { barrier, cosyeeTools, FakeCli, turn, type FakeProcess } from './fake.js';
import { cliError, type Family, type Json } from './rpc.js';
import { environment } from './session.js';
import { DshUsage } from '../dsh/usage.js';
import { CodeBuddyUsage, SYSTEM_PROMPT_ARG_LIMIT } from '../codebuddy/protocol.js';
import { createKiroCliAdapter } from '../kirocli/index.js';
import { NODE_RANGE } from '../dsh/profile.js';

let f: FakeCli;
let driver: EngineDriver;
async function setup(type: Family) {
  f = new FakeCli(type);
  driver = await f.adapter.createDriver(f.ctx);
  return f.spec();
}

it('CodeBuddy 模型列表按协议保留描述与多档顺序，单档不可选', async () => {
  const spec = await setup('codebuddy');
  const models = {
    currentModelId: 'hy4flash-free',
    availableModels: [
      { modelId: 'hy4flash-free', name: 'Hy4 flash', description: 'x0.00 credits', _meta: { maxInputTokens: 960000, effortOptions: [{ value: 'enabled' }] } },
      { modelId: 'hy4flash', name: 'Hy4 flash', description: ' x0.29 credits ', _meta: {
        effortOptions: ['high', 'low', 'medium', 'bogus', 'persistent', '', 'low'].map(value => ({ value })),
      } },
      { modelId: '', name: 'bad' },
    ],
  };
  f.intercept = (m, child) => {
    if (m.method !== 'session/new') return false;
    child.reply(m, { sessionId: 'catalog', models });
    return true;
  };
  const raw = await driver.models(spec.account);
  expect(raw.map(m => m.id)).toEqual(['hy4flash-free', 'hy4flash']);
  expect(raw[0]).toMatchObject({ label: 'Hy4 flash', efforts: [], contextWindow: 960000, isDefault: true, note: 'x0.00 credits' });
  expect(raw[1]).toMatchObject({
    label: 'Hy4 flash', isDefault: false, note: ' x0.29 credits ',
    efforts: ['high', 'low', 'medium', 'bogus', 'persistent', 'low'],
  });
});

const emit = (event: DriverEvent) => f.events.push(event);
const events = <K extends DriverEvent['kind']>(kind: K) =>
  f.events.filter((e): e is Extract<DriverEvent, { kind: K }> => e.kind === kind)
    .map(e => e.data as Extract<DriverEvent, { kind: K }>['data']);
const uses = () => events('message').flatMap(m => ((m as Json).message?.content ?? []) as Json[]).filter(c => c.type === 'tool_use');
const ended = () => vi.waitFor(() => expect(events('turn.end')).toHaveLength(1), { interval: 5 });
afterEach(async () => {
  vi.useRealTimers();
  await driver?.dispose();
  f?.cleanup();
});

it.each(['v24.22.2', '24.19.0', '25.9.1', '26.13.0', '26.13.1-rc.1', 'bad'])('dsh 拒绝不满足版本的解释器 %s', async version => {
  await setup('dsh');
  f.version = version;
  const d = createAcpDriver('dsh', f.ctx, { command: 'node' });
  await expect(d.probe()).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE', message: expect.stringContaining(NODE_RANGE) });
  expect(f.children.map(c => c.args)).toEqual([['--version']]);
  await d.dispose();
});
it.each(['24.22.3', 'v24.23.0', '26.13.1', '27.0.0'])('dsh 版本边界 %s', async version => {
  await setup('dsh');
  f.version = version;
  const d = createAcpDriver('dsh', f.ctx, { command: 'node' });
  expect((await d.probe()).available).toBe(true);
  expect(await f.adapter.guestInstall()).toMatchObject({ node: NODE_RANGE });
  await d.dispose();
});

it.each(['codebuddy', 'dsh', 'kirocli'] as const)('%s 恢复后忽略回放，取消只发通知，等待 prompt 收尾', async type => {
  const spec = await setup(type);
  const s = await driver.start({ ...spec, native: { kind: 'acp', id: 'previous' }, model: 'one' }, emit);
  const calls = f.child.input.map(m => m.params?.configId ?? m.method);
  expect(calls).toEqual(type === 'kirocli' ? ['initialize', 'session/load', 'mode', 'model', 'contentCollection']
    : type === 'codebuddy' ? ['initialize', 'session/load', 'session/set_mode', 'session/set_model']
      : ['initialize', 'session/resume', 'model']);
  expect(events('message')).toHaveLength(0);
  expect(events('usage')).toHaveLength(0);
  f.scripts.push([{ kind: 'gate', id: 'wait' }]);
  await s.prompt(turn());
  const c = f.child;
  c.send({ id: 33, method: 'session/request_permission', params: { options: [{ kind: 'allow_once', optionId: 'ok' }] } });
  await vi.waitFor(() => expect(c.input.find(m => m.id === 33)?.result.outcome.optionId).toBe('ok'), { interval: 5 });
  c.update({ sessionUpdate: 'tool_call', toolCallId: 'unfinished', _meta: { 'codebuddy.ai/toolName': 'Read' } });
  await s.interrupt();
  expect(c.input.find(m => m.method === 'session/cancel')).not.toHaveProperty('id');
  expect(events('turn.end')).toMatchObject([{ outcome: 'interrupted' }]);
  expect(events('message')).toContainEqual(expect.objectContaining({ type: 'result', is_error: false }));
  c.update({ sessionUpdate: 'agent_message_chunk', content: { text: 'late' } });
  expect(JSON.stringify(f.events)).not.toContain('late');
  await s.close();
  expect(c.ended).toBe(true);
});

it('CodeBuddy 取消后至少等三秒，空 cancelled 重载仅重试一次并重设模型', async () => {
  const spec = await setup('codebuddy');
  const s = await driver.start(spec, emit);
  f.scripts.push([{ kind: 'gate', id: 'waiting' }]);
  await s.prompt(turn());
  const start = Date.now();
  await s.interrupt();
  let count = 0;
  f.intercept = (m, c) => {
    if (m.method !== 'session/prompt') return false;
    count++;
    c.reply(m, { stopReason: 'cancelled' });
    return true;
  };
  await s.prompt(turn());
  await vi.waitFor(() => expect(events('turn.end')).toHaveLength(2), { timeout: 4500 });
  expect(Date.now() - start).toBeGreaterThanOrEqual(2990);
  expect(count).toBe(2);
  expect(f.child.input.map(m => m.method)).toContain('session/set_model');
});

it('CodeBuddy 同账号会话写独立策略，挂载跨系统锁所在的完整认证目录', async () => {
  const spec = await setup('codebuddy');
  const site = await f.adapter.site('a', 'sandbox');
  expect(site.mounts.map(m => m.guest)).toEqual(['/home/engine/.local/share/CodeBuddyExtension/Data/Public/auth', '/home/engine/.codebuddy']);
  expect(path.basename(site.mounts[0].host)).toBe('auth');
  await driver.start(spec, emit);
  const first = f.child.arg('--settings')!;
  await driver.start({ ...spec, sessionId: 'b', resources: { ...spec.resources, tools: { disable: ['Read'] } } }, emit);
  const second = f.child.arg('--settings')!;
  expect(first).not.toBe(second);
  expect(JSON.parse(readFileSync(first, 'utf8')).permissions.deny).not.toContain('Read');
  expect(JSON.parse(readFileSync(second, 'utf8')).permissions.deny).toContain('Read');
  expect(existsSync(path.join(f.home, '.codebuddy', 'settings.json'))).toBe(false);
});

it('CodeBuddy 按请求修正积分，忽略原价，额度独立于 messageId', async () => {
  await setup('codebuddy');
  const quota = vi.fn();
  const points = new CodeBuddyUsage('s', quota);
  const p = points.push({ _meta: { 'codebuddy.ai/messageId': 'first', usage: { prompt_tokens: 30, completion_tokens: 12,
    prompt_cache_hit_tokens: 7, prompt_cache_write_tokens: 3, completion_thinking_tokens: 8, credit: 0, original_credit: 6 } } });
  expect(p?.usage).toMatchObject({ input: 20, output: 12, cacheRead: 7, cacheWrite: 3, reasoning: 8, amounts: [{ unit: 'credit', value: 0 }] });
  for (const amount of [1, 2, 2]) {
    expect(points.push({ cost: { amount }, _meta: { requestId: 'same' } })).toMatchObject({ id: p?.id,
      usage: { input: 20, amounts: [{ unit: 'credit', value: amount }] } });
  }
  points.push({ _meta: { usage: { quota: { model: 'test', percent: '25', reset_at: 123 } } } });
  expect(quota).toHaveBeenCalledWith(expect.objectContaining({ usedPercent: 25, resetsAt: 123000 }));
});

it('dsh 只读取本轮增量，迟到的多帧 zstd 覆盖匿名与具名估算点', async () => {
  const spec = await setup('dsh');
  await driver.start(spec, emit);
  const c = f.child;
  c.log();
  const file = path.join(f.home, 'sessions/project', c.sid, 'session.v4.jsonl.zstd');
  const pack = (type: string, data = {}) => zstdCompressSync(JSON.stringify({ type, data: { turn: 1, ...data } }) + '\n');
  writeFileSync(file, Buffer.concat([pack('turn/start'), pack('assistant/message', { message: { id: 'old' }, usage: {} }), pack('turn/end')]));
  const u = new DshUsage(f.home, c.sid, 'new');
  await u.begin();
  const id = u.live({ sessionUpdate: 'usage_update', used: 10 });
  u.live({ sessionUpdate: 'agent_message_chunk', messageId: 'named' });
  const next = u.live({ sessionUpdate: 'usage_update', used: 22 });
  const emitPoint = vi.fn();
  const pending = u.settle(emitPoint);
  await new Promise(resolve => setTimeout(resolve, 20));
  writeFileSync(file, Buffer.concat([pack('turn/start'), pack('assistant/message', { message: { id: 'new' }, usage: { inputTokens: 3 } }),
    pack('assistant/message', { message: { id: 'named' }, usage: { outputTokens: 4 } }), pack('turn/end')]), { flag: 'a' });
  await pending;
  expect(emitPoint.mock.calls).toEqual([[id, expect.objectContaining({ input: 3, estimated: false })],
    [next, expect.objectContaining({ output: 4, estimated: false })]]);
});

it('dsh 实时用量区分匿名与具名估算点，保留实测窗口', async () => {
  const spec = await setup('dsh');
  const s = await driver.start(spec, emit);
  const input = turn();
  f.scripts.push([{ kind: 'gate', id: 'hold' }]);
  await s.prompt(input);
  const update = (used: number) => f.child.update({ sessionUpdate: 'usage_update', used, size: 1_000_000 });
  update(900);
  f.child.update({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'hi' } });
  update(1000);
  update(1000);
  await vi.waitFor(() => expect(events('usage')).toHaveLength(2));
  expect(events('usage')).toMatchObject([
    { requestId: `dsh:${f.child.sid}:live:${input.turnId}:1`, input: 900, output: null, estimated: true, final: false },
    { requestId: 'dsh:m1', input: 1000, output: null, estimated: true, final: false },
  ]);
  expect(events('context').at(-1)).toMatchObject({ usedTokens: 1000, windowTokens: 1_000_000 });
  f.gate('hold').release();
  await ended();
});

it('dsh 多帧日志尾部损坏仍结算完整轮，同一消息只保留最终用量', async () => {
  await setup('dsh');
  const dir = path.join(f.home, 'sessions/project/sid');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'session.v4.jsonl.zstd');
  const row = (type: string, data = {}) => JSON.stringify({ type, data: { turn: 2, ...data } }) + '\n';
  const message = (inputTokens: number, outputTokens: number) => row('assistant/message', {
    message: { id: 'm1', source: { model: 'deepseek-v4-flash' } },
    usage: { inputTokens, outputTokens, cacheReadTokens: 900, cacheWriteTokens: 0, reasoningTokens: 0 },
  });
  const text = row('turn/start') + message(100, 20) + message(120, 30) + row('turn/end');
  const half = Math.floor(text.length / 2);
  writeFileSync(file, Buffer.concat([zstdCompressSync(text.slice(0, half)), zstdCompressSync(text.slice(half)), Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 1, 2])]));
  const point = vi.fn();
  await new DshUsage(f.home, 'sid', 't').settle(point);
  expect(point.mock.calls).toEqual([['dsh:m1', { input: 120, cacheRead: 900, cacheWrite: 0, output: 30, reasoning: 0,
    model: 'deepseek-v4-flash', estimated: false, final: true }]]);
});

it.each([true, false])('dsh 匿名点按顺序覆盖，具名去重并补齐未预报的请求（混合=%s）', async mixed => {
  await setup('dsh');
  const u = new DshUsage(f.home, 's2', 't2');
  await u.begin();
  const live = (used: number) => u.live({ sessionUpdate: 'usage_update', used });
  expect(live(mixed ? 900 : 500)).toBe('dsh:s2:live:t2:1');
  if (mixed) u.live({ sessionUpdate: 'agent_message_chunk', messageId: 'm1' });
  expect(live(mixed ? 1000 : 600)).toBe(mixed ? 'dsh:m1' : 'dsh:s2:live:t2:2');
  if (mixed) expect(live(1000)).toBeUndefined();
  const dir = path.join(f.home, 'sessions/project/s2');
  mkdirSync(dir, { recursive: true });
  const values = mixed ? [[100, 800, 15, 0], [50, 950, 40, 12], [30, 970, 20, 0]] : [[200, 300, 10, 0], [100, 500, 20, 0]];
  const messages = values.map(([inputTokens, cacheReadTokens, outputTokens, reasoningTokens], i) => ({
    type: 'assistant/message', data: { turn: 1, message: { id: 'm' + i, source: { model: 'deepseek-v4-flash' } },
      usage: { inputTokens, cacheReadTokens, outputTokens, reasoningTokens, cacheWriteTokens: 0 } },
  }));
  writeFileSync(path.join(dir, 'session.v4.jsonl'), [{ type: 'turn/start', data: { turn: 1 } }, ...messages,
    { type: 'turn/end', data: { turn: 1 } }].map(r => JSON.stringify(r)).join('\n'));
  const point = vi.fn();
  await u.settle(point);
  const ids = mixed ? ['dsh:s2:live:t2:1', 'dsh:m1', 'dsh:m2'] : ['dsh:s2:live:t2:1', 'dsh:s2:live:t2:2'];
  expect(point.mock.calls).toEqual(values.map(([input, cacheRead, output, reasoning], i) => [ids[i], {
    input, cacheRead, output, reasoning, cacheWrite: 0, model: 'deepseek-v4-flash', estimated: false, final: true,
  }]));
});

it('dsh 缺少日志时不覆盖估算点，也不接受跨目录会话号', async () => {
  await setup('dsh');
  const dir = path.join(f.home, 'sessions/project');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'session.v4.jsonl'), '{"type":"turn/start","data":{}}\n{"type":"assistant/message","data":{"message":{"id":"bad"},"usage":{}}}\n{"type":"turn/end","data":{}}');
  const point = vi.fn();
  await Promise.all(['missing', '../project'].map(async sid => {
    const u = new DshUsage(f.home, sid, 't');
    expect(u.live({ sessionUpdate: 'usage_update', used: 100 })).toBe(`dsh:${sid}:live:t:1`);
    await u.settle(point);
  }));
  expect(point).not.toHaveBeenCalled();
});

it('dsh 先释放原写者，再用临时 patch 压缩并恢复普通进程', async () => {
  const spec = await setup('dsh');
  const s = await driver.start(spec, emit);
  const first = f.child;
  await s.prompt(turn());
  await ended();
  const hold = barrier();
  const entered = barrier();
  f.beforeStop = async c => { if (c === first) { entered.release(); await hold.wait; } };
  const compact = s.compact!({});
  await entered.wait;
  expect(first.input.at(-1)?.method).toBe('session/close');
  try {
    expect(f.children[0].args).toEqual(['--version']);
    expect(f.children).toHaveLength(2);
  } finally {
    hold.release();
  }
  await compact;
  expect(f.children).toHaveLength(4);
  const tmp = f.children[2];
  expect(tmp.input[1]).toMatchObject({ method: 'session/resume', params: { sessionId: first.sid } });
  expect(tmp.input.find(m => m.method === 'session/prompt')?.params.prompt[0].text).toBe('ok');
  expect(tmp.ended).toBe(true);
  expect(existsSync(tmp.args.at(-1)!)).toBe(false);
  expect(events('compaction').at(-1)).toMatchObject({ phase: 'done', afterTokens: 3000 });
  expect(events('usage').at(-1)).toMatchObject({ scope: 'compaction', estimated: false });
});

it('Kiro 绑定宿主传入的账号，低于三分钟拒发，五分钟内请求刷新', async () => {
  await setup('kirocli');
  const token = vi.fn(async () => ({ accessToken: 'fixture', expiresAt: new Date(Date.now() + 120000).toISOString(),
    authMethod: 'social' as const, provider: 'test' }));
  const forAccount = vi.fn(async () => ({ url: 'local', credentialId: 1, apiKey: async () => null, accessToken: token, quota: async () => null }));
  const a = createKiroCliAdapter({ ...f.options, instances: { forAccount } });
  expect((await a.accounts())[0].loginId).toBe('kiro:a');
  await expect(a.hostCall!('kiro.accessToken', { accountId: 'wrong' }, { accountId: 'a' })).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
  expect(forAccount).toHaveBeenCalledWith({ machine: 'local', type: 'kirocli', accountId: 'a' });
  expect(token).toHaveBeenCalledWith({ refreshBelowMs: 300000 });
});

it('虚拟机里登录的 Kiro 账号用自己的登录，不向宿主要密钥和令牌', async () => {
  const spec = await setup('kirocli');
  const calls: string[] = [];
  const call = f.ctx.host.call.bind(f.ctx.host);
  f.ctx.host.call = (op, payload) => { calls.push(op); return call(op, payload); };
  await driver.start({ ...spec, account: { ...spec.account, auth: 'cli' } }, emit);
  const c = f.child;
  expect(c.arg('--auth-method')).toBe('cli');
  c.send({ id: 77, method: '_kiro/auth/getAccessToken', params: {} });
  await vi.waitFor(() => expect(c.input.some(m => m.id === 77 && !m.method)).toBe(true), { interval: 5 });
  expect(JSON.stringify(c.input.find(m => m.id === 77 && !m.method))).not.toContain('accessToken":');
  expect(calls.filter(op => op.startsWith('kiro.'))).toEqual([]);
});

it('Kiro 模式复位失败时拒绝启动，不继续发模型请求', async () => {
  const spec = await setup('kirocli');
  f.intercept = (m, c) => {
    if (m.params?.configId !== 'mode') return false;
    c.reply(m, { configOptions: [{ id: 'mode', currentValue: 'vibe' }] });
    return true;
  };
  await expect(driver.start({ ...spec, native: { kind: 'acp', id: 'old' } }, emit)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  expect(f.child.ended).toBe(true);
  expect(f.child.input.some(m => m.params?.configId === 'model')).toBe(false);
});

it('Kiro 忽略 load 回放，credits 和百分比不冒充精确 token', async () => {
  const spec = await setup('kirocli');
  const s = await driver.start({ ...spec, native: { kind: 'acp', id: 'previous' } }, emit);
  f.scripts.push([{ kind: 'gate', id: 'wait' }]);
  await s.prompt(turn());
  f.child.update({ sessionUpdate: 'session_info_update', _meta: { kiro: { kind: 'context_usage', usagePercentage: 13 } } });
  f.gate('wait').release();
  await ended();
  expect(events('usage')).toMatchObject([{ input: null, output: null, cacheWrite: null, cacheRead: null,
    amounts: [{ unit: 'credit', value: 0.5 }] }]);
  // 没有明细就反推不出窗口，标未知，不拿默认窗口冒充。
  expect(await s.context!()).toMatchObject({ usedTokens: null, windowTokens: null, percent: 13, estimated: true });
  expect((await driver.models(spec.account))[0].efforts).toEqual([]);
});

it.each(['codebuddy', 'dsh', 'kirocli'] as const)('%s 不可验证的原生只读策略明确拒绝，宿主白名单可用', async type => {
  const spec = await setup(type);
  const resources = { ...spec.resources, cosyeeTools, tools: { disableCategories: ['edit'] } };
  await expect(driver.start({ ...spec, resources }, emit)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  const s = await driver.start({ ...spec, resources: { ...resources, tools: { only: ['mcp__cosyee__Inspect'] } } }, emit);
  await s.prompt(turn());
  await ended();
  expect(f.requests[0].tools).toEqual(['Inspect']);
});

it.each(['pi', 'codebuddy', 'dsh', 'kirocli'] as const)('%s 提问经会话私有管道往返，用量带所属回合 turnId', async type => {
  const spec = await setup(type);
  spec.resources = { ...spec.resources, cosyeeTools };
  const s = await driver.start(spec, emit);
  const waitEnds = (n: number) => vi.waitFor(() => expect(events('turn.end')).toHaveLength(n), { interval: 5 });
  const question = { question: '选哪个', options: [{ label: '甲' }, { label: '乙' }] };
  f.scripts.push([{ kind: 'question', questions: [question] }]);
  const first = turn('问');
  await s.prompt(first);
  await vi.waitFor(() => expect(events('request')).toHaveLength(1), { interval: 5 });
  const req = events('request')[0];
  expect(req).toMatchObject({ kind: 'question', questions: [question] });
  expect(await s.reply(req.requestId, { kind: 'answer', answers: { 选哪个: '甲' } })).toEqual({ ok: true });
  expect(await s.reply(req.requestId, { kind: 'answer', answers: { 选哪个: '甲' } })).toMatchObject({ ok: false, reason: 'stale' });
  await vi.waitFor(() => expect(events('request.closed')).toContainEqual(
    expect.objectContaining({ requestId: req.requestId, reason: 'answered' })), { interval: 5 });
  await waitEnds(1);
  expect(events('turn.end')[0]).toMatchObject({ outcome: 'ok', text: '' });
  expect(events('usage').map((u: EngineUsage) => u.turnId)).toEqual(expect.arrayContaining([first.turnId]));
  expect(events('usage').every((u: EngineUsage) => u.turnId === first.turnId)).toBe(true);

  f.scripts.push([{ kind: 'question', questions: [question] }]);
  const second = turn('再问');
  await s.prompt(second);
  await vi.waitFor(() => expect(events('request')).toHaveLength(2), { interval: 5 });
  expect(await s.reply(events('request')[1].requestId, { kind: 'skip' })).toEqual({ ok: true });
  await waitEnds(2);
  expect(events('turn.end')[1]).toMatchObject({ outcome: 'ok', text: '' });
  expect(events('usage').slice(-1)[0].turnId).toBe(second.turnId);
});

it.each(['pi', 'codebuddy', 'dsh', 'kirocli'] as const)('%s 后台完成触发引擎自发回合，事件不带用户帧并带自生成 turnId', async type => {
  const spec = await setup(type);
  const s = await driver.start(spec, emit);
  f.scripts.push([{ kind: 'background', taskId: 'job' }, { kind: 'end' }], [{ kind: 'text', text: '后台结果' }]);
  await s.prompt(turn('开始'));
  await vi.waitFor(() => expect(events('turn.end')).toHaveLength(2), { interval: 5 });
  expect(events('turn.start').map(t => [t.startedBy, t.messageIds])).toEqual([['message', expect.any(Array)], ['engine', []]]);
  expect(events('turn.end')[1]).toMatchObject({ outcome: 'ok', text: '后台结果' });
  const second = events('turn.start')[1];
  if (type === 'pi' || type === 'kirocli') expect(events('usage').at(-1)?.turnId).toBe(second.turnId);
});

it.each(['pi', 'codebuddy', 'dsh', 'kirocli'] as const)('%s 锁定工具不被 disable/disableCategories 关闭，only 可排除，unattended 仍移除问答', async type => {
  const spec = await setup(type);
  spec.resources = { ...spec.resources, cosyeeTools };
  const run = async (tools: DriverStart['resources']['tools'], unattended = false) => {
    const ends = events('turn.end').length;
    const s = await driver.start(testDriverStart(type, { ...spec, spec: undefined, unattended, resources: { ...spec.resources, tools } }), emit);
    await s.prompt(turn());
    await vi.waitFor(() => expect(events('turn.end')).toHaveLength(ends + 1), { interval: 5 });
    const names = f.requests.at(-1)!.tools;
    await s.close();
    return names;
  };
  const guarded = await run({
    disable: ['mcp__cosyee__Change'],
    disableCategories: type === 'pi' ? ['edit'] : [],
  });
  expect(guarded).not.toContain('ExitPlanMode');
  expect(guarded).not.toContain('EnterPlanMode');
  expect(guarded).not.toContain('Change');
  if (type === 'pi') expect(guarded).toEqual(expect.arrayContaining(['read', 'write', 'edit', 'bash']));
  const only = await run({ only: ['mcp__cosyee__Inspect'] });
  expect(only).toEqual(['Inspect']);
  const unattended = await run({}, true);
  for (const name of ['AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode']) expect(unattended).not.toContain(name);
  expect(unattended.length).toBeGreaterThan(0);
});

it('CodeBuddy 用 settings 写固定 deny，only 时用 --tools 隐藏内置并保留桥工具', async () => {
  const spec = await setup('codebuddy');
  spec.resources = { ...spec.resources, cosyeeTools, tools: { only: ['mcp__cosyee__Inspect'] } };
  const s = await driver.start(spec, emit);
  const settings = f.child.arg('--settings');
  expect(settings).toBeTruthy();
  const deny = JSON.parse(readFileSync(settings!, 'utf8')).permissions.deny as string[];
  expect(deny).toEqual(expect.arrayContaining([
    'Agent', 'Task', 'TeamCreate', 'TeamDelete', 'SendMessage', 'ListAgents', 'InterruptAgent',
    'CreateColleague', 'ManageColleague', 'DeleteColleague', 'ListColleagues', 'MessageColleague',
    'CreateChannel', 'ManageChannel', 'SpeakInChannel', 'ChannelTasks',
    'TaskCreate', 'TaskGet', 'TaskUpdate', 'TaskList', 'TaskStop', 'TaskOutput',
    'A2AGetAgentCard', 'A2ASendMessage', 'A2AGetTask', 'A2ACancelTask',
    'CronCreate', 'CronDelete', 'CronList', 'Workflow', 'WorkflowDone', 'EnterPlanMode',
    'ExitPlanMode', 'EnterWorktree', 'LeaveWorktree', 'PushNotification', 'AskUserQuestion',
    'ReportFindings', 'ImageGen', 'VideoGen', 'Artifact', 'ArtifactControl', 'LibraryUpload',
    'Skill', 'SkillManage', 'REPL',
  ]));
  expect(deny).toContain('Skill');
  expect(deny).toContain('SkillManage');
  expect(f.adapter.capabilities.find(c => c.id === 'skills')?.disabledReason).toBeUndefined();
  const flag = f.child.args.indexOf('--tools');
  expect(flag).toBeGreaterThan(-1);
  expect(f.child.args[flag + 1]).toBe('');
  const init = f.child.input.find(m => m.method === 'initialize')!;
  expect(JSON.stringify(init.params)).not.toContain('toolModeSupport');
  await s.prompt(turn());
  await ended();
  expect(f.requests[0].tools).toEqual(['Inspect']);
});

it('CodeBuddy 用 --append-system-prompt 原生传系统提示，续接重传，空提示不传', async () => {
  const spec = await setup('codebuddy');
  const s = await driver.start({ ...spec, systemPrompt: '指令 A' }, emit);
  const flag = f.child.args.indexOf('--append-system-prompt');
  expect(flag).toBeGreaterThan(-1);
  expect(f.child.args[flag + 1]).toBe('指令 A');
  await s.prompt(turn('正文'));
  await ended();
  expect(f.requests[0].systemPrompt).toContain('指令 A');
  expect(f.requests[0].messages[0].content[0]).toMatchObject({ type: 'text', text: '正文' });
  expect(JSON.stringify(f.requests[0].messages)).not.toContain('system-instructions');
  expect(events('notice').some(n => n.code === 'PROMPT_PREFIX')).toBe(false);
  await s.close();

  const resumed = await driver.start({ ...spec, sessionId: 'resume-codebuddy',
    native: { kind: 'acp', id: 'previous' }, systemPrompt: '续接指令' }, emit);
  expect(f.child.args[f.child.args.indexOf('--append-system-prompt') + 1]).toBe('续接指令');
  await resumed.prompt(turn());
  await vi.waitFor(() => expect(events('turn.end')).toHaveLength(2));
  expect(f.requests.at(-1)!.systemPrompt).toContain('续接指令');
  await resumed.close();

  const empty = await driver.start({ ...spec, sessionId: 'empty-codebuddy', systemPrompt: '' }, emit);
  expect(f.child.args).not.toContain('--append-system-prompt');
  await empty.close();
});

it('CodeBuddy 系统提示超过 24000 字符时回退消息前缀并通知', async () => {
  const spec = await setup('codebuddy');
  const long = '规'.repeat(SYSTEM_PROMPT_ARG_LIMIT + 1);
  const s = await driver.start({ ...spec, systemPrompt: long }, emit);
  expect(f.child.args).not.toContain('--append-system-prompt');
  expect(events('notice')).toContainEqual(expect.objectContaining({ code: 'PROMPT_PREFIX' }));
  await s.prompt(turn('正文'));
  await ended();
  expect(f.requests[0].systemPrompt).toContain(long);
  await s.close();

  const exact = 'x'.repeat(SYSTEM_PROMPT_ARG_LIMIT);
  const limit = await driver.start({ ...spec, sessionId: 'limit-codebuddy', systemPrompt: exact }, emit);
  const flag = f.child.args.indexOf('--append-system-prompt');
  expect(flag).toBeGreaterThan(-1);
  expect(f.child.args[flag + 1]).toBe(exact);
  await limit.close();
});

it('Kiro 声明 skills 带 disabledReason，其余能力未禁用', async () => {
  await setup('kirocli');
  const caps = f.adapter.capabilities;
  const skills = caps.find(c => c.id === 'skills');
  expect(skills?.disabledReason).toContain('文档');
  expect(skills?.disabledReason).toContain('chat.disableInheritingDefaultResources');
  expect(skills?.disabledReason).toContain('excludedTools');
  for (const c of caps) if (c.id !== 'skills') expect(c.disabledReason).toBeUndefined();
});

it('Kiro 传入固定 excludedTools 与追加 disable，假 CLI 工具表同步移除', async () => {
  const fixed = ['invoke_sub_agent', 'delegate', 'run_workflow', 'subagent_*', 'update_session_information',
    'ask_user_question', 'enter_plan_mode', 'exit_plan_mode', 'skill'];
  const spec = await setup('kirocli');
  const s = await driver.start({ ...spec, resources: { ...spec.resources, tools: { disable: ['fs_write'] } } }, emit);
  const create = f.child.input.find(m => m.method === 'session/new')!;
  const agents = ((create.params!._meta as Json).kiro as Json).customAgents as Json[];
  expect(agents[0].excludedTools).toEqual([...fixed, 'fs_write']);
  expect(agents[0].tools).toBe('*');
  await s.prompt(turn());
  await ended();
  expect(f.requests[0].tools).toEqual(['fs_read']);
});

it('dsh 默认关闭全部技能插件，only 忽略未知 disable，无 only 时未知原生项报错', async () => {
  const spec = await setup('dsh');
  const s = await driver.start(spec, emit);
  const patches = JSON.parse(readFileSync(f.child.arg('--patch')!, 'utf8')) as Json[];
  const disabled = patches.filter(p => p.disabled).map(p => p.id);
  expect(disabled).toEqual(expect.arrayContaining(['skill', 'skill-filesystem', 'tool-skill', 'upstream-skills']));
  expect(f.adapter.capabilities.find(c => c.id === 'skills')?.disabledReason).toBeUndefined();
  await s.close();

  const only = await driver.start({ ...spec, sessionId: 'only-dsh',
    resources: { ...spec.resources, tools: { only: ['mcp__cosyee__Inspect'], disable: ['unknown-native'] } } }, emit);
  await only.close();
  await expect(driver.start({ ...spec, sessionId: 'bad-dsh',
    resources: { ...spec.resources, tools: { disable: ['unknown-native'] } } }, emit)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
});

it('dsh 系统提示经会话私有 file: 插件原生传入，保留字面量并在压缩、续接时重写', async () => {
  const spec = await setup('dsh');
  const prompt = '规则 {{model}} 与 {{未知}} 保持原样';
  const checkPlugin = (child: FakeProcess) => {
    const patchFile = child.arg('--patch')!;
    const patches = JSON.parse(readFileSync(patchFile, 'utf8')) as Json[];
    const row = patches.flatMap(p => (p.insert as Json[] | undefined) ?? [])
      .find(r => r.id === 'cosyee-system-prompt');
    expect(row).toBeTruthy();
    expect(row!.name).toMatch(/^file:/);
    const file = fileURLToPath(String(row!.name));
    expect(path.dirname(file)).toBe(path.dirname(patchFile));
    expect(file.startsWith(f.home)).toBe(false);
    const source = readFileSync(file, 'utf8');
    expect(source).toContain("getSectionOrder('DEPLOYMENT_PERSONA_SUFFIX')");
    expect(source).toContain('interpolate: false');
    return file;
  };
  const s = await driver.start({ ...spec, systemPrompt: prompt }, emit);
  const plugin = checkPlugin(f.child);
  expect(existsSync(path.join(f.home, 'cordis.patch.yml'))).toBe(false);
  expect(events('notice').some(n => n.code === 'PROMPT_PREFIX')).toBe(false);
  await s.prompt(turn('用户正文'));
  await ended();
  expect(f.requests[0].systemPrompt).toContain(prompt);
  expect(f.requests[0].messages[0].content[0]).toMatchObject({ type: 'text', text: '用户正文' });
  expect(JSON.stringify(f.requests[0].messages)).not.toContain('system-instructions');

  writeFileSync(plugin, '// stale');
  await s.compact!({});
  expect(f.children[0].args).toEqual(['--version']);
  expect(f.children).toHaveLength(4);
  expect(checkPlugin(f.children[2])).toBe(plugin);
  expect(readFileSync(plugin, 'utf8')).toContain('interpolate: false');
  expect(checkPlugin(f.children[3])).toBe(plugin);
  await s.prompt(turn('压缩后'));
  await vi.waitFor(() => expect(events('turn.end')).toHaveLength(2));
  expect(f.requests.at(-1)!.systemPrompt).toContain(prompt);
  await s.close();

  const resumed = await driver.start({ ...spec, sessionId: 'resume-dsh',
    native: { kind: 'acp', id: 'previous' }, systemPrompt: prompt }, emit);
  checkPlugin(f.child);
  await resumed.prompt(turn('续接'));
  await vi.waitFor(() => expect(events('turn.end')).toHaveLength(3));
  expect(f.requests.at(-1)!.systemPrompt).toContain(prompt);
});

it('configure 后 inventory 与 MCP tools/list 反映当前工具策略', async () => {
  const spec = await setup('codebuddy');
  spec.resources = { ...spec.resources, cosyeeTools };
  const s = await driver.start(spec, emit);
  const snapshot = async () => ({
    inventory: (await s.inventory()).tools.filter(t => t.source === 'cosyee').map(t => t.name).sort(),
    list: ((await f.child.callCosyee('tools/list')).tools as { name: string }[]).map(t => t.name).sort(),
  });
  const all = cosyeeTools.map(t => t.name).sort();
  expect(await snapshot()).toEqual({ inventory: all, list: all });
  await s.configure({ resources: { ...spec.resources,
    tools: { disable: ['mcp__cosyee__Inspect', 'mcp__cosyee__AskUserQuestion'] } } });
  const rest = all.filter(n => n !== 'Inspect' && n !== 'AskUserQuestion');
  expect(await snapshot()).toEqual({ inventory: rest, list: rest });
});

it('未知账号返回 ACCOUNT_NOT_FOUND，禁用账号返回 ACCOUNT_UNAVAILABLE', async () => {
  await setup('codebuddy');
  await expect(f.adapter.site('missing', 'host')).rejects.toMatchObject({ code: 'ACCOUNT_NOT_FOUND' });
  await expect(f.adapter.site('bad', 'host')).rejects.toMatchObject({ code: 'ACCOUNT_UNAVAILABLE' });
});

const recall = { name: 'tool_result_search', category: 'read', description: '回查', inputSchema: { type: 'object' } } as const;
const background = () => events('background').map(e => e.tasks.map(t => [t.taskId, t.state]));

it.each(['codebuddy', 'dsh', 'kirocli'] as const)('%s 后台命令列出编号、命令、用途和输出位置，结束状态只报一次', async type => {
  const spec = await setup(type);
  const s = await driver.start(spec, emit);
  f.scripts.push([{ kind: 'gate', id: 'hold' }]);
  await s.prompt(turn());
  f.child.startJob('job');
  await vi.waitFor(() => expect(background().at(-1)).toEqual([['job', 'running']]), { interval: 5 });
  await vi.waitFor(() => expect(events('background').at(-1)!.tasks[0]).toMatchObject({ taskId: 'job', toolUseId: 'run_command_job',
    command: 'sleep job', startedAt: expect.any(Number), ...(type !== 'dsh' && { description: '后台' }),
    ...(type !== 'codebuddy' && { outputPath: expect.stringMatching(/job\.log$/) }) }), { interval: 5 });
  const finish = f.child.jobs.get('job')!;
  finish('failed');
  finish('failed');
  await vi.waitFor(() => expect(background().at(-1)).toEqual([['job', 'failed']]), { interval: 5 });
  expect(events('background').at(-1)!.tasks[0].endedAt).toEqual(expect.any(Number));
  await new Promise(r => setTimeout(r, 50));
  expect(background().filter(tasks => tasks.some(t => t[1] === 'failed'))).toHaveLength(1);
  // 已结束和不存在的编号都不能谎报停掉。
  expect(await s.stopBackground!('job')).toBe(false);
  expect(await s.stopBackground!('none')).toBe(false);
  f.gate('hold').release();
  await ended();
});

it.each(['codebuddy', 'dsh', 'kirocli'] as const)('%s 回合外的后台状态不丢，停止后报已停止，关闭会话时清空列表', async type => {
  const spec = await setup(type);
  const s = await driver.start(spec, emit);
  f.child.startJob('one');
  f.child.startJob('two');
  await vi.waitFor(() => expect(background().at(-1)).toEqual([['one', 'running'], ['two', 'running']]), { interval: 5 });
  expect(await s.stopBackground!('one')).toBe(true);
  expect(background().flat().filter(t => t[1] === 'stopped')).toEqual([['one', 'stopped']]);
  await s.close();
  expect(background().at(-1)!.filter(t => t[1] === 'running')).toEqual([]);
  expect(events('turn.start')).toEqual([]);
});

it.each(['codebuddy', 'kirocli'] as const)('%s 停止没有得到确认时返回 false，任务仍在列表里', async type => {
  const spec = await setup(type);
  const s = await driver.start(spec, emit);
  f.child.startJob('job');
  await vi.waitFor(() => expect(background().at(-1)).toEqual([['job', 'running']]), { interval: 5 });
  f.intercept = (m, c) => {
    if (!/cancelBackgroundTask|job.cancel/.test(m.method)) return false;
    c.reply(m, type === 'codebuddy' ? { outcome: 'failed' } : { jobs: [{ id: 'job', confirmed: false }] });
    return true;
  };
  expect(await s.stopBackground!('job')).toBe(false);
  expect(background().at(-1)).toEqual([['job', 'running']]);
});

it('CodeBuddy 自发回合按真实协议开始和结束，读到的真实用量记在本回合', async () => {
  const spec = await setup('codebuddy');
  const s = await driver.start(spec, emit);
  const log = path.join(spec.account.home, '.codebuddy', 'projects', 'p');
  mkdirSync(log, { recursive: true });
  const rows = (...list: Json[]) => appendFileSync(path.join(log, f.child.sid + '.jsonl'), list.map(r => JSON.stringify(r) + '\n').join(''));
  const start = (requestId: string) => f.child.update({ sessionUpdate: 'session_info_update', _meta: { 'codebuddy.ai/unsolicitedTurn': { requestId, reason: 'background_drain' } } });
  const end = (requestId: string) => f.child.update({ sessionUpdate: 'session_end', stopReason: 'end_turn', _meta: { 'codebuddy.ai/requestId': requestId } });
  f.child.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '轮外' } });
  start('r1');
  start('r1');
  f.child.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '续跑' } });
  await vi.waitFor(() => expect(events('turn.start')).toMatchObject([{ startedBy: 'engine', messageIds: [] }]), { interval: 5 });
  await expect(s.prompt(turn())).rejects.toMatchObject({ code: 'CONFLICT' });
  end('other');
  rows({ type: 'message', role: 'assistant', providerData: { messageId: 'real', model: 'm', rawUsage: { prompt_tokens: 70, completion_tokens: 3 } } },
    { type: 'context-usage', contextTokens: 73 });
  end('r1');
  await ended();
  expect(events('turn.end')[0]).toMatchObject({ outcome: 'ok', text: '续跑' });
  expect(events('usage')).toMatchObject([{ turnId: events('turn.start')[0].turnId, input: 70, output: 3, model: 'm', final: true }]);
  expect(await s.context!()).toMatchObject({ usedTokens: 73, estimated: false });
  expect(await s.context!()).not.toHaveProperty('compactAt');
});

it('CodeBuddy 同一请求在接口上来两条不同编号的用量，只记一笔，终值以会话记录为准', async () => {
  const spec = await setup('codebuddy');
  const s = await driver.start(spec, emit);
  f.scripts.push([{ kind: 'gate', id: 'hold' }]);
  await s.prompt(turn());
  f.child.update({ sessionUpdate: 'usage_update', used: 100, size: 1000, _meta: { 'codebuddy.ai/messageId': 'chatcmpl-1', usage: { inputTokens: 5, outputTokens: 2, credit: 0.25 } } });
  f.child.update({ sessionUpdate: 'usage_update', used: 100, size: 1000, _meta: { 'codebuddy.ai/messageId': 'msg1', usage: { prompt_tokens: 5, completion_tokens: 2 } } });
  await vi.waitFor(() => expect(events('usage')).toHaveLength(1), { interval: 5 });
  expect(events('usage')[0]).toMatchObject({ requestId: 'codebuddy:' + f.child.sid + ':msg1', input: 5, final: false, amounts: [{ unit: 'credit', value: 0.25 }] });
  f.gate('hold').release();
  await ended();
});

it('CodeBuddy 上一请求迟到的用量记给原回合，不改本回合的占用；会话记录里补读到的也一样', async () => {
  const spec = await setup('codebuddy');
  const s = await driver.start(spec, emit);
  const log = path.join(spec.account.home, '.codebuddy', 'projects', 'p');
  mkdirSync(log, { recursive: true });
  const row = (messageId: string, conversationRequestId: string, prompt_tokens: number) => appendFileSync(path.join(log, f.child.sid + '.jsonl'),
    JSON.stringify({ type: 'function_call', providerData: { messageId, conversationRequestId, rawUsage: { prompt_tokens, completion_tokens: 1 } } }) + '\n');
  const usage = (request: string, messageId: string, prompt_tokens: number, used: number) => f.child.update({ sessionUpdate: 'usage_update', used, size: 1000,
    _meta: { 'codebuddy.ai/requestId': request, 'codebuddy.ai/messageId': messageId, usage: { prompt_tokens, completion_tokens: 1, credit: 1 } } });
  for (const [i, hold] of ['one', 'two'].entries()) {
    f.scripts.push([{ kind: 'gate', id: hold }]);
    await s.prompt(turn());
    if (i) {
      usage('r1', 'late', 77, 900);
      row('later', 'r1', 88);
    }
    usage('r' + (i + 1), 'm' + i, 5, 100 + i);
    await vi.waitFor(() => expect(events('usage').some(u => u.requestId.endsWith(':m' + i))).toBe(true), { interval: 5 });
    f.gate(hold).release();
    await vi.waitFor(() => expect(events('turn.end')).toHaveLength(i + 1), { interval: 5, timeout: 5000 });
  }
  const [first, second] = events('turn.start').map(t => t.turnId);
  const owners = (id: string) => [...new Set(events('usage').filter(u => u.requestId.endsWith(':' + id)).map(u => u.turnId))];
  expect(['m0', 'late', 'later', 'm1'].map(owners)).toEqual([[first], [first], [first], [second]]);
  expect(events('usage').filter(u => u.requestId.endsWith(':m1')).at(-1)).toMatchObject({ amounts: [{ value: 1 }] });
  expect(events('context').map(c => c.usedTokens)).not.toContain(900);
});

it('CodeBuddy 续跑沿用上一轮的请求号，用量仍记在续跑回合', async () => {
  const spec = await setup('codebuddy');
  const s = await driver.start(spec, emit);
  const usage = (messageId: string) => f.child.update({ sessionUpdate: 'usage_update', used: 10, size: 1000,
    _meta: { 'codebuddy.ai/requestId': 'r1', 'codebuddy.ai/messageId': messageId, usage: { prompt_tokens: 5, completion_tokens: 1 } } });
  f.scripts.push([{ kind: 'gate', id: 'hold' }]);
  await s.prompt(turn());
  usage('a');
  await vi.waitFor(() => expect(events('usage')).toHaveLength(1), { interval: 5 });
  f.gate('hold').release();
  await vi.waitFor(() => expect(events('turn.end')).toHaveLength(1), { interval: 5, timeout: 5000 });
  f.child.update({ sessionUpdate: 'session_info_update', _meta: { 'codebuddy.ai/unsolicitedTurn': { requestId: 'r1', reason: 'background_drain' } } });
  usage('b');
  const owner = (id: string) => events('usage').find(u => u.requestId.endsWith(':' + id))?.turnId;
  await vi.waitFor(() => expect(owner('b')).toBeDefined(), { interval: 5 });
  expect([owner('a'), owner('b')]).toEqual(events('turn.start').map(t => t.turnId));
});

it('Kiro 自发回合由 agentInitiated 开始、turn_end 结束；有占用明细时给出实测窗口和压缩线', async () => {
  const spec = await setup('kirocli');
  const s = await driver.start(spec, emit);
  const chunk = (turnId: string) => f.child.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '续跑' },
    _meta: { kiro: { agentInitiated: true, agentInitiatedReason: 'job-end-wake', turnId } } });
  const info = (kiro: Json) => f.child.update({ sessionUpdate: 'session_info_update', _meta: { kiro } });
  chunk('t1');
  info({ kind: 'context_usage', usagePercentage: 25, breakdown: { conversation: { tokens: 40_000, percent: 20 } } });
  info({ kind: 'turn_completion', turnId: 't1', promptTurnSummaries: [{ unit: 'credit', usage: 0.5 }] });
  info({ kind: 'turn_end', turnId: 't0' });
  info({ kind: 'turn_end', turnId: 't1' });
  await ended();
  expect(events('turn.start')).toMatchObject([{ startedBy: 'engine' }]);
  expect(events('turn.end')[0]).toMatchObject({ outcome: 'ok', text: '续跑' });
  expect(events('usage')).toMatchObject([{ turnId: events('turn.start')[0].turnId, final: true, amounts: [{ value: 0.5 }] }]);
  expect(await s.context!()).toMatchObject({ usedTokens: 50_000, windowTokens: 200_000, compactAt: 160_000 });
  await vi.waitFor(() => expect(JSON.parse(readFileSync(path.join(spec.account.home, 'cosyee-compact.json'), 'utf8')).windows)
    .toEqual({ [events('settings').at(-1)!.model!]: 200_000 }), { interval: 5 });
});

it('Kiro 自发回合在模型还没出字时就开始；带用户消息标记的开始帧不算自发', async () => {
  const spec = await setup('kirocli');
  await driver.start(spec, emit);
  const info = (kiro: Json) => f.child.update({ sessionUpdate: 'session_info_update', _meta: { kiro } });
  info({ kind: 'turn_start', turnId: 't0', userMessageTag: 'prompt_1' });
  info({ kind: 'turn_end', turnId: 't0' });
  info({ kind: 'turn_start', turnId: 't1' });
  await vi.waitFor(() => expect(events('turn.start')).toMatchObject([{ startedBy: 'engine' }]), { interval: 5 });
  info({ kind: 'turn_end', turnId: 't1' });
  await ended();
  expect(events('turn.start')).toHaveLength(1);
});

it('CodeBuddy 后台命令的输出文件存在时才填位置', async () => {
  const spec = await setup('codebuddy');
  const s = await driver.start(spec, emit);
  const root = path.join(tmpdir(), 'codebuddy-cosyee-' + f.child.sid);
  const dir = path.join(root, 'project', f.child.sid, 'bg-tasks');
  mkdirSync(dir, { recursive: true });
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(dir, 'job.stdout.log'), '');
  f.child.startJob('job');
  f.child.startJob('other');
  await vi.waitFor(() => expect(events('background').at(-1)!.tasks.map(t => [t.taskId, t.outputPath]))
    .toEqual([['job', path.join(dir, 'job.stdout.log')], ['other', undefined]]), { interval: 5 });
  await s.close();
});

async function dshPipe(s: DriverStart) {
  const dir = path.dirname(f.child.arg('--patch')!);
  const shared = await import(/* @vite-ignore */ pathToFileURL(path.join(dir, 'cosyee.dsh-shared.mjs')).href + '?' + s.sessionId);
  return shared.report as (event: string, data: Json) => void;
}

it('dsh 自发回合由插件上报开始和结束，早到的输出不丢，普通回合的上报不另开回合，压缩线进入占用', async () => {
  const spec = await setup('dsh');
  const s = await driver.start(spec, emit);
  const report = await dshPipe(spec);
  f.scripts.push([{ kind: 'gate', id: 'hold' }, { kind: 'text', text: '第一轮' }]);
  await s.prompt(turn());
  report('turn/start', { turn: 1, at: Date.now() });
  await new Promise(r => setTimeout(r, 30));
  f.gate('hold').release();
  await ended();
  report('turn/end', { turn: 1, at: Date.now() });
  report('limit', { compactAt: 900 });
  f.child.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '续跑' }, messageId: 'late' });
  await new Promise(r => setTimeout(r, 30));
  expect(events('turn.start')).toHaveLength(1);
  // 上报逐条排队，前一条最多等 3.5 秒，机器忙时要多留时间
  report('turn/start', { turn: 2, at: Date.now() });
  await vi.waitFor(() => expect(events('turn.start')).toHaveLength(2), { interval: 5, timeout: 15_000 });
  report('turn/end', { turn: 2, at: Date.now() });
  await vi.waitFor(() => expect(events('turn.end')).toHaveLength(2), { interval: 5, timeout: 15_000 });
  expect(events('turn.end')[1]).toMatchObject({ outcome: 'ok', text: '续跑' });
  expect(await s.context!()).toMatchObject({ compactAt: 900 });
}, 40_000);

it.each(['codebuddy', 'dsh', 'kirocli'] as const)('%s 有截短能力且会话有回查工具时才装钩子，结果经宿主换成截短版', async type => {
  const spec = await setup(type);
  const toolResult = vi.fn(async () => ({ content: [{ type: 'text' as const, text: '短' }] }));
  const installed = () => {
    if (type === 'codebuddy') {
      const settings = f.child.arg('--settings');
      return !!settings && !!JSON.parse(readFileSync(settings, 'utf8')).hooks;
    }
    if (type === 'dsh') return existsSync(path.join(path.dirname(f.child.arg('--patch')!), 'cosyee.dsh-tool-result.mjs'));
    return existsSync(path.join(spec.account.home, 'cosyee-hook', 'sessions', f.child.sid + '.json'));
  };
  const withRecall = { ...spec, resources: { ...spec.resources, cosyeeTools: [...cosyeeTools, recall] } };
  for (const given of [withRecall, spec]) {
    const without = await driver.start(given, emit);
    expect(installed()).toBe(false);
    await without.close();
    Object.assign(f.ctx.host, { toolResult });
  }
  const s = await driver.start(withRecall, emit);
  expect(installed()).toBe(true);
  const pipe = await pipeOf(type, spec);
  f.scripts.push([{ kind: 'gate', id: 'hold' }]);
  const first = turn();
  await s.prompt(first);
  const params = { toolName: 'Bash', toolUseId: 'u', text: 'x'.repeat(5000), exitCode: 7, isError: true };
  expect(await askPipe(pipe, params)).toBe('短');
  expect(toolResult).toHaveBeenCalledWith(expect.objectContaining({ sessionId: spec.sessionId, turnId: first.turnId, toolUseId: 'u',
    toolName: 'Bash', exitCode: 7, isError: true }), expect.anything());
  toolResult.mockRejectedValueOnce(new Error('坏了'));
  expect(await askPipe(pipe, params)).toBeNull();
  expect(await askPipe(pipe, { ...params, storedPath: 'C:/a' })).toBeNull();
  expect(await askPipe(pipe, { ...params, toolName: 'mcp__cosyee__Read' })).toBeNull();
  expect(await askPipe(pipe, { toolName: 1 })).toBeNull();
  expect(toolResult).toHaveBeenCalledTimes(2);
  f.gate('hold').release();
  await ended();
  await s.close();
  if (type === 'kirocli') expect(installed()).toBe(false);
});

async function pipeOf(type: Family, spec: DriverStart): Promise<string> {
  if (type === 'kirocli') return JSON.parse(readFileSync(path.join(spec.account.home, 'cosyee-hook', 'sessions', f.child.sid + '.json'), 'utf8')).pipe;
  const file = type === 'dsh' ? path.join(path.dirname(f.child.arg('--patch')!), 'cosyee.dsh-shared.mjs')
    : path.join(path.dirname(f.child.arg('--settings')!), 'cosyee.tool-result.mjs');
  return JSON.parse(/"(?:[^"\\]|\\.)*pipe(?:[^"\\]|\\.)*"|(?<=await ask\()"(?:[^"\\]|\\.)*"/.exec(readFileSync(file, 'utf8'))![0]);
}
const askPipe = (pipe: string, params: Json) => new Promise<unknown>((resolve, reject) => {
  const socket = connect(pipe).setEncoding('utf8').on('error', reject);
  let text = '';
  socket.on('data', chunk => {
    text += chunk;
    if (!text.includes('\n')) return;
    socket.destroy();
    resolve(JSON.parse(text).result);
  });
  socket.write(JSON.stringify({ id: 1, method: 'toolResult', params }) + '\n');
});

it('dsh 自发回合接着上一回合的位置读，迟到的用量只补一次', async () => {
  await setup('dsh');
  const dir = path.join(f.home, 'sessions', 'project', 'sid');
  mkdirSync(dir, { recursive: true });
  const rows = (n: number, id: string, input: number, end = true) => appendFileSync(path.join(dir, 'session.v4.jsonl'), [
    { type: 'turn/start', data: { turn: n } }, { type: 'assistant/message', data: { turn: n, message: { id }, usage: { inputTokens: input, outputTokens: 1 } } },
    ...(end ? [{ type: 'turn/end', data: { turn: n } }] : [])].map(r => JSON.stringify(r) + '\n').join(''));
  rows(1, 'old', 1);
  const first = new DshUsage(f.home, 'sid', 'a');
  await first.begin();
  rows(2, 'm2', 20);
  const seen: unknown[] = [];
  const collect = (id: string, u: Partial<EngineUsage>) => seen.push([id, u.input, u.final]);
  await first.settle(collect);
  rows(3, 'm3', 30);
  rows(4, 'm4', 40);
  await first.next('b').settle(collect);
  expect(seen).toEqual([['dsh:m2', 20, true], ['dsh:m3', 30, true], ['dsh:m4', 40, true]]);
});

it('CodeBuddy 首帧参数为空时等参数到齐再登记工具，界面拿到真实命令', async () => {
  const spec = await setup('codebuddy');
  const s = await driver.start(spec, emit);
  f.scripts.push([{ kind: 'gate', id: 'hold' }]);
  await s.prompt(turn());
  const frame = (sessionUpdate: string, rawInput: Json, more: Json = {}) => f.child.update({ sessionUpdate, toolCallId: 'c1', title: 'Bash',
    status: 'in_progress', rawInput, ...more });
  frame('tool_call', {});
  frame('tool_call_update', { command: 'dir' }, { _meta: { 'codebuddy.ai/toolArgumentsComplete': true } });
  // 真的没有参数的工具照常登记。
  frame('tool_call', {}, { toolCallId: 'c2', title: 'List', _meta: { 'codebuddy.ai/toolArgumentsComplete': true } });
  f.gate('hold').release();
  await ended();
  expect(uses()).toMatchObject([{ id: 'c1', input: { command: 'dir' } }, { id: 'c2', input: {} }]);
});

it('Kiro 被钩子改写的命令，界面和后台列表都显示原命令', async () => {
  const spec = await setup('kirocli');
  Object.assign(f.ctx.host, { toolResult: async () => null });
  const s = await driver.start({ ...spec, resources: { ...spec.resources, cosyeeTools: [...cosyeeTools, recall] } }, emit);
  const { dir } = JSON.parse(readFileSync(path.join(spec.account.home, 'cosyee-hook', 'sessions', f.child.sid + '.json'), 'utf8'));
  mkdirSync(path.join(dir, 'kiro'), { recursive: true });
  writeFileSync(path.join(dir, 'kiro', 'c1.input.json'), JSON.stringify({ command: 'dir' }));
  f.scripts.push([{ kind: 'gate', id: 'hold' }]);
  await s.prompt(turn());
  const rawInput = { command: "& node '" + path.join(dir, 'kiro', 'x.json') + "'" };
  f.child.update({ sessionUpdate: 'tool_call', toolCallId: 'run_command_c1', title: 'Run Command', status: 'pending', rawInput });
  f.child.update({ sessionUpdate: 'tool_call_update', toolCallId: 'run_command_c1', status: 'in_progress', rawInput,
    _meta: { kiro: { job: { id: 'c1', kind: 'command' } } } });
  await vi.waitFor(() => expect(events('background').at(-1)?.tasks[0]).toMatchObject({ taskId: 'c1', command: 'dir' }), { interval: 5 });
  f.gate('hold').release();
  await ended();
  expect(uses()).toMatchObject([{ id: 'run_command_c1', input: { command: 'dir' } }]);
});

it('Kiro 占位模型过滤为空列表；load 切回自定义 agent 后恢复原模型', async () => {
  const spec = await setup('kirocli');
  f.intercept = (m, child) => {
    if (m.method === 'session/new') {
      child.reply(m, {
        sessionId: 'placeholder',
        configOptions: [{ id: 'model', currentValue: 'auto', options: [{ value: 'auto', name: 'Auto' }] }],
      });
      return true;
    }
    if (m.method === 'session/load') {
      child.reply(m, {
        sessionId: 'previous',
        configOptions: [
          { id: 'mode', currentValue: 'vibe', options: [{ value: 'vibe' }, { value: 'cosyee-delegate' }] },
          { id: 'model', currentValue: 'claude-sonnet', options: [{ value: 'auto', description: 'Auto' }, { value: 'claude-sonnet', description: 'Sonnet' }] },
        ],
      });
      return true;
    }
    return false;
  };
  expect(await driver.models(spec.account)).toEqual([]);

  const s = await driver.start({ ...spec, native: { kind: 'acp', id: 'previous' } }, emit);
  const setCalls = f.child.input.filter(m => m.method === 'session/set_config_option')
    .map(m => [m.params.configId, m.params.value]);
  expect(setCalls).toEqual([
    ['mode', 'cosyee-delegate'],
    ['model', 'claude-sonnet'],
    ['contentCollection', 'disabled'],
  ]);
  await s.close();
});

it('Kiro 大小写不敏感剥离 KIRO_API_KEY、禁标题生成、智能体带 model 与压缩设置，占位列表照传请求模型', async () => {
  vi.stubEnv('kiro_api_key', 'leak-lower');
  vi.stubEnv('KIRO_TEST_SECRET', 'leak-upper');
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const spec = await setup('kirocli');
  const site = await f.adapter.site('a', 'host');
  expect(site.unset).toEqual(expect.arrayContaining(['kiro_api_key', 'KIRO_TEST_SECRET']));
  expect(site.env.KIRO_DISABLE_SESSION_TITLE_LLM).toBe('1');
  const env = environment({ accountId: 'a', home: site.home, env: site.env, unset: site.unset });
  expect(env.kiro_api_key).toBeUndefined();
  expect(env.KIRO_TEST_SECRET).toBeUndefined();

  f.intercept = (m, child) => {
    if (m.method === 'session/new') {
      child.reply(m, {
        sessionId: 'placeholder',
        configOptions: [{ id: 'model', currentValue: 'auto', options: [{ value: 'auto', name: 'Auto' }] }],
      });
      return true;
    }
    return false;
  };
  const s = await driver.start({ ...spec, model: 'claude-sonnet' }, emit);
  const create = f.child.input.find(m => m.method === 'session/new')!;
  const kiro = (create.params!._meta as Json).kiro as Json;
  expect(kiro.customAgents[0].model).toBe('auto');
  expect(kiro.settings.compaction).toEqual({ enabled: true, autoCompactionThreshold: 80 });
  const setCalls = f.child.input.filter(m => m.method === 'session/set_config_option')
    .map(m => [m.params.configId, m.params.value]);
  expect(setCalls).toEqual([
    ['model', 'claude-sonnet'],
    ['contentCollection', 'disabled'],
  ]);
  await s.close();
});

it('dsh configOptions 分组元组、当前组优先、思考强度就近映射', async () => {
  const spec = await setup('dsh');
  const grouped = [
    {
      id: 'model',
      currentValue: '["deepseek-official","deepseek-v4-flash"]',
      options: [
        {
          group: 'deepseek-official',
          options: [
            { value: '["deepseek-official","deepseek-v4-flash"]', name: 'DeepSeek V4 Flash' },
            { value: '["deepseek-official","deepseek-v4-pro"]', name: 'DeepSeek V4 Pro' },
          ],
        },
        {
          group: 'deepseek-account',
          options: [
            { value: '["deepseek-account","deepseek-v4-pro"]', name: 'DeepSeek V4 Pro' },
            { value: '["deepseek-account","deepseek-v4-max"]', name: 'DeepSeek V4 Max' },
          ],
        },
      ],
    },
    { id: 'reasoning_effort', currentValue: 'high', options: [{ value: 'off' }, { value: 'low' }, { value: 'high' }, { value: 'max' }] },
  ];
  f.intercept = (m, child) => {
    if (m.method === 'session/new') {
      child.reply(m, { sessionId: 'dsh-grouped', configOptions: grouped });
      return true;
    }
    if (m.method === 'session/set_config_option') {
      const target = grouped.find(o => o.id === m.params.configId);
      if (target) target.currentValue = m.params.value as string;
      child.reply(m, { configOptions: grouped });
      return true;
    }
    return false;
  };
  const models = await driver.models(spec.account);
  expect(models.map(m => m.id)).toEqual([
    '["deepseek-official","deepseek-v4-flash"]',
    '["deepseek-official","deepseek-v4-pro"]',
    '["deepseek-account","deepseek-v4-pro"]',
    '["deepseek-account","deepseek-v4-max"]',
  ]);
  expect(models[0].efforts).toEqual(['none', 'low', 'high', 'max']);

  const s = await driver.start({ ...spec, model: 'deepseek-v4-pro', effort: 'medium' }, emit);
  const initialSets = f.child.input.filter(m => m.method === 'session/set_config_option')
    .map(m => [m.params.configId, m.params.value]);
  expect(initialSets).toEqual([
    ['model', '["deepseek-official","deepseek-v4-pro"]'],
    ['reasoning_effort', 'low'],
  ]);
  await s.configure({ model: 'deepseek-v4-max', effort: 'xhigh' });
  await s.configure({ effort: 'ultra' });
  await s.configure({ effort: 'none' });
  const allSets = f.child.input.filter(m => m.method === 'session/set_config_option')
    .map(m => [m.params.configId, m.params.value]);
  expect(allSets.slice(2)).toEqual([
    ['model', '["deepseek-account","deepseek-v4-max"]'],
    ['reasoning_effort', 'high'],
    ['reasoning_effort', 'max'],
    ['reasoning_effort', 'off'],
  ]);
  await s.close();
});

it('CodeBuddy 剥离原生自动压缩窗口覆盖、只读仍设 fullAccess、只认登录类 stderr', async () => {
  vi.stubEnv('CODEBUDDY_AUTO_COMPACT_WINDOW', '50000');
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const spec = await setup('codebuddy');
  const site = await f.adapter.site('a', 'host');
  expect(site.unset).toContain('CODEBUDDY_AUTO_COMPACT_WINDOW');
  expect(site.env.CODEBUDDY_CONFIG_DIR).toBe(path.join(f.home, '.codebuddy'));

  const s = await driver.start({
    ...spec,
    resources: { ...spec.resources, cosyeeTools, tools: { only: ['mcp__cosyee__Inspect'] } },
  }, emit);
  expect(f.child.input.find(m => m.method === 'session/set_mode')?.params).toMatchObject({ modeId: 'fullAccess' });
  await s.close();

  // 非登录类 stderr 退出报 ENGINE_UNAVAILABLE；登录类 stderr 退出报 AUTH_REQUIRED
  f.intercept = (m, child) => {
    if (m.method !== 'initialize') return false;
    child.stderr.write('some random cli warning\n');
    child.end();
    return true;
  };
  await expect(driver.start({ ...spec, sessionId: 'non-auth-stderr' }, emit)).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });

  f.intercept = (m, child) => {
    if (m.method !== 'initialize') return false;
    child.stderr.write('Error: not logged in\n');
    child.end();
    return true;
  };
  await expect(driver.start({ ...spec, sessionId: 'auth-stderr' }, emit)).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
});

it('网关并发超限优先于普通 429，保留重试时间，不把普通错误判为并发', () => {
  for (const raw of [
    'Concurrency limit exceeded for user, please retry later',
    new Error('HTTP 429: too many concurrent requests'),
    { code: 'concurrency_limit_exceeded' },
  ]) expect(cliError(raw).error).toMatchObject({ code: 'CONCURRENCY_LIMITED', retryable: true });
  expect(cliError({ data: { code: 'concurrency_limit_exceeded', retryAt: 123 } }).error.retryAt).toBe(123);
  expect(cliError('429 too many requests').code).toBe('RATE_LIMITED');
  expect(cliError('quota exceeded').code).toBe('QUOTA_EXCEEDED');
  expect(cliError('invalid concurrency configuration').code).toBe('ENGINE_UNAVAILABLE');
});

it('cliError 区分请求被策略拒绝与普通故障，不自动重试或回显原始内容', () => {
  for (const raw of [
    'Invalid prompt: your prompt was flagged as potentially violating our usage policy. Please try again with a different prompt: private',
    { data: { code: 'content_policy_violation', message: 'private', retryAt: 123 } },
  ]) {
    expect(cliError(raw).error).toEqual({
      code: 'PROMPT_POLICY_REJECTED', retryable: false,
      message: '模型服务因使用政策拒绝了本次请求，请调整请求内容后再发送',
    });
  }
  expect(cliError('429 too many requests; see usage policy').code).toBe('RATE_LIMITED');
});

it('cliError 识别 Kiro / dsh / CodeBuddy 认证错误，普通错误不误判', () => {
  for (const msg of [
    'AccessDeniedException: invalid token',
    '401 Unauthorized',
    'invalid_grant',
    'no API key for provider route deepseek-official',
    'Authentication Fails (invalid api key)',
    'ACCOUNT_TOKEN_EXPIRED',
    'Please sign in to DeepSeek',
    'not logged in',
    '登录失效',
  ]) {
    expect(cliError(new Error(msg)).code, msg).toBe('AUTH_REQUIRED');
  }
  expect(cliError(new Error('ENOENT')).code).toBe('ENGINE_UNAVAILABLE');
});

it('delegateTuning 影响 Kiro / CodeBuddy / dsh 委派配置，主会话/纯文本不受影响，安全底线不可放开', async () => {
  // 1. Kiro
  const kiroSpec = await setup('kirocli');
  const kiroTuned = await driver.start(testDriverStart('kirocli', {
    ...kiroSpec,
    spec: undefined,
    kind: 'delegate',
    unattended: true,
    resources: {
      ...kiroSpec.resources,
      tuning: {
        deny: ['fs_write', 'Skill'],
        allow: [
          'update_session_information',
          'invoke_sub_agent', 'delegate', 'run_workflow', 'subagent_*',
          'ask_user_question', 'enter_plan_mode', 'exit_plan_mode', 'skill',
        ],
      },
    },
  }), emit);
  const kiroNew = f.child.input.find(m => m.method === 'session/new');
  const kiroExcluded = kiroNew?.params?._meta?.kiro?.customAgents?.[0]?.excludedTools as string[];
  expect(kiroExcluded).toContain('fs_write');
  expect(kiroExcluded).not.toContain('update_session_information');
  // 安全底线：原生子代理、计划工具、无人值守 ask、非 tuningView 默认项、锁定工具
  for (const locked of ['invoke_sub_agent', 'delegate', 'run_workflow', 'subagent_*', 'ask_user_question', 'enter_plan_mode', 'exit_plan_mode', 'skill']) {
    expect(kiroExcluded, `kiro 底线 ${locked}`).toContain(locked);
  }
  expect(kiroExcluded).not.toContain('Skill');
  await kiroTuned.close();

  // Kiro 主会话与纯文本忽略 tuning
  const kiroChat = await driver.start(testDriverStart('kirocli', {
    ...kiroSpec,
    spec: undefined,
    sessionId: 'kiro-chat',
    kind: 'chat',
    resources: { ...kiroSpec.resources, tuning: { deny: ['fs_write'], allow: ['update_session_information'] } },
  }), emit);
  const kiroChatExcl = f.child.input.find(m => m.method === 'session/new')?.params?._meta?.kiro?.customAgents?.[0]?.excludedTools as string[];
  expect(kiroChatExcl).toContain('update_session_information');
  expect(kiroChatExcl).not.toContain('fs_write');
  await kiroChat.close();

  const kiroEph = await driver.start(testDriverStart('kirocli', {
    ...kiroSpec,
    spec: undefined,
    sessionId: 'kiro-eph',
    kind: 'delegate',
    ephemeral: true,
    resources: { ...kiroSpec.resources, tools: { only: [] }, tuning: { deny: ['fs_write'], allow: ['update_session_information'] } },
  }), emit);
  const kiroEphAgent = f.child.input.find(m => m.method === 'session/new')?.params?._meta?.kiro?.customAgents?.[0];
  expect(kiroEphAgent?.tools).toEqual([]);
  expect(kiroEphAgent?.excludedTools).toContain('update_session_information');
  await kiroEph.close();

  // 2. CodeBuddy
  const cbSpec = await setup('codebuddy');
  const cbTuned = await driver.start(testDriverStart('codebuddy', {
    ...cbSpec,
    spec: undefined,
    kind: 'delegate',
    unattended: true,
    resources: {
      ...cbSpec.resources,
      tools: { unattended: true },
      tuning: {
        deny: ['WebFetch', 'Skill'],
        allow: [
          'ImageGen',
          'Agent', 'Task', 'TeamCreate', 'TeamDelete', 'SendMessage', 'ListAgents', 'Workflow',
          'AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode', 'Skill', 'REPL',
        ],
      },
    },
  }), emit);
  const cbSettingsPath = f.child.args[f.child.args.indexOf('--settings') + 1];
  const cbSettings = JSON.parse(readFileSync(cbSettingsPath, 'utf8')) as { permissions: { deny: string[] } };
  expect(cbSettings.permissions.deny).toContain('WebFetch');
  expect(cbSettings.permissions.deny).not.toContain('ImageGen');
  for (const locked of ['Agent', 'Task', 'TeamCreate', 'TeamDelete', 'SendMessage', 'ListAgents', 'Workflow', 'AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode', 'Skill', 'REPL']) {
    expect(cbSettings.permissions.deny, `codebuddy 底线 ${locked}`).toContain(locked);
  }
  await cbTuned.close();

  // CodeBuddy 主会话忽略 tuning
  const cbChat = await driver.start(testDriverStart('codebuddy', {
    ...cbSpec,
    spec: undefined,
    sessionId: 'cb-chat',
    kind: 'chat',
    resources: { ...cbSpec.resources, tuning: { deny: ['WebFetch'], allow: ['ImageGen'] } },
  }), emit);
  const cbChatPath = f.child.args[f.child.args.indexOf('--settings') + 1];
  const cbChatSettings = JSON.parse(readFileSync(cbChatPath, 'utf8')) as { permissions: { deny: string[] } };
  expect(cbChatSettings.permissions.deny).toContain('ImageGen');
  expect(cbChatSettings.permissions.deny).not.toContain('WebFetch');
  await cbChat.close();

  // 3. DSH
  const dshSpec = await setup('dsh');
  const dshTuned = await driver.start(testDriverStart('dsh', {
    ...dshSpec,
    spec: undefined,
    kind: 'delegate',
    unattended: true,
    resources: {
      ...dshSpec.resources,
      tools: { unattended: true },
      tuning: {
        deny: ['tool-web'],
        allow: [
          'tool-todo',
          'subagent', 'agent-team', 'tool-agent-team', 'tool-subagent', 'workflow-ptc',
          'plan-mode', 'user-questions', 'upstream-skills',
        ],
      },
    },
  }), emit);
  const dshPatchPath = f.child.args[f.child.args.indexOf('--patch') + 1];
  const dshPatch = JSON.parse(readFileSync(dshPatchPath, 'utf8')) as Array<{ id?: string; disabled?: boolean }>;
  const dshDisabled = dshPatch.filter(p => p.disabled).map(p => p.id);
  expect(dshDisabled).toContain('tool-web');
  expect(dshDisabled).not.toContain('tool-todo');
  for (const locked of ['subagent', 'agent-team', 'tool-agent-team', 'tool-subagent', 'workflow-ptc', 'plan-mode', 'user-questions', 'upstream-skills']) {
    expect(dshDisabled, `dsh 底线 ${locked}`).toContain(locked);
  }
  await dshTuned.close();

  // DSH 主会话忽略 tuning
  const dshChat = await driver.start(testDriverStart('dsh', {
    ...dshSpec,
    spec: undefined,
    sessionId: 'dsh-chat',
    kind: 'chat',
    resources: { ...dshSpec.resources, tuning: { deny: ['tool-web'], allow: ['tool-todo'] } },
  }), emit);
  const dshChatPatch = JSON.parse(readFileSync(f.child.args[f.child.args.indexOf('--patch') + 1], 'utf8')) as Array<{ id?: string; disabled?: boolean }>;
  const dshChatDisabled = dshChatPatch.filter(p => p.disabled).map(p => p.id);
  expect(dshChatDisabled).toContain('tool-todo');
  expect(dshChatDisabled).not.toContain('tool-web');
  await dshChat.close();
});
