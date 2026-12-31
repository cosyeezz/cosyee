import { fileAccountSites } from '../../host/claudeAccounts.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { bindAgentTools } from '../../shared/agentToolNames.js';
import { Scheduler } from '../../../scheduler/index.js';
import type { RunnerInit } from '../../../claude/runnerTypes.js';
import { classifyStop } from '../../../stops.js';
import { createV2MainEngine } from '../../host/mainEngine.js';
import type { DriverContext, DriverEvent, DriverMessage, DriverStart } from '../../contract.js';
import { testDriverStart } from '../../testing/specFixture.js';
import { createHostTestRegistry } from '../../runtime/testing.js';
import { createClaudeDriver } from './driver.js';
import * as cliModule from './cli.js';
import { HubChannelRegistry } from '../../../hub/channelRegistry.js';
import { runnerTools } from '../../host/appTools.js';
import { hubAttempt } from '../../runtime/hubAttempt.js';
import { mainCalls, retireCalls, type BoundStart } from '../../shared/mainCalls.js';
import { FakeClaude } from './fake.js';
import { createClaudeAdapter } from './index.js';
import type { ClaudeIdleOptions } from './session.js';
import { failure, quotaFrom, usageFrom } from './protocol.js';
import { policy, promptText, userFrame, type Json } from './resources.js';

it('模型周额度只有显示名时仍区分不同模型', () => {
  const limits = ['甲', '乙'].map(display_name => ({ kind: 'weekly_scoped', scope: { model: { display_name } } }));
  expect(quotaFrom({ rate_limits: { limits } })?.map(w => w.id)).toEqual(['weekly_scoped:甲', 'weekly_scoped:乙']);
});

it('桥工具裸名与规范名停用一致，不能误伤外部同名工具', () => {
  const tools = policy({ ...spec, resources: { ...spec.resources, tools: { disable: ['vault_save'] },
    mcp: [{ name: 'ext', transport: 'stdio', command: 'test' }],
    cosyeeTools: [{ name: 'vault_save', category: 'edit', description: '', inputSchema: { type: 'object' } }] } });
  expect(tools.allows('mcp__cosyee__vault_save')).toBe(false);
  expect(tools.allows('mcp__ext__vault_save')).toBe(true);
});

let root: string;
let cli: FakeClaude;
let ctx: DriverContext;
let spec: DriverStart;
let driver: ReturnType<typeof createClaudeDriver>;
let scheduler: Scheduler | undefined;
const events: DriverEvent[] = [];
const message = (text: string): DriverMessage => ({
  messageId: crypto.randomUUID(), content: [{ type: 'text', text }], source: 'user',
});
const prompt = () => ({ turnId: crypto.randomUUID(), messages: [message('开始')] });
const start = () => driver.start(spec, e => events.push(e));
const order = () => events.filter(e => ['turn.start', 'turn.end', 'exit', 'request.closed', 'compaction'].includes(e.kind))
  .map(e => e.kind === 'turn.end' ? e.data.outcome : e.kind === 'compaction' ? e.data.phase : e.kind);
const wait = (kind: DriverEvent['kind']) => vi.waitFor(() => expect(events.some(e => e.kind === kind)).toBe(true), { interval: 5 });

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosyee-claude-driver-'));
  events.length = 0;
  cli = new FakeClaude(root);
  ctx = { machine: 'local', platform: process.platform, workDir: root,
    cli: { command: 'fake' }, spawn: cli.spawn, log: vi.fn(), fetch: vi.fn(),
    host: { api: vi.fn(), call: vi.fn(), callTool: vi.fn(async () => ({ content: [] })) } };
  driver = createClaudeDriver(ctx);
  spec = testDriverStart('claude', { cwd: root, sessionId: crypto.randomUUID(), kind: 'chat', ephemeral: false, unattended: false,
    account: { accountId: 'one', home: root, env: {} }, systemPrompt: '规则',
    resources: { revision: '1', tools: {}, mcp: [], skills: [], cosyeeTools: [] } });
});
afterEach(async () => {
  await driver.dispose();
  await scheduler?.shutdown();
  scheduler = undefined;
  vi.useRealTimers();
  vi.unstubAllEnvs();
  expect(path.dirname(root)).toBe(path.resolve(os.tmpdir()));
  expect(path.basename(root)).toMatch(/^cosyee-claude-driver-/);
  await fs.rm(root, { recursive: true, force: true });
});

async function timed(options: ClaudeIdleOptions = {}) {
  await driver.dispose();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  scheduler = new Scheduler();
  scheduler.startForTest();
  driver = createClaudeDriver(ctx, { scheduler, ...options });
  const session = await start();
  return { session, clock: scheduler, proc: cli.processes[0] };
}

it.each(['宿主', '独立驱动'])('%s 首轮前 60 秒回收，按主动关闭上报', async mode => {
  const { clock, proc } = await timed(mode === '宿主' ? {} : { scheduler: undefined });
  if (mode === '宿主') {
    expect(clock.snapshot()).toMatchObject([{ baseId: 'session.claude.idle-reclaim',
      id: expect.stringContaining('session.claude.idle-reclaim:' + spec.sessionId + ':'),
      owner: 'session:' + spec.sessionId, lane: 'memory', nextAt: Date.now() + 60_000 }]);
  }
  await vi.advanceTimersByTimeAsync(59_999);
  expect(proc.stopped).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(proc.stopped).toBe(true);
  await wait('exit');
  expect(events.at(-1)).toMatchObject({ kind: 'exit', data: { reason: 'closed', error: undefined } });
  expect(clock.snapshot()).toEqual([]);
});

it('发消息立即撤销计时，跨过探测截止点仍运行，回合结束重新计满 30 分钟', async () => {
  const { session, clock, proc } = await timed();
  cli.scripts.push([{ kind: 'gate', id: 'hold' }]);
  await vi.advanceTimersByTimeAsync(59_999);
  const sending = session.prompt(prompt());
  expect(clock.snapshot()).toEqual([]);
  await sending;
  await vi.advanceTimersByTimeAsync(60_001);
  expect(proc.stopped).toBe(false);
  cli.wait('hold').release();
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(order()).toEqual(['turn.start', 'ok']);
  expect(clock.snapshot()[0].nextAt).toBe(Date.now() + 30 * 60_000);
  await vi.advanceTimersByTimeAsync(30 * 60_000 - 1);
  expect(proc.stopped).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(proc.stopped).toBe(true);
});

it('准备消息失败恢复探测计时，自发续轮撤销计时，采用自定义回收周期', async () => {
  const { session, clock, proc } = await timed({ probeIdleMs: 500, idleMs: 1000 });
  await expect(session.prompt({ turnId: 't', messages: [{ ...message(''), content: [
    { type: 'image', data: 'bad', mediaType: 'invalid' },
  ] }] })).rejects.toThrow();
  expect(clock.snapshot()[0].nextAt).toBe(Date.now() + 500);
  await vi.advanceTimersByTimeAsync(499);
  proc.send({ type: 'system', subtype: 'init', tools: [] });
  await vi.advanceTimersByTimeAsync(1);
  expect(proc.stopped).toBe(false);
  expect(clock.snapshot()[0].nextAt).toBe(Date.now() + 499);
  proc.send({ type: 'assistant', message: { content: [{ type: 'text', text: '续轮' }] } });
  expect(clock.snapshot()).toEqual([]);
  await vi.advanceTimersByTimeAsync(500);
  proc.send({ type: 'result' });
  expect(clock.snapshot()[0].nextAt).toBe(Date.now() + 1000);
  await session.close();
  expect(clock.snapshot()).toEqual([]);
});

it('后台委派和 CLI 常驻任务在截止点重新排期，清空后按同一周期回收', async () => {
  const hasBackground = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
  const { clock, proc } = await timed({ probeIdleMs: 100, hasBackground });
  const [job] = clock.snapshot();
  await vi.advanceTimersByTimeAsync(100);
  expect(hasBackground).toHaveBeenCalledWith(spec.sessionId);
  expect(proc.stopped).toBe(false);
  expect(clock.snapshot()).toMatchObject([{ id: job.id, nextAt: Date.now() + 100 }]);
  proc.send({ type: 'system', subtype: 'task_started', task_type: 'local_bash', task_id: 'bg' });
  await vi.advanceTimersByTimeAsync(100);
  expect(proc.stopped).toBe(false);
  expect(clock.snapshot()).toMatchObject([{ id: job.id, nextAt: Date.now() + 100 }]);
  proc.send({ type: 'system', subtype: 'task_notification', task_id: 'bg' });
  await vi.advanceTimersByTimeAsync(100);
  expect(proc.stopped).toBe(true);
  expect(clock.snapshot()).toEqual([]);
});

async function openMain(adapter: ReturnType<typeof createClaudeAdapter>) {
  const closed = vi.fn(), stopped = vi.fn();
  const registry = createHostTestRegistry([adapter], { machine: 'local', workRoot: root, spawn: cli.spawn, mcp: [],
    onEvent(_, event) { if (event.kind === 'closed') closed(event.data); } });
  const config = { model: 'sonnet', effort: 'default' } as const;
  const { sessionId } = spec;
  await (await registry.get(adapter.type)).open({ sessionId, cwd: root, kind: 'chat', model: config.model });
  const session = await registry.session(sessionId);
  const main = createV2MainEngine({
    engine: 'claude', accountId: 'one', nativeId: () => undefined, open: async () => session,
    init: { sessionId, cwd: root, config, hooks: { onStopped: stopped, onStatus() {}, onExit() {},
      onSettings() {}, onTurnEnd() {}, onEvent() {} } } as unknown as RunnerInit,
  });
  return { closed, stopped, session, send: () => main.send('开始', config), async dispose() {
    main.shutdown();
    try { await main.whenClosed(); } finally { await registry.dispose(); }
  } };
}

it('Claude 回收经运行时进入主会话，关闭不产生停止记录', async () => {
  vi.stubEnv('COSYEE_CLAUDE', 'fake-claude');
  scheduler = new Scheduler();
  scheduler.startForTest();
  const adapter = createClaudeAdapter({ ...fileAccountSites(),
    machine: 'local', baseHome: root, version: async () => '2.1.351', idle: { scheduler },
    accounts: {
      listAsync: async () => ({ list: [{ id: 'one', label: 'one', name: null, plan: null, loggedIn: true,
        disabled: false, isDefault: true, active: true }] }),
      dirFor: () => null, activeId: () => 'one', subagentClaudeId: () => 'one',
      sessionAccountState: () => ({ id: 'one', missing: false }),
    },
  });
  const { session, stopped, closed, send, dispose } = await openMain(adapter);
  try {
    cli.scripts.push([{ kind: 'text', text: '完成' }]);
    send();
    await vi.waitFor(() => expect(session.state().lastTurn?.outcome).toBe('ok'));
    await scheduler.runNow(scheduler.snapshot()[0].id);
    await vi.waitFor(() => expect(closed).toHaveBeenCalled());
    expect(cli.processes.at(-1)?.stopped).toBe(true);
    expect(session.state().error).toBeFalsy();
    expect(stopped).not.toHaveBeenCalled();
  } finally {
    await dispose();
  }
});

it('限流帧后跟错误结果：主会话停下并带重置时间，不算完成', async () => {
  vi.stubEnv('COSYEE_CLAUDE', 'fake-claude');
  const adapter = createClaudeAdapter({ ...fileAccountSites(),
    machine: 'local', baseHome: root, version: async () => '2.1.351',
    accounts: {
      listAsync: async () => ({ list: [{ id: 'one', label: 'one', name: null, plan: null, loggedIn: true,
        disabled: false, isDefault: true, active: true }] }),
      dirFor: () => null, activeId: () => 'one', subagentClaudeId: () => 'one',
      sessionAccountState: () => ({ id: 'one', missing: false }),
    },
  });
  const { session, stopped, send, dispose } = await openMain(adapter);
  try {
    const resetsAt = Math.floor(Date.now() / 1000) + 3600;
    cli.scripts.push([{ kind: 'gate', id: 'hold' }]);
    send();
    await vi.waitFor(() => expect(cli.requests).toHaveLength(1));
    cli.processes.at(-1)!.send({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt } });
    cli.processes.at(-1)!.send({ type: 'result', subtype: 'error_during_execution', is_error: true,
      result: "You've hit your 5-hour limit · resets 9pm" });
    await vi.waitFor(() => expect(stopped).toHaveBeenCalledOnce());
    const [stop] = stopped.mock.calls[0];
    expect(stop).toMatchObject({ kind: 'rate_limit', resetsAt });
    expect(classifyStop(stop.reason, { status: 'rejected', resetsAt: stop.resetsAt }))
      .toMatchObject({ kind: 'rate_limit', state: 'waiting', retryAt: resetsAt * 1000 + 60_000 });
    expect(session.state().lastTurn?.outcome).toBe('error');
  } finally {
    cli.wait('hold').release();
    await dispose();
  }
});

it('启动时只要求显示思考摘要，不改思考预算；旧版命令行拒绝时照常工作', async () => {
  cli.answers.set_max_thinking_tokens = null;
  const session = await start();
  const sent = cli.processes[0].stdin.filter(f => f.request?.subtype === 'set_max_thinking_tokens');
  expect(sent.map(f => f.request)).toEqual([{ subtype: 'set_max_thinking_tokens', thinking_display: 'summarized' }]);
  cli.scripts.push([{ kind: 'text', text: '好' }]);
  await session.prompt(prompt());
  await wait('turn.end');
  expect(order()).toEqual(['turn.start', 'ok']);
});

it('进程退出后控制请求直接失败', async () => {
  spec.native = { kind: 'claude', id: spec.sessionId };
  const session = await start();
  await session.close();
  await expect(session.rewind!({ anchor: crypto.randomUUID(), dropTurns: 1 })).rejects.toMatchObject({ code: 'SESSION_CLOSED' });
});

it('命令行答复没撤回时，消息留在待消费里并照常送达', async () => {
  const session = await start();
  cli.scripts.push([{ kind: 'gate', id: 'hold' }]);
  await session.prompt(prompt());
  const extra = message('撤不回');
  await session.steer!(extra);
  cli.answers.cancel_async_message = { cancelled: false };
  expect(await session.retract!(extra.messageId)).toBe(false);
  await wait('steer.consumed');
  cli.wait('hold').release();
  await wait('turn.end');
  expect(cli.requests[0].messages.map(m => m.messageId)).toContain(extra.messageId);
});

it('回退只在执行中要求中断，命令行没回退时报错', async () => {
  const session = await start();
  const rewinds = () => cli.processes[0].stdin.filter(f => f.request?.subtype === 'rewind_conversation').map(f => f.request);
  const anchor = crypto.randomUUID();
  cli.scripts.push([{ kind: 'gate', id: 'hold' }]);
  await session.prompt(prompt());
  await session.rewind!({ anchor, dropTurns: 1 });
  cli.wait('hold').release();
  await wait('turn.end');
  cli.answers.rewind_conversation = { rewound: false, error: 'target not found', reason: 'target_not_found' };
  await expect(session.rewind!({ anchor, dropTurns: 1 })).rejects.toThrow('未确认回退');
  expect(rewinds()).toEqual([true, false].map(interrupt_if_running =>
    ({ subtype: 'rewind_conversation', target_message_uuid: anchor, interrupt_if_running })));
});

it('探测版本、模型、额度、工具不发模型请求，临时进程全部释放', async () => {
  expect(await driver.probe()).toMatchObject({ available: true, cliVersion: '2.1.351' });
  expect(await driver.models(spec.account)).toMatchObject([{ id: 'sonnet' }, { id: 'opus' }]);
  expect(await driver.quota!(spec.account)).toMatchObject([{ usedPercent: 26 }]);
  expect((await driver.inventory(spec.account, spec)).tools.length).toBeGreaterThan(0);
  expect(cli.requests).toEqual([]);
  expect(cli.processes.every(p => p.stopped)).toBe(true);
});

it('崩溃保留部分正文，先收轮再退出，重复关闭无多余终态', async () => {
  const session = await start();
  cli.scripts.push([{ kind: 'text', text: '前半段' }, { kind: 'crash' }]);
  await session.prompt(prompt());
  await wait('exit');
  await session.close();
  expect(order()).toEqual(['turn.start', 'error', 'exit']);
  expect(events.at(-1)).toMatchObject({ kind: 'exit', data: { reason: 'crashed' } });
  expect(events.find(e => e.kind === 'turn.end')?.data).toMatchObject({ text: '前半段', error: { retryable: true } });
});

it('用量修正归属原回合，空闲和下一轮到达都不产生额外续轮或覆盖新正文', async () => {
  const session = await start();
  const first = prompt(), second = prompt();
  cli.scripts.push([{ kind: 'text', text: '第一轮' }], [{ kind: 'text', text: '第二轮' }, { kind: 'gate', id: 'hold' }]);
  await session.prompt(first);
  await wait('turn.end');
  const initial = events.find(e => e.kind === 'usage')!.data;
  expect(initial).toMatchObject({ turnId: first.turnId, scope: 'main' });
  const correct = (output: number) => cli.processes[0].send({
    type: 'assistant', message: { id: initial.requestId, usage: { output_tokens: output },
      content: [{ type: 'text', text: '迟到' }] },
  });
  correct(7);
  expect(order()).toEqual(['turn.start', 'ok']);
  await session.prompt(second);
  await vi.waitFor(() => expect(events.some(e => e.kind === 'usage' && e.data.turnId === second.turnId)).toBe(true), { interval: 5 });
  correct(9);
  cli.wait('hold').release();
  await vi.waitFor(() => expect(order()).toEqual(['turn.start', 'ok', 'turn.start', 'ok']), { interval: 5 });
  expect(events.filter(e => e.kind === 'usage').at(-1)?.data).toMatchObject({
    turnId: first.turnId, requestId: initial.requestId, output: 9,
  });
  expect(events.filter(e => e.kind === 'turn.end').at(-1)?.data.text).toBe('第二轮');
});

it('中断先关卡片，重复结果和中断不重复结束', async () => {
  const session = await start();
  cli.scripts.push([{ kind: 'question', questions: [{ question: '继续？', options: [{ label: '是' }] }] }]);
  await session.prompt(prompt());
  await wait('request');
  await session.interrupt();
  await session.interrupt();
  await wait('turn.end');
  cli.processes[0].send({ type: 'result' });
  await session.close();
  expect(order()).toEqual(['turn.start', 'request.closed', 'interrupted', 'exit']);
});

it('等待型任务结束后继续当前轮，常驻任务完成后自行开新轮', async () => {
  const session = await start();
  cli.scripts.push([{ kind: 'gate', id: 'hold' }, { kind: 'background', taskId: 'p' }], [{ kind: 'text', text: '自动续轮' }]);
  await session.prompt(prompt());
  const { send } = cli.processes[0];
  send({ type: 'system', subtype: 'task_started', task_type: 'local_agent', task_id: 'a' });
  send({ type: 'result' });
  expect(order()).toEqual(['turn.start']);
  send({ type: 'system', subtype: 'task_notification', task_id: 'a' });
  send({ type: 'assistant', message: { content: [{ type: 'text', text: '继续' }] } });
  cli.wait('hold').release();
  await vi.waitFor(() => expect(order()).toEqual(['turn.start', 'ok', 'turn.start', 'ok']), { interval: 5 });
  const auto = events.filter(e => e.kind === 'turn.start').at(-1)!;
  expect(events.filter(e => e.kind === 'usage').at(-1)?.data).toMatchObject({ turnId: auto.data.turnId });
});

it('按原生批次和插话标识入场，旧流收尾、子代理和本地助手不重开水位', async () => {
  const session = await start();
  cli.scripts.push([{ kind: 'gate', id: 'hold' }]);
  const t = prompt();
  t.messages.push(message('合并'));
  await session.prompt(t);
  const { send } = cli.processes[0];
  const begin = (id: string) => ({ type: 'stream_event', event: { type: 'message_start', message: { role: 'assistant', id } } });
  send({ type: 'user', uuid: t.messages[0].messageId, isReplay: true });
  send(begin('old'));
  const extra = message('补充');
  await session.steer!(extra);
  send({ type: 'command_lifecycle', state: 'started', command_uuid: extra.messageId });
  send(begin('old'));
  send({ ...begin('child'), parent_tool_use_id: 'tool' });
  send({ ...begin('local'), isApiErrorMessage: true });
  send({ type: 'assistant', message: { id: 'old', content: [{ type: 'text', text: '尾部' }] } });
  send(begin('new'));
  expect(events.filter(e => e.kind === 'input.entered' || e.kind === 'assistant.started').map(e => e.data)).toEqual([
    { messageIds: t.messages.map(m => m.messageId) }, { assistantId: 'old' },
    { messageIds: [extra.messageId] }, { assistantId: 'new' },
  ]);
  cli.wait('hold').release();
  await wait('turn.end');
});

it('插话回显晚于本段 result，继续本轮且只消费一次', async () => {
  const session = await start();
  cli.scripts.push([{ kind: 'gate', id: 'hold' }, { kind: 'text', text: '已看到插话' }]);
  await session.prompt(prompt());
  const extra = message('补充');
  await session.steer!(extra);
  cli.processes[0].send({ type: 'result' });
  expect(order()).toEqual(['turn.start']);
  await wait('steer.consumed');
  cli.processes[0].send({ type: 'command_lifecycle', command_uuid: extra.messageId, state: 'started' });
  cli.wait('hold').release();
  await wait('turn.end');
  expect(events.filter(e => e.kind === 'steer.consumed')).toHaveLength(1);
  expect(order()).toEqual(['turn.start', 'ok']);
});

it('撤回待消费插话后模型只收到原文', async () => {
  const session = await start();
  cli.scripts.push([{ kind: 'gate', id: 'hold' }]);
  await session.prompt(prompt());
  const extra = message('撤回');
  await session.steer!(extra);
  expect(await session.retract!(extra.messageId)).toBe(true);
  cli.wait('hold').release();
  await wait('turn.end');
  expect(cli.requests[0].messages).toHaveLength(1);
  expect(events.some(e => e.kind === 'steer.consumed')).toBe(false);
});

it('手动压缩两次换进程都等待前一个退出，传重点，恢复斜杠限制', async () => {
  spec.native = { kind: 'claude', id: spec.sessionId };
  spec.resources.disabledSkills = [{ id: 'hidden', name: 'hidden' }];
  const session = await start();
  const hold = cli.hold(spec.sessionId);
  await session.compact!({ focus: '保留进展' });
  await hold.entered;
  expect(cli.processes).toHaveLength(1);
  hold.release();
  await wait('turn.end');
  expect(order()).toEqual(['turn.start', 'running', 'done', 'ok']);
  expect(cli.processes.map(p => p.stopped)).toEqual([true, true, false]);
  expect(cli.processes.map(p => p.args.includes('--disable-slash-commands'))).toEqual([true, false, true]);
  expect(cli.processes.map(p => {
    const args = p.args;
    const settings = JSON.parse(args[args.indexOf('--settings') + 1]!) as Json;
    return (settings.skillOverrides as Json)?.hidden;
  })).toEqual(['off', 'off', 'off']);
  expect(cli.requests[0].messages[0].content).toEqual([{ type: 'text', text: '/compact 保留进展' }]);
  expect(cli.processes.every(p => p.args.includes('--resume'))).toBe(true);
});

it.each(['drain', 'interrupt', 'close'])('压缩换进程期间 %s 不死锁且只收尾一次', async action => {
  spec.native = { kind: 'claude', id: spec.sessionId };
  const session = await start();
  const hold = cli.hold(spec.sessionId);
  await session.compact!({});
  await hold.entered;
  const done = action === 'interrupt' ? session.interrupt() : session.close({ drain: action === 'drain' });
  hold.release();
  await done;
  await wait('exit');
  expect(order()).toEqual(['turn.start', 'running', ...(action === 'drain' ? ['done', 'ok'] : ['failed', 'interrupted']), 'exit']);
  expect(cli.requests.length).toBe(action === 'drain' ? 1 : 0);
});

it('压缩过程崩溃报告失败，不能因已有边界误报完成', async () => {
  spec.native = { kind: 'claude', id: spec.sessionId };
  const session = await start();
  cli.scripts.push([{ kind: 'crash' }]);
  await session.compact!({});
  await wait('exit');
  expect(order()).toEqual(['turn.start', 'running', 'failed', 'error', 'exit']);
});

it('原生压缩直接放行，前后均不额外请求或注入指令', async () => {
  const calls: { op: string; payload: Json; sessionId?: string }[] = [];
  ctx.host.call = vi.fn(async (op: string, payload: unknown, o?: { sessionId?: string }) => {
    calls.push({ op, payload: payload as Json, sessionId: o?.sessionId });
    return (payload as { phase: string }).phase === 'before' ? '压缩前清单' : '委派提醒';
  });
  spec.native = { kind: 'claude', id: spec.sessionId };
  const session = await start();
  const proc = cli.processes[0];
  const hook = (id: string, callback_id: string, input: Json = {}) => proc.send({
    type: 'control_request', request_id: id, request: { subtype: 'hook_callback', callback_id, input },
  });
  const reply = (id: string) => (proc.stdin.find(f => f.type === 'control_response'
    && f.response?.request_id === id)?.response.response) as Json | undefined;
  const ready = (id: string) => vi.waitFor(() => expect(proc.stdin.some(f => f.type === 'control_response'
    && f.response?.request_id === id)).toBe(true), { interval: 5 });

  hook('manual', 'before-compact', { trigger: 'manual' });
  expect(reply('manual')).toEqual({});
  expect(calls).toHaveLength(0);

  hook('pre1', 'before-compact', { trigger: 'auto' });
  await ready('pre1');
  expect(reply('pre1')).toEqual({});
  expect(calls).toHaveLength(0);

  hook('prompt1', 'prompt-context', { hook_event_name: 'UserPromptSubmit' });
  expect(reply('prompt1')).toEqual({});
  hook('prompt2', 'prompt-context', { hook_event_name: 'UserPromptSubmit' });
  expect(reply('prompt2')).toEqual({});

  hook('pre2', 'before-compact', { trigger: 'auto' });
  expect(reply('pre2')).toEqual({});
  expect(calls).toHaveLength(0);
  expect(order()).toContain('running');

  proc.send({ type: 'system', subtype: 'compact_boundary', compact_metadata: { post_tokens: 10 } });
  hook('pre3', 'before-compact', { trigger: 'auto' });
  await ready('pre3');
  expect(reply('pre3')).toEqual({});
  expect(calls).toHaveLength(0);

  hook('tool1', 'tool-context', { hook_event_name: 'PostToolUse', parent_tool_use_id: 'sub' });
  expect(reply('tool1')).toEqual({});
  hook('tool2', 'tool-context', { hook_event_name: 'PostToolUse' });
  expect(reply('tool2')).toEqual({});

  hook('post1', 'after-compact', { hook_event_name: 'SessionStart', source: 'compact' });
  await ready('post1');
  expect(calls).toHaveLength(0);
  expect(reply('post1')).toEqual({});
  await session.close();
});

it('压缩钩子宿主失败时放行且不伪装提醒', async () => {
  ctx.host.call = vi.fn(async () => { throw new Error('boom'); });
  const session = await start();
  const proc = cli.processes[0];
  const hook = (id: string, callback_id: string, input: Json = {}) => proc.send({
    type: 'control_request', request_id: id, request: { subtype: 'hook_callback', callback_id, input },
  });
  const ready = (id: string) => vi.waitFor(() => expect(proc.stdin.some(f => f.type === 'control_response'
    && f.response?.request_id === id)).toBe(true), { interval: 5 });
  const reply = (id: string) => proc.stdin.find(f => f.type === 'control_response'
    && f.response?.request_id === id)?.response.response;

  hook('pre', 'before-compact', { trigger: 'auto' });
  await ready('pre');
  expect(reply('pre')).toEqual({});
  expect(order()).toContain('running');
  hook('after', 'after-compact', { hook_event_name: 'SessionStart', source: 'compact' });
  await ready('after');
  expect(reply('after')).toEqual({});
  await session.close();
});

it('外部 MCP 同服务有两个工具，模型只见允许项，关闭清理配置', async () => {
  spec.resources.mcp = [{ name: 'docs', transport: 'stdio', command: 'fake' }];
  spec.resources.tools.only = ['Read', 'mcp__docs__search'];
  const session = await start();
  await session.prompt(prompt());
  await wait('turn.end');
  expect(cli.requests[0].tools).toEqual(['Read', 'mcp__docs__search']);
  await session.close();
  expect((await fs.readdir(root)).filter(n => n.endsWith('.json'))).toEqual([]);
});

it('SDK 以实际请求的工具名调用宿主，热禁用后立即拒绝执行', async () => {
  spec.resources.cosyeeTools.push({ name: 'query', category: 'read', description: '读取', inputSchema: {} });
  const session = await start();
  const p = cli.processes[0];
  const call = (id: string) => p.send({ type: 'control_request', request_id: id, request: {
    subtype: 'mcp_message', server_name: 'cosyee', message: { id, method: 'tools/call', params: { name: 'query' } },
  } });
  await session.prompt(prompt());
  await wait('turn.end');
  expect(cli.requests[0].tools).toContain('mcp__cosyee__query');
  call('one');
  await cli.wait('one').entered;
  expect(ctx.host.callTool).toHaveBeenCalledOnce();
  await session.configure({ resources: { ...spec.resources, tools: { disableCategories: ['read'] } } });
  call('two');
  await cli.wait('two').entered;
  expect(ctx.host.callTool).toHaveBeenCalledOnce();
  expect(p.stdin.at(-1)?.response.response.mcp_response.error).toBeTruthy();
});

it('AgentStart 从 Claude MCP 元数据传递原生 ID，不采用 RPC 编号、参数或通用元数据', async () => {
  spec.resources.cosyeeTools.push({ name: 'AgentStart', category: 'agent', description: '委派', inputSchema: {} });
  spec.resources.agentBinding = bindAgentTools('claude', spec.resources.cosyeeTools, 'mcp-id');
  cli.scripts.push([{ kind: 'gate', id: 'hold' }]);
  const session = await start();
  await session.prompt(prompt());
  const p = cli.processes[0];
  const mcp = async (id: string, metaId: unknown, tool_use_id?: string) => {
    p.send({ type: 'control_request', request_id: id, request: {
      subtype: 'mcp_message', server_name: 'cosyee', tool_use_id,
      message: { id, method: 'tools/call', params: { name: 'AgentStart', arguments: { toolUseId: 'arg' },
        _meta: { 'claudecode/toolUseId': metaId, toolUseId: 'other' } } },
    } });
    await cli.wait(id).entered;
  };
  await mcp('first', 'toolu_first');
  await mcp('second', 'toolu_second');
  await mcp('outer', 'ignored', 'toolu_outer');
  await mcp('blank', '  ');
  await mcp('invalid', 7);
  expect(vi.mocked(ctx.host.callTool).mock.calls.map(([call]) => call.toolUseId))
    .toEqual(['toolu_first', 'toolu_second', 'toolu_outer', undefined, undefined]);
  cli.wait('hold').release();
  await wait('turn.end');
  await session.close();
});

it('子代理 assistant 中记录的 tool_use 才标记 subagent，主线程与未知编号均按主会话处理', async () => {
  spec.resources.cosyeeTools.push({ name: 'query', category: 'read', description: '读取', inputSchema: {} });
  cli.scripts.push([{ kind: 'gate', id: 'hold' }]);
  const session = await start();
  await session.prompt(prompt());
  const p = cli.processes[0];
  const mcp = (id: string, toolUseId?: string, metaId?: string) => p.send({ type: 'control_request', request_id: id, request: {
    subtype: 'mcp_message', server_name: 'cosyee',
    ...(toolUseId !== undefined ? { tool_use_id: toolUseId } : {}),
    message: { id, method: 'tools/call', params: { name: 'query', arguments: {}, _meta: { 'claudecode/toolUseId': metaId } } },
  } });
  // 主线程 assistant 的 tool_use 不应让后续 MCP 调用标记为子代理
  p.send({ type: 'assistant', message: { role: 'assistant',
    content: [{ type: 'tool_use', id: 'main-tool', name: 'query', input: {} }] } });
  mcp('main', 'main-tool');
  await cli.wait('main').entered;
  // 未在子代理 assistant 中出现过的编号也按主会话处理
  mcp('unknown', 'unknown-tool');
  await cli.wait('unknown').entered;
  // 带 parent_tool_use_id 的 assistant 中的 tool_use 记为子代理
  p.send({ type: 'assistant', parent_tool_use_id: 'parent-1', message: { role: 'assistant',
    content: [{ type: 'tool_use', id: 'sub-tool', name: 'query', input: {} }] } });
  mcp('sub', undefined, 'sub-tool');
  await cli.wait('sub').entered;
  mcp('absent');
  await cli.wait('absent').entered;
  const calls = (ctx.host.callTool as ReturnType<typeof vi.fn>).mock.calls.map(([call]) => call);
  expect(calls).toHaveLength(4);
  expect(calls[0]).toMatchObject({ toolUseId: 'main-tool', subagent: false });
  expect(calls[1]).toMatchObject({ toolUseId: 'unknown-tool', subagent: false });
  expect(calls[2]).toMatchObject({ toolUseId: 'sub-tool', subagent: true });
  expect(calls[3]).toMatchObject({ subagent: false });
  expect(calls[3].toolUseId).toBeUndefined();
  cli.wait('hold').release();
  await wait('turn.end');
  await session.close();
});

it('子代理 tool_use id 集合最多保留 500 个，超出后最早的被淘汰', async () => {
  spec.resources.cosyeeTools.push({ name: 'query', category: 'read', description: '读取', inputSchema: {} });
  cli.scripts.push([{ kind: 'gate', id: 'hold' }]);
  const session = await start();
  await session.prompt(prompt());
  const p = cli.processes[0];
  const mcp = (id: string, toolUseId: string) => p.send({ type: 'control_request', request_id: id, request: {
    subtype: 'mcp_message', server_name: 'cosyee', tool_use_id: toolUseId,
    message: { id, method: 'tools/call', params: { name: 'query', arguments: {} } },
  } });
  p.send({ type: 'assistant', parent_tool_use_id: 'parent-1', message: { role: 'assistant',
    content: Array.from({ length: 501 }, (_, i) => ({
      type: 'tool_use', id: `sub-cap-${i}`, name: 'query', input: {},
    })) } });
  mcp('evicted', 'sub-cap-0');
  await cli.wait('evicted').entered;
  mcp('kept', 'sub-cap-500');
  await cli.wait('kept').entered;
  const calls = (ctx.host.callTool as ReturnType<typeof vi.fn>).mock.calls.map(([call]) => call);
  expect(calls[0]).toMatchObject({ toolUseId: 'sub-cap-0', subagent: false });
  expect(calls[1]).toMatchObject({ toolUseId: 'sub-cap-500', subagent: true });
  cli.wait('hold').release();
  await wait('turn.end');
  await session.close();
});

it('会话退出时清空已记录的子代理 tool_use id', async () => {
  spec.resources.cosyeeTools.push({ name: 'query', category: 'read', description: '读取', inputSchema: {} });
  cli.scripts.push([{ kind: 'gate', id: 'hold' }]);
  const session = await start();
  await session.prompt(prompt());
  const p = cli.processes[0];
  p.send({ type: 'assistant', parent_tool_use_id: 'parent-1', message: { role: 'assistant',
    content: [{ type: 'tool_use', id: 'sub-exit', name: 'query', input: {} }] } });
  p.send({ type: 'control_request', request_id: 'probe', request: {
    subtype: 'mcp_message', server_name: 'cosyee', tool_use_id: 'sub-exit',
    message: { id: 'probe', method: 'tools/call', params: { name: 'query', arguments: {} } },
  } });
  await cli.wait('probe').entered;
  expect(ctx.host.callTool).toHaveBeenCalledWith(
    expect.objectContaining({ toolUseId: 'sub-exit', subagent: true }), expect.anything(),
  );
  const tools = (session as any).subagentTools as Set<string>;
  expect(tools.size).toBe(1);
  cli.wait('hold').release();
  await wait('turn.end');
  await session.close();
  expect(tools.size).toBe(0);
});

it.each(['release', 'dispose'])('初始握手期间 %s 必须等到进程退出', async action => {
  const hold = cli.hold(spec.sessionId);
  const started = expect(start()).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
  let released = false;
  const done = (action === 'release' ? driver.release('one') : driver.dispose()).then(() => { released = true; });
  await hold.entered;
  expect(released).toBe(false);
  hold.release();
  await Promise.all([started, done]);
  expect(cli.processes[0].stopped).toBe(true);
  expect(order()).toEqual(['exit']);
});

it('独立配置首次引导只写标记，续接不覆盖，Skill API 只经当前进程环境传入', async () => {
  const dir = path.join(root, 'config');
  spec.account.env = { CLAUDE_CONFIG_DIR: dir, CLAUDE_SECURESTORAGE_CONFIG_DIR: root };
  spec.resources.skills = [{ name: 'sample', id: 'sample', dir: root, source: 'project', mode: 'on' }];
  ctx.host.api = vi.fn(async () => ({ url: 'http://127.0.0.1:19001', token: 'fixture-only' }));
  const session = await start();
  const file = path.join(dir, '.claude.json');
  expect(await fs.readdir(dir)).toEqual(['.claude.json']);
  expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({ hasCompletedOnboarding: true });
  expect(cli.processes[0].args.join(' ')).not.toContain('fixture-only');
  expect(cli.processes[0].env?.COSYEE_AGENT_TOKEN).toBe('fixture-only');
  expect(spec.account.env.COSYEE_AGENT_TOKEN).toBeUndefined();
  await session.close();
  await fs.writeFile(file, '{"keep":1}');
  await (await start()).close();
  expect(await fs.readFile(file, 'utf8')).toBe('{"keep":1}');
});

it('热移除 MCP 服务立即拒绝原工具，禁用后不会偷偷复用', async () => {
  spec.resources.mcp = [{ name: 'docs', transport: 'stdio', command: 'fake' }];
  const session = await start();
  const change = await session.configure({ resources: { ...spec.resources, mcp: [] } });
  expect(change.mcp?.effective).toBe('next-start');
  const proc = cli.processes[0];
  proc.send({ type: 'control_request', request_id: 'check', request: {
    subtype: 'hook_callback', callback_id: 'tool-policy', input: { tool_name: 'mcp__docs__search' },
  } });
  expect(proc.stdin.at(-1)?.response.response.hookSpecificOutput.permissionDecision).toBe('deny');
});

it('多条输入含 Skill 点名时仅用户原文展开，保留脚本目录', async () => {
  spec.resources.skills = [{ name: 'demo', id: 'demo', dir: root, source: 'project', mode: 'user-invocable-only' }];
  ctx.host.api = vi.fn(async () => ({ url: 'http://127.0.0.1:19001', token: 'fixture-only' }));
  await fs.writeFile(path.join(root, 'SKILL.md'), '---\nname: demo\n---\nrule ${CLAUDE_SKILL_DIR}');
  const session = await start();
  await session.prompt({ turnId: crypto.randomUUID(), messages: [
    { ...message('/demo'), source: 'peer' }, message('运行 /demo'),
  ] });
  await wait('turn.end');
  const req = cli.requests[0];
  expect(req.skills).toEqual(['demo']);
  expect(req.systemPrompt).not.toContain('demo');
  expect(req.messages[0].content[0]).toEqual({ type: 'text', text: '/demo' });
  const rule = req.messages[0].content[1];
  if (rule.type !== 'text') throw new Error('预期技能正文为文本');
  expect(rule.text).toContain('rule ' + root.replace(/\\/g, '/'));
  expect(rule.text).not.toContain('Base directory');
});

it('Skill 点名不重复展开，正文相对资源保留执行端目录，不扫描附带正文', async () => {
  spec.resources.skills = ['demo', 'other'].map(name => ({ name, id: name, dir: root, source: 'project', mode: 'on' }));
  await fs.writeFile(path.join(root, 'SKILL.md'), '参考 references/help.md 和 /other');
  const frame = await userFrame([message('/demo /demo'), message('再试 /demo')], spec, false);
  const [first, second] = frame.message.content;
  expect(first.text).toContain('Base directory for this skill: ' + root.replace(/\\/g, '/'));
  expect(first.text).toContain('参考 references/help.md');
  expect(second.text).toBe('再试 /demo');
  await fs.unlink(path.join(root, 'SKILL.md'));
  expect((await userFrame([message(first.text)], spec, false)).message.content[0]).toEqual(first);
});

it('超长 Skill 不回退到文件路径，不宣称已加载', async () => {
  spec.resources.skills = [{ name: 'demo', id: 'demo', dir: root, source: 'project', mode: 'user-invocable-only' }];
  await fs.writeFile(path.join(root, 'SKILL.md'), 'x'.repeat(100_001));
  const { text } = (await userFrame([message('/demo')], spec, false)).message.content[0];
  expect(text).toContain('Skill unavailable: demo');
  expect(text).not.toMatch(/SKILL\.md|Skill: demo|Base directory|full instructions/i);
});

it('仅启动提供 Skill 工具时用公开名称，否则保留原生读取入口', () => {
  spec.resources.skills = [{ name: 'public', id: 'private', dir: root, source: 'project', mode: 'on' }];
  expect(promptText(spec)).toContain(path.join(root, 'SKILL.md'));
  spec.resources.cosyeeTools = [{ name: 'Skill', category: 'other', description: '', inputSchema: { type: 'object' } }];
  expect(promptText(spec)).toContain('mcp__cosyee__Skill');
  expect(promptText(spec)).toContain('Skill: public');
  expect(promptText(spec)).not.toContain(root);
  spec.resources.tools.only = ['Read'];
  expect(promptText(spec)).toContain(path.join(root, 'SKILL.md'));
  expect(policy(spec).allows('Read')).toBe(true);
});

it('仅临时无人值守的一次性调用接受菜单外别名并隔离记忆和思考设置', async () => {
  spec = testDriverStart('claude', { ...spec, spec: undefined, kind: 'oneshot', ephemeral: true, unattended: true, model: 'custom-alias' });
  const session = await start();
  const args = cli.processes[0].args;
  expect(args).toContain('--no-session-persistence');
  expect(args[args.indexOf('--model') + 1]).toBe('custom-alias');
  expect(args[args.indexOf('--setting-sources') + 1]).toBe('local');
  expect(JSON.parse(args[args.indexOf('--settings') + 1]!)).toMatchObject({ alwaysThinkingEnabled: false,
    env: { CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', MAX_THINKING_TOKENS: '0' } });
  await session.close();
  spec = testDriverStart('claude', { ...spec, spec: undefined, kind: 'automation', ephemeral: false, unattended: true, model: 'custom-alias' });
  await expect(start()).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' });
  const next = cli.processes[1].args;
  expect(JSON.parse(next[next.indexOf('--settings') + 1]!)).not.toHaveProperty('alwaysThinkingEnabled');
});

it('模型或思考强度不支持时拒绝启动并清理进程', async () => {
  spec.model = 'missing';
  await expect(start()).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' });
  spec.model = 'sonnet';
  spec.effort = 'max';
  await expect(start()).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  expect(cli.processes.every(p => p.stopped)).toBe(true);
  expect(cli.requests).toEqual([]);
});

it('锁定工具不受按名和按类别禁用，only 仍可排除，无人值守移除问答，原生计划工具始终禁用', async () => {
  const modelTools = async (tools: DriverStart['resources']['tools'], unattended = false) => {
    const session = await driver.start(testDriverStart('claude', { ...spec, spec: undefined, sessionId: crypto.randomUUID(), unattended,
      resources: { ...spec.resources, tools } }), () => {});
    const count = cli.requests.length;
    await session.prompt(prompt());
    await vi.waitFor(() => expect(cli.requests.length).toBeGreaterThan(count), { interval: 5 });
    const names = cli.requests.at(-1)!.tools;
    await session.close();
    return names;
  };
  expect(await modelTools({ disableCategories: ['edit'] })).toEqual(expect.arrayContaining(['Write', 'Edit']));
  expect(await modelTools({ disable: ['Read'] })).toContain('Read');
  const only = await modelTools({ only: ['Read'] });
  expect(only).toContain('Read');
  expect(only).not.toContain('Write');
  const interactive = await modelTools({});
  expect(interactive).toContain('AskUserQuestion');
  expect(interactive).not.toContain('EnterPlanMode');
  expect(interactive).not.toContain('ExitPlanMode');
  const unattended = await modelTools({}, true);
  for (const name of ['AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode']) {
    expect(unattended).not.toContain(name);
  }
});

it('only 可排除 Cosyee SDK 工具，模型清单和 SDK 调用都看不到它', async () => {
  spec.resources.cosyeeTools.push(
    { name: 'AgentStart', category: 'agent', description: '委派', inputSchema: {} },
    { name: 'query', category: 'read', description: '读取', inputSchema: {} },
  );
  spec.resources.tools.only = ['Read', 'mcp__cosyee__query'];
  const session = await start();
  const p = cli.processes[0];
  await session.prompt(prompt());
  await wait('turn.end');
  expect(cli.requests[0].tools).toContain('Read');
  expect(cli.requests[0].tools).toContain('mcp__cosyee__query');
  expect(cli.requests[0].tools).not.toContain('mcp__cosyee__AgentStart');
  p.send({ type: 'control_request', request_id: 'delegate', request: {
    subtype: 'mcp_message', server_name: 'cosyee',
    message: { id: 'delegate', method: 'tools/call', params: { name: 'AgentStart', arguments: {} } },
  } });
  await cli.wait('delegate').entered;
  expect(ctx.host.callTool).not.toHaveBeenCalled();
  expect(p.stdin.at(-1)?.response.response.mcp_response.error).toBeTruthy();
  await session.close();
});

it('普通会话通过 settings.skillOverrides 下发已解析 Skill 模式并保留原生 Skill 关闭', async () => {
  spec.resources.skills = [
    { name: 'demo', id: 'demo', dir: root, source: 'project', mode: 'on' },
    { name: 'manual', id: 'manual', dir: root, source: 'project', mode: 'user-invocable-only' },
  ];
  spec.resources.disabledSkills = [{ id: 'hidden', name: 'hidden' }];
  ctx.host.api = vi.fn(async () => ({ url: 'http://127.0.0.1:19001', token: 'fixture-only' }));
  const session = await start();
  const args = cli.processes[0].args;
  expect(args).toContain('--disable-slash-commands');
  const index = args.indexOf('--settings');
  expect(index).toBeGreaterThan(-1);
  const settings = JSON.parse(args[index + 1]!) as Json;
  expect(settings.skillOverrides).toEqual({ demo: 'on', manual: 'user-invocable-only', hidden: 'off' });
  expect(settings.permissions).toBeDefined();
  await session.close();
});

it('协议中的未知用量保留 null，子代理独立归因，错误不带原文', () => {
  expect(usageFrom({ requestId: 'r', parent_tool_use_id: 'p', message: { usage: { output_tokens: 6 } } }, false))
    .toMatchObject({ requestId: 'r', scope: 'subagent', input: null, output: 6, cacheRead: null });
  expect(quotaFrom({ rate_limits_available: false })).toBeNull();
  expect(failure({ result: '401 sensitive' })).toMatchObject({ code: 'AUTH_REQUIRED', message: 'Claude 账号需要重新登录' });
});

const largeBash = { stdout: 'x'.repeat(1800), stderr: 'warn', interrupted: false };
async function toolHooks(mode: '正常' | '缺失' | '禁用' | '异常') {
  if (mode !== '缺失') spec.resources.cosyeeTools.push({ name: 'tool_result_search', category: 'other', description: '回查', inputSchema: {} });
  if (mode === '禁用') spec.resources.tools.disable = ['mcp__cosyee__tool_result_search'];
  const toolResult = vi.fn<NonNullable<DriverContext['host']['toolResult']>>(async () => {
    if (mode === '异常') throw new Error('offline');
    return { content: [{ type: 'text', text: '摘要' }] };
  });
  ctx.host.toolResult = toolResult;
  ctx.host.call = vi.fn().mockResolvedValue('清单');
  await start();
  const proc = cli.processes[0];
  const hook = async (id: string, input: Json, callback_id = 'tool-context') => {
    proc.send({ type: 'control_request', request_id: id, request: { subtype: 'hook_callback', callback_id, input } });
    const response = await vi.waitUntil(() => proc.stdin.find(f => f.type === 'control_response' && f.response.request_id === id), { interval: 5 });
    return response.response.response;
  };
  const post = (id: string, extra = {}) => hook(id, { hook_event_name: 'PostToolUse', tool_use_id: id,
    tool_name: 'Bash', tool_response: largeBash, ...extra });
  return { proc, hook, post, toolResult };
}

it('PostToolUse 主子代理都只换结果，不附压缩清单，界面还原原文并保留图片', async () => {
  const { proc, hook, post, toolResult } = await toolHooks('正常');
  await hook('pre', { trigger: 'auto' }, 'before-compact');
  const updated = { hookEventName: 'PostToolUse', updatedToolOutput: { ...largeBash, stdout: '摘要', stderr: '' } };
  expect(await post('sub', { agent_id: 'worker' })).toEqual({ hookSpecificOutput: updated });
  expect(toolResult.mock.calls[0][0]).toMatchObject({ subagent: 'worker', toolUseId: 'sub' });
  expect(await post('main')).toEqual({ hookSpecificOutput: updated });
  const image = { type: 'image', source: { data: 'AA==' } };
  proc.send({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'main', content: [{ type: 'text', text: '摘要' }, image] }] } });
  expect(events.at(-1)).toMatchObject({ kind: 'message', data: { type: 'user', message: { content: [
    { tool_use_id: 'main', content: [{ type: 'text', text: largeBash.stdout + '\nwarn' }, image] },
  ] } } });
});

it.each(['缺失', '禁用', '异常'] as const)('回查工具%s时 PostToolUse 及时放行原文', async mode => {
  const { post, toolResult } = await toolHooks(mode);
  expect(await post('main')).toEqual({});
  expect(toolResult).toHaveBeenCalledTimes(mode === '异常' ? 1 : 0);
});

it('主代理 message_delta 补发同一请求的终值，不受子代理帧干扰', async () => {
  await start();
  const { send } = cli.processes[0];
  const usage = { input_tokens: 20, output_tokens: 2 };
  send({ type: 'assistant', message: { id: 'main', stop_reason: null, usage, content: [] } });
  send({ type: 'assistant', parent_tool_use_id: 'p', message: { id: 'sub', stop_reason: 'end_turn', usage, content: [] } });
  send({ type: 'stream_event', parent_tool_use_id: 'p', event: { type: 'message_delta', usage: { output_tokens: 99 } } });
  send({ type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 42 } } });
  expect(events.filter(e => e.kind === 'usage').map(e => e.data)).toMatchObject([
    { requestId: 'main', output: 2, final: false },
    { requestId: 'sub', scope: 'subagent', output: 2, final: true },
    { requestId: 'main', input: 20, output: 42, final: true },
  ]);
});

it('MCP initialize 返回 protocolVersion、tools 能力与 cosyee serverInfo', async () => {
  const session = await start();
  const proc = cli.processes[0];
  proc.send({
    type: 'control_request',
    request_id: 'mcp-init-1',
    request: {
      subtype: 'mcp_message',
      server_name: 'cosyee',
      message: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    },
  });
  const reply = await vi.waitUntil(
    () => proc.stdin.find(f => f.type === 'control_response' && f.response?.request_id === 'mcp-init-1'),
    { interval: 5 },
  );
  expect(reply.response).toMatchObject({
    subtype: 'success',
    request_id: 'mcp-init-1',
    response: {
      mcp_response: {
        jsonrpc: '2.0',
        id: 1,
        result: {
          protocolVersion: expect.any(String),
          capabilities: { tools: {} },
          serverInfo: { name: 'cosyee', version: '1' },
        },
      },
    },
  });
  await session.close();
});

it('MCP notifications/cancelled 按 requestId 中止在途工具调用并返回取消应答', async () => {
  spec.resources.cosyeeTools.push({
    name: 'AgentStart',
    category: 'agent',
    description: '委派子代理',
    inputSchema: { type: 'object', properties: {} },
  });
  spec.resources.agentBinding = bindAgentTools('claude', spec.resources.cosyeeTools, 'mcp-cancel');
  let entered!: () => void;
  const enteredPromise = new Promise<void>(resolve => { entered = resolve; });
  let aborted = false;
  ctx.host.callTool = vi.fn((_req, opts) => new Promise<never>((_resolve, reject) => {
    entered();
    opts?.signal?.addEventListener('abort', () => {
      aborted = true;
      reject(new Error('cancelled by mcp notification'));
    }, { once: true });
  }));
  const session = await start();
  const proc = cli.processes[0];
  proc.send({
    type: 'control_request',
    request_id: 'mcp-call-1',
    request: {
      subtype: 'mcp_message',
      server_name: 'cosyee',
      message: { jsonrpc: '2.0', id: 42, method: 'tools/call', params: { name: 'AgentStart', arguments: {} } },
    },
  });
  await enteredPromise;
  proc.send({
    type: 'control_request',
    request_id: 'mcp-cancel-1',
    request: {
      subtype: 'mcp_message',
      server_name: 'cosyee',
      message: { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 42 } },
    },
  });
  const cancelReply = await vi.waitUntil(
    () => proc.stdin.find(f => f.type === 'control_response' && f.response?.request_id === 'mcp-cancel-1'),
    { interval: 5 },
  );
  await vi.waitFor(() => expect(aborted).toBe(true), { interval: 5 });
  expect(cancelReply.response).toEqual({
    subtype: 'success',
    request_id: 'mcp-cancel-1',
    response: {},
  });
  // 已取消的在途工具调用不再向 CLI 回发 mcp_response
  expect(proc.stdin.find(f => f.type === 'control_response' && f.response?.request_id === 'mcp-call-1')).toBeUndefined();
  await session.close();
});

async function openHubDriver() {
  const registry = new HubChannelRegistry();
  const sessionId = spec.sessionId, accountId = spec.account.accountId;
  const original = { kind: 'owner', generation: Symbol(), taskId: 1, revision: 1,
    role: 'analyst', accountId, sessionId, authorizedMain: true, workspaceId: 'test' } as const;
  registry.attachChannel(() => ({ definitions: () => [{ name: 'hub_expand', category: 'task', description: 'test',
    inputSchema: { type: 'object', properties: {} } }], authorize: () => undefined }));
  const execution = runnerTools({ kind: 'owner', registry, retired: new AbortController().signal,
    begin: () => ({ original, current: () => original, letterById: id => ({ id, taskId: 1, revision: 1,
      sessionId, state: 'accepted', text: 'test', to: 'analyst' }) }),
  }, () => true);
  let live: Awaited<ReturnType<typeof start>> | undefined;
  let turnId: string | undefined;
  const attempt = hubAttempt({ runner: {}, port: execution.owner!, registered: () => true }, {}, 1,
    new AbortController().signal, () => ({ sessionId, accountId, driverGeneration: 1, driver: live, turnId }));
  const observe = vi.fn(), run = vi.fn();
  const bound: BoundStart = { ...spec, resources: { ...spec.resources, cosyeeTools: [{ name: 'hub_expand',
    category: 'task', description: 'test', inputSchema: { type: 'object', properties: {} } }] },
    [retireCalls]: attempt.close, [mainCalls]: event => {
    const calls = attempt.calls(event);
    if (!calls) return;
    return { observe(msg) { observe(event.turnId, msg); calls.observe(msg); },
      run(req, signal, invoke) { run(req); return calls.run(req, signal, invoke); } };
  } };
  live = await driver.start(bound, event => {
    events.push(event);
    if (event.kind === 'turn.start') { turnId = event.data.turnId; attempt.start(event.data); }
    if (event.kind === 'turn.end') { turnId = undefined; attempt.end(); }
  });
  expect(attempt.commit(live)).toBe(true);
  return { live, attempt, observe, run, tools: execution.hub! };
}

it('真实 ClaudeSession 轮换 --resume 后旧 CLI 回调不能向新轮写证明，中断后不进入 run', async () => {
  const launch = cliModule.launch;
  const frames: Parameters<typeof launch>[3][] = [];
  const spy = vi.spyOn(cliModule, 'launch').mockImplementation((...args) => {
    frames.push(args[3]);
    return launch(...args);
  });
  try {
    const h = await openHubDriver();
    await h.live.prompt(prompt());
    await wait('turn.end');
    cli.scripts.push([{ kind: 'gate', id: 'hold-hub' }]);
    const next = prompt();
    await h.live.prompt(next);
    expect(cli.processes).toHaveLength(2);
    expect(cli.processes[0].stopped).toBe(true);
    const args = cli.processes[1].args;
    expect(args).toContain('--resume');
    expect(args[args.indexOf('--resume') + 1]).toBe(spec.sessionId);
    const block = { type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', index: 0,
      content_block: { type: 'tool_use', id: 'late', name: 'mcp__cosyee__hub_expand', input: {} } } };
    h.observe.mockClear();
    frames[0](block);
    expect(h.observe).not.toHaveBeenCalled();
    const request = (id: string) => frames[1]({ type: 'control_request', request_id: id, request: { subtype: 'mcp_message',
      server_name: 'cosyee', tool_use_id: 'late', message: { id, method: 'tools/call', params: { name: 'hub_expand' } } } });
    request('old-source');
    await cli.wait('old-source').entered;
    expect(ctx.host.callTool).not.toHaveBeenCalled();
    frames[1](block);
    expect(h.observe).toHaveBeenCalledWith(next.turnId, block);
    request('new-source');
    await cli.wait('new-source').entered;
    expect(ctx.host.callTool).toHaveBeenCalledOnce();
    expect(ctx.host.callTool).toHaveBeenCalledWith(expect.objectContaining({ turnId: next.turnId, toolUseId: 'late' }), expect.anything());
    h.run.mockClear();
    cli.silent.add('interrupt');
    await h.live.interrupt();
    request('late');
    expect(ctx.host.callTool).toHaveBeenCalledOnce();
    expect(h.run).not.toHaveBeenCalled();
    expect(cli.processes[1].stdin).toContainEqual(expect.objectContaining({ type: 'control_response',
      response: expect.objectContaining({ request_id: 'late', response: { mcp_response: expect.objectContaining({ error: expect.anything() }) } }) }));
  } finally { spy.mockRestore(); cli.wait('hold-hub').release(); }
});

it('轮换停止超时立即撤销运行租约，真实退出前不释放写入者', async () => {
  const h = await openHubDriver();
  await h.live.prompt(prompt());
  await wait('turn.end');
  expect(h.attempt.valid()).toBe(true);
  const stop = vi.spyOn(cliModule.ClaudeCli.prototype, 'stop').mockRejectedValue(new Error('stop timeout'));
  try {
    await expect(h.live.prompt(prompt())).rejects.toThrow('stop timeout');
    expect(h.attempt.valid()).toBe(false);
    expect(h.tools.definitions(spec.sessionId)).toEqual([]);
    expect(cli.processes[0].stopped).toBe(false);
    expect(order()).not.toContain('exit');
    await expect(start()).rejects.toMatchObject({ code: 'CONFLICT' });
  } finally { stop.mockRestore(); await h.live.close(); }
  expect(order()).toContain('exit');
});
