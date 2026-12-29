import { mkdtempSync, rmdirSync, unlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Actor, Command, Operation } from './contract.js';
import { FrontInbox, type FrontPort, type FrontResult } from './front.js';
import { FrontRecovery } from './frontRecovery.js';
import { HubMergeLedger } from './mergeLedger.js';
import { transition } from './rules.js';
import { HubStore } from './store.js';

let directory: string;
let file: string;
let store: HubStore;
let inbox: FrontInbox;
let port: FrontPort;
const op: Operation = { id: 'a', fingerprint: 'fp', actor: { role: 'user' }, at: 123 };
const text = ' 请开发一个新功能？\n';
const notify = vi.fn();

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'cosyee-hub-front-'));
  file = join(directory, 'hub.sqlite');
  store = new HubStore(file);
  notify.mockClear();
  port = { answer: vi.fn(async (): Promise<FrontResult> => 'unknown'), inspect: vi.fn(async (): Promise<FrontResult> => 'unknown') };
  inbox = new FrontInbox(file, port, notify);
});

afterEach(() => {
  vi.useRealTimers();
  inbox.close();
  store.close();
  unlinkSync(file);
  rmdirSync(directory);
});

it('同步登记一次，原文、指纹和入口不可替换；两向冲突都不落第二份事实', () => {
  const route = inbox.routeAuto;
  route(op, text);
  route({ ...op, at: 456 }, text);
  expect(notify).toHaveBeenCalledTimes(1);
  expect(port.answer).not.toHaveBeenCalled();
  expect(inbox.snapshot()).toEqual({ revision: 1, records: [{ seq: 1, id: 'a', text, at: 123, state: 'pending' }] });
  const conflict = expect.objectContaining({ status: 409 });
  expect(() => route(op, text.trim())).toThrowError(conflict);
  expect(() => route({ ...op, fingerprint: 'other' }, text)).toThrowError(conflict);
  expect(() => route({ ...op, handledLetterId: 'letter' }, text)).toThrowError(expect.objectContaining({ status: 403 }));
  expect(() => store.create(op, 'w', text)).toThrow();
  expect(store.snapshot().tasks).toEqual([]);
  const taskOp = { ...op, id: 'b' };
  store.create(taskOp, 'w', text);
  expect(() => route(taskOp, text)).toThrowError(conflict);
  expect(inbox.unsettled()).toEqual([{ seq: 1, id: 'a' }]);
});

it('前台不能抢占合并号，宿主可在同库占号并写入终证', async () => {
  let task = store.create(op, 'w', text);
  const analyst: Actor = { role: 'analyst', sessionId: task.owners.analyst };
  const architect: Actor = { role: 'architect', sessionId: task.owners.architect };
  function step(actor: Actor, command: Command) {
    const change = transition(task, actor, command, op.at);
    task = store.commit({ ...op, id: command.type, actor }, task.revision, command, change);
  }
  step(analyst, { type: 'baseline', baseline: { goal: '升序', criteria: ['排序'], scope: ['列表'],
    simpleFix: true, singleModule: true, unchangedContract: true, rationale: '只改比较器' } });
  step(op.actor, { type: 'intent', key: task.intentKey! });
  step(architect, { type: 'submit', delivery: { base: 'base', commit: 'tip', version: 1, requirement: 1, contract: task.contract,
    summary: '排序', risks: [], choices: [], evidence: [{ criterion: '排序', environment: '合成', method: '点击',
      wiring: '列表', result: 'pass', log: { ref: 'log', digest: 'digest' } }] } });
  step(analyst, { type: 'accept', pass: true, version: 1, reason: '已核对' });
  step(op.actor, { type: 'deliver', key: task.deliveryKey!, op: 'merge' });
  const { id: taskId, revision, workspaceId } = task;
  const id = `hub:merge:${taskId}:${revision}`;
  const request = { id, taskId, revision, workspaceId, approved: task.approved! };
  const reject = () => expect(() => inbox.routeAuto({ ...op, id }, text)).toThrowError(expect.objectContaining({ status: 403 }));
  reject();
  const ledger = new HubMergeLedger(file);
  try {
    expect(await ledger.cas((await ledger.load(taskId, revision))!, { request, state: 'unknown' })).toBe(true);
    reject();
    expect(await ledger.cas((await ledger.load(taskId, revision))!, { request, state: 'merged', commit: 'result' })).toBe(true);
    expect(store.history(taskId).at(-1)).toMatchObject({ revision: revision + 1,
      operation: { id, actor: { role: 'mergeHost' } }, event: { type: 'merged', commit: 'result' } });
    reject();
    expect(inbox.snapshot()).toEqual({ revision: 0, records: [] });
    expect(notify).not.toHaveBeenCalled();
  } finally {
    ledger.close();
  }
});

it('断线重开只查原请求；明确未受理才允许下一轮同号重试，受理后仍等答复', async () => {
  port.answer = vi.fn(async () => { throw new Error('断线'); });
  inbox.routeAuto(op, text);
  await expect(inbox.reconcile('a')).rejects.toThrow('断线');
  inbox.close();
  inbox = new FrontInbox(file, port, notify);
  inbox.routeAuto({ ...op, at: 999 }, text);
  await inbox.reconcile('a');
  expect(port.inspect).toHaveBeenCalledWith({ id: 'a', text, at: 123 });
  expect(port.answer).toHaveBeenCalledTimes(1);
  expect(inbox.snapshot().records[0].state).toBe('unknown');
  port.inspect = async () => 'absent';
  await inbox.reconcile('a');
  expect(inbox.snapshot().records[0].state).toBe('pending');
  port.answer = async () => 'accepted';
  await inbox.reconcile('a');
  await expect(inbox.reconcile('a')).rejects.toMatchObject({ status: 503 });
  expect(inbox.snapshot().records[0].state).toBe('accepted');
  port.inspect = async () => ({ id: 'a', kind: 'clarify', text: '具体指哪个工作空间？' });
  await inbox.reconcile('a');
  expect(inbox.snapshot().records[0]).toMatchObject({ state: 'clarify', reply: '具体指哪个工作空间？' });
  expect(inbox.unsettled()).toEqual([]);
  expect(store.unsettled()).toEqual([]);
  expect(store.snapshot().tasks).toEqual([]);
});

it('只查跳过缺失、待发和已结；受理后拒绝 absent，查到澄清才结信', async () => {
  inbox.routeAuto(op, text);
  await inbox.inspect('missing');
  await inbox.inspect('a');
  expect(port.answer).not.toHaveBeenCalled();
  expect(port.inspect).not.toHaveBeenCalled();
  await inbox.reconcile('a');
  vi.mocked(port.inspect).mockResolvedValueOnce('accepted').mockResolvedValueOnce('absent')
    .mockResolvedValueOnce({ id: 'a', kind: 'clarify', text: '哪一个？' });
  await inbox.inspect('a');
  await expect(inbox.inspect('a')).rejects.toMatchObject({ status: 503 });
  expect(inbox.snapshot().records[0].state).toBe('accepted');
  await inbox.inspect('a');
  await inbox.inspect('a');
  expect(inbox.snapshot().records[0].state).toBe('clarify');
  expect(port.inspect).toHaveBeenCalledTimes(3);
  expect(port.answer).toHaveBeenCalledTimes(1);
});

it('旧表升级只给旧号一次发送机会，新收件仍有首发和一次重发', async () => {
  inbox.routeAuto(op, text);
  inbox.close();
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const db = new DatabaseSync(file);
  try { db.exec('ALTER TABLE hub_front DROP COLUMN sends'); } finally { db.close(); }
  inbox = new FrontInbox(file, port, notify);
  vi.mocked(port.answer).mockResolvedValue('absent');
  expect(await inbox.reconcile('a')).toBe('blocked');
  expect(await inbox.reconcile('a')).toBe('blocked');
  inbox.routeAuto({ ...op, id: 'b' }, text);
  expect(await inbox.reconcile('b')).toBe('retry');
  expect(await inbox.reconcile('b')).toBe('blocked');
  expect(port.answer).toHaveBeenCalledTimes(3);
});

async function exhaust() {
  vi.useFakeTimers();
  inbox.routeAuto(op, text);
  const recovery = new FrontRecovery(inbox, vi.fn());
  await recovery.wake();
  await vi.advanceTimersByTimeAsync(36000);
  return recovery;
}

it('末次自动查证退回待发，游标不回退也能原号重发一次', async () => {
  vi.mocked(port.inspect).mockResolvedValueOnce('unknown').mockResolvedValueOnce('unknown').mockResolvedValueOnce('absent');
  vi.mocked(port.answer).mockResolvedValueOnce('unknown').mockResolvedValueOnce({ id: 'a', kind: 'answer', text: '好' });
  const recovery = await exhaust();
  await recovery.wake();
  expect(port.inspect).toHaveBeenCalledTimes(3);
  expect(port.answer).toHaveBeenCalledTimes(2);
  expect(port.answer).toHaveBeenNthCalledWith(2, { id: 'a', text, at: 123 });
  expect(inbox.snapshot().records[0].state).toBe('answer');
  expect(vi.getTimerCount()).toBe(0);
  await recovery.stop();
});

it('耗尽只查落库后另行重发；再次耗尽退回待发，显式查证和重开均不再投递', async () => {
  const recovery = await exhaust();
  vi.mocked(port.answer).mockClear();
  vi.mocked(port.inspect).mockClear().mockResolvedValue('absent');
  const inspect = inbox.inspect.bind(inbox);
  const observed: unknown[] = [];
  vi.spyOn(inbox, 'inspect').mockImplementationOnce(async id => {
    const effect = await inspect(id);
    observed.push(effect, inbox.snapshot().records[0].state, vi.mocked(port.answer).mock.calls.length);
    return effect;
  });
  const flight = recovery.reconcileExhausted('a');
  expect(recovery.reconcileExhausted('a')).toBe(flight);
  await flight;
  expect(observed).toEqual(['retry', 'pending', 0]);
  expect(port.inspect).toHaveBeenCalledTimes(1);
  expect(port.answer).toHaveBeenCalledWith({ id: 'a', text, at: 123 });
  vi.mocked(port.inspect).mockResolvedValue('unknown');
  await vi.advanceTimersByTimeAsync(36000);
  vi.mocked(port.inspect).mockResolvedValue('absent');
  await recovery.reconcileExhausted('a');
  await recovery.reconcileExhausted('a');
  expect(inbox.snapshot().records[0].state).toBe('pending');
  expect(port.inspect).toHaveBeenCalledTimes(5);
  await recovery.stop();
  inbox.close();
  inbox = new FrontInbox(file, port, notify);
  const restarted = new FrontRecovery(inbox, vi.fn());
  await restarted.wake();
  await vi.advanceTimersByTimeAsync(120000);
  expect(port.answer).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
  await restarted.stop();
});

it('首轮退避即证实 absent，重发仍 unknown 再退回时不再启动第三次发送', async () => {
  vi.mocked(port.inspect).mockResolvedValue('absent');
  const recovery = await exhaust();
  await recovery.wake();
  expect(port.answer).toHaveBeenCalledTimes(2);
  expect(port.inspect).toHaveBeenCalledTimes(2);
  expect(inbox.snapshot().records[0].state).toBe('pending');
  expect(vi.getTimerCount()).toBe(0);
  await recovery.stop();
});

it('耗尽项已由其他只查退回待发，即使有预算也不因显式查证发送', async () => {
  const recovery = await exhaust();
  vi.mocked(port.inspect).mockResolvedValue('absent');
  expect(await inbox.inspect('a')).toBe('retry');
  await recovery.reconcileExhausted('a');
  expect(port.inspect).toHaveBeenCalledTimes(4);
  expect(port.answer).toHaveBeenCalledTimes(1);
  await recovery.stop();
});

it('查证退回待发的落库通知中停止，屏障内外均不重发', async () => {
  const recovery = await exhaust();
  vi.mocked(port.inspect).mockResolvedValue('absent');
  let stopping: Promise<void> | undefined;
  notify.mockImplementationOnce(() => { stopping = recovery.stop(); });
  const flight = recovery.reconcileExhausted('a');
  await flight;
  expect(stopping).toBe(flight);
  expect(inbox.snapshot().records[0].state).toBe('pending');
  await recovery.wake();
  await recovery.reconcileExhausted('a');
  await vi.advanceTimersByTimeAsync(60000);
  expect(port.answer).toHaveBeenCalledTimes(1);
});

it('错号不落答复，迟到对账不得覆盖先完成的回答', async () => {
  inbox.routeAuto(op, text);
  port.answer = async () => ({ id: 'b', kind: 'answer', text: '错号' });
  await expect(inbox.reconcile('a')).rejects.toMatchObject({ status: 503 });
  let finish!: (result: FrontResult) => void;
  port.inspect = () => new Promise(resolve => { finish = resolve; });
  const late = inbox.inspect('a');
  port.inspect = async () => ({ id: 'a', kind: 'answer', text: '回答' });
  await inbox.reconcile('a');
  const done = inbox.snapshot();
  expect(done.records[0]).toMatchObject({ state: 'answer', reply: '回答' });
  finish('absent');
  expect(await late).toBe('unchanged');
  inbox.routeAuto(op, text);
  expect(inbox.snapshot()).toEqual(done);
  expect(store.snapshot().tasks).toEqual([]);
});
