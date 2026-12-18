import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { zstdCompressSync } from 'node:zlib';
import { afterEach, expect, it, vi } from 'vitest';
import type { EngineUsage } from '@cosyee/shared';
import type { DriverEvent, DriverStart, EngineDriver } from '../../contract.js';
import { createAcpDriver } from './driver.js';
import { barrier, cosyeeTools, FakeCli, turn, type FakeProcess } from './fake.js';
import type { Family, Json } from './rpc.js';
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
const emit = (event: DriverEvent) => f.events.push(event);
const events = <K extends DriverEvent['kind']>(kind: K) =>
  f.events.filter((e): e is Extract<DriverEvent, { kind: K }> => e.kind === kind)
    .map(e => e.data as Extract<DriverEvent, { kind: K }>['data']);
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
  expect(f.children).toHaveLength(1);
  hold.release();
  await compact;
  expect(f.children).toHaveLength(3);
  const tmp = f.children[1];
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
  expect(await s.context!()).toMatchObject({ usedTokens: 130000, percent: 13, estimated: true });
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

it.each(['pi', 'codebuddy', 'dsh', 'kirocli'] as const)('%s 提问和计划审批经会话私有管道往返，用量带所属回合 turnId', async type => {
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

  await s.plan!(true);
  expect(events('settings')).toContainEqual({ permissionMode: 'plan' });
  f.scripts.push([{ kind: 'plan', plan: '先读文件' }]);
  const second = turn('计划');
  await s.prompt(second);
  await vi.waitFor(() => expect(events('request')).toHaveLength(2), { interval: 5 });
  const plan = events('request')[1];
  expect(plan).toMatchObject({ kind: 'plan', plan: '先读文件' });
  expect(await s.reply(plan.requestId, { kind: 'approve' })).toEqual({ ok: true });
  await waitEnds(2);
  expect(events('turn.end')[1]).toMatchObject({ outcome: 'ok', text: '' });
  expect(events('usage').slice(-1)[0].turnId).toBe(second.turnId);
  expect(events('settings')).toContainEqual({ permissionMode: 'auto' });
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

it.each(['pi', 'codebuddy', 'dsh', 'kirocli'] as const)('%s 锁定工具不被 disable/disableCategories 关闭，only 可排除，unattended 仍移除问答与计划', async type => {
  const spec = await setup(type);
  spec.resources = { ...spec.resources, cosyeeTools };
  const run = async (tools: DriverStart['resources']['tools'], unattended = false) => {
    const ends = events('turn.end').length;
    const s = await driver.start({ ...spec, unattended, resources: { ...spec.resources, tools } }, emit);
    await s.prompt(turn());
    await vi.waitFor(() => expect(events('turn.end')).toHaveLength(ends + 1), { interval: 5 });
    const names = f.requests.at(-1)!.tools;
    await s.close();
    return names;
  };
  const guarded = await run({
    disable: ['mcp__cosyee__ExitPlanMode', 'mcp__cosyee__Change'],
    disableCategories: type === 'pi' ? ['edit', 'plan'] : ['plan'],
  });
  expect(guarded).toContain('ExitPlanMode');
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
  expect(f.children).toHaveLength(3);
  expect(checkPlugin(f.children[1])).toBe(plugin);
  expect(readFileSync(plugin, 'utf8')).toContain('interpolate: false');
  expect(checkPlugin(f.children[2])).toBe(plugin);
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
