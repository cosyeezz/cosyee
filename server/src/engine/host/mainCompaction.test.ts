import { testDrainGate } from '../testing/drainGate.js';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { AUTO_CONTINUE_TEXT, formatDelegateNotification, MAIN_ENGINES, MAIN_ENGINE_IDS, type MainEngineId, type CompressionProgress, type EngineCompaction } from '@cosyee/shared';
import type { RunnerInit, TurnEndInfo } from '../../claude/runnerTypes.js';
import { DelegateJobs } from '../../delegate/jobsFixture.js';
import { PromptStore } from '../../claude/promptStore.js';
import { notSent, type DriverEvent } from '../contract.js';
import { ADAPTER_DECLARATIONS } from '../adapters/declarations.js';
import { fixture } from '../runtime/fake-adapter.js';
import { createV2MainEngine, type StartInputs } from './mainEngine.js';

type Emit = (event: DriverEvent) => void;
type Compact = (emit: Emit) => Promise<void> | void;
type Prompt = (deliver: () => Promise<void>) => Promise<void>;
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const config = { model: 'one', effort: 'default' } as const;
function acceptNotice(h: Awaited<ReturnType<typeof open>>, text: string, messageId: string) {
  return h.f.registry.mailbox.accept({ sessionId: h.sessionId, messageId, text, config, mode: 'next', source: 'system', external: true });
}
const event = (phase: EngineCompaction['phase']): DriverEvent => ({ kind: 'compaction', data: { trigger: 'manual', phase } });
const done: Compact = emit => { emit(event('running')); emit(event('done')); };
const failed: Compact = emit => { emit(event('running')); emit(event('failed')); };

/** 真运行时加模拟驱动。同一个 database 再开一次就是重启 */
async function open(o: { sessionId?: string; engine?: MainEngineId; claude?: boolean; jobs?: DelegateJobs; database?: string; compact?: Compact; prompt?: Prompt; compacted?: boolean; notes?: string; agy?: boolean; promptStore?: PromptStore; inputs?: () => StartInputs } = {}) {
  const database = o.database ?? join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite');
  const f = fixture(true, { database });
  const { store } = f.registry;
  const sessionId = o.sessionId ?? (o.agy ? basename(database, '.sqlite') : 's');
  const type = o.engine ?? (o.claude ? 'claude' : o.agy ? 'agy' : f.type);
  // 仅在本测试文件登记模拟驱动；使用普通压缩策略，不创建运行时历史投影。
  if (type === f.type && !Object.hasOwn(MAIN_ENGINES, type)) {
    Object.defineProperty(MAIN_ENGINES, type, { value: MAIN_ENGINES.pi, configurable: true });
    Object.defineProperty(ADAPTER_DECLARATIONS, type, {
      value: { ...ADAPTER_DECLARATIONS.pi, history: 'native' }, configurable: true,
    });
  }
  if (!o.database) store.save({ sessionId, kind: 'chat', account: { type, machine: f.registry.machine, accountId: 'a' },
    cwd: '/work', model: 'one', revision: 0, createdAt: 1, lastActiveAt: 1,
    native: o.agy ? { kind: 'session', id: 'original', extra: { pendingSummary: '上一次摘要' } } : { kind: 'session', id: 'native' } });
  const compact = vi.fn(o.compact ?? done);
  const focuses: (string | undefined)[] = [], errors: string[] = [], persistent: number[] = [];
  f.adapter.compactedAfter = vi.fn(async () => o.compacted ?? false);
  let notify!: Emit;
  const create = f.adapter.createDriver;
  f.adapter.createDriver = async ctx => {
    const driver = await create(ctx);
    const { start } = driver;
    driver.start = async (spec, emit) => {
      notify = emit;
      const live = await start(spec, emit);
      return { ...live, async compact(options) { focuses.push(options?.focus); await compact(emit); },
        prompt: input => o.prompt ? o.prompt(() => live.prompt(input)) : live.prompt(input) };
    };
    return driver;
  };
  if (o.engine || o.agy || o.claude) f.registry.register({ ...f.adapter, type, accounts:async () =>
    (await f.adapter.accounts()).map(a => ({ ...a, ref:{ ...a.ref, type } })) });
  const resets: number[] = [];
  const ends: TurnEndInfo[] = [], shown: string[] = [], progress: CompressionProgress[] = [];
  const drain = testDrainGate(f.registry.mailbox, sessionId);
  const deliveries: { id: string; turnId?: string; startsTurn?: boolean }[] = [];
  const main = createV2MainEngine({
    onDelivery(id, startsTurn) { deliveries.push({ id, startsTurn, turnId: main.turnId }); },
    engine: type as MainEngineId, accountId: 'a', nativeId: () => undefined,
    init: { drainGate: drain.gate, sessionId, delegateJobs: o.jobs, decisionStore: { notes: { filePath: () => '/work/notes.md' } }, cwd: '/work', config, promptStore: o.promptStore, decisions: {
      compactContext: ({ phase }: { phase: string }) => (phase === 'before' ? '整理提示' : o.notes ?? '【纪要】选甲'), resetCycle() {},
    }, hooks: {
      onStatus: (_: unknown, error?: string) => { if (error) errors.push(error); }, onExit() {}, onSettings() {},
      // 与会话管理的重建条件一致
      onTasksEmpty: () => { if (main.resetPending && main.compactedAt > main.liveChangedAt && main.canReset()) { resets.push(1); main.shutdown(); } },
      onPersistentTasks: (n: number) => persistent.push(n), onTurnEnd: (info: TurnEndInfo) => ends.push(info),
      onEvent: (e: { type?: string; text?: string }) => { if (e?.type === 'cosyee_user') shown.push(e.text ?? ''); },
    } } as unknown as RunnerInit,
    open: () => f.registry.session(sessionId), onCompression: p => progress.push(p), inputs: o.inputs,
  });
  let live = true;
  const stop = async () => {
    if (!live) return;
    live = false;
    main.shutdown();
    await main.whenClosed().catch(() => {});
    await f.dispose();
  };
  cleanups.push(stop);
  /** 每次请求模型时新带的文字 */
  const asked = () => f.requests.map(r => r.messages.flatMap(m => m.content.map(p => (p.type === 'text' ? p.text : ''))).join(''));
  const phase = (expected: string) => expect.poll(() => progress.at(-1)?.phase, { timeout: 3000 }).toBe(expected);
  return { f, main, deliveries, drain, compact, focuses, errors, persistent, resets, ends, shown, progress, asked, phase, stop, database, sessionId,
    emit: (e: DriverEvent) => notify(e), record: () => store.readCompaction(sessionId) };
}

it.each(['question', 'plan'] as const)('重启恢复旧 %s 卡，双击只续跑一次，再次重启不复现', async kind => {
  const dir = join(process.env.COSYEE_HOME!, 'cosyee-prompts-' + randomUUID());
  const first = await open({ agy: true });
  const { database, sessionId } = first;
  await first.stop();
  const id = randomUUID();
  const input = kind === 'plan' ? { plan: '执行方案' } : { questions: [{ question: '选择', options: [{ label: '甲' }] }] };
  new PromptStore(dir).write(sessionId, { prompts: [{ id, kind, input, createdAt: 100 }], notes: [] });
  const promptStore = new PromptStore(dir);
  const h = await open({ agy: true, database, promptStore });
  expect(h.main.promptItems()).toMatchObject([{ id, kind, stale: true }]);
  const reply = kind === 'plan' ? { kind: 'approve' as const } : { kind: 'answer' as const, answers: { 选择: '甲' } };
  expect(h.main.reply(id, reply)).toBe(true);
  expect(h.main.reply(id, reply)).toBe(false);
  await expect.poll(h.asked).toEqual([kind === 'plan' ? '批准计划' : '{"选择":"甲"}']);
  await expect.poll(() => promptStore.read(sessionId).prompts).toEqual([]);
  await h.stop();
  const again = await open({ agy: true, database, promptStore: new PromptStore(dir) });
  expect(again.main.promptItems()).toEqual([]);
  expect(again.main.reply(id, reply)).toBe(false);
  expect(again.asked()).toEqual([]);
});

it.each(['设置先', '受理先'] as const)('同毫秒两次改配置与信箱受理并发，按调用次序准备：%s', async order => {
  const { main, f, sessionId } = await open();
  const { mailbox, store } = f.registry;
  mailbox.applyHoldSync(sessionId, 'restart');
  const arrival = () => mailbox.accept({ sessionId, messageId: 'msg', text: '原文', mode: 'later', config });
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
  let accepted;
  try {
    await main.configureLive({ model: config.model }, () => true);
    if (order === '受理先') accepted = arrival();
    await main.configureLive({ model: 'two' }, () => true);
    if (order === '设置先') accepted = arrival();
  } finally { clock.mockRestore(); }
  await accepted;
  const item = store.inputState(sessionId, 'msg').item!;
  await main.prepareMainDelivery(item, config, false, () => true);
  const expected = order === '设置先' ? 'one' : 'two';
  expect(main.config.model).toBe(expected);
  expect((await (await f.registry.session(sessionId)).info()).model).toBe(expected);
});

type Harness = Awaited<ReturnType<typeof open>>;
async function sendAndWait(h: Harness, text: string) {
  const count = h.f.requests.length;
  h.main.send(text, config);
  await expect.poll(() => h.f.requests.length > count && h.main.status === 'idle', { interval: 10 }).toBe(true);
  return h.asked().at(-1)!;
}

const persistedResults = { readResult: () => '正文', resultChars: () => 2 };

async function finishCompact(h: Harness) {
  const doneCount = () => h.progress.filter(p => p.phase === 'done').length;
  const count = doneCount();
  h.main.send('/compact 保留重点', config);
  await expect.poll(doneCount, { interval: 10, timeout: 3000 }).toBe(count + 1);
}

it.each(MAIN_ENGINE_IDS)('%s 摘要无编号时只补回本会话未读引用，不重发通知或注入结果正文', async engine => {
  const id = 'res_' + 'a'.repeat(32);
  const readId = 'res_' + 'b'.repeat(32);
  const sessionId = randomUUID();
  const jobs = new DelegateJobs({ sessionId, results: { readResult: async key => `正文-${key}`, resultChars: key => `正文-${key}`.length },
    persist: { load: () => ({ jobs: [], pendingNotifications: [], unreadNotifications: [id, readId].map(resultId => ({
      resultId, result: '', conversationId: 'finished', status: 'done', description: '已结束',
    })) }), save: async () => {} } as never });
  const brief = jobs.sameSessionBrief.bind(jobs);
  vi.spyOn(jobs, 'sameSessionBrief').mockImplementation(owner => ({ ...brief(owner), groups: ['running', 'resuming'].map(state => ({
    conversationId: `job-${state}`, role: '开发', tasks: [{ toolUseId: state, description: state, status: 'running' as const }],
  })) }));
  const read = (result_id: string) => jobs.callTool('delegate_result', { result_id }, {} as never, 'tool', new AbortController().signal);
  await read(readId);
  const h = await open({ sessionId, engine, jobs, notes: '没有编号的摘要' });
  await sendAndWait(h, '开始');
  await finishCompact(h);
  const text = await sendAndWait(h, '继续');
  expect(text).toContain('没有编号的摘要');
  expect(text).toContain('job-running');
  expect(text).toContain('job-resuming');
  expect(text).not.toContain('正文-');
  expect(text).not.toContain(readId);
  expect(text).toContain(`【未读委派结果】用 delegate_result 读取：\nresult_id ${id}`);
  expect(text.split(id)).toHaveLength(2);
  expect(await sendAndWait(h, '再继续')).not.toContain(id);
  expect(jobs.unreadResultIds(sessionId)).toEqual([id]);
  expect(jobs.pendingNotifications()).toEqual([]);
  expect(JSON.stringify(await read(text.match(/res_[a-f0-9]{32}/)![0]))).toContain('正文-' + id);
  expect(h.main.compactContext() ?? '').not.toContain(id);
  expect(jobs.pendingNotifications()).toEqual([]);
  await jobs.flushPersist();
});

it.each(MAIN_ENGINE_IDS)('%s 不回注其他会话的结果', async engine => {
  const id = 'res_' + 'c'.repeat(32);
  const jobs = new DelegateJobs({ sessionId: 'other', persist: { load: () => ({ jobs: [], pendingNotifications: [],
    unreadNotifications: [{ resultId: id, conversationId: 'other', status: 'done', result: '' }] }) } as never });
  const h = await open({ sessionId: randomUUID(), jobs, engine });
  expect(jobs.unreadResultIds('other')).toEqual([id]);
  await finishCompact(h);
  expect(await sendAndWait(h, '继续')).not.toContain(id);
  expect(h.main.compactContext() ?? '').not.toContain(id);
});

it('信箱队尾协同消息不并入中断续接，各自单独开轮', async () => {
  const h = await open();
  const { store, mailbox } = h.f.registry;
  const { sessionId } = h;
  store.start(sessionId, { turnId: 'old', startedBy: 'engine', startedAt: 1, messageIds: [] });
  for (const messageId of ['a', 'b']) {
    await mailbox.accept({ sessionId, messageId, text: messageId, source: 'peer', mode: 'later', config });
  }
  expect(store.deliveryPrefix(sessionId, -1).map(m => m.source)).toEqual(['peer', 'peer']);
  await h.main.resumeInterrupted('old', '续接', () => true);
  await expect.poll(() => h.main.status).toBe('idle');
  await (await h.f.registry.session(sessionId)).warm();
  await expect.poll(h.asked).toEqual(['续接', 'a', 'b']);
  expect(h.deliveries.map(d => d.startsTurn)).toEqual([true, true, true]);
});

it('主会话单独续接中断回合，导入暂扣等待用户继续后才按序放行', async () => {
  const h = await open();
  const { store } = h.f.registry;
  store.start(h.sessionId, { turnId: 'old', startedBy: 'engine', startedAt: 1, messageIds: [] });
  for (const messageId of ['imported', 'restart']) {
    store.enqueue(h.sessionId, { messageId, content: [{ type: 'text', text: messageId }], mode: 'queue', at: 1,
      state: 'held', heldReason: 'restart', meta: { holdReasons: [messageId] } });
  }
  await h.main.resumeInterrupted('old', '先续接', () => true, true);
  await expect.poll(h.asked).toEqual(['先续接']);
  expect(h.deliveries).toEqual([{ id: expect.any(String), startsTurn: true, turnId: expect.any(String) }]);
  const mailbox = h.f.registry.mailbox as import('../../session/mailbox.js').SessionMailbox;
  expect(mailbox.entries(h.sessionId)[0]?.heldReasons).toEqual(['imported']);
  mailbox.continueSession(h.sessionId);
  await expect.poll(h.asked).toEqual(['先续接', 'imported', 'restart']);
  expect(store.hasInflight(h.sessionId, 'old')).toBe(false);
  expect(store.pending(h.sessionId)).toEqual([]);
});

it('换号转重启先加后解，交接仍阻止投递，最后解扣才交付一次', async () => {
  const h = await open();
  await h.main.loadSession!();
  const lane = h.f.registry.mailbox;
  h.drain.setDraining(true, 'account');
  h.main.send('保留原件', config, 'pending', 'later');
  await expect.poll(() => h.main.queueItems()).toMatchObject([{ id: 'pending', held: 'switch' }]);
  const seen: string[][] = [];
  const refresh = lane.runtime!.refresh;
  vi.spyOn(lane.runtime!, 'refresh').mockImplementation(id => {
    seen.push([...lane.holdReasons(id)].sort());
    refresh(id);
  });
  h.drain.setDraining(true, 'restart');
  expect(seen).toEqual([['restart', 'switch'], ['restart']]);
  h.drain.handoff(true);
  await h.main.holdForHandoff();
  h.drain.setDraining(false);
  expect(lane.holdReasons(h.sessionId)).toEqual(['handoff']);
  expect(h.asked()).toEqual([]);
  h.main.clearHeldForRestart();
  h.drain.handoff(false);
  await expect.poll(h.asked).toEqual(['保留原件']);
  expect(h.main.queueItems()).toEqual([]);
});

it.each(MAIN_ENGINE_IDS)('%s 压缩暂扣的完成通知只带一次编号，重复投递不占下一条载体', async engine => {
  const sessionId = randomUUID();
  const id = 'res_' + 'e'.repeat(32);
  const notification = { resultId: id, conversationId: 'job', toolUseId: 'tool', description: '任务', status: 'done', result: '隐藏的正文' } as const;
  const body = formatDelegateNotification(notification);
  const jobs = new DelegateJobs({ sessionId, results: persistedResults, persist: { load: () => ({ jobs: [], pendingNotifications: [notification] }),
    save: async () => {} } as never });
  const h = await open({ sessionId, engine, jobs });
  h.f.script([{ kind: 'gate', id: 'tidy' }]);
  h.main.send('/compact', config);
  await expect.poll(() => h.f.requests.length, { interval: 10 }).toBe(1);
  await acceptNotice(h, body, id);
  jobs.ackNotification(notification);
  h.f.release('tidy');
  await expect.poll(() => h.f.requests.length === 2 && h.main.status === 'idle', { interval: 10 }).toBe(true);
  const released = h.asked()[1]!;
  expect(released).toContain(body);
  expect(released).not.toContain('隐藏的正文');
  expect.soft(released.split(id)).toHaveLength(2);
  expect.soft(released).not.toContain('【未读委派结果】');
  expect(await sendAndWait(h, '下一轮')).not.toContain(id);
  await finishCompact(h);
  await acceptNotice(h, body, id);
  const follow = await sendAndWait(h, '正常消息');
  expect(follow).toContain('【纪要】选甲');
  expect(follow).toContain('保留重点');
  expect(follow.split(id)).toHaveLength(2);
  expect(await sendAndWait(h, '再下一轮')).not.toContain(id);
  await jobs.flushPersist();
});

it('后面的暂扣消息提到编号，首条载体仍带回未读引用', async () => {
  const id = 'res_' + 'f'.repeat(32);
  const jobs = new DelegateJobs({ sessionId: 's', results: persistedResults, persist: { load: () => ({ jobs: [], pendingNotifications: [],
    unreadNotifications: [{ resultId: id, conversationId: 'finished', status: 'done', result: '' }] }) } as never });
  const h = await open({ claude: true, jobs });
  h.f.script([{ kind: 'gate', id: 'tidy' }]);
  h.main.send('/compact', config);
  await expect.poll(() => h.f.requests.length, { interval: 10 }).toBe(1);
  await acceptNotice(h, '先到的消息', 'first');
  await acceptNotice(h, `result_id: ${id}`, 'later');
  h.f.release('tidy');
  await expect.poll(() => h.asked().join('').includes(`result_id: ${id}`), { interval: 10 }).toBe(true);
  expect(h.asked().join('')).toContain('【纪要】选甲');
  expect(h.asked()[1]).toContain(`result_id ${id}`);
});

it('系统消息正文是完成通知但消息号不符，不抵扣未读引用', async () => {
  const resultId = 'res_' + 'c'.repeat(32);
  const n = { resultId, conversationId: 'job', toolUseId: 'tool', description: '任务', status: 'done', result: '' } as const;
  const jobs = new DelegateJobs({ sessionId: 's', results: persistedResults, persist: { load: () => ({ jobs: [], pendingNotifications: [],
    unreadNotifications: [n] }) } as never });
  const h = await open({ claude: true, jobs });
  await finishCompact(h);
  await acceptNotice(h, formatDelegateNotification(n), 'other');
  await expect.poll(() => h.asked().at(-1)).toContain(`result_id ${resultId}`);
});

it('用户正文提到编号，仍带回每条未读引用', async () => {
  const ids = ['a', 'b'].map(c => 'res_' + c.repeat(32));
  const jobs = new DelegateJobs({ sessionId: 's', results: persistedResults, persist: { load: () => ({ jobs: [], pendingNotifications: [],
    unreadNotifications: ids.map(resultId => ({ resultId, conversationId: 'finished', status: 'done', result: '' })) }) } as never });
  const h = await open({ claude: true, jobs });
  await finishCompact(h);
  const text = await sendAndWait(h, `读取 ${ids[0]}`);
  for (const id of ids) expect(text).toContain(`result_id ${id}`);
  expect(text).toContain(`读取 ${ids[0]}`);
});

it('用户提到唯一未读编号时仍补引用，送达后下一条不再补', async () => {
  const id = 'res_' + 'a'.repeat(32);
  const sessionId = randomUUID();
  const jobs = new DelegateJobs({ sessionId, results: persistedResults, persist: { load: () => ({ jobs: [], pendingNotifications: [],
    unreadNotifications: [{ resultId: id, conversationId: 'finished', status: 'done', result: '' }] }) } as never });
  const h = await open({ sessionId, engine: 'pi', jobs, notes: '' });
  h.main.send('/compact', config);
  await expect.poll(() => h.progress.at(-1)?.phase, { timeout: 3000 }).toBe('done');
  expect(await sendAndWait(h, `读取 ${id}`)).toContain(`result_id ${id}`);
  expect(h.record()).toBeUndefined();
  expect(await sendAndWait(h, '下一条')).toBe('下一条');
});

it.each(['f', '_x'])('正文里的编号后面多了 %s 就不算写过，仍补回真正的编号', async tail => {
  const id = 'res_' + 'a'.repeat(32);
  const sessionId = randomUUID();
  const jobs = new DelegateJobs({ sessionId, results: persistedResults, persist: { load: () => ({ jobs: [], pendingNotifications: [],
    unreadNotifications: [{ resultId: id, conversationId: 'finished', status: 'done', result: '' }] }) } as never });
  const h = await open({ sessionId, engine: 'pi', jobs });
  await finishCompact(h);
  expect(await sendAndWait(h, `读取 ${id}${tail}`)).toContain(`result_id ${id}（2 字符，finished）`);
});

it.each(['', '【纪要】选甲'])('恢复中断回合时原文提到编号仍补一次未读引用，开轮后压缩收尾（纪要：%s）', async notes => {
  const sessionId = randomUUID();
  const id = 'res_' + 'a'.repeat(32);
  const jobs = new DelegateJobs({ sessionId, results: persistedResults, persist: { load: () => ({ jobs: [], pendingNotifications: [],
    unreadNotifications: [{ resultId: id, conversationId: 'finished', status: 'done', description: '已完成', result: '' }] }) } as never });
  const h = await open({ sessionId, claude: true, jobs, notes });
  h.main.send('/compact', config);
  await expect.poll(() => h.progress.at(-1)?.phase, { timeout: 3000 }).toBe('done');
  expect(h.record()).toMatchObject({ stage: 'inject' });
  const { store } = h.f.registry;
  store.start(sessionId, { turnId: 'old', startedBy: 'engine', startedAt: 1, messageIds: [] });
  const count = h.f.requests.length;
  await h.main.resumeInterrupted('old', `原文 ${id}`, () => true);
  await expect.poll(() => h.f.requests.length > count && h.main.status === 'idle', { interval: 10 }).toBe(true);
  const brief = `【未读委派结果】用 delegate_result 读取：\nresult_id ${id}（2 字符，finished）：已完成`;
  expect(h.asked().slice(count)).toEqual([[notes, brief, `原文 ${id}`].filter(Boolean).join('\n\n')]);
  expect(store.hasInflight(sessionId, 'old')).toBe(false);
  expect(h.record()).toBeUndefined();
  expect(await sendAndWait(h, '下一条')).toBe('下一条');
});

it('系统插话仍投递但不通知另开轮', async () => {
  const h = await open();
  h.f.script([{ kind: 'gate', id: 'turn' }]);
  h.main.send('工作', config, 'a');
  await expect.poll(() => h.f.requests.length).toBe(1);
  const session = await h.f.registry.session(h.sessionId);
  await session.sendSteer({ messageId: 'sys', source: 'system', content: [{ type: 'text', text: '整理' }] });
  h.f.release('turn');
  await expect.poll(() => h.deliveries.map(d => d.id)).toEqual(['a', 'sys']);
  expect(h.deliveries.map(d => d.startsTurn)).toEqual([true, false]);
});

it('压缩后自动续接发送失败时，下一条消息仍带回纪要', async () => {
  const h = await open();
  h.f.script([{ kind: 'gate', id: 'turn' }]);
  h.main.send('工作', config);
  await expect.poll(() => h.f.requests.length, { interval: 10 }).toBe(1);
  const session = await h.f.registry.session(h.sessionId);
  const send = vi.spyOn(session, 'send').mockRejectedValueOnce(new Error('发送失败'));
  try {
    h.main.requestCompaction('重点');
    h.f.release('turn');
    await expect.poll(() => send.mock.calls.length === 1 && h.main.status === 'idle', { interval: 10 }).toBe(true);
  } finally { send.mockRestore(); }
  expect(h.record()).toMatchObject({ stage: 'inject' });
  expect(await sendAndWait(h, '继续')).toContain('【纪要】选甲');
  expect(h.record()).toBeUndefined();
});

it.each(['send', 'sendSteer'] as const)('压缩后 %s 返回 duplicate 时下一条消息仍带回纪要', async method => {
  const h = await open();
  h.f.script([{ kind: 'gate', id: 'turn' }]);
  h.main.send('工作', config);
  await expect.poll(() => h.f.requests.length, { interval: 10 }).toBe(1);
  const session = await h.f.registry.session(h.sessionId);
  const send = vi.spyOn(session, method).mockResolvedValueOnce({ state: 'duplicate' });
  try {
    if (method === 'sendSteer') {
      h.emit({ kind: 'compaction', data: { trigger: 'auto', phase: 'done' } });
      await expect.poll(() => send.mock.calls.length, { interval: 10 }).toBe(1);
    } else h.main.requestCompaction('重点');
    h.f.release('turn');
    await expect.poll(() => send.mock.calls.length === 1 && h.main.status === 'idle', { interval: 10 }).toBe(true);
    // 插话在交给会话前就带上纪要，普通发送到投递时才带。
    if (method === 'sendSteer') expect(send.mock.calls[0]![0].meta?.compactInject).toBeTruthy();
  } finally { send.mockRestore(); }
  expect(h.record()).toMatchObject({ stage: 'inject' });
  expect(await sendAndWait(h, '继续')).toContain('【纪要】选甲');
  expect(h.record()).toBeUndefined();
});

it('同号重投不得释放先前已受理但尚无消费事件的载体', async () => {
  let deliver: (() => Promise<void>) | undefined;
  let wait = false;
  // 已交给驱动但还没开轮，此时没有消费事件。
  const h = await open({ claude: true, prompt: async run => { if (wait) deliver = run; else await run(); } });
  await finishCompact(h);
  const count = h.f.requests.length;
  wait = true;
  await acceptNotice(h, '先投', 'first');
  await expect.poll(() => !!deliver, { interval: 10 }).toBe(true);
  await acceptNotice(h, '重投', 'first');
  await acceptNotice(h, '随后', 'second');
  expect(h.asked().slice(count)).toEqual([]);
  wait = false;
  await deliver!();
  await expect.poll(() => h.asked().slice(count).join('|').includes('随后') && h.main.status === 'idle', { interval: 10 }).toBe(true);
  const text = h.asked().slice(count).join('|');
  expect(text.match(/【纪要】/g)).toHaveLength(1);
  expect(text.indexOf('【纪要】')).toBeLessThan(text.indexOf('先投'));
  expect(text.indexOf('先投')).toBeLessThan(text.indexOf('随后'));
  expect(text).not.toContain('重投');
  expect(h.record()).toBeUndefined();
});

/** 压缩期间排进 m1，压完后它第一次投递确定没发出，仍留在队列 */
async function unsentCarrier(jobs?: DelegateJobs, text = '原文') {
  let fails = 0;
  const h = await open({ jobs, prompt: async run => {
    if (fails) { fails--; throw notSent(new Error('没有发出')); }
    await run();
  } });
  h.f.script([{ kind: 'gate', id: 'tidy' }]);
  h.main.send('/compact', config);
  await expect.poll(() => h.f.requests.length, { interval: 10 }).toBe(1);
  h.main.send(text, config, 'm1', 'later');
  await expect.poll(() => h.main.queueItems()).toMatchObject([{ id: 'm1', held: 'compact' }]);
  fails = 1;
  h.f.release('tidy');
  await expect.poll(() => fails === 0 && h.main.status === 'idle', { interval: 10, timeout: 3000 }).toBe(true);
  expect(h.f.requests).toHaveLength(1);
  expect(h.record()).toMatchObject({ stage: 'inject' });
  expect(h.main.queueItems()).toMatchObject([{ id: 'm1' }]);
  return h;
}

it('原件重试时重新核对授权、已读和落盘，不用正文代替未读引用', async () => {
  const ids = ['a', 'b', 'c', 'd'].map(c => 'res_' + c.repeat(32));
  let retry = false;
  const jobs = new DelegateJobs({ sessionId: 's', ids: { owns: id => !retry || id !== 'job0',
    saveId: async () => {}, readId: async () => null },
    results: { ...persistedResults, resultChars: id => retry && id === ids[1] ? undefined : 2 },
    persist: { load: () => ({ jobs: [], pendingNotifications: [], unreadNotifications: ids.map((resultId, i) => ({
      resultId, conversationId: `job${i}`, toolUseId: `tool${i}`, description: '任务', status: 'done', result: '',
    })) }), save: async () => {} } as never });
  const h = await unsentCarrier(jobs, `读取 ${ids[3]}`);
  expect(jobs.sameSessionBrief('s').unreadResults).toHaveLength(4);
  await jobs.callTool('delegate_result', { result_id: ids[2] }, {} as never, 'tool', new AbortController().signal);
  retry = true;
  await h.main.sendNow('m1');
  await expect.poll(() => h.f.requests.length > 1 && h.main.status === 'idle').toBe(true);
  expect(h.asked()[1]).toContain(`result_id ${ids[3]}`);
  for (const id of ids.slice(0, 3)) expect(h.asked()[1]).not.toContain(id);
  expect(h.record()).toBeUndefined();
  await jobs.flushPersist();
});

it('载体确定没发出后重投同一条，仍只由它带回一次纪要', async () => {
  const h = await unsentCarrier();
  await h.main.sendNow('m1');
  await expect.poll(() => h.f.requests.length > 1 && h.main.status === 'idle', { interval: 10 }).toBe(true);
  expect(h.asked().slice(1)).toEqual(['【纪要】选甲\n\n原文']);
  expect(h.record()).toBeUndefined();
  expect(await sendAndWait(h, '下一条')).toBe('下一条');
});

it('没发出的载体被撤回后，改由下一条消息带回纪要', async () => {
  const h = await unsentCarrier();
  expect(await h.main.cancelQueued('m1')).toMatchObject({ ok: true });
  expect(h.record()).toMatchObject({ stage: 'inject' });
  expect(await sendAndWait(h, '下一条')).toBe('【纪要】选甲\n\n下一条');
  expect(h.record()).toBeUndefined();
});

it('Claude 自压缩由钩子带回纪要，不再占用下一条消息', async () => {
  const h = await open({ claude: true });
  await sendAndWait(h, '开始');
  h.emit({ kind: 'compaction', data: { trigger: 'auto', phase: 'running' } });
  await h.phase('compact');
  expect(h.main.compactContext()).toBe('【纪要】选甲');
  h.emit({ kind: 'compaction', data: { trigger: 'auto', phase: 'done' } });
  await h.phase('done');
  expect(await sendAndWait(h, '继续')).toBe('继续');
});

it('Claude 流程压缩时 SessionStart(compact) 不与消息载体重复注入未读编号', async () => {
  const id = 'res_' + 'd'.repeat(32);
  const jobs = new DelegateJobs({ sessionId: 's', results: persistedResults, persist: { load: () => ({ jobs: [], pendingNotifications: [],
    unreadNotifications: [{ resultId: id, conversationId: 'finished', status: 'done', result: '' }] }) } as never });
  const hook: (string | null)[] = [];
  const h = await open({ claude: true, jobs, compact: emit => {
    emit(event('running'));
    hook.push(h.main.compactContext());
    emit(event('done'));
  } });
  h.main.send('/compact', config);
  await h.phase('done');
  expect(hook).toEqual([null]);
  expect(h.main.compactContext()).toBeNull();
  h.main.send('继续', config);
  await expect.poll(() => h.asked().length).toBe(2);
  expect(h.asked().join('').split(id)).toHaveLength(2);
});

it('交接排空与原生压缩同时开始，不中断压缩中的回合', async () => {
  const h = await open();
  h.f.script([{ kind: 'gate', id: 'active' }]);
  h.main.send('继续工作', config);
  await expect.poll(h.asked).toEqual(['继续工作']);
  h.drain.setDraining(true, 'handoff');
  h.emit({ kind: 'compaction', data: { trigger: 'auto', phase: 'running' } });
  await h.phase('compact');
  // 等排空动作和由它排入的中断检查都执行完。
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(h.ends).toEqual([]);
  h.emit({ kind: 'compaction', data: { trigger: 'auto', phase: 'done' } });
  await expect.poll(() => h.ends).toMatchObject([{ interrupted: true }]);
  h.f.release('active');
});

it('手动压缩：整理一轮再压缩，期间的消息按序暂存，第一条带回纪要，界面仍显示原文', async () => {
  const h = await open();
  h.f.script([{ kind: 'gate', id: 'tidy' }]);
  h.main.send('/compact 保留结论', config);
  await expect.poll(h.asked).toEqual(['整理提示']);
  h.main.send('一', config, 'm1', 'later');
  h.main.send('二', config, 'm2', 'later');
  await expect.poll(() => h.main.queueItems()).toMatchObject([{ id: 'm1', held: 'compact' }, { id: 'm2', held: 'compact' }]);
  h.f.release('tidy');
  await expect.poll(() => h.shown).toEqual(['一', '二']);
  const text = h.asked().slice(1).join('|');
  expect(text).toContain('【纪要】选甲\n\n【接力重点】\n保留结论\n\n一');
  expect(text.match(/【纪要】/g)).toHaveLength(1);
  expect(h.compact).toHaveBeenCalledOnce();
  await expect.poll(h.record).toBeUndefined();
  expect(h.progress.map(p => p.phase)).toEqual(['waiting', 'check', 'compact', 'inject', 'done']);
});

it('没有后续消息：内部回合不外报，结束时只补报一次，纪要随下一条消息带回', async () => {
  const h = await open();
  h.main.send('/compact', config);
  await h.phase('done');
  await expect.poll(() => h.ends).toHaveLength(1);
  expect(h.ends[0]).toMatchObject({ ok: true, compactedInTurn: true });
  h.main.send('继续', config);
  await expect.poll(() => h.ends).toHaveLength(2);
  expect(h.asked()).toEqual(['整理提示', '【纪要】选甲\n\n继续']);
  expect(h.shown).toEqual(['继续']);
  expect(h.record()).toBeUndefined();
  // 已带回的内容留在会话历史里，重建后不重复补发。
  await h.stop();
  const again = await open({ database: h.database });
  again.main.send('再来', config);
  await expect.poll(again.asked).toEqual(['再来']);
});

it('压完才返回的引擎：期间消息立即进暂存，取消后不卡住', async () => {
  let finish!: () => void;
  const h = await open({ compact: async emit => {
    emit(event('running'));
    await new Promise<void>(resolve => { finish = resolve; });
    emit(event('done'));
  } });
  h.main.send('/compact', config);
  await expect.poll(() => h.compact.mock.calls.length).toBe(1);
  h.main.send('等着', config, 'm1', 'later');
  await expect.poll(() => h.main.queueItems()).toMatchObject([{ id: 'm1', held: 'compact' }]);
  h.main.interrupt();
  await h.phase('failed');
  expect(h.progress.at(-1)?.error).toBe('已取消');
  finish();
  await expect.poll(() => h.shown).toEqual(['等着']);
});

it('三次都没压成：原样放行，不带纪要', async () => {
  const h = await open({ compact: failed });
  h.f.script([{ kind: 'gate', id: 'tidy' }]);
  h.main.send('/compact', config);
  await expect.poll(h.asked).toHaveLength(1);
  h.main.send('原文', config, 'm1', 'later');
  await expect.poll(() => h.main.queueItems()).toHaveLength(1);
  h.f.release('tidy');
  await expect.poll(() => h.shown).toEqual(['原文']);
  expect(h.compact).toHaveBeenCalledTimes(3);
  expect(h.f.adapter.compactedAfter).toHaveBeenCalledTimes(3);
  expect(h.asked().at(-1)).toBe('原文');
  expect(h.record()).toBeUndefined();
});

it('每次原生命令前保存引用，注入时已读的不再带回，新增未读照常带回', async () => {
  const old = 'res_' + 'a'.repeat(32), fresh = 'res_' + 'b'.repeat(32);
  const jobs = new DelegateJobs({ sessionId: 's' });
  const unread = vi.spyOn(jobs, 'unreadResultIds').mockReturnValue([old]);
  vi.spyOn(jobs, 'sameSessionBrief').mockImplementation(() => ({ groups: [],
    unreadResults: jobs.unreadResultIds('s').map(resultId => ({ resultId, toolUseId: 'T', conversationId: 'done', description: '完成', totalChars: 1 })),
  }));
  vi.spyOn(jobs, 'list').mockReturnValue([{ state: 'running', conversationId: 'job', description: '委派正文' },
    { state: 'resuming', conversationId: 'resuming' }, { state: 'done', conversationId: 'ended' }] as never);
  const saved: unknown[] = [];
  const h = await open({ engine: 'codex', jobs, compact: emit => {
    saved.push(h.record());
    unread.mockReturnValue([fresh]);
    if (saved.length === 1) failed(emit); else done(emit);
  } });
  h.f.script([{ kind: 'gate', id: 'tidy' }]);
  h.main.send('/compact', config);
  await expect.poll(h.asked).toEqual(['整理提示']);
  h.emit(background(false, 'task'));
  h.main.send('暂存正文', config, 'm1', 'later');
  await expect.poll(() => h.main.queueItems()).toMatchObject([{ id: 'm1', held: 'compact' }]);
  h.f.release('tidy');
  await expect.poll(() => h.shown).toEqual(['暂存正文']);
  expect(saved).toHaveLength(2);
  for (const [i, record] of saved.entries()) {
    expect(record).toMatchObject({ stage: 'compact', attempt: i + 1, snapshot: {
      engine: 'codex', accountId: 'a', model: 'one', effort: 'default', notesPath: '/work/notes.md',
      queueMessageIds: ['m1'], backgroundTaskIds: ['task'], delegateConversationIds: ['job', 'resuming'], unreadResultIds: [i ? fresh : old],
    } });
    expect(JSON.stringify(record)).not.toMatch(/正文|选甲/);
  }
  expect(h.asked().at(-1)).not.toContain(old);
  expect(h.asked().at(-1)).toContain(fresh);
});

it('阶段已提交但命令未发即退出，重开同一库可核对快照并继续压缩', async () => {
  const first = await open();
  await first.stop();
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    const { Compaction } = await import(process.argv[1]);
    const db = new DatabaseSync(process.argv[2]);
    const flow = new Compaction({
      read: () => ({ id: 'test', stage: 'check', origin: 'manual', attempt: 0, resume: false, startedAt: 1 }),
      snapshot: () => ({ engine: process.argv[3], accountId: 'a', nativeId: 'native', queueMessageIds: [], backgroundTaskIds: [],
        delegateConversationIds: [], unreadResultIds: [] }),
      write: record => db.prepare('INSERT INTO compactions VALUES(?,?)').run('s', JSON.stringify(record)),
      now: Date.now, suspended: () => false, running: () => false,
      publish: p => { if (p.phase === 'compact') process.exit(23); }, compact: () => process.exit(24),
    });
    flow.recover();
  `, new URL('../../session/coordinator/compaction.ts', import.meta.url).href, first.database, first.f.type], { timeout: 5000 });
  expect(child.status, child.stderr?.toString()).toBe(23);
  const h = await open({ database: first.database });
  expect(h.record()).toMatchObject({ stage: 'compact', attempt: 1, snapshot: { nativeId: 'native' } });
  await h.main.loadSession!();
  await h.phase('done');
  expect(h.compact).toHaveBeenCalledOnce();
});

it.each([true, false])('压缩途中重启（重启前已压完：%s）：消息不丢不重，不重复压缩', async compacted => {
  const first = await open({ compact: emit => { emit(event('running')); } });
  first.main.send('/compact', config);
  await expect.poll(() => first.compact.mock.calls.length).toBe(1);
  first.main.send('一', config, 'm1', 'later');
  first.main.send('二', config, 'm2', 'later');
  await expect.poll(() => first.main.queueItems()).toHaveLength(2);
  first.drain.setDraining(true);
  await first.stop();

  const h = await open({ database: first.database, compacted });
  expect(h.record()).toMatchObject({ stage: 'compact', attempt: 1 });
  await h.main.loadSession!();
  await expect.poll(() => h.shown, { timeout: 3000 }).toEqual(['一', '二']);
  expect(h.compact).toHaveBeenCalledTimes(compacted ? 0 : 1);
  expect(h.asked().join('|').match(/【纪要】/g)).toHaveLength(1);
  await expect.poll(h.record).toBeUndefined();
  expect(h.main.queueItems()).toEqual([]);
});

it.each(['done', 'unchanged', 'unknown'])('Agy 压缩中重启：%s，只有确认未轮换才重试', async outcome => {
  const first = await open({ agy:true, compact: emit => { emit(event('running')); } });
  first.main.send('/compact', config);
  await expect.poll(() => first.progress.at(-1)?.error ?? first.compact.mock.calls.length).toBe(1);
  expect(first.record()).toMatchObject({ stage:'compact', previousNativeId:'original', snapshot:{ nativeId:'original' } });
  first.drain.setDraining(true);
  await first.stop();
  const h = await open({ database:first.database, agy:true });
  const store = h.f.registry.store;
  if (outcome !== 'unchanged') store.save({ ...store.get(h.sessionId)!, native:{ kind:'session', id:'rotated',
    extra: outcome === 'done' ? { pendingSummary:'本次新摘要' } : {} } });
  await h.main.loadSession!();
  await h.phase(outcome === 'unknown' ? 'failed' : 'done');
  expect(h.compact).toHaveBeenCalledTimes(outcome === 'unchanged' ? 1 : 0);
  if (outcome === 'unknown') expect(h.progress.at(-1)?.error).toContain('无法确认');
});

it.each(['一致', '更换', '缺失'] as const)('Agy 压完轮换后重启，完成绑定%s才允许随下一条消息带回', async change => {
  const first = await open({ agy: true, compact: emit => {
    emit(event('running'));
    emit({ kind: 'native', data: { kind: 'session', id: 'rotated', extra: { pendingSummary: '本次摘要' } } });
    emit(event('done'));
  } });
  await first.main.startQuotaCompact();
  await expect.poll(first.record).toMatchObject({ stage: 'inject', snapshot: { nativeId: 'original' } });
  const saved = first.record();
  await first.stop();
  const h = await open({ database: first.database, agy: true });
  const store = h.f.registry.store;
  if (change !== '一致') store.save({ ...store.get(h.sessionId)!, native: change === '缺失' ? undefined : { kind: 'session', id: 'other' } });
  h.main.send('接着做', config);
  await expect.poll(() => h.shown).toEqual(['接着做']);
  expect(h.compact).not.toHaveBeenCalled();
  expect(h.asked()).toEqual([change === '一致' ? '【纪要】选甲\n\n接着做' : '接着做']);
  await expect.poll(h.record).toBeUndefined();
  expect(saved).toMatchObject({ completedBinding: { engine: 'agy', accountId: 'a', nativeId: 'rotated' } });
});

it('普通压缩重启缺少快照中的原生编号：不重压、不带回，放行原消息', async () => {
  const first = await open({ compact: emit => emit(event('running')) });
  const store = first.f.registry.store;
  store.save({ ...store.get(first.sessionId)!, native: { kind: 'session', id: 'previous' } });
  first.main.send('/compact', config);
  await expect.poll(first.record).toMatchObject({ stage: 'compact', snapshot: { nativeId: 'previous' } });
  first.drain.setDraining(true);
  await first.stop();
  const h = await open({ database: first.database });
  const next = h.f.registry.store;
  next.save({ ...next.get(h.sessionId)!, native: undefined });
  await h.main.loadSession!();
  await h.phase('failed');
  h.main.send('继续', config);
  await expect.poll(h.asked).toEqual(['继续']);
  expect(h.compact).not.toHaveBeenCalled();
  expect(h.record()).toBeUndefined();
});

it('额度换号：不发整理提示，压完停住，切回后随下一条消息带回', async () => {
  const first = await open();
  await first.main.startQuotaCompact();
  await expect.poll(first.record).toMatchObject({ origin: 'quota', stage: 'inject' });
  expect(first.asked()).toEqual([]);
  await first.stop();
  const h = await open({ database: first.database });
  h.main.send('接着做', config);
  await expect.poll(() => h.shown).toEqual(['接着做']);
  expect(h.compact).not.toHaveBeenCalled();
  expect(h.asked()).toEqual(['【纪要】选甲\n\n接着做']);
  await expect.poll(h.record).toBeUndefined();
});

it('没有可带回的内容：不留记录，消息原样发送', async () => {
  const h = await open({ notes: '' });
  h.main.send('/compact', config);
  await h.phase('done');
  expect(h.record()).toBeUndefined();
  h.main.send('继续', config);
  await expect.poll(() => h.shown).toEqual(['继续']);
  expect(h.asked().at(-1)).toBe('继续');
});

it('系统通知按编号去重：空闲时重投、压缩暂存期间重投都只执行一次', async () => {
  const h = await open();
  await h.main.loadSession!();
  await acceptNotice(h, '通知一', 'res_1');
  await expect.poll(h.asked).toEqual(['通知一']);
  await acceptNotice(h, '通知一', 'res_1');
  h.f.script([{ kind: 'gate', id: 'tidy' }]);
  h.main.send('/compact', config);
  await expect.poll(h.asked).toHaveLength(2);
  await acceptNotice(h, '通知一', 'res_1');
  await acceptNotice(h, '通知二', 'res_2');
  await acceptNotice(h, '通知二', 'res_2');
  h.f.release('tidy');
  await h.phase('done');
  await expect.poll(() => h.ends.length).toBeGreaterThan(1);
  h.main.send('收尾', config);
  await expect.poll(() => h.asked().at(-1)).toContain('收尾');
  const text = h.asked().join('|');
  expect(text.match(/通知一/g)).toHaveLength(1);
  expect(text.match(/通知二/g)).toHaveLength(1);
});

const background = (awaited: boolean, ...ids: string[]): DriverEvent => ({ kind: 'background',
  data: { tasks: ids.map(taskId => ({ taskId, state: 'running', awaited })) } });

it('等结果的后台命令还在跑：立即整理但不压缩、不丢任务，跑完才压缩并续接，之后允许重建', async () => {
  const h = await open({ claude: true });
  h.f.script([{ kind: 'gate', id: 'turn' }]);
  h.main.send('跑构建', config);
  await expect.poll(h.asked).toEqual(['跑构建']);
  h.emit(background(true, 'build'));
  await expect.poll(() => h.main.waitingDetail()?.awaited).toBe(1);
  h.main.send('/compact', config);
  await expect.poll(h.asked).toEqual(['跑构建整理提示']);
  expect(h.main.waitingDetail()?.awaited).toBe(1);
  expect(h.main.canReset()).toBe(false);
  expect(h.compact).not.toHaveBeenCalled();
  h.emit(background(true));
  h.f.release('turn');
  await expect.poll(() => h.shown).toEqual(['跑构建', AUTO_CONTINUE_TEXT]);
  expect(h.compact).toHaveBeenCalledOnce();
  await expect.poll(() => h.main.canReset()).toBe(true);
  expect(h.ends).toHaveLength(1);
});

it('启动内容改过、引擎自动压缩完但常驻后台命令还在：不重建，命令结束后只重建一次', async () => {
  let deny: string[] = [];
  const h = await open({ claude: true, inputs: () => ({ deny, agents: [], prompt: '' }) });
  h.f.script([{ kind: 'gate', id: 'turn' }]);
  h.main.send('起服务', config);
  await expect.poll(h.asked).toEqual(['起服务']);
  h.emit(background(false, 'dev'));
  await expect.poll(() => h.persistent.at(-1)).toBe(1);
  deny = ['NotebookEdit'];
  h.main.markInputsChanged();
  expect(h.main.resetPending).toBe(true);
  await new Promise(done => setTimeout(done, 5));
  h.emit({ kind: 'compaction', data: { trigger: 'auto', phase: 'done' } });
  h.f.release('turn');
  await expect.poll(() => h.ends).toHaveLength(1);
  expect(h.main.compactedAt).toBeGreaterThan(h.main.liveChangedAt);
  expect(h.main.canReset()).toBe(false);
  expect(h.resets).toEqual([]);
  h.emit(background(false));
  await expect.poll(() => h.resets).toEqual([1]);
  await h.main.whenClosed();
  expect(h.resets).toEqual([1]);
});

it('Claude 有常驻后台命令：手动、模型请求都先说明原因，不白跑整理；命令结束后可以压缩', async () => {
  const h = await open({ claude: true });
  h.f.script([{ kind: 'gate', id: 'turn' }]);
  h.main.send('起服务', config);
  await expect.poll(h.asked).toEqual(['起服务']);
  h.emit(background(false, 'dev'));
  const reason = '压缩会重启 Claude Code，请先结束正在运行的后台命令';
  await expect.poll(() => h.persistent.at(-1)).toBe(1);
  expect(h.main.requestCompaction('重点')).toBe(reason);
  h.f.release('turn');
  await expect.poll(() => h.ends).toHaveLength(1);
  h.main.send('/compact', config);
  await expect.poll(() => h.errors.join()).toContain(reason);
  expect(h.progress).toEqual([]);
  expect(h.asked()).toEqual(['起服务']);
  h.emit(background(false));
  await expect.poll(() => h.persistent.at(-1)).toBe(0);
  h.main.send('/compact', config);
  await h.phase('done');
  expect(h.compact).toHaveBeenCalledOnce();
});

it.each(['', ' 保留结论'])('运行中手动压缩（重点：%s），引擎先自动压了：不再压第二次，重点随续接带回', async focus => {
  const h = await open();
  h.f.script([{ kind: 'gate', id: 'turn' }]);
  h.main.send('干活', config);
  await expect.poll(h.asked).toEqual(['干活']);
  h.main.send('/compact' + focus, config);
  await expect.poll(h.asked).toEqual(['干活整理提示']);
  h.emit({ kind: 'compaction', data: { trigger: 'auto', phase: 'done' } });
  h.f.release('turn');
  await expect.poll(() => h.shown).toEqual(['干活', AUTO_CONTINUE_TEXT]);
  expect(h.compact).not.toHaveBeenCalled();
  expect(h.asked().at(-1)).toBe(`【纪要】选甲${focus && '\n\n【接力重点】\n保留结论'}\n\n${AUTO_CONTINUE_TEXT}`);
  await expect.poll(h.record).toBeUndefined();
});

it('压缩后的续接轮又请求压缩：各自独立压缩并续接', async () => {
  const h = await open();
  h.f.script([{ kind: 'gate', id: 'one' }]);
  h.f.script([{ kind: 'gate', id: 'two' }]);
  h.main.send('干活', config);
  await expect.poll(h.asked).toHaveLength(1);
  h.main.requestCompaction('第一次');
  h.f.release('one');
  await expect.poll(h.asked).toHaveLength(2);
  await expect.poll(h.record).toBeUndefined();
  h.main.requestCompaction('第二次');
  h.f.release('two');
  await expect.poll(() => h.shown).toEqual(['干活', AUTO_CONTINUE_TEXT, AUTO_CONTINUE_TEXT]);
  expect(h.focuses).toEqual(['第一次', '第二次']);
  expect(h.asked()[2]).toContain('第二次');
  expect(h.asked()[2]).not.toContain('第一次');
  await expect.poll(() => h.ends).toHaveLength(1);
});

it('压缩期间后台命令完成、引擎自己续了一轮：等它结束再续接，只续一次、只收尾一次', async () => {
  const h = await open({ compact: emit => {
    emit(event('running'));
    emit({ kind: 'turn.start', data: { turnId: 'auto', messageIds: [], startedBy: 'engine', startedAt: Date.now(), anchor: 'auto' } });
    emit(event('done'));
  } });
  h.f.script([{ kind: 'gate', id: 'turn' }]);
  h.main.send('干活', config);
  await expect.poll(h.asked).toHaveLength(1);
  h.main.requestCompaction('');
  h.f.release('turn');
  await h.phase('inject');
  expect(h.shown).toEqual(['干活']);
  h.emit({ kind: 'turn.end', data: { outcome: 'ok' } });
  await expect.poll(() => h.shown).toEqual(['干活', AUTO_CONTINUE_TEXT]);
  await expect.poll(() => h.ends).toHaveLength(1);
  await expect.poll(() => h.main.canReset()).toBe(true);
  expect(h.ends).toHaveLength(1);
});

it('有后台委派时手动压缩：照常收尾回空闲，可以再压一次', async () => {
  const jobs = new DelegateJobs({ sessionId: 's' });
  vi.spyOn(jobs, 'list').mockReturnValue([{ conversationId: 'job', description: '调研', state: 'running', background: true }] as never);
  const h = await open({ claude: true, jobs });
  for (const times of [1, 2]) {
    h.main.send('/compact', config);
    await expect.poll(() => h.ends).toHaveLength(times);
    expect(h.compact).toHaveBeenCalledTimes(times);
    expect(h.main.status).toBe('idle');
    expect(h.progress.at(-1)?.phase).toBe('done');
  }
  expect(h.main.waitingDetail(true)?.delegates).toBe(1);
});

it('模型请求后用户又手动压缩：只压一次，两份重点都带上', async () => {
  const h = await open();
  h.f.script([{ kind: 'gate', id: 'turn' }]);
  h.main.send('干活', config);
  await expect.poll(h.asked).toHaveLength(1);
  h.main.requestCompaction('模型重点');
  h.main.send('/compact 用户重点', config);
  await expect.poll(h.record).toMatchObject({ focus: '模型重点', userFocus: '用户重点' });
  h.f.release('turn');
  await expect.poll(() => h.shown).toEqual(['干活', AUTO_CONTINUE_TEXT]);
  expect(h.focuses).toEqual(['模型重点 用户重点']);
  expect(h.asked().at(-1)).toContain('【接力重点】\n模型重点\n用户重点');
});

it('排空时保留压缩请求，解除后接着压缩并续接', async () => {
  const h = await open();
  h.f.script([{ kind: 'gate', id: 'turn' }]);
  h.main.send('干活', config);
  await expect.poll(h.asked).toHaveLength(1);
  h.main.requestCompaction('原重点');
  h.drain.setDraining(true, 'account');
  h.f.release('turn');
  await expect.poll(() => h.ends).toHaveLength(1);
  expect(h.compact).not.toHaveBeenCalled();
  expect(h.record()).toMatchObject({ origin: 'request', focus: '原重点' });
  h.drain.setDraining(false);
  await expect.poll(() => h.shown).toEqual(['干活', AUTO_CONTINUE_TEXT]);
  expect(h.focuses).toEqual(['原重点']);
});
