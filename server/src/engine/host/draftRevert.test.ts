// 只有受理前拒收和用户主动撤回才退稿；启动失败和未决回执由信箱保管。
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Manager } from '../../claude/manager.js';
import { testSessions } from '../../session/sessionFixture.js';
import { DotState } from '../../state.js';
import { StopStore } from '../../stops.js';
import { StateStore } from '../../workspaces.js';
import { SessionStore } from '../../session/store.js';
import { fault } from '../contract.js';
import { Session } from '../runtime/session.js';
import type { RecordData } from '../runtime/store.js';
import { testDual } from '../testing/testDual.js';
import { CONFIG, crashFixture, SID as id, untilTurn } from './crashFixture.js';
import type { LocalMainEngine } from './mainEngine.js';

const msgId = (n: number) => `0000000${n}-0000-4000-8000-000000000000`;
const config = { model: 'm1', effort: 'high' } as const;
const oldTurn = { turnId: 'old', startedBy: 'engine' as const, startedAt: 1, messageIds: [] };
const draftRecord = (cwd: string, accountId = 'dev'): RecordData => ({
  sessionId: id, cwd, account: { machine: 'local', type: 'codex', accountId },
  kind: 'chat', model: 'm1', revision: 0, createdAt: 1, lastActiveAt: 1,
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

function setupDual(dir: string) {
  const database = join(dir, 'engine.sqlite');
  const dual = testDual({ database });
  const { store, mailbox } = dual.local;
  const forget = vi.spyOn(mailbox, 'forget');
  const options = vi.spyOn(dual, 'local', 'get');
  return { dual, store, forget, options };
}

function sender(manager: Manager) {
  const sent = vi.fn();
  const client = { send: sent };
  manager.addClient(client);
  const messages = (type: string) => sent.mock.calls.map(([m]) => m).filter(m => m.t === type);
  return { client, messages, rejected: () => messages('send.rejected'), errors: () => messages('error') };
}

async function setup(engineAccount?: (engine: unknown, account?: string) => { id: string; dir: string } | null) {
  const dir = mkdtempSync(join(tmpdir(), 'cosyee-host-'));
  vi.stubEnv('COSYEE_HOME', dir);
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(dir, 'claude'));
  const state = new StateStore(join(dir, 'state.json')), dots = new DotState(state), stops = new StopStore(state);
  const sessionStore = new SessionStore({ state, enginesFile: join(dir, 'bindings.json') });
  const { dual, store, options } = setupDual(dir);
  const discard = vi.spyOn(dual, 'discard');
  const sessions = testSessions(dots);
  const manager = new Manager({
    dual, sessionStore, dots, stops, sessions,
    engineAccount: engineAccount ?? ((_: unknown, account = 'dev') => ({ id: account, dir })), deferRecover: true, retryPollMs: 0,
  } as never);
  await manager.coordinator.recovery.startRecovery();
  const box = dual.local.mailbox;
  const create = dual.create.bind(dual);
  // 保留真实宿主、旧实例退出和预留流程，只在启动命令行的边界注入明确失败。
  const prepare = vi.fn<LocalMainEngine['prepareMainDelivery']>().mockResolvedValue({ status: 'deferred', error: '启动失败' });
  const made = vi.spyOn(dual, 'create').mockImplementation(context => {
    const runner = create(context) as LocalMainEngine;
    vi.spyOn(runner, 'prepareMainDelivery').mockImplementation(prepare);
    vi.spyOn(runner, 'shutdown');
    return runner;
  });
  const ws = sender(manager);
  const post = (n: number, isNew: boolean, engine: 'claude' | 'codex' | 'agy' = 'codex', account?: string) => manager.handle(ws.client, {
    t: 'send', sessionId: id, cwd: dir, isNew, text: '正文' + n, id: msgId(n), ...(account ? { account } : {}),
    config: { engine, ...config } });
  const pending = async (...numbers: number[]) => {
    await vi.waitFor(() => expect(box.sessionError(id)).toBe('启动失败'));
    await box.whenIdle(id);
    expect(box.entries(id)).toMatchObject(numbers.map(n => ({ id: msgId(n), text: '正文' + n, state: 'pending' })));
    expect(store.pending(id).map(item => item.messageId)).toEqual(numbers.map(msgId));
    expect(manager['profiles'].isBound(id)).toBe(true);
    expect(manager['drafts'].has(id)).toBe(false);
    expect(ws.rejected()).toEqual([]);
    expect(made).toHaveBeenCalled();
    return made.mock.lastCall![0];
  };
  const cancel = async (n: number) => {
    manager.handle(ws.client, { t: 'queue.cancel', sessionId: id, id: msgId(n) });
    await vi.waitFor(() => expect(ws.messages('queue.cancelled')).toContainEqual({
      t: 'queue.cancelled', sessionId: id, id: msgId(n), ok: true, text: '正文' + n,
    }));
    expect(store.pending(id).map(item => item.messageId)).not.toContain(msgId(n));
  };
  const close = async () => {
    await manager.shutdown(); await dual.dispose(); sessions.transcripts.titles.close(); await state.idle(); state.closeAccounts();
  };
  return { manager, dir, dual, options, sessionStore, stops, store, made, prepare, discard, ...ws, post, pending, cancel, box, close };
}

describe('首条消息的受理与退稿', () => {
  it.each(['claude', 'codex'] as const)('%s：受理事务写入失败只退稿一次，用户重发才能启动', async engine => {
    const f = await setup();
    try {
      f.manager.createDraft(id, f.dir, { engine, ...config });
      vi.spyOn(f.store, 'enqueue').mockImplementationOnce(() => { throw new Error('写入失败'); });
      f.post(1, true, engine);
      await vi.waitFor(() => expect(f.rejected()).toEqual([{ t: 'send.rejected', sessionId: id, id: msgId(1), retryNew: true }]));
      expect(f.errors().map(e => e.message)).toEqual(['写入失败']);
      expect(f.box.messageState(id, msgId(1))).toBe('absent');
      expect(f.box.opening(id)).toBeUndefined();
      expect(f.manager['drafts'].has(id)).toBe(true);
      expect(f.manager['profiles'].isBound(id)).toBe(false);
      expect(f.sessionStore.configOf(id)).toMatchObject(config);
      expect(f.made).not.toHaveBeenCalled();
      f.post(2, true, engine);
      await vi.waitFor(() => expect(f.prepare).toHaveBeenCalledOnce());
      expect(f.made.mock.lastCall![0].init.isNew).toBe(true);
      expect(f.box.queue(id)).toMatchObject([{ id: msgId(2), text: '正文2' }]);
      expect(f.rejected()).toHaveLength(1);
    } finally { await f.close(); }
  });

  it.each(['claude', 'codex'] as const)('%s：启动失败保留原件；主动撤回才作废实例，保留账号、模型、强度', async engine => {
    const f = await setup();
    try {
      f.post(1, true, engine);
      const context = await f.pending(1);
      const runner = f.manager['runners'].get(id)!;
      expect(f.errors().map(e => e.message)).toEqual(['启动失败']);
      expect(f.discard).not.toHaveBeenCalled();
      if (engine === 'codex') context.onNativeId('thread-1');
      f.post(1, true, engine);
      await f.box.whenIdle(id);
      expect(f.prepare).toHaveBeenCalledOnce();
      expect(f.made).toHaveBeenCalledOnce();
      await f.cancel(1);
      await runner.whenClosed();
      expect(f.manager['profiles'].isBound(id)).toBe(false);
      expect(f.manager['drafts'].has(id)).toBe(true);
      expect(f.manager['runners'].has(id)).toBe(false);
      expect(runner.shutdown).toHaveBeenCalledOnce();
      expect(f.discard).toHaveBeenCalledOnce();
      expect(f.sessionStore.configOf(id)).toMatchObject(config);
      if (engine === 'codex') expect(f.sessionStore.binding(id)).toEqual({ engine: 'codex', accountId: 'dev' });
      context.init.hooks.onStopped?.({ kind: 'transient', reason: '迟到' } as never);
      expect(f.stops.get(id)).toBeFalsy();
      expect(f.made).toHaveBeenCalledOnce();
      f.post(2, true, engine);
      const next = await f.pending(2);
      expect(f.made).toHaveBeenCalledTimes(2);
      expect(next.init.isNew).toBe(true);
      expect(next.nativeId).toBeUndefined();
    } finally { await f.close(); }
  });

  it('缺配置：已受理原件留库，显示带类型的停止提示；主动撤回再发清除提示', async () => {
    const f = await setup();
    try {
      const setup = { need: 'login', type: 'codex', accountId: 'dev' } as const;
      const reason = '这个账号还没登录，请登录后重发';
      f.prepare.mockRejectedValueOnce(fault('ACCOUNT_UNAVAILABLE', reason, { detail: { setup } }));
      f.post(1, true);
      await vi.waitFor(() => expect(f.stops.get(id)).toMatchObject({ kind: 'fatal', state: 'stopped', reason, setup }));
      await f.box.whenIdle(id);
      expect(f.box.queue(id)).toMatchObject([{ id: msgId(1), text: '正文1' }]);
      expect(f.rejected()).toEqual([]);
      expect(f.errors()).toEqual([]);
      await f.cancel(1);
      f.post(2, true);
      await f.pending(2);
      expect(f.stops.get(id)).toBeFalsy();
      expect(f.made).toHaveBeenCalledTimes(2);
      expect(f.prepare).toHaveBeenCalledTimes(2);
    } finally { await f.close(); }
  });

  it('受理前账号不可用：只退稿一次，再问引擎区分没登录、停用或不存在', async () => {
    const f = await setup(() => null);
    const checkAccount = vi.fn(async () => { throw fault('ACCOUNT_UNAVAILABLE', '这个账号已停用，请启用后重发', { detail: { setup: { need: 'account', type: 'codex', accountId: 'dev' } } }); });
    vi.spyOn(f.dual.local.registry, 'checkAccount').mockImplementation(checkAccount);
    try {
      f.post(1, true, 'codex', 'dev');
      await vi.waitFor(() => expect(f.stops.get(id)?.setup).toMatchObject({ need: 'account', type: 'codex' }));
      expect(f.rejected()).toEqual([{ t: 'send.rejected', sessionId: id, id: msgId(1), retryNew: true }]);
      expect(f.box.messageState(id, msgId(1))).toBe('absent');
      expect(f.manager['profiles'].isBound(id)).toBe(false);
      expect(checkAccount).toHaveBeenCalledOnce();
      expect(f.stops.get(id)?.reason).toBe('这个账号已停用，请启用后重发');
      expect(f.errors()).toEqual([]);
      expect(f.made).not.toHaveBeenCalled();
    } finally { await f.close(); }
  });

  it('撤回草稿后可以改用别的账号再发', async () => {
    const f = await setup();
    try {
      f.post(1, true);
      (await f.pending(1)).onNativeId('thread-1');
      await f.cancel(1);
      f.post(2, true, 'codex', 'other');
      expect((await f.pending(2)).accountId).toBe('other');
    } finally { await f.close(); }
  });

  it('非 Claude 撤回后换引擎：拒绝旧账号，未指定时按新引擎默认账号绑定', async () => {
    const accounts: Record<string, string[]> = { codex: ['codex-a'], agy: ['agy-default', 'agy-b'] };
    const f = await setup((eng, req) => {
      const list = accounts[String(eng)] ?? [];
      if (req) return list.includes(req) ? { id: req, dir: tmpdir() } : null;
      return list[0] ? { id: list[0], dir: tmpdir() } : null;
    });
    try {
      f.post(1, true, 'codex', 'codex-a');
      (await f.pending(1)).onNativeId('thread-1');
      f.store.save({ ...draftRecord(f.dir, 'codex-a'), native: { kind: 'thread', id: 'thread-1' } });
      await f.cancel(1);
      expect(f.sessionStore.binding(id)).toEqual({ engine: 'codex', accountId: 'codex-a' });
      await vi.waitFor(() => expect(f.store.get(id)).toBeUndefined());
      // 原账号仍可用，避免空账号目录把跨引擎的选号错误解释成缺登录。
      vi.spyOn(f.dual.local.registry, 'checkAccount').mockResolvedValue(undefined);
      f.post(2, true, 'agy', 'codex-a');
      await vi.waitFor(() => expect(f.errors().at(-1)?.message).toContain('引擎账号不可用'));
      expect(f.made).toHaveBeenCalledOnce();
      expect(f.rejected()).toEqual([{ t: 'send.rejected', sessionId: id, id: msgId(2), retryNew: true }]);
      f.post(3, true, 'agy');
      await vi.waitFor(() => expect(f.made).toHaveBeenCalledTimes(2));
      await f.box.whenIdle(id);
      expect(f.box.queue(id)).toMatchObject([{ id: msgId(3), text: '正文3' }]);
      expect(f.rejected()).toHaveLength(1);
      const next = f.made.mock.lastCall![0];
      expect(next).toMatchObject({ engine: 'agy', accountId: 'agy-default', init: { sessionId: id } });
      expect(next.nativeId).toBeUndefined();
      expect(f.sessionStore.binding(id)).toEqual({ engine: 'agy', accountId: 'agy-default' });
    } finally { await f.close(); }
  });

  it('非 Claude 撤回后换到 Claude 再发：清除旧引擎绑定并受理', async () => {
    const f = await setup();
    try {
      f.post(1, true, 'codex', 'dev');
      (await f.pending(1)).onNativeId('thread-1');
      await f.cancel(1);
      f.post(2, true, 'claude');
      expect((await f.pending(2)).engine).toBe('claude');
      expect(f.sessionStore.hasEngineBinding(id)).toBe(false);
      expect(f.made).toHaveBeenCalledTimes(2);
    } finally { await f.close(); }
  });

  it('已受理即禁止换引擎，拒绝新消息但不退回新会话', async () => {
    const f = await setup();
    try {
      f.post(1, true, 'codex', 'dev');
      (await f.pending(1)).onNativeId('thread-1');
      f.post(2, true, 'agy');
      expect(f.errors().at(-1)?.message).toContain('不能更换已有会话引擎');
      expect(f.rejected()).toEqual([{ t: 'send.rejected', sessionId: id, id: msgId(2) }]);
      expect(f.box.queue(id)).toMatchObject([{ id: msgId(1), text: '正文1' }]);
      expect(f.made).toHaveBeenCalledOnce();
    } finally { await f.close(); }
  });

  it.each(['回合已结束', '回合查询失败'] as const)('%s：撤回未开轮消息也不拆已有绑定', async state => {
    const f = await setup();
    try {
      f.post(1, true);
      (await f.pending(1)).onNativeId('thread-1');
      const runner = f.manager['runners'].get(id)!;
      f.store.save(draftRecord(f.dir));
      if (state === '回合已结束') {
        f.store.start(id, oldTurn);
        f.store.end(id, oldTurn, { outcome: 'ok' }, 2);
      } else {
        vi.spyOn(f.store, 'hasAnyTurn').mockImplementation(() => { throw new Error('query failed'); });
      }
      await f.cancel(1);
      expect(f.rejected()).toEqual([]);
      expect(f.sessionStore.binding(id)).toEqual({ engine: 'codex', accountId: 'dev', nativeId: 'thread-1' });
      expect(f.manager['profiles'].isBound(id)).toBe(true);
      expect(runner.shutdown).not.toHaveBeenCalled();
      expect(f.discard).not.toHaveBeenCalled();
    } finally { await f.close(); }
  });

  it.each(['当前实例', '退出中的旧实例'] as const)('%s关闭期间落库的回合会保留并阻止改绑', async kind => {
    const f = await setup();
    let finish!: () => void;
    const closed = new Promise<void>(done => { finish = done; });
    const closeOwner = () => { f.dual['owners'].delete(id); f.dual['retiring'].delete(id); finish(); };
    const target = { engine: 'agy', ...config } as const;
    try {
      f.post(1, true);
      await f.pending(1);
      f.store.save(draftRecord(f.dir));
      const owner = { whenClosed: () => closed } as LocalMainEngine;
      if (kind === '当前实例') f.dual['owners'].set(id, owner);
      else f.dual['retiring'].set(id, new Set([owner]));
      await f.cancel(1);
      expect(f.manager['revertedDrafts'].has(id)).toBe(true);
      expect(() => f.manager.validateSessionConfig(id, target, true)).toThrow('旧会话尚未退出');
      expect(f.store.get(id)).toBeDefined();
      f.store.start(id, oldTurn);
      f.store.end(id, oldTurn, { outcome: 'ok' }, 2);
      closeOwner();
      await vi.waitFor(() => expect(f.dual['unused'].has(id)).toBe(false));
      expect(f.store.hasTurn(id, oldTurn.turnId)).toBe(true);
      expect(() => f.manager.validateSessionConfig(id, target, true)).toThrow('不能更换已有会话引擎');
      expect(f.sessionStore.binding(id)).toEqual({ engine: 'codex', accountId: 'dev' });
    } finally { closeOwner(); await f.close(); }
  });

  it('引擎服务尚未打开时也检查已落库的回合，不初始化引擎服务', async () => {
    const f = await setup();
    const runtime = f.dual['runtime'];
    try {
      f.store.save({ ...draftRecord(f.dir), account: { machine: 'local', type: 'claude', accountId: 'dev' } });
      f.store.start(id, oldTurn);
      f.store.end(id, oldTurn, { outcome: 'ok' }, 2);
      f.options.mockClear();
      f.dual['runtime'] = undefined;
      expect(() => f.manager.validateSessionConfig(id, { engine: 'codex', model: 'm1', effort: 'high' }, true))
        .toThrow('不能更换已有会话引擎');
      expect(f.sessionStore.hasEngineBinding(id)).toBe(false);
      expect(f.options).not.toHaveBeenCalled();
    } finally { f.dual['runtime'] = runtime; await f.close(); }
  });

  it('真实信箱撤回最后一条只退一次；重复撤回和晚到的失败不再退', async () => {
    const f = await setup();
    try {
      const box = f.dual.local.mailbox;

      const revert = vi.spyOn(f.manager as never, 'revertDraft');
      await f.post(1, true);
      await f.post(2, false);
      await f.pending(1, 2);
      expect(box.entries(id)).toHaveLength(2);
      for (const n of [1, 2, 2]) {
        await f.manager['queueCancel'](f.client, id, msgId(n));
        expect(revert).toHaveBeenCalledTimes(n === 1 ? 0 : 1);
      }
      f.manager['rejectSend'](id, msgId(2));
      expect(revert).toHaveBeenCalledOnce();
      expect(f.manager.isDraft(id)).toBe(true);
      expect(f.discard).toHaveBeenCalledOnce();
    } finally { await f.close(); }
  });

  it('连发两条：失败保留原序，全部撤回才退回草稿', async () => {
    const f = await setup();
    try {
      f.post(1, true); f.post(2, false);
      await f.pending(1, 2);
      await f.cancel(1);
      expect(f.box.messageState(id, msgId(1))).toBe('withdrawn');
      await f.pending(2);
      expect(f.discard).not.toHaveBeenCalled();
      await f.cancel(2);
      expect(f.manager['drafts'].has(id)).toBe(true);
      expect(f.manager['profiles'].isBound(id)).toBe(false);
      expect(f.discard).toHaveBeenCalledOnce();
      expect(f.box.queue(id)).toEqual([]);
    } finally { await f.close(); }
  });

  it('已有消息开轮：后续投递明确失败只释放预留，原件留库', async () => {
    const f = crashFixture('claude');
    const h = f.boot();
    try {
      await h.manager.coordinator.recovery.startRecovery();
      const ws = sender(h.manager);
      const discard = vi.spyOn(h.dual, 'discard');
      const post = (n: number) => h.manager.handle(ws.client, { t: 'send', sessionId: id, cwd: h.cwd,
        config: CONFIG, id: msgId(n), isNew: n === 1, text: '正文' + n });
      post(1);
      await untilTurn(h, 'idle', msgId(1), '首条未开轮');
      const shutdown = vi.spyOn(h.manager['runners'].get(id)!, 'shutdown');
      const session = await h.dual.local.registry.session(id);
      const deliver = vi.spyOn(session, 'deliverReserved').mockResolvedValue({ status: 'deferred', error: '明确未发' });
      post(2);
      const box = h.dual.local.mailbox;
      await vi.waitFor(() => expect(box.sessionError(id)).toBe('明确未发'));
      await box.whenIdle(id);
      expect(deliver).toHaveBeenCalledOnce();
      expect(box.messageState(id, msgId(1))).toBe('confirmed');
      expect(box.entries(id)).toMatchObject([{ id: msgId(2), text: '正文2', state: 'pending' }]);
      expect(h.store.receipts.hasPending(id)).toBe(false);
      expect(f.received()).toEqual(['正文1']);
      expect(ws.rejected()).toEqual([]);
      expect(shutdown).not.toHaveBeenCalled();
      expect(discard).not.toHaveBeenCalled();
    } finally { await f.dispose(); }
  });

  it('发送者已断线：启动失败仍保留受理原件，不发退稿通知', async () => {
    const f = await setup();
    try {
      f.post(1, true);
      f.manager.removeClient(f.client);
      await f.pending(1);
      expect(f.discard).not.toHaveBeenCalled();
    } finally { await f.close(); }
  });

  it('投递不明：未决回执阻挡后队，重复发送和唤醒都不重投，等待用户处置', async () => {
    const f = crashFixture('claude');
    const h = f.boot();
    try {
      await h.manager.coordinator.recovery.startRecovery();
      const ws = sender(h.manager);
      const deliver = vi.spyOn(Session.prototype, 'deliverReserved').mockResolvedValue({ status: 'unknown', error: '结果不明' });
      const post = (n: number) => h.manager.handle(ws.client, { t: 'send', sessionId: id, cwd: h.cwd,
        config: CONFIG, id: msgId(n), isNew: n === 1, text: '正文' + n });
      const box = h.dual.local.mailbox;
      post(1);
      await vi.waitFor(() => expect(box.messageState(id, msgId(1))).toBe('unknown'), { timeout: 5000 });
      post(1); post(2);
      box.wakeHead(id);
      await box.whenIdle(id);
      expect(box.entries(id)).toMatchObject([{ id: msgId(1), text: '正文1', state: 'unknown' },
        { id: msgId(2), text: '正文2', state: 'pending' }]);
      expect(h.store.receipts.hasPending(id)).toBe(true);
      expect(deliver).toHaveBeenCalledOnce();
      expect(h.mainMailbox.host.onDeliveryUnknown).toHaveBeenCalledOnce();
      expect(ws.rejected()).toEqual([]);
      expect(h.manager['profiles'].isBound(id)).toBe(true);
      expect(h.manager['drafts'].has(id)).toBe(false);
    } finally { await f.dispose(); }
  });
});

it.each(['空草稿', '只有待发消息', '回合进行中', '回合已结束'] as const)('丢弃后真实 Store 的运行时记录：%s', async state => {
  const dir = mkdtempSync(join(tmpdir(), 'cosyee-host-'));
  const { dual, store, forget } = setupDual(dir);
  const turn = state === '回合进行中' || state === '回合已结束';
  const kept = state !== '空草稿';
  try {
    store.save(draftRecord(dir));
    if (state === '只有待发消息') {
      store.enqueue(id, { messageId: msgId(1), mode: 'queue', at: 1, content: [{ type: 'text', text: '待发' }] });
    }
    if (turn) store.start(id, oldTurn);
    if (state === '回合已结束') {
      store.end(id, oldTurn, { outcome: 'ok' }, 2);
      expect(store.firstTurn(id)).toBe(false);
    }
    expect(store.hasTurn(id, oldTurn.turnId)).toBe(turn);
    const { registry } = dual.local;
    const session = await registry.session(id);
    const release = vi.spyOn(registry, 'forget');
    dual.discard(id);
    await vi.waitFor(() => expect(dual['unused'].has(id)).toBe(false));
    expect(!!store.get(id)).toBe(kept);
    expect(store.hasTurn(id, oldTurn.turnId)).toBe(turn);
    expect(forget).toHaveBeenCalledTimes(kept ? 0 : 1);
    expect(release).toHaveBeenCalledTimes(kept ? 0 : 1);
    expect(registry.isCurrent(session)).toBe(kept);
  } finally { await dual.dispose(); }
});
