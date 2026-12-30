import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { notifySession } from '../../session/coordinator/notice.js';
import { openObservability } from '../../observability/host.js';
import { Session } from '../runtime/session.js';
import { seedBlockedHead } from '../testing/blockedHead.js';
import { currentStartSignal } from '../runtime/startAttempt.js';
import { HttpError } from '../../workspaces.js';
import { ClaudeSession } from '../adapters/claude/session.js';
import { fault } from '../contract.js';
import type { LocalMainEngine } from './mainEngine.js';
import { getProxyReadiness, setProxyReadiness } from '../../proxy/runtime.js';
import { CONFIG, crashFixture, SID, until, untilTurn, type CrashFixtureOptions } from './crashFixture.js';

const key = '11111111-1111-4111-8111-111111111111';
const original = getProxyReadiness();

it('配置淘汰且无进程时，目录、实际发送和恢复使用同一历史模型', async () => {
  const { h } = setup();
  const m = h.manager;
  const id = 'aaaaaaaa-1111-4111-8111-111111111111';
  const model = 'claude-sonnet-5-5-20260101';
  vi.spyOn(m['sessions'], 'historyModel').mockResolvedValue(model);
  const port = m as unknown as { defaultFallbackConfig: typeof m['defaultFallbackConfig']; sendInternal: typeof m['sendInternal'] };
  vi.spyOn(port, 'defaultFallbackConfig').mockReturnValue({ model: 'opus', effort: 'medium' });
  const submit = vi.spyOn(port, 'sendInternal').mockResolvedValue({ duplicate: true, messageId: key });
  await m['send']({ send() {} }, { t: 'send', sessionId: id, cwd: h.cwd, text: '继续', isNew: false, id: key });
  expect(submit.mock.calls[0]?.[3]).toEqual({ model: 'sonnet', effort: 'medium' });
  expect(await m['resolveConfig'](id, h.cwd)).toEqual(m.effectiveConfig(id, model));
  h.sessionStore.setConfig(id, { model: 'haiku', effort: 'low' });
  expect(m.effectiveConfig(id, model).model).toBe('haiku');
});
let fixture: ReturnType<typeof crashFixture>;
afterEach(async () => {
  setProxyReadiness(original);
  await fixture.dispose();
  vi.unstubAllEnvs();
});

function setup(options?: CrashFixtureOptions) {
  const f = fixture = crashFixture('claude', undefined, options);
  const h = f.boot(undefined, { manualMailbox: true });
  const accountId = options?.accounts?.[0]?.id ?? 'a';
  h.bindAccount(SID, accountId);
  const { host, start } = h.mainMailbox;
  const box = h.dual.local.mailbox;
  const accept = (text = '首条', messageId = key) => box.accept({ sessionId: SID, messageId, text, mode: 'later',
    config: CONFIG, opening: { engine: 'claude', machine: 'local', accountId, cwd: h.cwd, isNew: true } });
  return { f, h, box, host, accept, start };
}

it('复用旧 Claude 会话的定时任务按运行编号受理，忽略任务携带的模型和强度', async () => {
  const { h, accept } = setup();
  await accept();
  h.manager['cwdOf'].set(SID, h.cwd);
  h.sessionStore.setConfig(SID, { model: 'haiku', effort: 'low' });
  const send = vi.spyOn(h.manager as unknown as { sendInternal: typeof h.manager['sendInternal'] }, 'sendInternal')
    .mockResolvedValue({ messageId: second, duplicate: false });
  const request = { sessionId: SID, runId: second, text: '运行', signal: new AbortController().signal, model: 'opus', effort: 'high' };
  const result = await h.manager.entries.scheduled(request);
  expect(result.state).toBe('sent');
  if (result.state === 'sent') result.release();
  expect(send).toHaveBeenCalledWith(SID, h.cwd, '运行', { model: 'haiku', effort: 'low' },
    expect.objectContaining({ msgId: second, preserveBinding: true }));
});

it('生产主会话按回合号串起受理、首输出、工具、停止与结束，不记录会话号', async () => {
  const { h, f, start, accept } = setup();
  const observation = await openObservability();
  try {
    const sink = vi.spyOn(observation.sink, 'tryRecord');
    h.manager.createDraft('aaaaaaaa-1111-4111-8111-111111111111', h.cwd, CONFIG);
    expect(sink.mock.calls.find(([r]) => r.name === 'session.create')?.[0].ids).toEqual({ operationId: expect.any(String) });
    await accept('HOLD');
    await start();
    await until(() => f.received().length && h.manager.isSessionRunning(SID));
    const session = h.dual.local.registry.peekLocal(SID)!;
    const turnId = session.state().turn!.turnId;
    const records = () => sink.mock.calls.map(([record]) => record).filter(record => record.ids?.turnId === turnId);
    await h.manager['subscribe']({ send() {} }, SID);
    const driver = session.live as ClaudeSession;
    driver['reverse']('request1', { subtype: 'mcp_message', server_name: 'cosyee', tool_use_id: 'use1',
      message: { id: 'rpc1', method: 'tools/call', params: { name: 'record_decision', arguments: { text: '测试' } } } });
    await until(() => records().some(r => r.name === 'tool.execute'));
    h.manager.interruptSession(SID);
    await until(() => records().some(r => r.name === 'runtime.terminated'));
    const rows = records();
    expect(rows.map(r => r.name)).toEqual(expect.arrayContaining(['runtime.accept', 'experience.firstOutput',
      'session.switch', 'tool.execute', 'runtime.cancelAccepted', 'runtime.terminated']));
    const op = rows.find(r => r.name === 'runtime.accept')!.ids!.operationId;
    expect(op).toBeTruthy();
    for (const r of rows) {
      expect(r.ids).toEqual({ operationId: expect.any(String), turnId });
      expect(JSON.stringify(r)).not.toContain(SID);
      if (r.name === 'experience.firstOutput' || r.name === 'runtime.terminated') expect(r.ids!.operationId).toBe(op);
    }
  } finally { await observation.close(); }
});

it('关闸时首条已落库，开闸后走正常登记、配置和同一批次的开轮确认', async () => {
  const { f, h, box, host, accept, start } = setup();
  expect(box.gateClosed).toBe(true);
  await accept();
  expect(box.queue(SID)).toMatchObject([{ text: '首条' }]);
  expect(h.store.get(SID)).toBeUndefined();
  expect(h.dual.hasOwner(SID)).toBe(false);
  const reserve = vi.spyOn(h.store.receipts, 'reserve');
  const confirm = vi.spyOn(h.store.receipts, 'confirm');
  await start();
  await box.whenIdle(SID);
  expect(host.onDeliveryDeferred).not.toHaveBeenCalled();
  await until(() => f.received().length > 0);
  expect(f.received()).toEqual(['首条']);
  expect(f.starts()).toMatchObject([{ resume: false, model: CONFIG.model }]);
  expect(reserve).toHaveBeenCalledTimes(1);
  await untilTurn(h, 'idle', key, '未结清');
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(h.store.receipts.settledBy(SID, key, reserve.mock.calls[0]![1])).toBe(true);
  expect(box.opening(SID)).toBeUndefined();
  expect(box.queue(SID)).toEqual([]);
  expect(host.onQueueChange).toHaveBeenCalledWith(SID);
  expect(host.onDeliveryUnknown).not.toHaveBeenCalled();
});

it.each(['撤回', '换号'])('等代理时%s，原件没有预留，也不会交给新账号', async action => {
  const { f, h, box, host, accept, start } = setup();
  await start();
  setProxyReadiness({ state: 'connecting', since: Date.now() });
  await accept();
  expect(box.queue(SID)).toHaveLength(1);
  expect(h.store.receipts.hasPending(SID)).toBe(false);
  if (action === '撤回') {
    expect(await box.cancel(SID, key)).toEqual({ ok: true, text: '首条' });
    expect(host.onQueueEmpty).toHaveBeenCalledWith(SID);
  } else h.bindAccount(SID, 'b');
  setProxyReadiness(original);
  await box.whenIdle(SID);
  expect(f.starts()).toEqual([]);
  expect(h.dual.hasOwner(SID)).toBe(false);
  expect(f.received()).toEqual([]);
  if (action === '换号') {
    expect(host.onDeliveryDeferred).toHaveBeenCalledOnce();
    expect(box.queue(SID)).toHaveLength(1);
    expect(box.sessionError(SID)).toContain('已变更');
  }
});

it('等待旧实例退出时仍可撤回，不重新启动', async () => {
  const { f, h, host, box, accept, start } = setup();
  await start();
  const old = host.create(SID, { engine: 'claude', accountId: 'a', machine: 'local', cwd: h.cwd, isNew: true }, CONFIG);
  const closed = old.whenClosed();
  const wait = vi.spyOn(old, 'whenClosed');
  old.shutdown();
  await accept();
  expect(wait).toHaveBeenCalled();
  expect(await box.cancel(SID, key)).toMatchObject({ ok: true });
  await closed;
  await box.whenIdle(SID);
  expect(f.starts()).toEqual([]);
  expect(f.received()).toEqual([]);
});

it('撤回冷会话的暂扣队首，后面的普通消息不靠预热即可发送', async () => {
  const { f, h, box, accept, start } = setup();
  await accept();
  const head = h.store.pending(SID)[0]!;
  h.store.updatePending(SID, head, { ...head, heldReason: 'restart', state: 'held', meta: { ...head.meta, holdReasons: ['imported'] } });
  await box.accept({ sessionId: SID, messageId: '33333333-3333-4333-8333-333333333333', text: '后续', mode: 'later', source: 'peer', config: CONFIG });
  await start();
  expect(h.dual.hasOwner(SID)).toBe(false);
  expect(await box.cancel(SID, key)).toMatchObject({ ok: true });
  await box.whenIdle(SID);
  await until(() => f.received().length > 0);
  expect(f.received()).toEqual(['后续']);
});

it('主会话换目录后保留的原件只报一次，撤回前不投递后项', async () => {
  const { f, h, box, host, start } = setup();
  const account = { machine: 'local', type: 'claude', accountId: 'a' } as const;
  const cwd = h.cwd + '-old';
  h.store.save({ sessionId: SID, kind: 'chat', account, cwd, model: CONFIG.model,
    revision: 0, createdAt: 1, lastActiveAt: 1 });
  await box.accept({ sessionId: SID, messageId: key, text: '原件', mode: 'later', config: CONFIG });
  h.store.receipts.retainUnsent(SID, h.store.pending(SID), JSON.stringify([JSON.stringify(['local', 'claude', 'a']), cwd]));
  h.store.save({ ...h.store.get(SID)!, cwd: h.cwd, revision: 1 });
  await box.accept({ sessionId: SID, messageId: '33333333-3333-4333-8333-333333333333', text: '后续', mode: 'later', config: CONFIG });
  await start();
  await box.whenIdle(SID);
  expect(box.entries(SID)[0]?.error).toMatch(/变更/);
  box.wakeHead(SID);
  await box.whenIdle(SID);
  expect(host.onDeliveryDeferred).toHaveBeenCalledOnce();
  expect(box.entries(SID)[0]?.error).toMatch(/变更/);
  expect(f.received()).toEqual([]);
  const copy = f.crash();
  await h.close();
  const next = f.boot(copy, { manualMailbox: true });
  next.bindAccount(SID, 'a');
  const reopened = next.dual.local.mailbox;
  await next.mainMailbox.start();
  await reopened.whenIdle(SID);
  expect(reopened.entries(SID)[0]?.error).toMatch(/变更/);
  expect(next.mainMailbox.host.onDeliveryDeferred).toHaveBeenCalledOnce();
  expect(f.received()).toEqual([]);
  expect(await reopened.cancel(SID, key)).toMatchObject({ ok: true, text: '原件' });
  await reopened.whenIdle(SID);
  await until(() => f.received().length > 0);
  expect(f.received()).toEqual(['后续']);
});

const second = '33333333-3333-4333-8333-333333333333';

it.each([
  ['inputs'], ['sessions'], ['operations'], ['inputs', 'handoff'], ['inputs', 'switch'],
] as const)('启动隔离 %s 损坏的会话（未完成流程 %s），保留原记录，其他会话照常投递', async (table, flow?: 'handoff' | 'switch') => {
  const { f, h, box, accept, start } = setup();
  await accept();
  h.stops.set(SID, { kind: 'transient', reason: '已停止', cwd: h.cwd, attempts: 1, state: 'stopped', at: Date.now() });
  h.bindAccount(second, 'a');
  await box.accept({ sessionId: second, messageId: key, text: '正常', mode: 'later', config: CONFIG,
    opening: { engine: 'claude', machine: 'local', accountId: 'a', cwd: h.cwd, isNew: true } });
  const db = h.store['db'];
  if (table === 'inputs') {
    await accept('保留后项', second);
    db.prepare('UPDATE inputs SET item=? WHERE s=? AND id=?').run('{broken', SID, key);
  }
  if (table === 'sessions') db.prepare('INSERT INTO sessions(id,data,version) VALUES(?,?,1)').run(SID, '{broken');
  if (table === 'operations') db.prepare('INSERT INTO operations(s,kind,id,step,data) VALUES(?,?,?,?,?)').run(SID, 'handoff', key, 'writing', '{broken');
  if (flow) h.store.intent(SID, flow, 'preparing', { from: 'a', target: 'b', cwd: h.cwd });
  await expect(start()).resolves.toBeUndefined();
  expect(box.isIsolated(SID)).toBe(true);
  expect(box.isIsolated(second)).toBe(false);
  await until(() => f.received().includes('正常'));
  expect(f.received()).toEqual(['正常']);
  expect(h.stop?.state).toBe('stopped');
  expect(box.sessionError(SID)).toMatch(/损坏/);
  expect(box.hasOutstanding(SID)).toBe(true);
  expect(box.queue(SID).map(item => item.text)).toEqual(table === 'inputs' ? ['保留后项'] : ['首条']);
  expect(h.store.hasExternalInput(SID)).toBe(false);
  const raw = table === 'inputs' ? 'SELECT item AS raw FROM inputs WHERE s=? ORDER BY rowid LIMIT 1' : table === 'sessions'
    ? 'SELECT data AS raw FROM sessions WHERE id=?' : 'SELECT data AS raw FROM operations WHERE s=?';
  expect(db.prepare(raw).get(SID)?.raw).toBe('{broken');
});

it('重启后普通消息错峰，只有导入暂扣的不占名额，用户可提前放行', async () => {
  const { h, box, start } = setup();
  const ids = [key, SID, second];
  for (const id of ids) {
    h.bindAccount(id, 'a');
    await box.accept({ sessionId: id, messageId: key, text: id, mode: 'later', source: 'peer', config: CONFIG,
      opening: { engine: 'claude', machine: 'local', accountId: 'a', cwd: h.cwd, isNew: true } });
  }
  const head = h.store.pending(key)[0]!;
  h.store.updatePending(key, head, { ...head, heldReason: 'restart', state: 'held', meta: { ...head.meta, holdReasons: ['imported'] } });
  const allow = vi.spyOn(box, 'allowSession');
  await start();
  const delayed = [SID, second].filter(id => h.manager.coordinator.recovery['pendingResume'].has(id));
  expect(delayed).toHaveLength(1);
  const id = delayed[0]!;
  expect(h.dual.hasOwner(id)).toBe(false);
  expect(h.manager.coordinator.recovery['pendingResume'].has(key)).toBe(false);
  await h.manager['sendInternal'](id, h.cwd, '用户提前发', CONFIG, { msgId: second });
  await box.whenIdle(id);
  expect(h.dual.hasOwner(id)).toBe(true);
  await until(() => allow.mock.calls.some(([sid, route]) => sid === id && route === 'staggered'), '原错峰回调未到达');
  const late = allow.mock.calls.findIndex(([sid, route]) => sid === id && route === 'staggered');
  expect(allow.mock.results[late].value).toBe(false); // 用户已放行，旧路由不能唤醒第二次。
  expect(h.store.legacyDecision(id)).toBeUndefined();
});

it.each(['跨机', '会话间'])('%s重放先查永久受理记录，不校验新默认引擎或覆盖配置', async kind => {
  const { h, f, accept } = setup();
  await accept('原件');
  h.sessionStore.setConfig(SID, CONFIG);
  h.stops.set(SID, { kind: 'fatal', reason: '暂停', attempts: 0, state: 'stopped', at: Date.now() });
  await h.state.idle();
  const copy = f.crash();
  await h.close();
  const n = f.boot(copy, { manualMailbox: true });
  n.bindAccount(SID, 'a');
  await n.mainMailbox.start();
  const changed = { ...CONFIG, engine: 'codex' as const };
  const config = vi.spyOn(n.sessionStore, 'setConfig');
  const replay = (msgId: string) => kind === '跨机'
    ? n.manager.entries.peer({ sessionId: SID, text: '重放', msgId, cwd: n.cwd, config: changed, isNew: true,
        peer: { machine: 'remote', sessionId: key, title: '来源' } })
    : n.manager.entries.session({ toId: SID, msgId, text: '重放', mode: 'later', createCwd: n.cwd,
        handoffFrom: second, handoff: { engine: 'claude', account: '不存在', model: 'sonnet' } });
  await replay(key);
  expect(config).not.toHaveBeenCalled();
  await until(() => f.received().length === 1);
  await replay(key);
  await n.dual.local.mailbox.whenIdle(SID);
  expect(f.received()).toEqual(['原件']);
  expect(n.sessionStore.configOf(SID)).toEqual(CONFIG);
  if (kind === '跨机') await expect(replay(second)).rejects.toThrow();
  await n.manager.shutdown();
  await expect(replay(key)).rejects.toThrow('关闭');
});

it.each(['跨机', '会话间'])('%s重放时账号不可用，已受理的原件可见，新编号拒绝', async kind => {
  const { h, f, box, accept, start } = setup();
  await accept();
  vi.spyOn(h.manager['accounts']!, 'resolve').mockImplementation(() => { throw new Error('账号不可用'); });
  await start();
  const replay = (msgId: string) => kind === '跨机'
    ? h.manager.entries.peer({ sessionId: SID, text: '重放', msgId, cwd: h.cwd, config: CONFIG, isNew: true,
        peer: { machine: 'remote', sessionId: key, title: '来源' } })
    : h.manager.entries.session({ toId: SID, msgId, text: '重放', mode: 'later' });
  await replay(key);
  await expect(replay(second)).rejects.toThrow();
  await box.whenIdle(SID);
  expect(box.queue(SID)).toMatchObject([{ id: key, text: '首条' }]);
  expect(box.sessionError(SID)).toBeTruthy();
  expect(f.received()).toEqual([]);
});

it.each([true, false])('无实例时全局和单会话排空不互解，先撤全局=%s', async globalFirst => {
  const { h, box, start, accept, f } = setup();
  await start();
  await h.manager.coordinator.drainSession(SID, { reason: 'account' });
  h.manager.coordinator.setHoldForRestart(true);
  await accept();
  expect(box.holdReasons(SID)).toEqual(expect.arrayContaining(['restart', 'switch']));
  if (globalFirst) h.manager.coordinator.setHoldForRestart(false);
  else h.manager.coordinator.cancelSessionDrain(SID);
  await box.whenIdle(SID);
  expect(box.holdReasons(SID)).toContain('restart');
  expect(f.starts()).toEqual([]);
  if (globalFirst) h.manager.coordinator.cancelSessionDrain(SID);
  else h.manager.coordinator.setHoldForRestart(false);
  await box.whenIdle(SID);
  expect(box.holdReasons(SID)).toEqual([]);
  await until(() => f.received().length === 1);
});

it('关停取消等待代理的准备，不等代理上线，不预留原件', async () => {
  const { h, box, start, accept, f } = setup();
  await start();
  setProxyReadiness({ state: 'connecting', since: Date.now() });
  await accept();
  await h.manager.shutdown();
  await box.whenIdle(SID);
  expect(h.store.receipts.hasPending(SID)).toBe(false);
  expect(box.queue(SID)).toHaveLength(1);
  expect(f.starts()).toEqual([]);
}, 4000);

it.each(['跨机', '会话间', '定时', '内部通知'])('重启后有停止记录，%s受理后能继续投递', async kind => {
  const { f, h, accept } = setup();
  await accept('已有消息');
  h.stops.set(SID, { kind: 'transient', reason: '已停止', cwd: h.cwd, attempts: 1, state: 'stopped', at: Date.now() });
  await h.state.idle();
  const copy = f.crash();
  await h.close();
  const n = f.boot(copy, { manualMailbox: true });
  n.bindAccount(SID, 'a');
  const box = n.dual.local.mailbox;
  await n.mainMailbox.start();
  expect(n.stop?.state).toBe('stopped');
  expect(n.dual.hasOwner(SID)).toBe(false);
  const p = { sessionId: SID, text: kind, msgId: second };
  if (kind === '跨机') await n.manager.entries.peer({ ...p, config: CONFIG, cwd: n.cwd, isNew: false,
    peer: { machine: 'remote', sessionId: key, title: '来源' } });
  if (kind === '会话间') expect(await n.manager.entries.session({ ...p, toId: SID, mode: 'later' })).toBe('ok');
  if (kind === '定时') {
    const sent = await n.manager.entries.scheduled({ ...p, runId: second, signal: new AbortController().signal });
    expect(sent.state).toBe('sent');
    if (sent.state === 'sent') sent.release();
  }
  if (kind === '内部通知') expect(await notifySession(n.manager.coordinator, SID, kind, 'restart:1', 'restart')).toBe(true);
  await box.whenIdle(SID);
  expect(n.dual.hasOwner(SID)).toBe(true);
  await until(() => f.received().some(text => text.includes(kind)));
  expect(f.received().join('\n')).toContain('已有消息');
});

function staleCard(kind: 'question' | 'plan' = 'question') {
  const state = setup();
  const { h } = state;
  const prompt = kind === 'question'
    ? { id: key, kind, createdAt: 1, input: { questions: [{ question: '选择' }] } }
    : { id: key, kind, createdAt: 1, input: { plan: '计划' } };
  h.promptStore.write(SID, { prompts: [prompt], notes: [] });
  const results: boolean[] = [];
  const reply = () => h.manager.handle({ send(m: { t: string; ok: boolean }) {
    if (m.t === 'prompt.reply.result') results.push(m.ok);
  } } as never, { t: 'prompt.reply', sessionId: SID, id: key, reply: { kind: 'skip' } });
  return { ...state, results, reply };
}

it('两个窗口同时答复旧问答卡只受理一次，受理失败可再答', async () => {
  const { box, results, reply } = staleCard();
  const accept = vi.spyOn(box, 'accept').mockRejectedValueOnce(new Error('写入失败'));
  reply();
  await until(() => results.length === 1);
  expect(results).toEqual([false]);
  reply();
  reply();
  await until(() => results.length === 3);
  expect(accept).toHaveBeenCalledTimes(2);
  expect(results.filter(Boolean)).toHaveLength(1);
  expect(box.queue(SID)).toHaveLength(1);
});

it('启动失败不丢已受理的旧卡答复，重试启动后能送达', async () => {
  const { h, box, start, reply, results, f } = staleCard();
  let fail!: (e: Error) => void;
  vi.spyOn(box, 'startup').mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
  const startup = start();
  await until(() => fail);
  reply();
  await until(() => !h.promptStore.read(SID).prompts.length);
  fail(new Error('启动失败'));
  await expect(startup).rejects.toThrow('启动失败');
  await new Promise(resolve => setImmediate(resolve));
  expect(results).toEqual([true]);
  await start();
  await until(() => f.received().length === 1);
});

async function idleHost() {
  const state = setup();
  await state.start();
  await state.accept();
  await untilTurn(state.h, 'idle', key, '首轮未结束');
  const manager = state.h.manager;
  const runner = manager['runners'].get(SID)!;
  return { ...state, manager, runner };
}

it.each(['switch', 'handoff', 'compact', 'switch+imported'] as const)('流程扣 %s 已落库、意图未写时断电，只撤无主的流程扣', async mode => {
  const { h, f, box } = await idleHost();
  const reason = mode === 'switch+imported' ? 'switch' : mode;
  box.applyHoldSync(SID, reason);
  await box.accept({ sessionId: SID, messageId: second, text: '旧消息', mode: 'later', config: CONFIG });
  if (mode === 'switch+imported') {
    const item = h.store.pending(SID, true)[0]!;
    h.store.updatePending(SID, item, { ...item, meta: { ...item.meta, holdReasons: ['switch', 'restart', 'imported'] } });
  }
  await h.state.idle();
  const copy = f.crash();
  await h.close();
  f.clear();
  const n = f.boot(copy, { manualMailbox: true });
  const next = n.dual.local.mailbox;
  expect(n.store.intents(reason, SID)).toEqual([]);
  expect(n.stop?.quotaCompact).toBeUndefined();
  expect(next.holdReasons(SID)).toContain(reason);
  await n.manager.coordinator.recovery.openMailbox();
  expect(next.holdReasons(SID)).toEqual(mode === 'switch+imported' ? ['restart', 'imported'] : []);
  await n.mainMailbox.start();
  if (mode === 'switch+imported') {
    await next.whenIdle(SID);
    expect(next.messageState(SID, second)).toBe('held');
    expect(f.received()).toEqual([]);
  } else await untilTurn(n, 'idle', second, '旧消息未自动投递');
  const third = n.send('新消息');
  await untilTurn(n, 'idle', third, '新消息未投递');
  expect(f.received()).toEqual(['旧消息', '新消息']);
  expect(next.queue(SID)).toEqual([]);
});

it.each(['原绑定', '换绑'] as const)('排空时受理的新会话只有 opening，重启许可限原绑定：%s', async action => {
  const { h, f, start, box } = setup({ accounts: [{ id: 'a', label: 'A', placement: 'host' }, { id: 'b', label: 'B', placement: 'host' }] });
  await start();
  h.manager.coordinator.setHoldForRestart(true);
  await h.manager['sendInternal'](SID, h.cwd, '重启首条', CONFIG, { msgId: key, isNew: true });
  expect(box.holdReasons(SID)).toEqual(['restart']);
  expect(h.store.get(SID)).toBeUndefined();
  await h.state.idle();
  const copy = f.crash();
  await h.close();
  const n = f.boot(copy, { manualMailbox: true });
  const next = n.dual.local.mailbox;
  const create = vi.spyOn(n.mainMailbox.host, 'create');
  await n.manager.coordinator.recovery.openMailbox();
  expect(n.store.get(SID)).toBeUndefined();
  expect(next.opening(SID)).toMatchObject({ accountId: 'a', isNew: true });
  expect(n.manager.coordinator.recovery['startupPermits'].has(SID)).toBe(true);
  if (action === '换绑') n.bindAccount(SID, 'b');
  await n.mainMailbox.start();
  await until(() => !n.manager.coordinator.recovery['pendingResume'].has(SID));
  await next.whenIdle(SID);
  if (action === '换绑') {
    expect(next.holdReasons(SID)).toEqual(['restart']);
    expect(next.messageState(SID, key)).toBe('held');
    expect(create).not.toHaveBeenCalled();
    expect(f.received()).toEqual([]);
    return;
  }
  await untilTurn(n, 'idle', key, '排空首条未自动投递');
  expect(create).toHaveBeenCalledOnce();
  expect(create.mock.calls[0]![1]).toMatchObject({ isNew: true, accountId: 'a' });
  expect(f.received()).toEqual(['重启首条']);
  expect(next.messageState(SID, key)).toBe('confirmed');
  expect(next.opening(SID)).toBeUndefined();
});

it.each([
  [false, true, '重启时'], [true, true, '重启时'],
  [false, true, '兑现前'], [true, false, '兑现前'],
  [false, false, '兑现后'], [true, true, '兑现后'], [false, true, '换绑'], [true, false, '换绑'],
] as const)('重启首条：有行=%s，已记环境扣=%s，%s就绪', async (row, recorded, when) => {
  const { h, f, box, start, accept } = setup({ accounts: [
    { id: 'a', label: 'A', placement: 'vm', namespaceId: 'ns-a' }, { id: 'b', label: 'B', placement: 'host' },
  ] });
  await start();
  h.manager.coordinator.setHoldForRestart(true);
  if (row) h.store.save({ sessionId: SID, kind: 'chat', account: { machine: 'local', type: 'claude', accountId: 'a' },
    cwd: h.cwd, model: CONFIG.model, revision: 0, createdAt: 1, lastActiveAt: 1 });
  box.applyHoldSync(SID, 'restart');
  if (recorded) box.applyHoldSync(SID, 'env');
  await accept();
  expect(h.store.pending(SID, true)[0]?.meta?.holdReasons).toEqual(recorded ? ['env', 'restart'] : ['restart']);
  await h.state.idle();
  const copy = f.crash();
  await h.close();
  const vm = f.vm!;
  vm.setState(when === '重启时' ? 'running' : 'starting');
  const n = f.boot(copy, { manualMailbox: true });
  const next = n.dual.local.mailbox;
  const reserve = vi.spyOn(n.store.receipts, 'reserve');
  await n.manager.coordinator.recovery.openMailbox();
  expect(!!n.store.get(SID)).toBe(row);
  expect(n.manager.coordinator.recovery['startupPermits'].has(SID)).toBe(true);
  if (when !== '重启时') expect(next.queue(SID)).toMatchObject([{ held: 'env' }]);
  if (when === '兑现前') vm.setState('running');
  if (when === '换绑') n.bindAccount(SID, 'b');
  expect(reserve).not.toHaveBeenCalled();
  await n.mainMailbox.start();
  await until(() => !n.manager.coordinator.recovery['pendingResume'].has(SID));
  if (when === '兑现后') {
    expect(next.holdReasons(SID)).toEqual(['env']);
    expect(n.store.pending(SID, true)[0]?.meta?.holdReasons).toEqual(['env']);
    expect(next.queue(SID)).toMatchObject([{ held: 'env' }]);
    expect(reserve).not.toHaveBeenCalled();
    expect(f.received()).toEqual([]);
  }
  vm.setState('running');
  await next.whenIdle(SID);
  if (when === '换绑') {
    expect(next.holdReasons(SID)).toEqual(['restart']);
    expect(reserve).not.toHaveBeenCalled();
    expect(f.received()).toEqual([]);
  } else {
    await untilTurn(n, 'idle', key, '环境就绪后首条未自动投递');
    expect(next.messageState(SID, key)).toBe('confirmed');
    expect(reserve).toHaveBeenCalledOnce();
    expect(f.received()).toEqual(['首条']);
  }
  expect(vm.startCount).toBe(0);
});

for (const reason of ['handoff', 'switch'] as const) {
  it.each(['用户发送', '跨会话发送', '新排空结束'])(`${reason} 开闸未接管时%s，收尾前不放行`, async action => {
    const { h, f, box } = await idleHost();
    const third = '99999999-9999-4999-8999-999999999999';
    box.applyHoldSync(SID, 'restart');
    box.applyHoldSync(SID, reason);
    await box.accept({ sessionId: SID, messageId: second, text: '旧队尾', mode: 'later', config: CONFIG });
    if (reason === 'handoff') h.store.intent(SID, reason, 'sending', { cwd: h.cwd, msgId: key, toId: third });
    else h.store.intent(SID, reason, 'preparing', { from: 'a', target: 'b' });
    await h.state.idle();
    const copy = f.crash();
    await h.close();
    f.clear();
    const n = f.boot(copy, { manualMailbox: true });
    const lane = n.dual.local.mailbox;
    n.manager.handoffs.mail = () => 'pending';
    await n.manager.coordinator.recovery.openMailbox();
    if (action === '用户发送') await n.manager['sendInternal'](SID, n.cwd, '新消息', CONFIG, { msgId: third });
    else if (action === '跨会话发送') await n.manager.entries.session({ toId: SID, text: '新消息', msgId: third, mode: 'later' });
    else {
      n.manager.coordinator.setHoldForRestart(true);
      n.manager.coordinator.setHoldForRestart(false);
    }
    await lane.whenIdle(SID);
    expect(lane.holdReasons(SID)).toEqual([reason, 'restart']);
    expect(f.received()).toEqual([]);
    await n.mainMailbox.start();
    expect(n.manager.coordinator.pendingFlows.has(SID)).toBe(false);
    expect(lane.holdReasons(SID)).toEqual(reason === 'handoff' ? ['handoff'] : []);
    if (reason === 'handoff') {
      await lane.whenIdle(SID);
      expect(lane.holdReasons(SID)).toContain('handoff');
      expect(f.received()).toEqual([]);
      await n.manager.handoffs.handoffDelivery(SID, key, third);
    }
    const extra = action !== '新排空结束';
    await until(() => f.received().length >= (extra ? 2 : 1), '接管结束未放行');
    await lane.whenIdle(SID);
    expect(lane.queue(SID)).toEqual([]);
    expect(f.received()).toEqual(extra ? ['旧队尾', '新消息'] : ['旧队尾']);
    expect(lane.holdReasons(SID)).toEqual([]);
  });
}

it.each(['handoff', 'switch'] as const)('断电时队列为空，%s 未接管前的首条新消息也要等收尾', async reason => {
  const { h, f } = await idleHost();
  const third = '99999999-9999-4999-8999-999999999999';
  if (reason === 'handoff') h.store.intent(SID, reason, 'sending', { cwd: h.cwd, msgId: key, toId: third });
  else h.store.intent(SID, reason, 'preparing', { from: 'a', target: 'b' });
  await h.state.idle();
  const copy = f.crash();
  await h.close();
  f.clear();
  const n = f.boot(copy, { manualMailbox: true });
  const lane = n.dual.local.mailbox;
  n.manager.handoffs.mail = () => 'pending';
  await n.manager.coordinator.recovery.openMailbox();
  await n.manager.entries.session({ toId: SID, text: '新消息', msgId: third, mode: 'later' });
  await lane.whenIdle(SID);
  expect(lane.holdReasons(SID)).toEqual([reason]);
  expect(f.received()).toEqual([]);
  await n.mainMailbox.start();
  if (reason === 'handoff') {
    await lane.whenIdle(SID);
    expect(f.received()).toEqual([]);
    await n.manager.handoffs.handoffDelivery(SID, key, third);
  }
  await untilTurn(n, 'idle', third, '收尾后未放行');
  expect(f.received()).toEqual(['新消息']);
  expect(lane.holdReasons(SID)).toEqual([]);
});

it('换号意图与现在的账号都对不上时，不再扣住消息', async () => {
  const { h, f, box } = await idleHost();
  await box.accept({ sessionId: SID, messageId: second, text: '旧队尾', mode: 'later', config: CONFIG, external: true });
  await until(() => f.received().length === 1);
  await box.whenIdle(SID);
  h.store.intent(SID, 'switch', 'preparing', { from: 'x', target: 'y' });
  await h.state.idle();
  const copy = f.crash();
  await h.close();
  f.clear();
  const n = f.boot(copy, { manualMailbox: true });
  await n.manager.coordinator.recovery.openMailbox();
  expect(n.dual.local.mailbox.holdReasons(SID)).toEqual(['switch']);
  await n.mainMailbox.start();
  expect(n.dual.local.mailbox.holdReasons(SID)).toEqual([]);
});

function expectCompactTail(f: ReturnType<typeof crashFixture>, uuid: string, text: string) {
  const file = path.join(f.cwd, '.cosyee', 'notes', SID, 'notes.md');
  const hint = `【本会话纪要】仅在接手时先读完核心纪要，包括未整理的追加，长文件分段读完。结合最近有效对话和在办任务继续，不要重复委派进行中的工作。用户最新明确要求和决定优先于旧纪要，执行结果以核实后的状态为准。需要依据时按权限查阅同目录详情；应有的记录读不到，说明缺口并暂停依赖它的操作，不猜测、不跨任务查找。核心原件：${file}`;
  const received = f.inputs().filter(t => t.user !== undefined);
  expect(received).toMatchObject([{ user: '/compact' }, { uuid, user: `${hint}\n\n${text}` }]);
  expect(received[0]?.uuid).not.toBe(uuid);
}

it.each(['排空', '交接'])('普通压缩恢复遇到%s，结束后接着压并放行队尾', async flow => {
  const { h, f, box } = await idleHost();
  const third = '99999999-9999-4999-8999-999999999999';
  box.applyHoldSync(SID, 'compact');
  await box.accept({ sessionId: SID, messageId: second, text: '压缩队尾', mode: 'later', config: CONFIG });
  h.store.writeCompaction(SID, { id: key, stage: 'compact', origin: 'manual', attempt: 1, resume: false, startedAt: 1 });
  if (flow === '交接') {
    box.applyHoldSync(SID, 'handoff');
    h.store.intent(SID, 'handoff', 'sending', { cwd: h.cwd, msgId: key, toId: third });
  }
  await h.state.idle();
  const copy = f.crash();
  await h.close();
  f.clear();
  const n = f.boot(copy, { manualMailbox: true });
  const lane = n.dual.local.mailbox;
  n.manager.handoffs.mail = () => 'pending';
  await n.manager.coordinator.recovery.openMailbox();
  if (flow === '排空') n.manager.coordinator.setHoldForRestart(true);
  await n.mainMailbox.start();
  await lane.whenIdle(SID);
  expect(n.manager['runners'].has(SID)).toBe(false);
  expect(f.received()).toEqual([]);
  if (flow === '排空') n.manager.coordinator.setHoldForRestart(false);
  else await n.manager.handoffs.handoffDelivery(SID, key, third);
  await until(() => f.received().includes('/compact'), '流程结束后没有接着压缩');
  const finish = vi.spyOn(lane, 'finishCompact');
  if (flow === '排空') finish.mockImplementationOnce(() => { throw Error('解扣事务回滚'); });
  try {
    f.release();
    await untilTurn(n, 'idle', second, '压缩完成未恢复队尾');
    expect(finish).toHaveBeenCalledTimes(flow === '排空' ? 2 : 1);
    expect(n.manager['compactFlows'].has(SID)).toBe(false);
  } finally { finish.mockRestore(); }
  expectCompactTail(f, second, '压缩队尾');
  expect(lane.holdReasons(SID)).toEqual([]);
});

it('生产恢复端口只接管原绑定的独立压缩待办，重启后沿用原消息号', async () => {
  const { h, f } = await idleHost();
  const row = h.store.get(SID)!;
  h.store.writeCompaction(SID, { id: key, stage: 'inject', origin: 'request', attempt: 1, resume: true, startedAt: 1,
    completedBinding: { engine: row.account.type, accountId: row.account.accountId, nativeId: row.native!.id },
    work: { released: true, delivery: { kind: 'auto', messageId: second, state: 'unaccepted' } } });
  await h.state.idle();
  const copy = f.crash();
  await h.close();
  f.clear();
  const n = f.boot(copy, { manualMailbox: true });
  const ports = n.manager.coordinator.recovery['p'];
  const admit = vi.spyOn(ports, 'admitCompactWork');
  await n.mainMailbox.start();
  await untilTurn(n, 'idle', second, '生产压缩待办未接管');
  expect(admit).toHaveReturnedWith(true);
  expect(admit).toHaveBeenCalledOnce();
  expect(n.store.readCompaction(SID)).toBeUndefined();
  expect(f.received()).toHaveLength(1);
});

it('解扣事务提交后队列通知和唤醒均抛错，仍只提交一次', async () => {
  const { box, h, accept } = setup();
  box.applyHoldSync(SID, 'compact');
  await accept();
  const notify = vi.spyOn(box as unknown as { onQueueChange(id: string): void }, 'onQueueChange')
    .mockImplementation(() => { throw Error('通知失败'); });
  const wake = vi.spyOn(box, 'wakeHead').mockImplementation(() => { throw Error('唤醒失败'); });
  try {
    expect(() => box.finishCompact(SID)).not.toThrow();
    expect(h.store.pending(SID, true)[0]?.meta?.holdReasons ?? []).not.toContain('compact');
    box.finishCompact(SID);
    expect(notify).toHaveBeenCalledOnce();
    expect(wake).toHaveBeenCalledOnce();
  } finally { notify.mockRestore(); wake.mockRestore(); }
});

it.each(['原登记', '待对账', '已受理', '拒绝接管', '无端口', '撤权', '新增在途', '排空', '替换记录', '同号变更', '已收尾', '自主', '额度'])(
  '仅剩压缩待办启动发现：%s，只申请原记录重新准入，不发消息', async change => {
    const { h, f } = await idleHost();
    const record = { id: key, stage: 'inject', origin: change === '自主' ? 'native' : change === '额度' ? 'quota' : 'request',
      attempt: 1, resume: true, startedAt: 1, ...(change === '已收尾' ? { terminalClaimed: true } : {}),
      work: { released: true, delivery: { kind: 'auto', messageId: second,
        state: change === '待对账' ? 'unknown' : change === '已受理' ? 'accepted' : 'unaccepted' } } };
    h.store.writeCompaction(SID, record);
    await h.state.idle();
    const copy = f.crash();
    await h.close();
    f.clear();
    const n = f.boot(copy, { manualMailbox: true });
    const c = n.manager.coordinator;
    const ports = c.recovery['p'];
    expect(n.dual.local.mailbox.pendingSessions()).not.toContain(SID);
    const acquire = vi.spyOn(ports, 'acquire');
    const admit = vi.fn(() => change !== '拒绝接管');
    if (change !== '无端口') ports.admitCompactWork = admit;
    else delete ports.admitCompactWork;
    vi.spyOn(n.sessionStore, 'configOf').mockReturnValue(null);
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const resolve = vi.fn(async () => { await wait; return CONFIG; });
    ports.resolveConfig = resolve;
    await n.mainMailbox.start();
    const skipped = ['已收尾', '自主', '额度', '无端口'].includes(change);
    if (!skipped) await until(() => resolve.mock.calls.length === 1);
    expect(admit).not.toHaveBeenCalled();
    if (change === '撤权') expect(c.recovery.cancelResume(SID)).toBe(true);
    if (change === '新增在途') n.store.start(SID, { turnId: 'old', startedAt: 1, startedBy: 'engine', messageIds: [] });
    if (change === '同号变更') n.store.writeCompaction(SID, { ...record, attempt: 2 });
    if (change === '替换记录') n.store.writeCompaction(SID, { ...record, id: second });
    if (change === '排空') c.setHoldForRestart(true);
    release();
    await new Promise<void>(done => setImmediate(done));
    if (change === '排空') {
      expect(admit).not.toHaveBeenCalled();
      c.setHoldForRestart(false);
      await until(() => admit.mock.calls.length === 1);
    }
    expect(resolve).toHaveBeenCalledTimes(skipped ? 0 : change === '排空' ? 2 : 1);
    if (['原登记', '待对账', '已受理', '拒绝接管', '排空'].includes(change)) {
      expect(admit.mock.calls).toEqual([[SID, key, n.cwd, CONFIG]]);
    } else expect(admit).not.toHaveBeenCalled();
    if (change === '新增在途') expect(n.store.hasInflight(SID, 'old')).toBe(true);
    expect(n.store.readCompaction(SID)).toEqual(change === '同号变更' ? { ...record, attempt: 2 } : change === '替换记录' ? { ...record, id: second } : record);
    expect(n.store.pending(SID)).toEqual([]);
    expect(acquire).not.toHaveBeenCalled();
    expect(f.received()).toEqual([]);
  });

it.each(['刚写 inject', '启动前已排空', '取消全局排空', '启动重试', '重试前替换', '重试时仍在解析'])(
  '仅压缩待办重新发现：%s，仍由原登记申请一次', async change => {
    const { h, f } = await idleHost();
    const record = { id: key, stage: 'inject', origin: 'manual', attempt: 1, resume: false, startedAt: 1,
      ...(change === '刚写 inject' ? {} : { work: { released: true } }) };
    h.store.writeCompaction(SID, record);
    await h.state.idle();
    const copy = f.crash();
    await h.close();
    f.clear();
    const n = f.boot(copy, { manualMailbox: true });
    const c = n.manager.coordinator;
    const r = c.recovery;
    const ports = r['p'];
    const admit = vi.fn(() => true);
    ports.admitCompactWork = admit;
    const acquire = vi.spyOn(ports, 'acquire');
    expect(n.dual.local.mailbox.pendingSessions()).not.toContain(SID);
    expect([...n.store.compactWorkSessions()]).toContain(SID);
    const held = change === '启动前已排空' || change === '取消全局排空';
    if (held) c.setHoldForRestart(true);
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(n.sessionStore, 'configOf').mockReturnValue(null);
    const resolve = vi.fn(async () => { await wait; return CONFIG; });
    ports.resolveConfig = resolve;
    if (change.includes('重试')) {
      // 占住首个错峰位置，启动末尾失败时应清 timer，但不能换掉原登记。
      if (change !== '重试时仍在解析') r['pendingResume'].set(second, setTimeout(() => {}, 60_000));
      vi.spyOn(r, 'reconcileGhostSessions').mockImplementationOnce(() => { throw new Error('启动末尾失败'); });
      await expect(r.startRecovery()).rejects.toThrow('启动末尾失败');
      expect(r.hasPendingResume(SID)).toBe(false);
      if (change === '重试前替换') n.store.writeCompaction(SID, { ...record, id: second });
    }
    await r.startRecovery();
    if (held) {
      expect(resolve).not.toHaveBeenCalled();
      if (change === '取消全局排空') c.cancelDrainSessions();
      else c.setHoldForRestart(false);
      expect(r.hasPendingResume(SID)).toBe(true);
    }
    release();
    if (change !== '重试前替换') await until(() => admit.mock.calls.length === 1);
    expect(resolve).toHaveBeenCalledTimes(change === '重试前替换' ? 0 : 1);
    expect(admit.mock.calls).toEqual(change === '重试前替换' ? [] : [[SID, key, n.cwd, CONFIG]]);
    expect(n.store.readCompaction(SID)).toEqual(change === '重试前替换' ? { ...record, id: second } : record);
    expect(acquire).not.toHaveBeenCalled();
    expect(f.received()).toEqual([]);
  });

it.each(['恢复之后', '恢复之前'])('普通压缩断电时没有队尾，新消息在%s打开会话，压缩完成后发出', async when => {
  const { h, f } = await idleHost();
  const third = '99999999-9999-4999-8999-999999999999';
  h.store.writeCompaction(SID, { id: key, stage: 'compact', origin: 'manual', attempt: 1, resume: false, startedAt: 1 });
  await h.state.idle();
  const copy = f.crash();
  await h.close();
  f.clear();
  const n = f.boot(copy, { manualMailbox: true });
  await n.manager.coordinator.recovery.openMailbox();
  await n.manager.entries.session({ toId: SID, text: '新消息', msgId: third, mode: 'later' });
  if (when === '恢复之前') await until(() => f.received().includes('/compact'));
  await n.mainMailbox.start();
  await until(() => f.received().includes('/compact'));
  f.release();
  await untilTurn(n, 'idle', third, '压缩完成后没有唤醒新消息');
  expectCompactTail(f, third, '新消息');
});

it('交接说明投递失败后重启：接管当场收尾并放行队尾', async () => {
  const { h, f, box } = await idleHost();
  box.applyHoldSync(SID, 'handoff');
  await box.accept({ sessionId: SID, messageId: second, text: '旧队尾', mode: 'later', config: CONFIG });
  h.store.intent(SID, 'handoff', 'sending', { cwd: h.cwd, msgId: key, toId: '99999999-9999-4999-8999-999999999999' });
  await h.state.idle();
  const copy = f.crash();
  await h.close();
  f.clear();
  const n = f.boot(copy, { manualMailbox: true });
  n.manager.handoffs.mail = () => ({ error: '目标会话创建失败' });
  await n.manager.coordinator.recovery.openMailbox();
  expect(n.dual.local.mailbox.holdReasons(SID)).toContain('handoff');
  await n.mainMailbox.start();
  await untilTurn(n, 'idle', second, '接管失败未放行');
  expect(n.dual.local.mailbox.holdReasons(SID)).toEqual([]);
  expect(f.received()).toEqual(['旧队尾']);
});

it('换号恢复失败保留意图，不留下待接管标记阻挡后续同步', async () => {
  const { h, f, box } = await idleHost();
  box.applyHoldSync(SID, 'switch');
  await box.accept({ sessionId: SID, messageId: second, text: '旧队尾', mode: 'later', config: CONFIG });
  h.store.intent(SID, 'switch', 'preparing', { from: 'a', target: 'b' });
  await h.state.idle();
  const copy = f.crash();
  await h.close();
  f.clear();
  const n = f.boot(copy, { manualMailbox: true });
  await n.manager.coordinator.recovery.openMailbox();
  vi.spyOn(n.sessionStore, 'bind').mockImplementationOnce(() => { throw new Error('模拟绑定失败'); });
  await n.mainMailbox.start();
  expect(n.store.intents('switch', SID)).toHaveLength(1);
  expect(n.manager.coordinator.pendingFlows.size).toBe(0);
  expect(n.dual.local.mailbox.holdReasons(SID)).toEqual(['switch']);
  n.manager.coordinator.setHoldForRestart(true);
  n.manager.coordinator.setHoldForRestart(false);
  await untilTurn(n, 'idle', second, '后续同步仍被阻挡');
  expect(f.received()).toEqual(['旧队尾']);
});

it('永久删除时撤销锁定后到达的待接管登记', async () => {
  const { h } = await idleHost();
  const purge = await h.manager.preparePurge([second]);
  try {
    h.manager.coordinator.pendingFlows.set(second, new Set(['switch']));
    purge.remove(second);
    expect(h.manager.coordinator.pendingFlows.has(second)).toBe(false);
  } finally { purge.release(); }
});

it.each(['排空', '交接', '提前解扣', '停止', '待答', '删除', '隔离', '不可用', '绑定不符', '会话更替', '记录替换', '占用中替换',
  '排空中拒绝', '空闲拒绝', '解扣前会话更替', '解扣前绑定更替'])(
  '普通压缩等历史模型时发生%s，只允许原会话原记录在空闲后恢复一次', async change => {
    const { h, f, box } = await idleHost();
    box.applyHoldSync(SID, 'compact');
    await box.accept({ sessionId: SID, messageId: second, text: '队尾', mode: 'later', config: CONFIG });
    const record = { id: key, stage: 'compact', origin: 'manual', attempt: 1, resume: false, startedAt: 1 } as const;
    h.store.writeCompaction(SID, record);
    await h.state.idle();
    const copy = f.crash();
    await h.close();
    f.clear();
    const n = f.boot(copy, { manualMailbox: true });
    const c = n.manager.coordinator;
    const ports = c.recovery['p'];
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(n.sessionStore, 'configOf').mockReturnValue(null);
    const resolve = vi.fn(async () => { await wait; return CONFIG; });
    if (change.endsWith('拒绝')) resolve.mockImplementationOnce(async () => { await wait; throw new Error('历史模型读取失败'); });
    ports.resolveConfig = resolve;
    const error = vi.spyOn(ports, 'error');
    const acquire = vi.spyOn(ports, 'acquire');
    await n.mainMailbox.start();
    await until(() => resolve.mock.calls.length === 1);
    const hold = (active: boolean) => {
      if (change !== '交接') return c.setHoldForRestart(active);
      if (active) n.manager['activeHandoffs'].set(SID, { info: { state: 'preparing' }, jobs: n.manager['jobsFor'](SID), cwd: n.cwd });
      else n.manager['activeHandoffs'].delete(SID);
      c.pauseHandoff(SID, active);
    };
    const occupied = ['排空', '交接', '占用中替换', '排空中拒绝', '解扣前会话更替', '解扣前绑定更替'].includes(change);
    if (occupied || change === '提前解扣') hold(true);
    if (change === '提前解扣') {
      hold(false);
      expect(c.recovery['pendingResume'].has(SID)).toBe(false);
    }
    if (change === '停止') n.stops.set(SID, { kind: 'fatal', reason: '已停止', attempts: 0, state: 'stopped', at: 1 });
    if (change === '待答') n.store.save({ ...n.store.get(SID)!, requests: [{ kind: 'question', requestId: 'q', at: 1, questions: [] }] });
    if (change === '删除') n.state.state.deleted[SID] = { cwd: n.cwd, title: 'test', deletedAt: 1 };
    if (change === '隔离') n.dual.local.mailbox.isolate(SID);
    if (change === '不可用') vi.spyOn(ports, 'unavailable').mockReturnValue(true);
    if (change === '绑定不符') vi.spyOn(ports, 'matches').mockReturnValue(false);
    const replaceSession = () => {
      const row = n.store.get(SID)!;
      vi.spyOn(n.store, 'get').mockReturnValue({ ...row, createdAt: row.createdAt + 1 });
    };
    if (change === '会话更替') replaceSession();
    if (change === '记录替换') n.store.writeCompaction(SID, { ...record, id: second });
    release();
    await new Promise<void>(done => setImmediate(done));
    if (occupied) {
      expect(acquire).not.toHaveBeenCalled();
      if (change === '占用中替换') n.store.writeCompaction(SID, { ...record, id: second });
      if (change === '解扣前会话更替') replaceSession();
      if (change === '解扣前绑定更替') {
        const binding = n.sessionStore.binding(SID);
        vi.spyOn(n.sessionStore, 'binding').mockReturnValue({ ...binding, accountId: 'b' });
      }
      hold(false);
    }
    if (change.endsWith('拒绝')) {
      expect(error).toHaveBeenCalledWith(SID, '历史模型读取失败');
      expect(resolve).toHaveBeenCalledOnce();
      expect(c.recovery['pendingResume'].has(SID)).toBe(occupied);
    }
    if (['排空', '交接', '提前解扣', '排空中拒绝'].includes(change)) {
      await until(() => f.received().includes('/compact'), '解扣后未恢复普通压缩');
      expect(resolve).toHaveBeenCalledTimes(occupied ? 2 : 1);
      expect(acquire).toHaveBeenCalledOnce();
      f.release();
      await untilTurn(n, 'idle', second, '压缩后未放行队尾');
      expectCompactTail(f, second, '队尾');
    } else {
      expect(c.recovery['pendingResume'].has(SID)).toBe(false);
      expect(acquire).not.toHaveBeenCalled();
      expect(resolve).toHaveBeenCalledOnce();
      expect(n.store.readCompaction(SID)).toMatchObject({ id: change.includes('替换') ? second : key });
      expect(f.received()).toEqual([]);
    }
  });

it.each(['停止', '待回应', '已删除', '引擎不可用', '额度压缩', '记录被替换'])('%s不由普通压缩恢复开轮', async blocked => {
  const { h, f, box } = await idleHost();
  box.applyHoldSync(SID, 'compact');
  await box.accept({ sessionId: SID, messageId: second, text: '队尾', mode: 'later', config: CONFIG });
  h.store.writeCompaction(SID, { id: key, stage: 'compact', origin: blocked === '额度压缩' ? 'quota' : 'manual',
    attempt: 1, resume: false, startedAt: 1 });
  await h.state.idle();
  const copy = f.crash();
  await h.close();
  f.clear();
  const n = f.boot(copy, { manualMailbox: true });
  if (blocked === '记录被替换') {
    const recovery = n.manager.coordinator.recovery;
    const defer = recovery['deferResume'].bind(recovery);
    recovery['deferResume'] = (id, index, run) => {
      n.store.writeCompaction(id, { id: second, stage: 'compact', origin: 'manual', attempt: 1, resume: false, startedAt: 2 });
      return defer(id, index, run);
    };
  }
  if (blocked === '停止') n.stops.set(SID, { kind: 'fatal', reason: '已停止', attempts: 0, state: 'stopped', at: 1 });
  if (blocked === '待回应') n.store.save({ ...n.store.get(SID)!, requests: [{ kind: 'question', requestId: 'q', at: 1, questions: [] }] });
  if (blocked === '已删除') n.state.state.deleted[SID] = { cwd: n.cwd, title: 'test', deletedAt: 1 };
  if (blocked === '引擎不可用') vi.spyOn(n.sessionStore, 'resolveExistingBinding').mockImplementation(() => { throw new Error('不可用'); });
  await n.mainMailbox.start();
  expect(n.manager['runners'].has(SID)).toBe(false);
  expect(n.manager.coordinator.recovery['pendingResume'].has(SID)).toBe(false);
  if (blocked === '记录被替换') expect(n.store.readCompaction(SID)).toMatchObject({ id: second });
  expect(n.dual.local.mailbox.holdReasons(SID)).toContain('compact');
  expect(f.received()).toEqual([]);
});

it.each(['未开轮', '未开轮无重启扣', '已开轮', '已开轮再排空'])('普通压缩%s断电，恢复完成后队尾只发一次', async phase => {
  const { h, f, box } = await idleHost();
  await h.state.idle();
  const live = phase.startsWith('已');
  const tail = () => box.accept({ sessionId: SID, messageId: second, text: '压缩队尾', mode: 'later', config: CONFIG });
  let copy: string | undefined;
  if (live) {
    h.send('/compact');
    await until(() => f.received().includes('/compact') && h.store.hasAnyInflight(SID));
    h.manager.coordinator.setHoldForRestart(true);
    await tail();
    copy = f.crash();
  } else {
    const write = h.store.writeCompaction.bind(h.store);
    h.store.writeCompaction = (id, data) => {
      write(id, data);
      if (!copy && (data as { stage?: string } | null)?.stage === 'compact') {
        if (phase === '未开轮') h.manager.coordinator.setHoldForRestart(true);
        void tail();
        copy = f.crash();
      }
    };
    h.send('/compact');
    await until(() => copy);
  }
  await h.close();
  f.clear();
  const n = f.boot(copy, { manualMailbox: true });
  const lane = n.dual.local.mailbox;
  expect(n.store.hasAnyInflight(SID)).toBe(live);
  expect(n.store.readCompaction(SID)).toMatchObject({ stage: 'compact' });
  await n.manager.coordinator.recovery.openMailbox();
  expect(lane.holdReasons(SID)).toEqual(phase === '未开轮无重启扣' ? ['compact'] : ['compact', 'restart']);
  await n.mainMailbox.start();
  expect(n.manager['runners'].has(SID)).toBe(true);
  await until(() => f.received().includes('/compact'));
  expect(f.received()).toEqual(['/compact']);
  if (phase === '已开轮再排空') n.manager.coordinator.setHoldForRestart(true);
  f.release();
  if (phase === '已开轮再排空') {
    await until(() => !n.store.hasAnyInflight(SID));
    await lane.whenIdle(SID);
    expect(lane.holdReasons(SID)).toContain('restart');
    expect(f.received()).toEqual(['/compact']);
    n.manager.coordinator.setHoldForRestart(false);
  }
  await untilTurn(n, 'idle', second, '压缩完成未恢复队尾');
  expect(lane.holdReasons(SID)).toEqual([]);
  expectCompactTail(f, second, '压缩队尾');
});

it.each(['handoff', 'switch'] as const)('断电后 %s 意图收尾同时解除重启扣', async reason => {
  const { h, f, box } = await idleHost();
  box.applyHoldSync(SID, 'restart');
  box.applyHoldSync(SID, reason);
  await box.accept({ sessionId: SID, messageId: second, text: '流程后投递', mode: 'later', config: CONFIG });
  h.store.intent(SID, reason, 'preparing', reason === 'handoff' ? { cwd: h.cwd } : { from: 'a', target: 'b' });
  await h.state.idle();
  const copy = f.crash();
  await h.close();
  f.clear();
  const n = f.boot(copy, { manualMailbox: true });
  await n.manager.coordinator.recovery.openMailbox();
  expect(n.dual.local.mailbox.holdReasons(SID)).toEqual([reason, 'restart']);
  const c = n.manager.coordinator;
  expect(c.occupants(SID)).toEqual([reason === 'switch' ? 'switch-account' : 'handoff']);
  expect(c.state(SID)).toBe(reason === 'switch' ? 'switching' : 'handing-off');
  expect(c.admit(SID, 'delete').action).toBe('reject');
  expect(c.admit(SID, 'compact').action).toBe('reject');
  expect(n.manager.coordinator.recovery['startupPermits'].has(SID)).toBe(false);
  expect(f.received()).toEqual([]);
  await n.mainMailbox.start();
  await untilTurn(n, 'idle', second, '流程恢复后未解除排空扣');
  expect(c.occupants(SID)).toEqual([]);
  expect(f.received()).toEqual(['流程后投递']);
});

it('热会话已经调用驱动、尚未收到开轮回执时，换号排空等待这一轮', async () => {
  const { h, box, manager, runner } = await idleHost();
  const live = h.dual.local.registry.peekLocal(SID)!.live!;
  const prompt = live.prompt.bind(live);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(live, 'prompt').mockImplementationOnce(async turn => { await gate; await prompt(turn); });
  await manager['sendInternal'](SID, h.cwd, '等待开轮', CONFIG, { msgId: second });
  try {
    await until(() => vi.mocked(live.prompt).mock.calls.length === 1);
    expect(box.messageState(SID, second)).toBe('delivering');
    expect(manager.coordinator.admit(SID, 'switch-account')).toEqual({ action: 'wait' });
    expect(runner.status).not.toBe('idle');
    const drained = manager.coordinator.drainSession(SID, { reason: 'account' });
    expect(manager.coordinator.waiting(SID)).toBe(true);
    release();
    expect(await drained).toBe('text-done');
    expect(box.hasBlockedDelivery(SID)).toBe(false);
  } finally {
    release();
    manager.coordinator.cancelSessionDrain(SID);
  }
});

it.each([true, false])('额度压缩切回成功=%s：临时实例结束压缩也不能提前投递', async ok => {
  const { h, f, box, manager } = await idleHost();
  const stop = { kind: 'rate_limit' as const, reason: '额度不足', cwd: h.cwd, attempts: 0, state: 'waiting' as const, at: Date.now() };
  h.stops.set(SID, stop);
  const restore = manager['restoreQuotaCompact'].bind(manager);
  const back = vi.spyOn(manager, 'restoreQuotaCompact' as never).mockImplementation(async () => {
    expect(h.sessionStore.boundClaudeAccount(SID)).toBe('b');
    await manager['sendInternal'](SID, h.cwd, '原账号消息', CONFIG, { msgId: second });
    box.finishCompact(SID);
    await box.whenIdle(SID);
    expect(box.holdReasons(SID)).toContain('compact');
    expect(f.received()).not.toContain('原账号消息');
    if (!ok) throw new Error('模拟切回失败');
    await restore(SID, h.stop!.quotaCompact!, true);
  });
  const task = manager['executeQuotaCompact'](SID, h.stop!, { account: 'b', model: 'sonnet' });
  await until(() => f.received().includes('/compact') || back.mock.calls.length, '临时账号没有开始压缩');
  f.release();
  const result = await task;
  expect(back).toHaveBeenCalledOnce();
  if (ok) {
    expect(h.sessionStore.boundClaudeAccount(SID)).toBe('a');
    expect(box.holdReasons(SID)).not.toContain('compact');
    expect(result).toEqual({ ok: true });
    await until(() => f.received().some(t => t.includes('原账号消息')));
    expect(f.received().slice(-2)).toEqual([expect.stringContaining('自动重试'), '原账号消息']);
  } else {
    expect(result.error).toContain('模拟切回失败');
    expect(h.stop?.quotaCompact?.phase).toBe('switching-back');
    expect(box.holdReasons(SID)).toContain('compact');
    expect(box.queue(SID)).toMatchObject([{ id: second }]);
  }
}, 35000);

it.each(['关停', '回退加扣再解除'])('%s废止已签出的原批次许可', async mode => {
  const { h, box, manager } = await idleHost();
  await manager.awaitRunnerExit(SID);
  setProxyReadiness({ state: 'connecting', since: Date.now() });
  await manager['sendInternal'](SID, h.cwd, '未投', CONFIG, { msgId: second });
  const permit = box.recoveryPermit(SID, () => manager);
  expect(permit).toBeDefined();
  if (mode === '关停') await manager.shutdown();
  else {
    manager['exclusiveOps'].set(SID, '回退');
    manager.coordinator.syncFlowHolds(SID);
    manager['exclusiveOps'].delete(SID);
    manager.coordinator.syncFlowHolds(SID, false);
  }
  expect(permit!()).toBe(false);
  expect(box.queue(SID)).toMatchObject([{ id: second }]);
});

it.each(['定时', '跨机', '委派'])('%s受理后、调用方记账前断电，同号重放只开一轮', async kind => {
  const { h, f, box } = await idleHost();
  const id = kind === '委派' ? `res_${'a'.repeat(32)}` : second;
  const send = async (host: typeof h) => {
    const { manager, cwd } = host;
    if (kind === '跨机') return manager.entries.peer({ sessionId: SID, cwd, config: CONFIG, text: kind, msgId: id,
      peer: { machine: 'remote', sessionId: key, title: '来源' }, isNew: false });
    if (kind === '委派') {
      const n = { conversationId: 'dlg_a', toolUseId: 'tool_a', status: 'done' as const, description: kind, resultId: id, result: 'ok' };
      const jobs = manager['jobsFor'](SID);
      jobs['notifications'].enqueue(n, false);
      expect(await manager['entries']['delegate'](SID, n, { allowSpawn: true })).toBe(true);
      expect(jobs.pendingNotifications()).toEqual([]);
      return;
    }
    const result = await manager.entries.scheduled({ sessionId: SID, text: kind, runId: id, signal: new AbortController().signal });
    expect(result.state).toBe('sent');
    if (result.state === 'sent') result.release();
  };
  const copy = f.crashAt(box, 'accept');
  await send(h);
  const home = await copy;
  await h.close();
  f.clear();
  const next = f.boot(home, { manualMailbox: true });
  expect(next.store.pending(SID, true)).toMatchObject([{ messageId: id, source: kind === '跨机' ? 'peer' : 'system',
    meta: { external: true, ...(kind === '跨机' && { machine: 'remote' }), ...(kind === '定时' && { auto: true }) } }]);
  await send(next);
  expect(next.store.pending(SID, true).map(item => item.messageId)).toEqual([id]);
  await next.mainMailbox.start();
  await untilTurn(next, 'idle', id, '重放未开轮');
  await next.dual.local.mailbox.whenIdle(SID);
  expect(next.store.pending(SID, true)).toEqual([]);
  expect(f.received()).toEqual([expect.stringContaining(kind)]);
});

it.each(['会话间', '定时', '内部通知'])('有停止记录时%s受理后再断电，仍能投递', async kind => {
  const { h, f, box } = await idleHost();
  h.stops.set(SID, { kind: 'transient', reason: '已停止', cwd: h.cwd, attempts: 1, state: 'stopped', at: Date.now() });
  await h.state.idle();
  const copy = f.crashAt(box, 'accept');
  if (kind === '会话间') await h.manager.entries.session({ toId: SID, text: kind, msgId: second, mode: 'later' });
  if (kind === '定时') {
    const sent = await h.manager.entries.scheduled({ sessionId: SID, text: kind, runId: second, signal: new AbortController().signal });
    if (sent.state === 'sent') sent.release();
  }
  if (kind === '内部通知') await notifySession(h.manager.coordinator, SID, kind, 'restart:1', 'restart');
  const home = await copy;
  await h.close();
  f.clear();
  const next = f.boot(home, { manualMailbox: true });
  expect(next.stop?.state).toBe('stopped');
  await next.mainMailbox.start();
  await next.dual.local.mailbox.whenIdle(SID);
  expect(next.dual.hasOwner(SID)).toBe(true);
  await until(() => f.received().includes(kind));
});

it.each([
  ['resend', false], ['discard', false], ['resend', true], ['discard', true],
] as const)('重试系统头写出后回执丢失，按原编号处置：%s，断电=%s', async (choice, restart) => {
  const { manager, h, f, box } = await idleHost();
  const live = h.dual.local.registry.peekLocal(SID)!.live!;
  let id = '', home = '';
  vi.spyOn(h.dual.local, 'evidence').mockResolvedValue('unknown');
  if (!(live instanceof ClaudeSession)) throw new Error('未使用 Claude 驱动');
  const prompt = live.prompt.bind(live);
  vi.spyOn(live, 'prompt').mockImplementationOnce(async turn => {
    id = turn.messages[0]!.messageId;
    expect(box.messageState(SID, id)).toBe('delivering');
    if (restart) await h.state.idle();
    const cli = live['cli'];
    const write = cli.write.bind(cli);
    vi.spyOn(cli, 'write').mockImplementationOnce(frame => {
      write(frame);
      if (restart) home = f.crash();
      throw fault('TRANSPORT_LOST', '写出后回执丢失');
    });
    await prompt(turn);
  });
  h.stops.set(SID, { kind: 'transient', reason: '已停止', cwd: h.cwd, attempts: 1, state: 'stopped', at: Date.now() });
  expect(await manager.coordinator.retry.execute(SID, h.stop!)).toMatchObject({ ok: false, error: '写出后回执丢失' });
  let target = h;
  if (restart) {
    await h.close();
    target = f.boot(home, { manualMailbox: true });
    expect(target.stop?.state).toBe('waiting');
    vi.spyOn(target.dual.local, 'evidence').mockResolvedValue('unknown');
    await target.mainMailbox.start();
    await until(() => target.stop?.undelivered === id);
  }
  expect(target.stop).toMatchObject({ state: 'stopped', reason: '上一条消息可能没有送达，请选择重新发送或放弃', undelivered: id });
  const mailbox = target.dual.local.mailbox;
  expect(mailbox.messageState(SID, id)).toBe('unknown');
  expect(f.received()).toEqual(['首条', expect.stringContaining('自动重试')]);
  await target.manager.coordinator.recovery.resolveDelivery(SID, id, choice);
  expect(mailbox.hasBlockedDelivery(SID)).toBe(false);
  expect(target.stop).toBeNull();
  if (choice === 'resend') {
    await mailbox.whenIdle(SID);
    expect(mailbox.messageState(SID, id)).toBe('resent');
    await until(() => f.received().length === 3, '用户要求重发的系统头没有送达');
  } else expect(mailbox.messageState(SID, id)).toBe('discarded');
  target.send('后续');
  await until(() => f.received().includes('后续'));
  expect(f.received().filter(text => text.includes('自动重试'))).toHaveLength(choice === 'resend' ? 2 : 1);
});

it.each(['取消', '改期', '同值重写'])('旧轮成功不清新停：%s', async mode => {
  const { h, f, start, accept } = setup();
  await start();
  await accept('HOLD');
  await until(() => f.received().includes('HOLD'));
  h.stops.set(SID, { kind: 'transient', reason: '新记录', attempts: 1, state: 'waiting', at: 1, retryAt: 2 });
  if (mode === '取消') h.manager.coordinator.retry.cancel(SID);
  else h.stops.set(SID, { ...h.stop!, retryAt: mode === '改期' ? 9 : 2 });
  const held = h.stop!;
  const changed = vi.fn();
  h.stops.onChange(changed);
  f.release();
  await untilTurn(h, 'idle', key, '原回合没有结束');
  expect(h.stops.isCurrent(SID, held)).toBe(true);
  expect(changed).not.toHaveBeenCalled();
});

it.each(['工具结束', '工具执行中'])('待答故障、新轮、续接三次重开调度 0、1、0：%s', async phase => {
  const { h, f } = await idleHost();
  const row = h.store.get(SID)!;
  const turn = { turnId: 'old', startedBy: 'engine' as const, startedAt: 1, messageIds: [] };
  h.store.start(SID, turn);
  h.store.save({ ...row, requests: [{ kind: 'question', requestId: 'live', stale: true, at: 1, questions: [] }] });
  await h.state.idle();
  let copy = f.crash();
  await h.close();
  const counts: number[] = [];
  for (const stage of ['故障后', '新轮后', '续接后']) {
    f.clear();
    const n = f.boot(copy, { manualMailbox: true });
    const schedule = vi.spyOn(n.manager.coordinator.recovery as never, 'deferResume');
    await n.mainMailbox.start();
    counts.push(schedule.mock.calls.length);
    if (stage === '故障后') {
      expect(n.store.get(SID)?.requests).toHaveLength(1);
      n.store.save({ ...n.store.get(SID)!, requests: [] });
      n.store.start(SID, { ...turn, turnId: 'new-2' });
      n.store.toolRunning(SID, 'new-2', true);
      if (phase === '工具结束') n.store.toolRunning(SID, 'new-2', false);
    } else if (stage === '新轮后') {
      await until(() => f.received().length === 1 && !n.store.hasAnyInflight(SID), '新轮未续接');
      const [text] = f.received();
      expect(text).toContain('服务已重启，从中断处继续。');
      expect(text.includes('工具调用在执行中被中断')).toBe(phase === '工具执行中');
    } else expect(n.store.hasAnyInflight(SID)).toBe(false);
    if (stage !== '新轮后') expect(f.received()).toEqual([]);
    await n.state.idle();
    copy = f.crash();
    await n.close();
  }
  expect(counts).toEqual([0, 1, 0]);
});

it.each(['拒绝', '抛错'])('系统头未预留即%s，恢复原排期，下次轮询只投一次', async mode => {
  const { h, f, manager, runner } = await idleHost();
  const original = { kind: 'transient', state: 'waiting', reason: '中断', attempts: 1, at: 1, retryAt: 2 } as const;
  h.stops.set(SID, original);
  const send = vi.spyOn(runner, 'retryHead').mockImplementationOnce(async () => {
    expect(h.stop).toMatchObject({ state: 'retrying', attempts: 2 });
    if (mode === '抛错') throw new Error('未预留');
    return false;
  });
  const reserve = vi.spyOn(h.store.receipts, 'reserve');
  await manager.coordinator.retry.poll();
  expect(send).toHaveBeenCalledOnce();
  expect(reserve).not.toHaveBeenCalled();
  expect(h.stop).toEqual(original);
  expect(manager.coordinator.retry['p'].retrying.has(SID)).toBe(false);
  await manager.coordinator.retry.poll();
  expect(send).toHaveBeenCalledTimes(2);
  expect(reserve).toHaveBeenCalledOnce();
  await until(() => f.received().length === 2 && !h.stop);
  expect(f.received()).toEqual(['首条', expect.stringContaining('自动重试')]);
});

const dueStop = { kind: 'rate_limit', state: 'waiting', reason: '额度', attempts: 0, at: 1, retryAt: 2 } as const;

it.each(['待答卡片', '错峰恢复', '执行前转忙'])('到点压缩遇%s保留排期，解除后才执行并记录真失败', async mode => {
  const { h, start } = setup();
  await start();
  const { retry, recovery } = h.manager.coordinator;
  h.stops.set(SID, { ...dueStop, onReset: 'compact', onResetCompact: { account: 'a', model: 'sonnet' } });
  const held = h.stop;
  const dispatch = vi.spyOn(retry['actions'], 'compact');
  if (mode === '待答卡片') h.promptStore.write(SID, { prompts: [{ id: key, kind: 'plan', createdAt: 1, input: { plan: '计划' } }], notes: [] });
  if (mode === '错峰恢复') recovery['pendingResume'].set(SID, setTimeout(() => {}, 60_000));
  if (mode === '执行前转忙') h.manager['replacingRunner'].set(SID, Promise.resolve());
  await retry.poll();
  expect(h.stops.isCurrent(SID, held)).toBe(true);
  expect(dispatch).toHaveBeenCalledTimes(mode === '执行前转忙' ? 1 : 0);
  h.promptStore.write(SID, { prompts: [], notes: [] });
  recovery.cancelResume(SID);
  h.manager['replacingRunner'].delete(SID);
  dispatch.mockClear();
  await retry.poll();
  expect(dispatch).toHaveBeenCalledOnce();
  expect(h.stop?.error).toBe('请选择其它账号进行压缩');
  await retry.poll();
  expect(dispatch).toHaveBeenCalledOnce();
});

it.each(['自然退出', '信箱', '重试', '交接', '停后改期', '停后同值重写', '停前改期'])('投递途中进程退出，未确认原件只由本次投递收尾：%s', async mode => {
  const { h, f, start, box, accept } = setup();
  await start();
  h.sessionStore.setConfig(SID, CONFIG);
  vi.spyOn(h.dual.local, 'evidence').mockResolvedValue('unknown');
  const stopped = vi.spyOn(h.manager.coordinator.retry, 'stopped');
  let messageId = '';
  let user: typeof h.stop = null;
  const create = vi.spyOn(h.dual, 'create');
  const reschedule = () => { h.stops.set(SID, { ...dueStop, retryAt: Date.now() + 60000 }); user = h.stop; };
  const prompt = vi.spyOn(ClaudeSession.prototype, 'prompt').mockImplementationOnce(async function (this: ClaudeSession, turn) {
    messageId = turn.messages[0]!.messageId;
    if (mode === '停前改期') reschedule();
    // 开轮前 Claude 状态通常已是 idle，closed 不发停止；另走真实 runner 回调模拟先写停的顺序。
    if (mode !== '自然退出') create.mock.calls[0]![0].init.hooks.onStopped!({ kind: 'fatal', reason: '投递中断' });
    await this['cli'].stop();
    if (mode === '停后改期') reschedule();
    if (mode === '停后同值重写' && h.stop) { h.stops.set(SID, h.stop); user = h.stop; }
    throw fault('TRANSPORT_LOST', '开轮前进程退出');
  });
  try {
    if (mode === '重试') {
      h.stops.set(SID, { ...dueStop, cwd: h.cwd });
      expect((await h.manager.coordinator.retry.now(SID)).ok).toBe(false);
    } else if (mode === '交接') {
      const runner = h.manager['recoveryRunner'](SID, h.cwd, CONFIG, true);
      await runner.holdForHandoff(key);
      await expect(runner.send('整理', CONFIG, key, 'later', undefined, 'system')).rejects.toThrow();
    } else await accept('开轮前退出');
    await box.whenIdle(SID);
    expect(prompt).toHaveBeenCalledOnce();
    if (mode !== '交接' && mode !== '重试') {
      await until(() => vi.mocked(h.mainMailbox.host.onDeliveryUnknown).mock.calls.length);
      expect(h.mainMailbox.host.onDeliveryUnknown).toHaveBeenCalledOnce();
    }
    expect(stopped).toHaveBeenCalledTimes(mode === '自然退出' ? 0 : 1);
    expect(box.messageState(SID, messageId)).toBe('unknown');
    if (mode.startsWith('停')) {
      expect(user).not.toBeNull();
      expect(h.stops.isCurrent(SID, user)).toBe(true);
    } else {
      if (mode !== '自然退出') expect(stopped.mock.results[0]!.value).toBeTruthy();
      expect(h.stop).toMatchObject({ state: 'stopped', undelivered: messageId, reason: expect.stringContaining('重新发送或放弃') });
    }
    box.wakeHead(SID);
    await box.whenIdle(SID);
    expect(prompt).toHaveBeenCalledOnce();
    expect(f.received()).toEqual([]);
  } finally { prompt.mockRestore(); }
});

it.each([['awaiting', false], ['awaiting', true], ['unknown', false], ['unknown', true]] as const)('驱动先放手才返回 %s，期间另有新停止记录=%s：只收尾自己的未决原件', async (status, changed) => {
  const { h, start, box, accept } = setup();
  await start();
  vi.spyOn(h.dual.local, 'evidence').mockResolvedValue('unknown');
  let user: typeof h.stop = null;
  const deliver = vi.spyOn(Session.prototype, 'deliverReserved').mockImplementationOnce(async function (this: Session, _item, claim) {
    box.beginAttempt(claim.attempt);
    box.finishAttempt(SID, claim.attempt);
    if (changed) { h.stops.set(SID, dueStop); user = h.stop; }
    return status === 'awaiting' ? { status } : { status, error: '连接中断' };
  });
  try {
    await accept();
    await box.whenIdle(SID);
    expect(deliver).toHaveBeenCalledOnce();
    expect(box.messageState(SID, key)).toBe('unknown');
    if (changed) {
      expect(user).not.toBeNull();
      expect(h.stops.isCurrent(SID, user)).toBe(true);
    } else expect(h.stop).toMatchObject({ state: 'stopped', undelivered: key });
  } finally { deliver.mockRestore(); }
});

const loginRequired = () => fault('ACCOUNT_UNAVAILABLE', '请先登录', { detail: { setup: { need: 'login', type: 'claude' } } });

for (const stage of ['账号检查', '取得驱动', '启动驱动']) {
  it.each(['空位', '已有记录', '启动中新记录'])(`冷启动${stage}缺登录：%s，保留归属且只提示一次`, async mode => {
    const { h, start, box, accept, host } = setup();
    await start();
    if (mode === '已有记录') h.stops.set(SID, dueStop);
    const before = h.stop;
    let other: typeof h.stop = null;
    const fail = async () => {
      if (mode === '启动中新记录') { h.stops.set(SID, dueStop); other = h.stop; }
      throw loginRequired();
    };
    const { registry } = h.dual.local;
    const { placement } = registry;
    const driver = placement.driver.bind(placement);
    if (stage === '账号检查') {
      const engine = registry['local']('claude');
      const account = engine.account.bind(engine);
      vi.spyOn(engine, 'account').mockImplementation((...args) => currentStartSignal() ? fail() : account(...args));
    } else if (stage === '取得驱动') vi.spyOn(placement, 'driver').mockImplementationOnce(fail);
    else vi.spyOn(placement, 'driver').mockImplementationOnce(async (...params) => {
      const result = await driver(...params);
      vi.spyOn(result.driver, 'start').mockImplementationOnce(fail);
      return result;
    });
    const stopped = vi.spyOn(h.manager.coordinator.retry, 'stopped');
    await accept();
    await box.whenIdle(SID);
    expect(host.onDeliveryDeferred).toHaveBeenCalledOnce();
    expect(stopped).toHaveBeenCalled();
    if (mode === '启动中新记录') {
      expect(other).not.toBeNull();
      expect(h.stops.isCurrent(SID, other)).toBe(true);
      expect(h.stop).toEqual(dueStop);
      expect(h.errors).toEqual(['请先登录']);
    } else {
      expect(h.stops.isCurrent(SID, before)).toBe(false);
      expect(h.stop).toMatchObject({ state: 'stopped', kind: 'fatal', setup: { need: 'login', type: 'claude' } });
      expect(h.stops.isCurrent(SID, stopped.mock.results.at(-1)!.value)).toBe(true);
      expect(h.errors).toEqual([]);
    }
  });
}

it('预留异常仍提示错误，不覆盖预留期间新写的停止记录', async () => {
  const { h, start, box, accept, host } = setup();
  await start();
  let other: typeof h.stop = null;
  vi.spyOn(h.store.receipts, 'reserve').mockImplementationOnce(() => {
    h.stops.set(SID, dueStop);
    other = h.stop;
    throw loginRequired();
  });
  await accept();
  await box.whenIdle(SID);
  expect(host.onDeliveryDeferred).toHaveBeenCalledOnce();
  expect(other).not.toBeNull();
  expect(h.stops.isCurrent(SID, other)).toBe(true);
  expect(h.errors).toEqual(['请先登录']);
});

it.each(['打开账号', '取得驱动'])('冷启动缺登录后用户再次发送仍有登录提示，自动唤醒不重复通知：%s', async stage => {
  const { h, start, box, host } = setup();
  await start();
  const driver = stage === '打开账号' ? vi.spyOn(h.dual.local.registry['local']('claude'), 'account').mockRejectedValue(loginRequired())
    : vi.spyOn(h.dual.local.registry.placement, 'driver').mockRejectedValue(loginRequired());
  const send = vi.fn();
  const client = { send };
  const user = async (id: string) => {
    await h.manager['send'](client, { t: 'send', sessionId: SID, cwd: h.cwd, text: '用户消息', id, mode: 'later', isNew: false });
    await box.whenIdle(SID);
    await until(() => !h.manager['runners'].has(SID));
  };
  await user(key);
  expect(h.stop?.setup?.need).toBe('login');
  expect(host.onDeliveryDeferred).toHaveBeenCalledOnce();
  send.mockClear();
  await user(second);
  expect(driver.mock.calls.length).toBeGreaterThanOrEqual(2);
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ t: 'stop', info: expect.objectContaining({ setup: expect.objectContaining({ need: 'login' }) }) }));
  expect(h.stop?.setup?.need).toBe('login');
  expect(host.onDeliveryDeferred).toHaveBeenCalledTimes(2);
  const held = h.stop;
  const calls = driver.mock.calls.length;
  send.mockClear();
  box.wakeHead(SID);
  await box.whenIdle(SID);
  expect(driver.mock.calls.length).toBeGreaterThan(calls);
  expect(h.stops.isCurrent(SID, held)).toBe(true);
  expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ t: 'stop' }));
  expect(host.onDeliveryDeferred).toHaveBeenCalledTimes(2);
  expect(h.stop?.setup?.need).toBe('login');
  expect(h.errors).toEqual([]);
});

it('队首绑定暂扣时立即发送失败，再发新消息仍保留原因，再次立即发送重新提示', async () => {
  const { h, start, box, accept, host } = setup();
  await accept();
  const head = h.store.pending(SID)[0]!;
  h.store.updatePending(SID, head, { ...head, heldReason: 'restart', state: 'held', meta: { ...head.meta, holdReasons: ['binding'] } });
  await start();
  const driver = vi.spyOn(h.dual.local.registry.placement, 'driver').mockRejectedValue(loginRequired());
  await h.manager['queueSendNow']({ send() {} }, SID, key);
  expect(h.stop?.setup?.need).toBe('login');
  expect(box.sessionError(SID)).toBe('请先登录');
  const calls = driver.mock.calls.length;
  await h.manager['send']({ send() {} }, { t: 'send', sessionId: SID, cwd: h.cwd, text: '后项', id: second, mode: 'later', isNew: false });
  await box.whenIdle(SID);
  expect(driver).toHaveBeenCalledTimes(calls);
  expect(box.sessionError(SID)).toBe('请先登录');
  const send = vi.fn();
  await h.manager['subscribe']({ send }, SID);
  expect(send).toHaveBeenCalledWith({ t: 'error', message: '请先登录' });
  expect(host.onDeliveryDeferred).toHaveBeenCalledOnce();
  await until(() => !h.manager['runners'].has(SID));
  await h.manager['queueSendNow']({ send() {} }, SID, key);
  await box.whenIdle(SID);
  expect(host.onDeliveryDeferred).toHaveBeenCalledTimes(2);
  expect(h.stop?.setup?.need).toBe('login');
});

it('投递排队等引擎时不登记停止归属，轮到执行才登记，结束后释放', async () => {
  const { h, start, box, accept } = setup();
  await start();
  const main = h.manager['recoveryRunner'](SID, h.cwd, CONFIG, true) as LocalMainEngine;
  const owners = () => h.manager.coordinator.retry['deliveries'].get(main)?.length ?? 0;
  const seen: number[] = [];
  const prepare = vi.spyOn(main, 'prepareMainDelivery').mockImplementation(async (_item, _next, _urgent, _current, begin) => {
    seen.push(owners());
    begin!();
    seen.push(owners());
    return { status: 'deferred', error: '启动失败' };
  });
  await accept();
  await box.whenIdle(SID);
  expect(prepare).toHaveBeenCalledOnce();
  expect(seen).toEqual([0, 1]);
  expect(owners()).toBe(0);
});

it.each(['自动投递时立即发送', '引擎直接发送'])('冷启动等待期间另有新停止记录：%s，启动失败不覆盖它', async mode => {
  const { h, start, box, accept } = setup();
  await start();
  let fail!: () => void;
  const gate = new Promise<void>(resolve => { fail = resolve; });
  const driver = vi.spyOn(h.dual.local.registry.placement, 'driver').mockRejectedValue(loginRequired())
    .mockImplementationOnce(async () => { await gate; throw loginRequired(); });
  const { retry } = h.manager.coordinator;
  const stopped = retry.stopped.bind(retry);
  const kept: boolean[] = [];
  let other: typeof h.stop = null;
  vi.spyOn(retry, 'stopped').mockImplementation((...params) => {
    const written = stopped(...params);
    kept.push(h.stops.isCurrent(SID, other));
    return written;
  });
  const direct = mode === '引擎直接发送';
  // 引擎发送不等结果，失败只从回调回来。
  const rejected = vi.spyOn(h.manager as unknown as { rejectSend(): void }, 'rejectSend');
  if (direct) void h.manager['recoveryRunner'](SID, h.cwd, CONFIG, true).send('整理', CONFIG, key, 'later', undefined, 'system');
  else await accept();
  await until(() => driver.mock.calls.length);
  h.stops.set(SID, dueStop);
  other = h.stop;
  let urgent: Promise<void> | undefined;
  if (!direct) {
    const prepare = vi.spyOn(h.manager['runners'].get(SID)! as LocalMainEngine, 'prepareMainDelivery');
    urgent = h.manager['queueSendNow']({ send() {} }, SID, key);
    await until(() => prepare.mock.calls.length);
  }
  expect(driver).toHaveBeenCalledOnce();
  fail();
  if (direct) {
    await until(() => rejected.mock.calls.length);
    expect(h.stops.isCurrent(SID, other)).toBe(true);
    return;
  }
  await urgent;
  await box.whenIdle(SID);
  // 立即发送在新记录之后才开始，只看先执行的自动投递是否改写。
  expect(kept[0]).toBe(true);
});

it('引擎写停后明确拒收并报告缺配置，保留设置提示', async () => {
  const { h, start, box, accept } = setup();
  await start();
  const create = vi.spyOn(h.dual, 'create');
  const prompt = vi.spyOn(ClaudeSession.prototype, 'prompt').mockImplementationOnce(async () => {
    create.mock.calls[0]![0].init.hooks.onStopped!({ kind: 'fatal', reason: '投递中断' });
    throw fault('ACCOUNT_UNAVAILABLE', '未登录', { detail: { setup: { need: 'login', type: 'claude' } } });
  });
  try {
    await accept();
    await box.whenIdle(SID);
    expect(h.stop).toMatchObject({ state: 'stopped', setup: { need: 'login', type: 'claude' } });
    expect(h.errors).toEqual([]);
    expect(box.queue(SID)).toMatchObject([{ id: key }]);
  } finally { prompt.mockRestore(); }
});

it.each(['明确拒绝', '结果不明', '缺配置'])('用户发送清掉停止记录后驱动%s：保留失败提示和队列', async mode => {
  const { h, manager, box, runner, host } = await idleHost();
  const live = h.dual.local.registry.peekLocal(SID)!.live!;
  const direct = vi.spyOn(runner, 'send');
  const send = vi.fn();
  h.stops.set(SID, { ...dueStop, kind: 'fatal', state: 'stopped' });
  vi.spyOn(h.dual.local, 'evidence').mockResolvedValue('unknown');
  const prompt = vi.spyOn(live, 'prompt').mockRejectedValueOnce(mode === '结果不明' ? fault('TRANSPORT_LOST', '回执丢失')
    : mode === '缺配置' ? fault('ACCOUNT_UNAVAILABLE', '未登录', { detail: { setup: { need: 'login', type: 'claude' } } })
    : fault('CONFLICT', '明确拒绝'));
  await manager['send']({ send }, { t: 'send', sessionId: SID, cwd: h.cwd, text: '用户新消息', id: second, mode: 'later', isNew: false });
  expect(h.stop).toBeNull();
  send.mockClear();
  await box.whenIdle(SID);
  expect(prompt).toHaveBeenCalledOnce();
  expect(direct).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ t: 'queue', items: box.queue(SID) }));
  if (mode === '结果不明') {
    // 活驱动仍可能补报，在途预留不进可重发队列，但必须有对应的停止提示。
    expect(box.hasBlockedDelivery(SID)).toBe(true);
    expect(box.messageState(SID, second)).toBe('delivering');
    expect(host.onDeliveryUnknown).toHaveBeenCalledOnce();
    expect(h.stop).toMatchObject({ undelivered: second, reason: expect.stringContaining('可能没有送达') });
  } else {
    expect(host.onDeliveryDeferred).toHaveBeenCalledOnce();
    expect(box.queue(SID)).toMatchObject([{ text: '用户新消息' }]);
    if (mode === '缺配置') expect(h.stop).toMatchObject({ kind: 'fatal', setup: { need: 'login' } });
    else expect(send).toHaveBeenCalledWith({ t: 'error', message: '明确拒绝' });
  }
});

it.each(['缺配置', '结果不明'])('用户消息驱动返回%s前重写停止记录，不覆盖且刷新队列', async mode => {
  const { h, manager, box } = await idleHost();
  const send = vi.fn();
  let held: typeof h.stop = null;
  vi.spyOn(h.dual.local, 'evidence').mockResolvedValue('unknown');
  vi.spyOn(h.dual.local.registry.peekLocal(SID)!.live!, 'prompt').mockImplementationOnce(async () => {
    h.stops.set(SID, dueStop);
    held = h.stop;
    send.mockClear();
    if (mode === '缺配置') throw fault('ACCOUNT_UNAVAILABLE', '未登录', { detail: { setup: { need: 'login', type: 'claude' } } });
    throw fault('TRANSPORT_LOST', '回执丢失');
  });
  await manager['send']({ send }, { t: 'send', sessionId: SID, cwd: h.cwd, text: '新消息', id: second, mode: 'later', isNew: false });
  await box.whenIdle(SID);
  expect(held).not.toBeNull();
  expect(h.stops.isCurrent(SID, held)).toBe(true);
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ t: 'queue', items: box.queue(SID) }));
});

it.each(['新建记录', '改期', '同值重写', '后来一轮引擎写停', '无变化', '清空后缺配置', '清空后普通错误'])('发送失败诊断期间%s：只收尾原记录', async mode => {
  const { h, start } = setup();
  await start();
  if (mode !== '新建记录') h.stops.set(SID, dueStop);
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const check = vi.spyOn(h.dual.local.registry, 'checkAccount').mockImplementationOnce(async () => {
    await gate;
    if (mode === '清空后普通错误') throw fault('CONFLICT', '已停用');
    throw fault('ACCOUNT_UNAVAILABLE', '未登录', { detail: { setup: { need: 'login', type: 'claude' } } });
  });
  const send = vi.fn();
  expect(h.manager['explainSend'](SID, new HttpError(409, '会话账号不可用，请重新选择账号'), { send })).toBe(true);
  expect(check).toHaveBeenCalledOnce();
  if (mode.startsWith('清空')) h.stops.clear(SID);
  else if (mode === '后来一轮引擎写停') {
    const create = vi.spyOn(h.dual, 'create');
    h.manager['recoveryRunner'](SID, h.cwd, CONFIG, true);
    create.mock.calls[0]![0].init.hooks.onStopped!({ kind: 'fatal', reason: '后来一轮失败' });
    expect(h.stop?.reason).toBe('后来一轮失败');
  } else if (mode !== '无变化') h.stops.set(SID, mode === '改期' ? { ...dueStop, retryAt: 999 } : dueStop);
  const held = h.stop;
  finish();
  await new Promise(resolve => setImmediate(resolve));
  if (mode === '清空后普通错误') expect(send).toHaveBeenCalledWith({ t: 'error', message: '会话账号不可用，请重新选择账号' });
  else if (mode === '无变化' || mode === '清空后缺配置') expect(h.stop).toMatchObject({ kind: 'fatal', setup: { need: 'login' } });
  else {
    expect(h.stops.isCurrent(SID, held)).toBe(true);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ t: 'queue', sessionId: SID }));
  }
});

it.each(['next', 'later'] as const)('轮内原生压缩时 WS %s 消息不加宿主扣，插话可在原轮结束前送达', async mode => {
  const { h, f, box, start, accept } = setup();
  await accept('HOLD');
  await start();
  await untilTurn(h, 'running', key, '首轮未启动');
  await until(() => f.received().includes('HOLD'));
  h.manager['compression'].apply(SID, { phase: 'compact', origin: 'native', startedAt: 1 });
  expect(h.manager.coordinator.state(SID)).toBe('running');
  expect(h.manager.coordinator.admit(SID, 'send').action).toBe('allow');
  const text = `轮内消息-${mode}`;
  const send = vi.fn();
  h.manager.handle({ send }, { t: 'send', sessionId: SID, cwd: h.cwd, text, id: second, mode, isNew: false });
  await until(() => box.messageState(SID, second) !== 'absent');
  expect(box.holdReasons(SID)).toEqual([]);
  expect(box.messageState(SID, second)).not.toBe('held');
  if (mode === 'next') await until(() => f.received().includes(text), '插话被宿主暂扣');
  else expect(f.received()).toEqual(['HOLD']);
  f.release();
  await until(() => f.received().includes(text));
  expect(f.received()).toEqual(['HOLD', text]);
});

it.each(['同账号', '目录缺失', '取消'])('查目录时强制换号：%s不提前排空，结束后放行原件', async mode => {
  const { h, f, start, box, accept } = setup({ accounts: [{ id: 'a', label: 'A', placement: 'host' }] });
  await start();
  h.manager['cwdOf'].delete(SID);
  h.sessionStore.setConfig(SID, CONFIG);
  let release!: (cwd: string | null) => void;
  const lookup = new Promise<string | null>(resolve => { release = resolve; });
  const find = vi.spyOn(h.manager.coordinator.retry['p'].sessions, 'findCwd').mockReturnValueOnce(lookup);
  const switching = h.manager.switchSessionAccount(SID, 'a');
  await until(() => find.mock.calls.length);
  if (mode === '同账号') expect(h.manager.switchSessionAccount(SID, 'a', { force: true })).toBe(switching);
  else h.manager.forceSessionSwitch(SID);
  const drained = h.manager.coordinator.isDraining(SID);
  const summary = h.manager.pendingAccountSwitch(SID);
  await accept('继续');
  if (mode === '取消') h.manager.cancelSessionSwitch(SID);
  release(mode === '目录缺失' ? null : h.cwd);
  expect((await switching).ok).toBe(mode === '同账号');
  expect(box.holdReasons(SID)).toEqual([]);
  expect(drained).toBe(false);
  expect(summary).toBeNull(); // 同账号没有完成事件，目录也不能显示等待。
  await untilTurn(h, 'idle', key, '换号结束未唤醒原件');
  expect(f.received()).toEqual(['继续']);
});

it('同账号提交即放行 validating 期间受理的消息，无需再发一条，按序各送一次', async () => {
  const { h, f, start, box, accept } = setup({ accounts: [{ id: 'a', label: 'A', placement: 'host' }] });
  await start();
  h.manager['cwdOf'].delete(SID);
  h.sessionStore.setConfig(SID, CONFIG);
  let release!: (cwd: string) => void;
  const lookup = new Promise<string>(resolve => { release = resolve; });
  const find = vi.spyOn(h.manager.coordinator.retry['p'].sessions, 'findCwd').mockReturnValueOnce(lookup);
  const switching = h.manager.switchSessionAccount(SID, 'a');
  await until(() => find.mock.calls.length);
  await accept('第一条');
  await accept('第二条', second);
  expect(box.messageState(SID, key)).toBe('held');
  expect(f.received()).toEqual([]);
  release(h.cwd);
  // 目录查询的续体已提交绑定，异步收尾尚未执行。
  await Promise.resolve();
  expect(box.holdReasons(SID)).not.toContain('switch');
  expect(await switching).toEqual({ ok: true });
  await untilTurn(h, 'idle', second, '同账号提交未唤醒原件');
  expect(f.received()).toEqual(['第一条', '第二条']);
});

it('借号压缩缺少目标时提示选择账号和模型，不启动普通压缩', async () => {
  const { manager, h, f } = await idleHost();
  h.stops.set(SID, { ...dueStop, cwd: h.cwd });
  // retry.compact 缺少 compact 时，转交的命令仍带 target 字段。
  const result = await manager.coordinator.run({ type: 'compact', sessionId: SID, target: undefined }, { by: 'user' });
  expect(result).toEqual({ status: 'failed', code: 409, error: '请选择压缩账号和模型' });
  expect(h.stop).toMatchObject({ kind: 'rate_limit', state: 'waiting', error: '请选择压缩账号和模型' });
  expect(h.store.readCompaction(SID)).toBeUndefined();
  expect(f.received()).toEqual(['首条']);
});

it.each(['重试', '压缩'])('%s遇到已完成但未撤登记的替换，不空转、不投递', async kind => {
  const { manager, h, f } = await idleHost();
  const c = manager.coordinator;
  const pending = Promise.resolve();
  manager['replacingRunner'].set(SID, pending);
  h.stops.set(SID, { ...dueStop, cwd: h.cwd });
  const stop = h.stop;
  // 即使护栏被删除，也让错误循环在有限次内结束。
  let remaining = 8;
  const guard = vi.spyOn(c, 'replacement').mockImplementation(() => {
    expect(remaining--, '重复等待相同的替换').toBeGreaterThan(0);
    return pending;
  });
  try {
    expect(await c.waitReplacement(SID), '同一替换仍在登记，等待后不能继续').toBe(false);
    if (kind === '重试') expect(await c.retry.now(SID)).toEqual({ ok: false, error: '会话状态已变更' });
    else expect(await c.run({ type: 'compact', sessionId: SID }, { by: 'user' })).toEqual({ status: 'failed', code: 409, error: '会话状态已变更' });
    expect(h.stop).toEqual(stop);
    expect(h.store.readCompaction(SID)).toBeUndefined();
    expect(f.received()).toEqual(['首条']);
  } finally { guard.mockRestore(); manager['replacingRunner'].delete(SID); }
});

it('没有待换进程时不能把下一次登记误认成本次等待成功', async () => {
  const { h } = setup();
  const result = h.manager.coordinator.waitReplacement(SID);
  h.manager['replacingRunner'].set(SID, Promise.resolve());
  try { expect(await result).toBe(false); }
  finally { h.manager['replacingRunner'].delete(SID); }
});

it.each(['分支', '回退'] as const)('%s独占期间已受理原件也落库暂扣，解扣后送达', async operation => {
  const { h, f, start, accept } = setup();
  await accept();
  h.manager['exclusiveOps'].set(SID, operation);
  try {
    h.manager.coordinator.syncFlowHolds(SID);
    expect(h.store.pending(SID, true)[0]?.heldReason).toBe('restart');
    expect(f.received()).toEqual([]);
  } finally {
    h.manager['exclusiveOps'].delete(SID);
    h.manager.coordinator.syncFlowHolds(SID);
  }
  await start();
  await untilTurn(h, 'idle', key, '独占结束未放行');
  expect(f.received()).toEqual(['首条']);
});

it('重试在入口等换进程，退出后重新检查分支占用，不提前消费停止记录', async () => {
  const { h, f, start } = setup();
  await start();
  h.stops.set(SID, { ...dueStop, cwd: h.cwd });
  const original = h.stop;
  let release!: () => void;
  h.manager['replacingRunner'].set(SID, new Promise<void>(resolve => { release = resolve; }));
  const task = h.manager.coordinator.retry.now(SID);
  const settled = vi.fn();
  void task.then(settled);
  try {
    await new Promise(resolve => setImmediate(resolve));
    expect(settled).not.toHaveBeenCalled();
    expect(h.manager['retrying'].has(SID)).toBe(false);
    h.manager['exclusiveOps'].set(SID, '分支');
    h.manager['replacingRunner'].delete(SID);
    release();
    expect(await task).toEqual({ ok: false, error: '会话正在分支' });
    expect(h.stop).toEqual(original);
    expect(f.starts()).toEqual([]);
  } finally { h.manager['replacingRunner'].delete(SID); h.manager['exclusiveOps'].delete(SID); release(); }
});

it('手动重试先核对人工未决，已有送达证据则确认原件而非另开轮', async () => {
  const { h, f, start, box } = setup();
  await start();
  h.store.save({ sessionId: SID, kind: 'chat', cwd: h.cwd, model: CONFIG.model, revision: 0, createdAt: 1, lastActiveAt: 1,
    account: { type: 'claude', machine: 'local', accountId: 'a' } });
  const undelivered = seedBlockedHead(h.store, SID);
  h.stops.set(SID, { ...dueStop, state: 'stopped', undelivered, cwd: h.cwd });
  vi.spyOn(h.dual.local, 'evidence').mockResolvedValue('present');
  expect(await h.manager.coordinator.retry.now(SID)).toEqual({ ok: true });
  expect(box.hasBlockedDelivery(SID)).toBe(false);
  expect(f.received()).toEqual([]);
});

it('恢复回退意图时已有独占操作，不再拉起探测进程', async () => {
  const { h, start, f } = setup();
  h.store.save({ sessionId: SID, kind: 'chat', cwd: h.cwd, model: CONFIG.model, revision: 0, createdAt: 1, lastActiveAt: 1,
    account: { type: 'claude', machine: 'local', accountId: 'a' } });
  h.sessionStore.setConfig(SID, CONFIG);
  h.store.intent(SID, 'rewind', 'started', { messageId: 'rewind-target', dropTurns: 1 });
  h.manager['exclusiveOps'].set(SID, '分支');
  try {
    await start();
    expect(h.manager.hasLiveRunner(SID)).toBe(false);
    expect(h.store.intents('rewind', SID)).toHaveLength(1);
    expect(f.starts()).toEqual([]);
  } finally { h.manager['exclusiveOps'].delete(SID); }
});

it('引擎请求自动压缩时遇到回退，不开启压缩也不挂扣', async () => {
  const { manager, runner, box, h } = await idleHost();
  manager['exclusiveOps'].set(SID, '回退');
  try {
    runner.requestCompaction('保留重点');
    expect(h.store.readCompaction(SID)).toBeUndefined();
    expect(box.holdReasons(SID)).toEqual([]);
  } finally { manager['exclusiveOps'].delete(SID); }
});

it('草稿换账号等旧进程退出，已受理原件先挂扣再放行', async () => {
  const { h, box } = setup({ accounts: [{ id: 'a', label: 'A', placement: 'host' }, { id: 'b', label: 'B', placement: 'host' }] });
  const m = h.manager;
  const old = { accountId: 'a', status: 'idle', shutdown: vi.fn(), exited: false, killSync: vi.fn() };
  vi.spyOn(m, 'refreshContext').mockResolvedValue(null);
  vi.spyOn(m['profiles'], 'isBound').mockReturnValue(false);
  vi.spyOn(m['sessions'], 'locate').mockResolvedValue(null);
  m['runners'].set(SID, old as never);
  h.store.enqueue(SID, { messageId: key, content: [{ type: 'text', text: '原件' }], mode: 'queue', at: 1 });
  const task = m.setDraftAccount(SID, h.cwd, 'b');
  try {
    await new Promise(resolve => setImmediate(resolve));
    expect(box.holdReasons(SID)).toEqual(['restart']);
    old.exited = true;
    await task;
    expect(box.holdReasons(SID)).toEqual([]);
    expect(box.messageState(SID, key)).toBe('pending');
  } finally { old.exited = true; m['runners'].delete(SID); await task; }
});

it('会话正在切换账号时手动重试报错，不启动引擎也不改停止记录', async () => {
  const { h, f, start } = setup({ accounts: [{ id: 'a', label: 'A', placement: 'host' }, { id: 'b', label: 'B', placement: 'host' }] });
  await start();
  const retry = h.manager.coordinator.retry;
  h.manager['cwdOf'].delete(SID);
  h.sessionStore.setConfig(SID, CONFIG);
  h.stops.set(SID, { ...dueStop, cwd: h.cwd });
  const held = h.stop;
  const create = vi.spyOn(h.dual, 'create');
  let release!: (cwd: null) => void;
  const lookup = new Promise<null>(resolve => { release = resolve; });
  const find = vi.spyOn(retry['p'].sessions, 'findCwd').mockReturnValueOnce(lookup);
  const switching = h.manager.switchSessionAccount(SID, 'b');
  try {
    await until(() => find.mock.calls.length);
    expect(await retry.now(SID)).toEqual({ ok: false, error: '会话正在切换账号' });
    expect(create).not.toHaveBeenCalled();
    expect(f.starts()).toEqual([]);
    expect(h.stops.isCurrent(SID, held)).toBe(true);
    expect(h.stop).toEqual(held);
  } finally { release(null); await switching; }
});

it.each(['改期', '手动重试'])('到点换号选配置期间%s：只执行用户动作', async mode => {
  const { h, start } = setup();
  await start();
  const { manager } = h;
  const retry = manager.coordinator.retry;
  Object.assign(manager, { suggestAccount: () => ({ account: 'b', remainPct: 90 }) });
  h.sessionStore.setConfig(SID, CONFIG);
  h.stops.set(SID, { ...dueStop, cwd: h.cwd, onReset: 'switch' });
  const change = vi.spyOn(manager, 'switchSessionAccount');
  let manual: ReturnType<typeof retry.now> | undefined;
  const select = vi.spyOn(manager, 'defaultConfigForAccount').mockImplementationOnce(() => {
    if (mode === '改期') h.stops.set(SID, { ...h.stop!, retryAt: 999 });
    else manual = retry.now(SID);
    return CONFIG;
  });
  await retry.poll();
  expect(select).toHaveBeenCalledOnce();
  const result = await manual;
  expect(change).not.toHaveBeenCalled();
  if (mode === '改期') expect(h.stop?.retryAt).toBe(999);
  else expect(result?.ok).toBe(true);
});

it.each(['停止', '后台任务', '驱动转忙'])('重试驱动启动中出现%s：不预留、不发送', async mode => {
  const { h, f, start } = setup();
  await start();
  h.sessionStore.setConfig(SID, CONFIG);
  h.stops.set(SID, { ...dueStop, cwd: h.cwd });
  const placement = h.dual.local.registry.placement;
  const driver = placement.driver.bind(placement);
  let signal: AbortSignal | undefined;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(placement, 'driver').mockImplementationOnce(async (...params) => {
    const result = await driver(...params);
    const launch = result.driver.start.bind(result.driver);
    vi.spyOn(result.driver, 'start').mockImplementationOnce(async (...args) => {
      signal = currentStartSignal();
      await gate;
      signal?.throwIfAborted();
      return launch(...args);
    });
    return result;
  });
  const reserve = vi.spyOn(h.store.receipts, 'reserve');
  const task = h.manager.coordinator.retry.now(SID);
  try {
    await until(() => !!signal);
    if (mode === '停止') {
      expect(h.manager.interruptSession(SID)).toBe(true);
      expect(signal?.aborted).toBe(true);
    } else if (mode === '后台任务') h.dots.setBackground(SID, 1);
    else vi.spyOn(h.manager['runners'].get(SID)!, 'status', 'get').mockReturnValue('running');
  } finally { release(); await task; }
  expect((await task).ok).toBe(false);
  expect(reserve).not.toHaveBeenCalled();
  expect(f.received()).toEqual([]);
});

it('重试发送中停止直达驱动，不等发送返回', async () => {
  const { manager, h } = await idleHost();
  const live = h.dual.local.registry.peekLocal(SID)!.live!;
  const prompt = live.prompt.bind(live);
  const interrupt = vi.spyOn(live, 'interrupt');
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(live, 'prompt').mockImplementationOnce(async turn => {
    await prompt({ ...turn, messages: turn.messages.map(message => ({ ...message, content: [{ type: 'text', text: 'HOLD' }] })) });
    await gate;
  });
  h.stops.set(SID, dueStop);
  const task = manager.coordinator.retry.now(SID);
  try {
    await until(() => manager.isSessionRunning(SID) && !!h.dual.local.registry.peekLocal(SID)?.state().turn);
    expect(manager.interruptSession(SID)).toBe(true);
    await new Promise(resolve => setImmediate(resolve));
    expect(interrupt).toHaveBeenCalledOnce();
  } finally { release(); await task; }
});

for (const stage of ['取目录', '预留前']) {
  it.each(['换号', '回退', '更换进程'])(`重试${stage}出现%s：重新准入，不投递且保留原停止记录`, async kind => {
    const { h, f, start, box } = setup();
    await start();
    const { manager, stops } = h;
    const c = manager.coordinator;
    manager['cwdOf'].delete(SID);
    h.sessionStore.setConfig(SID, CONFIG);
    stops.set(SID, dueStop);
    let release!: () => void;
    const replacement = new Promise<void>(resolve => { release = resolve; });
    const block = () => {
      if (kind === '换号') c.pendingFlows.set(SID, new Set(['switch']));
      else if (kind === '回退') manager['exclusiveOps'].set(SID, '回退');
      else manager['replacingRunner'].set(SID, replacement);
    };
    vi.spyOn(c.retry['p'].sessions, 'findCwd').mockImplementationOnce(async () => {
      if (stage === '取目录') block();
      return h.cwd;
    });
    if (stage === '预留前') {
      const deliver = box.deliverSystemHead.bind(box);
      vi.spyOn(box, 'deliverSystemHead').mockImplementationOnce((id, item, options) => deliver(id, item, {
        ...options, prepare: async () => { const prepared = await options.prepare(); block(); return prepared; },
      }));
    }
    try {
      const task = c.retry.now(SID);
      if (kind === '更换进程') {
        await until(() => manager['replacingRunner'].has(SID));
        await new Promise(resolve => setImmediate(resolve));
        expect(f.received()).toEqual([]);
        manager['exclusiveOps'].set(SID, '回退');
        manager['replacingRunner'].delete(SID);
        release();
      }
      expect(await task).toEqual({ ok: false, error: kind === '换号' ? '会话正在切换账号' : '会话正在回退' });
      expect(h.stop).toEqual(dueStop);
      expect(f.received()).toEqual([]);
      expect(h.store.receipts.blocked(SID)).toEqual([]);
    } finally {
      manager['exclusiveOps'].delete(SID);
      manager['replacingRunner'].delete(SID);
      c.pendingFlows.delete(SID);
      release();
    }
  });
}

it('重试取目录出现回退且目录缺失，不用旧查询结果消耗重试次数', async () => {
  const { h, f, start } = setup();
  await start();
  const retry = h.manager.coordinator.retry;
  h.manager['cwdOf'].delete(SID);
  h.stops.set(SID, dueStop);
  vi.spyOn(retry['p'].sessions, 'findCwd').mockImplementationOnce(async () => {
    h.manager['exclusiveOps'].set(SID, '回退');
    return null;
  });
  try {
    expect(await retry.now(SID)).toEqual({ ok: false, error: '会话正在回退' });
    expect(h.stop).toEqual(dueStop);
    expect(f.received()).toEqual([]);
  } finally {
    h.manager['exclusiveOps'].delete(SID);
  }
});

it('确认缺目录期间同值重排，不由旧结果收尾', async () => {
  const { h, start } = setup();
  await start();
  const retry = h.manager.coordinator.retry;
  h.manager['cwdOf'].delete(SID);
  h.stops.set(SID, dueStop);
  let held = h.stop;
  vi.spyOn(retry['p'].sessions, 'findCwd').mockImplementationOnce(async () => {
    h.stops.set(SID, dueStop);
    held = h.stop;
    return null;
  });
  const before = h.stop;
  await retry.poll();
  expect(h.stops.isCurrent(SID, before)).toBe(false);
  expect(h.stops.isCurrent(SID, held)).toBe(true);
});

const retryChanges = ['取消', '改期', '同值重写', '换号', '删除重建', '关停'];
for (const stage of ['取目录', '核对账号', '启动引擎', '发送前', '发送后', '拒绝回写']) {
  it.each(retryChanges)(`重试归属 ${stage}：%s`, async change => {
    const { h, box, start, f } = setup();
    const { manager, stops, dots } = h;
    const { retry } = manager.coordinator;
    await start();
    h.sessionStore.setConfig(SID, CONFIG);
    const original = { kind: 'transient', state: 'waiting', attempts: 1, at: 1, retryAt: 2, reason: '旧记录' } as const;
    stops.set(SID, original);
    const reserve = vi.spyOn(h.store.receipts, 'reserve');
    const unread = vi.spyOn(dots, 'markUnread');
    const notify = vi.fn();
    let held: typeof h.stop = null;
    let closing: Promise<unknown> | undefined;
    const changeOwner = vi.fn(() => {
      if (change === '取消') retry.cancel(SID);
      if (change === '改期') stops.set(SID, { ...original, retryAt: 9000 });
      if (change === '同值重写') stops.set(SID, h.stop!);
      if (change === '换号') h.bindAccount(SID, 'b');
      if (change === '删除重建') { stops.clear(SID); stops.set(SID, original); }
      if (change === '关停') closing = manager.shutdown();
      held = h.stop;
      stops.onChange(notify);
      unread.mockClear();
    });
    const ports = retry['p'];
    if (stage === '取目录') {
      manager['cwdOf'].delete(SID);
      vi.spyOn(ports.sessions, 'findCwd').mockImplementationOnce(async () => { changeOwner(); return h.cwd; });
    }
    const actions = retry['actions'];
    const align = actions.align;
    const aligned = vi.spyOn(actions, 'align');
    if (stage === '核对账号') {
      aligned.mockImplementationOnce((...args) => { const config = align(...args); changeOwner(); return config; });
    }
    const acquire = ports.acquire;
    const started = vi.spyOn(ports, 'acquire').mockImplementationOnce((...args) => {
      const owner = acquire(...args);
      if (stage === '启动引擎') changeOwner();
      if (stage === '发送后' || stage === '拒绝回写') {
        const send = owner.retryHead.bind(owner);
        vi.spyOn(owner, 'retryHead').mockImplementationOnce(async (...params) => {
          if (stage === '拒绝回写') { changeOwner(); throw new Error('明确拒绝'); }
          const sent = await send(...params);
          changeOwner();
          return sent;
        });
      }
      return owner;
    });
    if (stage === '发送前') {
      const deliver = box.deliverSystemHead.bind(box);
      vi.spyOn(box, 'deliverSystemHead').mockImplementationOnce((id, item, options) => deliver(id, item, {
        ...options, prepare: async () => { const prepared = await options.prepare(); changeOwner(); return prepared; },
      }));
    }
    const result = await retry.execute(SID, h.stop!);
    await closing;
    expect(changeOwner).toHaveBeenCalledOnce();
    expect(result.ok).toBe(false);
    expect(aligned).toHaveBeenCalledTimes(stage === '取目录' ? 0 : 1);
    expect(started).toHaveBeenCalledTimes(stage === '取目录' || stage === '核对账号' ? 0 : 1);
    expect(reserve).toHaveBeenCalledTimes(stage === '发送后' ? 1 : 0);
    if (stage !== '发送后') expect(f.received()).toEqual([]);
    // 已换号但未送达：只能退回原排期，不能对新账号发出重试。
    if (change === '换号' && (stage === '发送前' || stage === '拒绝回写')) expect(h.stop).toEqual(original);
    else {
      expect(stops.isCurrent(SID, held)).toBe(true);
      expect(notify).not.toHaveBeenCalled();
    }
    expect(unread).not.toHaveBeenCalled();
    expect(ports.retrying.has(SID)).toBe(false);
  });
}

it.each(['正常', '同值重写停止记录', '账号', '目录', '实例', '关停代次'])('重试只用系统头，预留前复核：%s', async change => {
  const { manager, h, f, box, runner } = await idleHost();
  const rewrite = change !== '正常';
  const reserve = vi.spyOn(h.store.receipts, 'reserve');
  const accept = vi.spyOn(box, 'accept');
  const head = box.deliverSystemHead.bind(box);
  if (rewrite) vi.spyOn(box, 'deliverSystemHead').mockImplementation((id, item, options) => head(id, item, {
    ...options, prepare: async () => {
      const prepared = await options.prepare();
      expect(h.stop?.state).toBe('retrying');
      if (change === '同值重写停止记录') h.stops.set(SID, h.stop!);
      if (change === '账号') h.bindAccount(SID, 'b');
      if (change === '目录') manager['cwdOf'].set(SID, h.cwd + '-new');
      if (change === '实例') manager['runners'].delete(SID);
      if (change === '关停代次') manager['shutdownEpoch']++;
      return prepared;
    },
  }));
  h.stops.set(SID, { kind: 'transient', reason: '已停止', cwd: h.cwd, attempts: 1, state: 'stopped', at: Date.now() });
  const result = await manager.coordinator.retry.execute(SID, h.stop!);
  if (change === '实例') manager['runners'].set(SID, runner);
  expect(result.ok).toBe(!rewrite);
  expect(accept).not.toHaveBeenCalled();
  expect(reserve).toHaveBeenCalledTimes(rewrite ? 0 : 1);
  if (rewrite) {
    expect(h.stop?.state).toBe(change === '同值重写停止记录' ? 'retrying' : 'stopped');
    expect(f.received()).toEqual(['首条']);
  } else {
    expect(reserve.mock.calls[0]![4]?.origin).toEqual({ kind: 'system' });
    await until(() => f.received().length === 2);
  }
});

it('暂扣消息替换旧实例而没有接替者时仍清理退出状态', async () => {
  const { h, manager, runner, box } = await idleHost();
  manager.coordinator.setHoldForRestart(true);
  manager['waitingOf'].set(SID, { delegates: 0, awaited: 1, queued: 0 });
  manager['persistentOf'].set(SID, 1);
  manager['compactFlows'].add(SID);
  const background = vi.spyOn(h.dots, 'setBackground');
  const waiting = vi.spyOn(h.dots, 'setWaiting');
  const flush = vi.spyOn(manager, 'flushPending' as never);
  runner.profileId = '旧工具快照';
  await manager['sendInternal'](SID, h.cwd, '暂扣', CONFIG, { msgId: second });
  await runner.whenClosed();
  expect(manager['runners'].has(SID)).toBe(false);
  expect(box.queue(SID)).toMatchObject([{ id: second, held: 'restart' }]);
  expect(manager['waitingOf'].has(SID)).toBe(false);
  expect(manager['persistentOf'].has(SID)).toBe(false);
  expect(manager['compactFlows'].has(SID)).toBe(false);
  expect(background).toHaveBeenCalledWith(SID, 0, 'claude');
  expect(waiting).toHaveBeenCalledWith(SID, false);
  expect(flush).toHaveBeenCalledWith(SID, { allowSpawn: true });
});

it('旧实例最后的状态和退出不能清除接替者的运行标记', async () => {
  const { h, manager, runner } = await idleHost();
  runner.shutdown();
  manager['runners'].delete(SID);
  const next = manager['recoveryRunner'](SID, h.cwd, CONFIG);
  manager['persistentOf'].set(SID, 1);
  const running = vi.spyOn(h.dots, 'setRunning');
  await runner.whenClosed();
  expect(manager['runners'].get(SID)).toBe(next);
  expect(manager['persistentOf'].get(SID)).toBe(1);
  expect(running).not.toHaveBeenCalledWith(SID, false);
});

it('替换工具快照时，真实旧进程关闭前新进程不会启动', async () => {
  const { f, h, manager, runner, box } = await idleHost();
  const session = h.dual.local.registry.peekLocal(SID)!;
  const close = session.close.bind(session);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const closing = vi.spyOn(session, 'close').mockImplementationOnce(async opts => { await gate; await close(opts); });
  runner.profileId = '旧工具快照';
  const closed = runner.whenClosed().then(() => expect(f.starts()).toHaveLength(1));
  try {
    await manager['sendInternal'](SID, h.cwd, '新进程', CONFIG, { msgId: second });
    await until(() => closing.mock.calls.length);
    expect(runner.exited).toBe(false);
    expect(f.starts()).toHaveLength(1);
    expect(box.queue(SID)).toMatchObject([{ id: second }]);
  } finally { release(); }
  await closed;
  await untilTurn(h, 'idle', second, '新实例未接替');
  expect(f.starts()).toHaveLength(2);
  expect(f.received()).toEqual(['首条', '新进程']);
});

it.each(['排空', '压缩', '交接', '换号', '额度压缩', '关闭'])('%s期间明确拒绝 /compact，不排队不开进程', async phase => {
  const { h, box, start } = setup();
  await start();
  const m = h.manager;
  if (phase === '排空') m.coordinator.setHoldForRestart(true);
  if (phase === '压缩') m['compactFlows'].add(SID);
  if (phase === '交接') m['activeHandoffs'].set(SID, { info: { state: 'preparing' }, jobs: m['jobsFor'](SID), cwd: h.cwd });
  if (phase === '换号') m['activeAccountSwitches'].set(SID, { stage: 'waiting' } as never);
  if (phase === '额度压缩') m['quotaCompacts'].set(SID, { phase: 'switching-out' } as never);
  if (phase === '关闭') m['shuttingDown'] = true;
  try {
    await expect(m['sendInternal'](SID, h.cwd, '/compact', CONFIG)).rejects.toThrow(phase);
    expect(box.queue(SID)).toEqual([]);
    expect(h.dual.hasOwner(SID)).toBe(false);
  } finally {
    m['shuttingDown'] = false;
    m['activeAccountSwitches'].delete(SID);
    m['quotaCompacts'].delete(SID);
  }
});

it('手动压缩应用配置期间开始回退：返回入口原拒绝原因，不留下压缩和暂扣', async () => {
  const { h, manager, f, box } = await idleHost();
  const session = h.dual.local.registry.peekLocal(SID)!;
  const info = session.info.bind(session);
  vi.spyOn(session, 'info').mockImplementationOnce(async () => {
    const result = await info();
    manager['exclusiveOps'].set(SID, '回退');
    return result;
  });
  try {
    expect(await manager.coordinator.run({ type: 'compact', sessionId: SID, focus: '进度' }, { by: 'user' }))
      .toEqual({ status: 'failed', code: 409, error: '会话正在回退' });
    expect(session.compactionRecord).toBeFalsy();
    expect(box.holdReasons(SID)).toEqual([]);
    expect(f.received()).toEqual(['首条']);
  } finally { manager['exclusiveOps'].delete(SID); }
});

it('/compact 空闲换号后在新账号续接原生历史，不写入信箱', async () => {
  const { h, runner, box, f } = await idleHost();
  expect(runner.accountId).toBe('a');
  expect(f.inputs().filter(t => t.user !== undefined)).toMatchObject([{ uuid: key, user: '首条' }]);
  expect(await h.manager.switchSessionAccount(SID, 'b', { force: false })).toEqual({ ok: true });
  await runner.whenClosed();
  expect(runner.exited).toBe(true);
  expect([h.store.get(SID)!.account.accountId, h.manager['accounts']!.boundAccount!(SID)]).toEqual(['b', 'b']);
  expect(h.store.intents('switch')).toEqual([]);
  await h.manager['sendInternal'](SID, h.cwd, '/compact', CONFIG);
  expect(h.manager['runners'].get(SID)?.accountId).toBe('b');
  expect(box.queue(SID)).toEqual([]);
  await until(() => f.received().some(text => text.startsWith('/compact')) || h.errors.length, '换号后假命令行未收到 /compact，宿主也未报告错误');
  expect(h.errors).toEqual([]);
  expect(f.starts().at(-1)).toMatchObject({ start: SID, account: 'claude-b', resume: true, compactProc: true });
  expect(f.received()).toEqual(['首条', '/compact']);
  expect(box.queue(SID)).toEqual([]);
  f.release();
});

it('/compact 替换账号已不符的空闲进程，不写入信箱', async () => {
  const { h, host, start, box, f } = setup();
  await start();
  // 历史本来就属于 b。另建尚未开轮的 a 实例，只有 /compact 能触发它的替换。
  h.bindAccount(SID, 'b');
  h.send('首条', key, true);
  await untilTurn(h, 'idle', key, '首轮未结束');
  expect(f.inputs().filter(t => t.user !== undefined)).toMatchObject([{ uuid: key, user: '首条' }]);
  const seed = h.manager['runners'].get(SID)!;
  expect(seed.accountId).toBe('b');
  seed.shutdown();
  await seed.whenClosed();
  h.bindAccount(SID, 'a');
  const runner = host.create(SID, { engine: 'claude', accountId: 'a', machine: 'local', cwd: h.cwd, isNew: false }, CONFIG);
  h.bindAccount(SID, 'b');
  expect([h.store.get(SID)!.account.accountId, h.manager['accounts']!.boundAccount!(SID)]).toEqual(['b', 'b']);
  expect(h.manager['runners'].get(SID)).toBe(runner);
  expect(runner).toMatchObject({ accountId: 'a', status: 'idle', exited: false });
  await h.manager['sendInternal'](SID, h.cwd, '/compact', CONFIG);
  await runner.whenClosed();
  expect(runner.exited).toBe(true);
  expect(h.manager['runners'].get(SID)).not.toBe(runner);
  expect(h.manager['runners'].get(SID)?.accountId).toBe('b');
  expect(box.queue(SID)).toEqual([]);
  await until(() => f.received().some(text => text.startsWith('/compact')) || h.errors.length, '换号后假命令行未收到 /compact，宿主也未报告错误');
  expect(h.errors).toEqual([]);
  expect(f.starts().at(-1)).toMatchObject({ start: SID, account: 'claude-b', resume: true, compactProc: true });
  expect(f.received()).toEqual(['首条', '/compact']);
  expect(box.queue(SID)).toEqual([]);
  f.release();
});

it('/compact 替换工具快照不符的空闲进程，仍是控制命令', async () => {
  const { h, manager, runner, box, f } = await idleHost();
  runner.profileId = '旧工具快照';
  await manager['sendInternal'](SID, h.cwd, '/compact', CONFIG);
  await runner.whenClosed();
  expect(manager['runners'].get(SID)).not.toBe(runner);
  await until(() => f.received().some(text => text.startsWith('/compact')));
  expect(box.queue(SID)).toEqual([]);
  f.release();
});

it('停止记录同时有待答卡片，外部通知不能提前放行', async () => {
  const { h, box, start, accept, f } = staleCard('plan');
  await accept();
  h.stops.set(SID, { kind: 'transient', reason: '已停止', cwd: h.cwd, attempts: 1, state: 'stopped', at: Date.now() });
  await start();
  expect(await notifySession(h.manager.coordinator, SID, '内部通知', 'restart:1', 'restart')).toBe(true);
  await box.whenIdle(SID);
  expect(box.queue(SID)).toHaveLength(2);
  expect(f.starts()).toEqual([]);
  expect(h.stop?.state).toBe('stopped');
});

it('整理指令等待期间交接被取消，调用方不报告失败或覆盖接替者', async () => {
  const { h, manager, runner } = await idleHost();
  const fail = vi.spyOn(manager.handoffs, 'failHandoff');
  const hold = runner.holdForHandoff.bind(runner);
  const next = { info: { state: 'wrapping' as const }, jobs: manager['jobsFor'](SID), cwd: h.cwd };
  vi.spyOn(runner, 'holdForHandoff').mockImplementation(async id => {
    await hold(id);
    if (!id) return;
    manager.handoffs.endHandoff(SID, manager['activeHandoffs'].get(SID)!, { state: 'cancelled' });
    manager['activeHandoffs'].set(SID, next);
  });
  const result = await manager.startHandoff(SID, { organize: { account: 'a', model: 'sonnet' }, target: { account: 'b', model: 'sonnet' } });
  expect(result).toMatchObject({ ok: false, code: 409, error: '交接已取消' });
  expect(fail).not.toHaveBeenCalled();
  expect(manager['activeHandoffs'].get(SID)).toBe(next);
  manager['activeHandoffs'].delete(SID);
});

it('过期的交接整理指令不建实例', async () => {
  const { h, start } = setup();
  await start();
  const active = { info: { state: 'preparing' as const }, jobs: h.manager['jobsFor'](SID), cwd: h.cwd };
  await expect(h.manager['sendInternal'](SID, h.cwd, '整理', CONFIG, { handoff: active, source: 'system' })).rejects.toThrow(/交接/);
  expect(h.dual.hasOwner(SID)).toBe(false);
});

it('整理指令等待暂扣时交接已结束，不发给旧实例', async () => {
  const { h, manager, runner } = await idleHost();
  const active = { info: { state: 'preparing' as const }, jobs: manager['jobsFor'](SID), cwd: h.cwd };
  manager['activeHandoffs'].set(SID, active);
  const send = vi.spyOn(runner, 'send');
  const pending = manager['sendInternal'](SID, h.cwd, '整理', CONFIG, { handoff: active, source: 'system' });
  manager.handoffs.endHandoff(SID, active, { state: 'cancelled' });
  await expect(pending).rejects.toThrow(/交接/);
  expect(send).not.toHaveBeenCalled();
});

it('队首反复延后时再发送也结束前台等待，立即发送有结果', async () => {
  const { h, box, accept, host, start } = setup();
  await start();
  vi.spyOn(host, 'create').mockImplementation(() => { throw new Error('准备失败'); });
  await accept();
  await box.whenIdle(SID);
  const end = vi.spyOn(h.manager['foreground'], 'end');
  await h.manager['send']({ send() {} }, { t: 'send', sessionId: SID, cwd: h.cwd, text: '后项', id: second, mode: 'later', isNew: false });
  await box.whenIdle(SID);
  expect(end).toHaveBeenCalledWith(SID);
  // 用户再次发送要重新看到原因；系统自动唤醒和立即发送不重复通知。
  expect(host.onDeliveryDeferred).toHaveBeenCalledTimes(2);
  box.wakeHead(SID);
  await box.whenIdle(SID);
  const send = vi.fn();
  await h.manager['queueSendNow']({ send }, SID, key);
  expect(send).toHaveBeenCalledWith({ t: 'error', message: '准备失败' });
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ t: 'queue', sessionId: SID }));
  expect(host.onDeliveryDeferred).toHaveBeenCalledTimes(2);
});

it('纯本机账号从开库到发送完成不探测虚拟机', async () => {
  const f = fixture = crashFixture('claude', undefined, {
    accounts: [{ id: 'host-only', label: '仅本机', placement: 'host' }],
  });
  const status = vi.spyOn(f.vm!.vm, 'status');
  const h = f.boot();
  h.bindAccount(SID, 'host-only');
  h.sendTo(SID, '纯本机', key, true);
  await untilTurn(h, 'idle', key, '本机发送未完成');
  expect(f.received()).toEqual(['纯本机']);
  expect(status).not.toHaveBeenCalled();
});

it('虚拟机启动失败不遗留占用，不吞掉原件', async () => {
  const { f, h, box, host, accept, start } = setup({ accounts: [{ id: 'vm-a', label: 'VM', placement: 'vm', namespaceId: 'ns-a' }] });
  f.vm!.failNext();
  await start();
  await accept();
  await box.whenIdle(SID);
  expect(f.vm!.startCount).toBe(1);
  await until(() => !h.dual.hasOwner(SID));
  expect(f.vm!.lifecycle.activeUses()).toBe(0);
  expect(h.store.receipts.hasPending(SID)).toBe(false);
  expect(box.queue(SID)).toMatchObject([{ text: '首条' }]);
  expect(host.onDeliveryDeferred).toHaveBeenCalledOnce();
  expect(f.received()).toEqual([]);
});

it.each(['关闭', '异常退出'])('虚拟机启动中登记使用，排空不重复占用，%s后归零', async end => {
  const { f, h, accept, start } = setup({ accounts: [{ id: 'vm-a', label: 'VM', placement: 'vm', namespaceId: 'ns-a' }] });
  const vm = f.vm!;
  const gate = vm.block();
  const acquire = vi.spyOn(vm.lifecycle, 'acquire');
  try {
    await start();
    await accept('HOLD');
    await until(() => gate.waiting);
    expect(h.manager.coordinator.state(SID)).toBe('waiting-env');
    expect(acquire).toHaveBeenCalledWith(expect.objectContaining({ kind: 'session' }), expect.objectContaining({ start: true }));
  } finally { gate.resolve(); }
  await untilTurn(h, 'running', key, '虚拟机回合未开始');
  expect(vm.lifecycle.activeUses()).toBe(1);
  const count = acquire.mock.calls.length;
  const draining = h.manager.coordinator.drainSession(SID);
  expect(vm.lifecycle.activeUses()).toBe(1);
  expect(acquire).toHaveBeenCalledTimes(count);
  if (end === '关闭') await h.close();
  else await vm.crashVm();
  await until(() => vm.lifecycle.activeUses() === 0);
  await draining;
});

it('等待虚拟机期间撤回，释放启动门后不投递', async () => {
  const { f, h, box, accept, start } = setup({ accounts: [{ id: 'vm-a', label: 'VM', placement: 'vm', namespaceId: 'ns-a' }] });
  const gate = f.vm!.block();
  try {
    await start();
    await accept();
    await until(() => gate.waiting);
    expect(box.queue(SID)).toMatchObject([{ held: 'env' }]);
    expect(h.store.receipts.hasPending(SID)).toBe(false);
    expect(await box.cancel(SID, key)).toEqual({ ok: true, text: '首条' });
  } finally { gate.resolve(); }
  await box.whenIdle(SID);
  await until(() => !h.dual.hasOwner(SID));
  expect(f.vm!.lifecycle.activeUses()).toBe(0);
  expect(f.received()).toEqual([]);
  expect(box.queue(SID)).toEqual([]);
});
