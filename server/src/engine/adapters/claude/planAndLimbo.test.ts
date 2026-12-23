import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { appendHandoff, HANDOFF_BLOCK } from '@cosyee/shared';
import { PLAN_APPROVED_NOTE } from '../../../claude/notices.js';
import type { DriverContext, DriverEvent, DriverMessage, DriverStart } from '../../contract.js';
import { createClaudeDriver } from './driver.js';
import { FakeClaude } from './fake.js';
import type { Json } from './resources.js';

let root: string;
let cli: FakeClaude;
let ctx: DriverContext;
let spec: DriverStart;
let driver: ReturnType<typeof createClaudeDriver>;
const events: DriverEvent[] = [];

const msg = (text: string, source: DriverMessage['source'] = 'user'): DriverMessage => ({
  messageId: crypto.randomUUID(),
  content: [{ type: 'text', text }],
  source,
});
const turnOf = (text: string, source: DriverMessage['source'] = 'user') => ({
  turnId: crypto.randomUUID(),
  messages: [msg(text, source)],
});
const start = () => driver.start(spec, e => events.push(e));
const waitEvent = (pred: (e: DriverEvent) => boolean) =>
  vi.waitFor(() => expect(events.some(pred)).toBe(true), { interval: 5 });

function controlReply(proc: FakeClaude['processes'][number], id: string): Json | undefined {
  return proc.stdin.find(f => f.type === 'control_response' && f.response?.request_id === id)?.response?.response;
}

async function waitControlReply(proc: FakeClaude['processes'][number], id: string): Promise<Json> {
  await vi.waitFor(() => expect(controlReply(proc, id)).toBeDefined(), { interval: 5 });
  return controlReply(proc, id)!;
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosyee-pkga-claude-'));
  events.length = 0;
  cli = new FakeClaude(root);
  ctx = {
    machine: 'local',
    platform: process.platform,
    workDir: root,
    cli: { command: 'fake' },
    spawn: cli.spawn,
    log: vi.fn(),
    fetch: vi.fn(),
    host: { api: vi.fn(), call: vi.fn(), callTool: vi.fn(async () => ({ content: [] })) },
  };
  driver = createClaudeDriver(ctx);
  spec = {
    cwd: root,
    sessionId: crypto.randomUUID(),
    kind: 'chat',
    ephemeral: false,
    unattended: false,
    account: { accountId: 'one', home: root, env: {} },
    systemPrompt: '规则',
    resources: { revision: '1', tools: {}, mcp: [], skills: [], cosyeeTools: [] },
  };
});

afterEach(async () => {
  await driver.dispose();
  vi.useRealTimers();
  await fs.rm(root, { recursive: true, force: true });
});

it('M1: EnterPlanMode 放行切 plan 并在主代理 PostToolUse 回传 HANDOFF_BLOCK，子代理不附不消费，重复进入不重复发 settings', async () => {
  const session = await start();
  const proc = cli.processes[0];

  proc.send({
    type: 'control_request',
    request_id: 'ep_1',
    request: { subtype: 'can_use_tool', tool_name: 'EnterPlanMode', tool_use_id: 'tu_ep1', input: { reason: 'draft' } },
  });
  expect(await waitControlReply(proc, 'ep_1')).toEqual({ behavior: 'allow', updatedInput: { reason: 'draft' } });
  expect(events.filter(e => e.kind === 'request')).toHaveLength(0);
  expect(events.filter(e => e.kind === 'settings').map(e => e.data)).toEqual([{ permissionMode: 'plan' }]);

  // 子代理 PostToolUse 不应收到也不应消费 HANDOFF_BLOCK
  proc.send({
    type: 'control_request',
    request_id: 'post_sub',
    request: { subtype: 'hook_callback', callback_id: 'tool-context', input: { tool_use_id: 'tu_sub', agent_id: 'worker' } },
  });
  expect(await waitControlReply(proc, 'post_sub')).toEqual({});

  // 主代理 PostToolUse 应回传 HANDOFF_BLOCK
  proc.send({
    type: 'control_request',
    request_id: 'post_main',
    request: { subtype: 'hook_callback', callback_id: 'tool-context', input: { tool_use_id: 'tu_ep1' } },
  });
  const mainReply = await waitControlReply(proc, 'post_main');
  expect(mainReply.hookSpecificOutput?.hookEventName).toBe('PostToolUse');
  expect(mainReply.hookSpecificOutput?.additionalContext).toContain(HANDOFF_BLOCK);

  // 已消费一次后不再重复附送
  proc.send({
    type: 'control_request',
    request_id: 'post_main_2',
    request: { subtype: 'hook_callback', callback_id: 'tool-context', input: { tool_use_id: 'tu_other' } },
  });
  expect(await waitControlReply(proc, 'post_main_2')).toEqual({});

  // 已是 plan 模式时再收到 EnterPlanMode 仍放行，但不重复发 settings
  proc.send({
    type: 'control_request',
    request_id: 'ep_2',
    request: { subtype: 'can_use_tool', tool_name: 'EnterPlanMode', tool_use_id: 'tu_ep2', input: {} },
  });
  expect(await waitControlReply(proc, 'ep_2')).toEqual({ behavior: 'allow', updatedInput: {} });
  expect(events.filter(e => e.kind === 'settings').map(e => e.data)).toEqual([{ permissionMode: 'plan' }]);

  await session.close();
});

it('M2: 计划模式下首条用户消息附 appendHandoff，后续与非用户消息不附；退出再进后重新附', async () => {
  const session = await start();
  const proc = cli.processes[0];
  await session.plan!(true);

  // 第一条用户消息应附交接要求；同轮 steer 和非用户消息不附
  cli.scripts.push([{ kind: 'gate', id: 'g1' }]);
  await session.prompt(turnOf('规划'));
  await session.steer!(msg('补充'));
  cli.wait('g1').release();
  await waitEvent(e => e.kind === 'turn.end');

  // 非用户消息不附
  await session.prompt(turnOf('系统通知', 'peer'));
  await vi.waitFor(() => expect(events.filter(e => e.kind === 'turn.end')).toHaveLength(2), { interval: 5 });

  // 切回 auto 后不附并清零标记；再进 plan 重新附
  await session.plan!(false);
  await session.prompt(turnOf('执行'));
  await vi.waitFor(() => expect(events.filter(e => e.kind === 'turn.end')).toHaveLength(3), { interval: 5 });

  await session.plan!(true);
  await session.prompt(turnOf('再规划'));
  await vi.waitFor(() => expect(events.filter(e => e.kind === 'turn.end')).toHaveLength(4), { interval: 5 });

  const sentTexts = proc.stdin
    .filter(f => f.type === 'user')
    .map(f => f.message.content[0].text);
  expect(sentTexts).toEqual([appendHandoff('规划'), '补充', '系统通知', '执行', appendHandoff('再规划')]);

  await session.close();
});

it('M3: 计划模式下 SessionStart(compact) 补回 HANDOFF_BLOCK，与 compactContext 已有内容并存且不覆盖', async () => {
  ctx.host.call = vi.fn(async () => '已有压缩纪要');
  const session = await start();
  const proc = cli.processes[0];
  await session.plan!(true);

  proc.send({
    type: 'control_request',
    request_id: 'c1',
    request: { subtype: 'hook_callback', callback_id: 'after-compact', input: { hook_event_name: 'SessionStart', source: 'compact' } },
  });
  const r1 = await waitControlReply(proc, 'c1');
  expect(r1).toEqual({
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext: `已有压缩纪要\n\n${HANDOFF_BLOCK}`,
    },
  });

  // compactContext 返回空时，计划模式仍补回 HANDOFF_BLOCK
  ctx.host.call = vi.fn(async () => null);
  proc.send({
    type: 'control_request',
    request_id: 'c2',
    request: { subtype: 'hook_callback', callback_id: 'after-compact', input: { hook_event_name: 'SessionStart', source: 'compact' } },
  });
  const r2 = await waitControlReply(proc, 'c2');
  expect(r2).toEqual({
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext: HANDOFF_BLOCK,
    },
  });

  // 非计划模式下 compactContext 返回空时不附 HANDOFF_BLOCK
  await session.plan!(false);
  proc.send({
    type: 'control_request',
    request_id: 'c3',
    request: { subtype: 'hook_callback', callback_id: 'after-compact', input: { hook_event_name: 'SessionStart', source: 'compact' } },
  });
  expect(await waitControlReply(proc, 'c3')).toEqual({});

  await session.close();
});

it('M4 & M5: 计划修改意见带 main 前缀、空意见文案、@"路径" Read 指引，且不切模式', async () => {
  const session = await start();
  const proc = cli.processes[0];
  await session.plan!(true);
  events.length = 0;

  const sendPlan = (id: string) => proc.send({
    type: 'control_request',
    request_id: id,
    request: { subtype: 'can_use_tool', tool_name: 'ExitPlanMode', tool_use_id: `tu_${id}`, input: { plan: '# P', planFilePath: '/x/p.md' } },
  });

  sendPlan('p1');
  await waitEvent(e => e.kind === 'request' && e.data.requestId === 'p1');
  expect(await session.reply('p1', { kind: 'revise', feedback: ' 加上测试 ' })).toEqual({ ok: true });
  expect(await waitControlReply(proc, 'p1')).toEqual({
    behavior: 'deny',
    message: 'The user did not approve the plan. Their feedback:\n加上测试',
  });

  sendPlan('p2');
  await waitEvent(e => e.kind === 'request' && e.data.requestId === 'p2');
  expect(await session.reply('p2', { kind: 'revise', feedback: '   ' })).toEqual({ ok: true });
  expect(await waitControlReply(proc, 'p2')).toEqual({
    behavior: 'deny',
    message: 'The user did not approve the plan. Revise the plan, or ask the user what to change.',
  });

  sendPlan('p3');
  await waitEvent(e => e.kind === 'request' && e.data.requestId === 'p3');
  expect(await session.reply('p3', { kind: 'revise', feedback: '参考 @"/tmp/a.png"' })).toEqual({ ok: true });
  expect(await waitControlReply(proc, 'p3')).toEqual({
    behavior: 'deny',
    message: 'The user did not approve the plan. Their feedback:\n参考 @"/tmp/a.png"\n\nFiles referenced as @"path" (including pasted images) were attached by the user; read them with the Read tool.',
  });

  // 修改意见不切换权限模式
  expect(events.filter(e => e.kind === 'settings')).toEqual([]);

  await session.close();
});

it('核对: 批准计划切 auto 并注入一次 PLAN_APPROVED_NOTE；跳过提问默认使用 main 英文文案', async () => {
  const session = await start();
  const proc = cli.processes[0];
  await session.plan!(true);
  events.length = 0;

  // 批准计划
  proc.send({
    type: 'control_request',
    request_id: 'p_ok',
    request: { subtype: 'can_use_tool', tool_name: 'ExitPlanMode', tool_use_id: 'tu_p', input: { plan: '# P' } },
  });
  await waitEvent(e => e.kind === 'request' && e.data.requestId === 'p_ok');
  expect(await session.reply('p_ok', { kind: 'approve' })).toEqual({ ok: true });
  expect(await waitControlReply(proc, 'p_ok')).toEqual({ behavior: 'allow', updatedInput: { plan: '# P' } });
  await waitEvent(e => e.kind === 'settings' && e.data.permissionMode === 'auto');

  // 下一次 UserPromptSubmit 应注入一次 PLAN_APPROVED_NOTE
  proc.send({
    type: 'control_request',
    request_id: 'up_1',
    request: { subtype: 'hook_callback', callback_id: 'prompt-context', input: { hook_event_name: 'UserPromptSubmit' } },
  });
  expect(await waitControlReply(proc, 'up_1')).toEqual({
    hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: PLAN_APPROVED_NOTE },
  });
  proc.send({
    type: 'control_request',
    request_id: 'up_2',
    request: { subtype: 'hook_callback', callback_id: 'prompt-context', input: { hook_event_name: 'UserPromptSubmit' } },
  });
  expect(await waitControlReply(proc, 'up_2')).toEqual({});

  // 跳过提问默认文案
  proc.send({
    type: 'control_request',
    request_id: 'q_skip',
    request: {
      subtype: 'can_use_tool',
      tool_name: 'AskUserQuestion',
      tool_use_id: 'tu_q',
      input: { questions: [{ question: 'Pick?', options: [{ label: 'A' }] }] },
    },
  });
  await waitEvent(e => e.kind === 'request' && e.data.requestId === 'q_skip');
  expect(await session.reply('q_skip', { kind: 'skip' })).toEqual({ ok: true });
  expect(await waitControlReply(proc, 'q_skip')).toEqual({
    behavior: 'deny',
    message: 'The user chose not to answer these questions. Continue with your best judgment.',
  });

  await session.close();
});

it('M6: CLI system/status.permissionMode 同步 planMode 并发 settings；子代理、缺字段、重复值、回显不发', async () => {
  const session = await start();
  const proc = cli.processes[0];
  const settingsEvents = () => events.filter(e => e.kind === 'settings').map(e => e.data);

  // 子代理 status 与缺字段 status 均忽略
  proc.send({ type: 'system', subtype: 'status', status: null, permissionMode: 'plan', parent_tool_use_id: 'tu_sub' });
  proc.send({ type: 'system', subtype: 'status', status: 'compacting' });
  expect(settingsEvents()).toEqual([]);

  // 进入 plan 只发一次，且附 HANDOFF_BLOCK
  proc.send({ type: 'system', subtype: 'status', status: null, permissionMode: 'plan' });
  proc.send({ type: 'system', subtype: 'status', status: null, permissionMode: 'plan' });
  expect(settingsEvents()).toEqual([{ permissionMode: 'plan' }]);

  proc.send({
    type: 'control_request',
    request_id: 'post_sync',
    request: { subtype: 'hook_callback', callback_id: 'tool-context', input: { tool_use_id: 'tu_1' } },
  });
  expect((await waitControlReply(proc, 'post_sync')).hookSpecificOutput?.additionalContext).toContain(HANDOFF_BLOCK);

  // 退出 plan 回 auto 只发一次，已是 auto 时 default / acceptEdits 不再触发
  proc.send({ type: 'system', subtype: 'status', status: null, permissionMode: 'bypassPermissions' });
  proc.send({ type: 'system', subtype: 'status', status: null, permissionMode: 'default' });
  proc.send({ type: 'system', subtype: 'status', status: null, permissionMode: 'acceptEdits' });
  expect(settingsEvents()).toEqual([{ permissionMode: 'plan' }, { permissionMode: 'auto' }]);

  await session.close();
});

it('M7: AskUserQuestion 经 sanitizeQuestions 清洗，无有效问题不弹空卡片直接 allow；答复保留原 updatedInput', async () => {
  const session = await start();
  const proc = cli.processes[0];

  // 全是畸形项或空数组：不弹空卡片，直接 allow 原样回传 input
  const badInput = { questions: [{ question: 123, options: [] }, { question: 'no opts' }], extra: true };
  proc.send({
    type: 'control_request',
    request_id: 'ask_empty',
    request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', tool_use_id: 'tu_bad', input: badInput },
  });
  expect(await waitControlReply(proc, 'ask_empty')).toEqual({ behavior: 'allow', updatedInput: badInput });
  expect(events.filter(e => e.kind === 'request')).toHaveLength(0);

  // 混有合法项、畸形项和多余字段：前端收到清洗后的问题，答复时保留原始 input 和 answers
  const rawInput = {
    questions: [
      { question: 'Pick?', header: 'H', multiSelect: false, junk: 'drop', options: [{ label: 'A', description: 'da', extra: 1 }, { label: 2 }] },
      { question: 'bad', options: 'nope' },
      null,
    ],
    metadata: 'keep',
  };
  proc.send({
    type: 'control_request',
    request_id: 'ask_clean',
    request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', tool_use_id: 'tu_ok', input: rawInput },
  });
  await waitEvent(e => e.kind === 'request' && e.data.requestId === 'ask_clean');
  const reqEvent = events.find(e => e.kind === 'request' && e.data.requestId === 'ask_clean')!;
  expect(reqEvent.data).toMatchObject({
    kind: 'question',
    requestId: 'ask_clean',
    toolUseId: 'tu_ok',
    questions: [{ question: 'Pick?', header: 'H', multiSelect: false, options: [{ label: 'A', description: 'da' }] }],
  });
  expect(JSON.stringify(reqEvent.data)).not.toContain('junk');

  // 非法 answers 拒绝
  expect(await session.reply('ask_clean', { kind: 'answer', answers: { q: 1 } as any })).toEqual({ ok: false, reason: 'invalid' });

  // 合法答复保留原 updatedInput 形状
  expect(await session.reply('ask_clean', { kind: 'answer', answers: { 'Pick?': 'A' } })).toEqual({ ok: true });
  const answerReply = await waitControlReply(proc, 'ask_clean');
  expect(answerReply).toEqual({
    behavior: 'allow',
    updatedInput: { ...rawInput, answers: { 'Pick?': 'A' } },
  });
  expect(answerReply.updatedInput.questions).toHaveLength(3);

  await session.close();
});

it('M11(1): 有等待型后台任务时错误结果先暂存，续轮成功后丢弃错误按 ok 结束', async () => {
  const session = await start();
  cli.scripts.push([{ kind: 'gate', id: 'hold' }]);
  await session.prompt(turnOf('开始'));
  const proc = cli.processes[0];

  proc.send({ type: 'system', subtype: 'task_started', task_id: 'bg1', tool_use_id: 'u1', task_type: 'local_agent' });
  proc.send({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1_700_005_000 } });
  proc.send({ type: 'result', is_error: true, result: "You've hit your 5-hour limit" });

  // 错误结果暂存，不立即结束回合
  expect(events.filter(e => e.kind === 'turn.end')).toHaveLength(0);

  // 后台任务完成，CLI 自动续轮并成功
  proc.send({ type: 'system', subtype: 'task_notification', task_id: 'bg1', status: 'completed' });
  proc.send({ type: 'assistant', message: { content: [{ type: 'text', text: '续轮成功' }] } });
  proc.send({ type: 'result', subtype: 'success', is_error: false });

  const ends = events.filter(e => e.kind === 'turn.end');
  expect(ends).toHaveLength(1);
  expect(ends[0].data).toMatchObject({ outcome: 'ok', text: '续轮成功' });

  cli.wait('hold').release();
  await session.close();
});

it('M11(2): 有等待型后台任务时错误结果暂存，等待超时后按暂存错误结束', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const session = await start();
  cli.scripts.push([{ kind: 'gate', id: 'hold' }]);
  await session.prompt(turnOf('开始'));
  const proc = cli.processes[0];

  proc.send({ type: 'system', subtype: 'task_started', task_id: 'bg1', tool_use_id: 'u1', task_type: 'local_agent' });
  proc.send({ type: 'result', is_error: true, result: 'API Error: 529 overloaded' });

  expect(events.filter(e => e.kind === 'turn.end')).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(15 * 60_000 - 1);
  expect(events.filter(e => e.kind === 'turn.end')).toHaveLength(0);

  await vi.advanceTimersByTimeAsync(1);
  const ends = events.filter(e => e.kind === 'turn.end');
  expect(ends).toHaveLength(1);
  expect(ends[0].data).toMatchObject({ outcome: 'error', error: { code: 'ENGINE_UNAVAILABLE' } });

  cli.wait('hold').release();
  await session.close();
});

it('M11(3): 有等待型后台任务时错误结果暂存，任务结束后仍无续轮则超时按暂存错误结束', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const session = await start();
  cli.scripts.push([{ kind: 'gate', id: 'hold' }]);
  await session.prompt(turnOf('开始'));
  const proc = cli.processes[0];

  proc.send({ type: 'system', subtype: 'task_started', task_id: 'bg1', tool_use_id: 'u1', task_type: 'local_agent' });
  proc.send({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1_700_005_000 } });
  proc.send({ type: 'result', is_error: true, result: 'usage limit' });
  expect(events.filter(e => e.kind === 'turn.end')).toHaveLength(0);

  // 任务结束但 CLI 无续轮
  proc.send({ type: 'system', subtype: 'task_notification', task_id: 'bg1', status: 'completed' });
  await vi.advanceTimersByTimeAsync(19_999);
  expect(events.filter(e => e.kind === 'turn.end')).toHaveLength(0);

  await vi.advanceTimersByTimeAsync(1);
  const ends = events.filter(e => e.kind === 'turn.end');
  expect(ends).toHaveLength(1);
  expect(ends[0].data).toMatchObject({ outcome: 'error', error: { code: 'QUOTA_EXCEEDED' } });

  cli.wait('hold').release();
  await session.close();
});

it('M11(4): 错误暂存 limbo 期间用户中断，仍按 interrupted 结束', async () => {
  const session = await start();
  cli.scripts.push([{ kind: 'gate', id: 'hold' }]);
  await session.prompt(turnOf('开始'));
  const proc = cli.processes[0];

  proc.send({ type: 'system', subtype: 'task_started', task_id: 'bg1', tool_use_id: 'u1', task_type: 'local_agent' });
  proc.send({ type: 'result', is_error: true, result: 'API Error: 529 overloaded' });
  expect(events.filter(e => e.kind === 'turn.end')).toHaveLength(0);

  await session.interrupt();
  await waitEvent(e => e.kind === 'turn.end');
  const ends = events.filter(e => e.kind === 'turn.end');
  expect(ends).toHaveLength(1);
  expect(ends[0].data).toMatchObject({ outcome: 'interrupted' });

  cli.wait('hold').release();
  await session.close();
});

it('M11(5): 压缩回合收到错误结果时不进 limbo 暂存，立即按错误结束并报告压缩失败', async () => {
  spec.native = { kind: 'claude', id: spec.sessionId };
  const session = await start();
  cli.scripts.push([{ kind: 'gate', id: 'hold' }]);
  await session.prompt(turnOf('开始'));
  const proc = cli.processes[0];

  // 自动压缩进行中同时有等待型后台任务
  proc.send({ type: 'system', subtype: 'task_started', task_id: 'bg1', tool_use_id: 'u1', task_type: 'local_agent' });
  proc.send({
    type: 'control_request',
    request_id: 'pre_c',
    request: { subtype: 'hook_callback', callback_id: 'before-compact', input: { trigger: 'auto' } },
  });
  await waitControlReply(proc, 'pre_c');
  proc.send({ type: 'result', is_error: true, result: 'API Error: 529 overloaded' });

  const ends = events.filter(e => e.kind === 'turn.end');
  expect(ends).toHaveLength(1);
  expect(ends[0].data).toMatchObject({ outcome: 'error' });
  const compactions = events.filter(e => e.kind === 'compaction').map(e => e.data.phase);
  expect(compactions).toEqual(['running', 'failed']);

  cli.wait('hold').release();
  await session.close();
});
