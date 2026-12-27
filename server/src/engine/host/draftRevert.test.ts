// 新会话首条消息在打开引擎阶段失败：整体退回草稿，不自动重发
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Manager } from '../../claude/manager.js';
import { Sessions } from '../../sessions.js';
import { DotState } from '../../state.js';
import { StopStore } from '../../stops.js';
import { StateStore } from '../../workspaces.js';
import { SessionStore } from '../../session/store.js';
import { fault } from '../contract.js';
import type { RecordData } from '../runtime/store.js';
import { testDual } from '../testing/testDual.js';
import type { DualApplication } from './application.js';

const id = '22222222-2222-4222-8222-222222222222';
const msgId = (n: number) => `0000000${n}-0000-4000-8000-000000000000`;
const failure = { code: 'ENGINE_UNAVAILABLE' };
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

function setup(engineAccount?: (engine: unknown, account?: string) => { id: string; dir: string } | null) {
  const dir = mkdtempSync(join(tmpdir(), 'cosyee-host-'));
  vi.stubEnv('COSYEE_HOME', dir);
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(dir, 'claude'));
  const state = new StateStore(join(dir, 'state.json')), dots = new DotState(state), stops = new StopStore(state);
  const sessionStore = new SessionStore({ state, enginesFile: join(dir, 'bindings.json') });
  const engines = {
    get: (s: string) => sessionStore.binding(s),
    set: (s: string, b: { engine: any; accountId?: string; nativeId?: string }) => sessionStore.bind(s, b),
    has: (s: string) => sessionStore.hasEngineBinding(s),
  };
  const { dual, store, options } = setupDual(dir);
  const discard = vi.spyOn(dual, 'discard');
  const saved = { get: (s: string) => sessionStore.configOf(s) ?? undefined };
  const manager = new Manager({
    dual, sessionStore, dots, stops, sessions: new Sessions(dots),
    engineAccount: engineAccount ?? ((_: unknown, account = 'dev') => ({ id: account, dir })), deferRecover: true, retryPollMs: 0,
  } as never);
  type Made = { context: Parameters<DualApplication['create']>[0]; runner: { shutdown: ReturnType<typeof vi.fn>; send: ReturnType<typeof vi.fn> } };
  const made: Made[] = [];
  const create = vi.spyOn(dual, 'create').mockImplementation(context => {
    const runner = { engine: context.engine, sessionId: id, cwd: dir, status: 'starting', profileId: null, alive: true, exited: false,
      accountId: context.accountId, caps: {}, config: context.init.config, queueItems: () => [], promptItems: () => [],
      setDraining: vi.fn(), setHoldForRestart: vi.fn(), clearHeldForRestart: vi.fn(), addPendingNote: vi.fn(),
      shutdown: vi.fn(), kill: vi.fn(), killSync: vi.fn(), whenClosed: async () => {}, send: vi.fn() };
    made.push({ context, runner });
    return runner as never;
  });
  // 以下用例模拟入箱前已经确定失败的旧发送回调；真实信箱撤回另测。
  vi.spyOn(dual.local.mailbox, 'accept').mockImplementation(async message => {
    const runner = manager['recoveryRunner'](id, dir, message.config!, !!message.opening?.isNew);
    await runner.send(message.text, message.config!, message.messageId);
    return { messageId: message.messageId, duplicate: false };
  });
  const sent = vi.fn();
  manager.addClient({ send: sent });
  const client = [...manager['clients']].at(-1)!;
  const post = async (n: number, isNew: boolean, engine: 'claude' | 'codex' | 'pi' | 'agy' = 'codex', account?: string) => { manager.handle(client, {
    t: 'send', sessionId: id, cwd: dir, isNew, text: '正文' + n, id: msgId(n), ...(account ? { account } : {}),
    config: { engine, model: 'm1', effort: 'high' } } as never);
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  const rejected = () => sent.mock.calls.map(([m]) => m).filter(m => m.t === 'send.rejected');
  const errors = () => sent.mock.calls.map(([m]) => m).filter(m => m.t === 'error');
  const close = async () => { manager['runners'].clear(); await manager.shutdown(); await dual.dispose(); };
  return { manager, dir, dual, options, engines, stops, saved, store, create, made, discard, client, post, rejected, errors, close };
}

describe('新会话首条消息打开失败', () => {
  it.each(['claude', 'codex'] as const)('%s：退回草稿，账号、模型、强度保留，只通知一次且不重发', async engine => {
    const f = setup();
    try {
      await f.post(1, true, engine);
      expect(f.errors()).toEqual([]);
      const [{ context, runner }] = f.made as [typeof f.made[number]];
      expect(runner.send).toHaveBeenCalledOnce();
      expect(f.manager['profiles'].isBound(id)).toBe(true);
      if (engine === 'codex') context.onNativeId!('thread-1');
      context.onSendFailed(msgId(1), failure);
      context.onSendFailed(msgId(1), failure);
      expect(f.rejected()).toEqual([{ t: 'send.rejected', sessionId: id, id: msgId(1), retryNew: true }]);
      expect(f.manager['profiles'].isBound(id)).toBe(false);
      expect(f.manager['drafts'].has(id)).toBe(true);
      expect(f.manager['runners'].has(id)).toBe(false);
      expect(runner.shutdown).toHaveBeenCalledOnce();
      expect(f.discard).toHaveBeenCalledOnce();
      expect(f.saved.get(id)).toMatchObject({ model: 'm1', effort: 'high' });
      if (engine === 'codex') expect(f.engines.get(id)).toEqual({ engine: 'codex', accountId: 'dev' });
      // 作废实例迟到的停止事件不能给草稿排上自动重试
      context.init.hooks.onStopped?.({ kind: 'transient', reason: '迟到' } as never);
      expect(f.stops.get(id)).toBeFalsy();
      expect(f.made).toHaveLength(1);
      expect(runner.send).toHaveBeenCalledOnce();
      // 用户改完再发：仍是新会话，用新的实例
      await f.post(2, true, engine);
      expect(f.errors().filter(e => !/引擎/.test(e.message))).toEqual([]);
      expect(f.made).toHaveLength(2);
      expect(f.made[1]!.context.init.isNew).toBe(true);
      expect(f.made[1]!.context.nativeId).toBeUndefined();
      expect(f.manager['profiles'].isBound(id)).toBe(true);
    } finally { await f.close(); }
  });

  it('缺配置：退回原文并写成带类型的停止提示，不另弹错误；配好后重发照常打开', async () => {
    const f = setup();
    try {
      await f.post(1, true);
      const setupError = { need: 'login' as const, type: 'codex', accountId: 'dev' };
      f.made[0]!.context.onSendFailed(msgId(1), fault('ACCOUNT_UNAVAILABLE', '这个账号还没登录，请登录后重发', { detail: { setup: setupError } }));
      expect(f.rejected()).toEqual([{ t: 'send.rejected', sessionId: id, id: msgId(1), retryNew: true }]);
      expect(f.stops.get(id)).toMatchObject({ kind: 'fatal', state: 'stopped', reason: '这个账号还没登录，请登录后重发', setup: setupError });
      expect(f.errors()).toEqual([]);
      await f.post(2, true);
      expect(f.stops.get(id)).toBeFalsy();
      expect(f.made).toHaveLength(2);
      expect(f.made[1]!.runner.send).toHaveBeenCalledOnce();
    } finally { await f.close(); }
  });

  it('宿主认定账号不可用时再问一次引擎，按没登录、停用或不存在说明', async () => {
    const f = setup(() => null);
    const checkAccount = vi.fn(async () => { throw fault('ACCOUNT_UNAVAILABLE', '这个账号已停用，请启用后重发', { detail: { setup: { need: 'account', type: 'codex', accountId: 'dev' } } }); });
    vi.spyOn(f.dual.local.registry, 'checkAccount').mockImplementation(checkAccount);
    try {
      await f.post(1, true, 'codex', 'dev');
      await vi.waitFor(() => expect(f.stops.get(id)?.setup).toMatchObject({ need: 'account', type: 'codex' }));
      expect(checkAccount).toHaveBeenCalledOnce();
      expect(f.stops.get(id)?.reason).toBe('这个账号已停用，请启用后重发');
      expect(f.errors()).toEqual([]);
      expect(f.made).toHaveLength(0);
    } finally { await f.close(); }
  });

  it('退回草稿后可以改用别的账号再发', async () => {
    const f = setup();
    try {
      await f.post(1, true);
      f.made[0]!.context.onNativeId!('thread-1');
      f.made[0]!.context.onSendFailed(msgId(1), failure);
      await f.post(2, true, 'codex', 'other');
      expect(f.made[1]!.context.accountId).toBe('other');
    } finally { await f.close(); }
  });

  it('非 Claude 退回草稿后换到另一个引擎再发：按新引擎默认账号绑定，不串用旧引擎账号', async () => {
    const accounts: Record<string, string[]> = { codex: ['codex-a'], agy: ['agy-default', 'agy-b'] };
    const f = setup((eng, req) => {
      const list = accounts[String(eng)] ?? [];
      if (req) return list.includes(req) ? { id: req, dir: tmpdir() } : null;
      return list[0] ? { id: list[0], dir: tmpdir() } : null;
    });
    try {
      await f.post(1, true, 'codex', 'codex-a');
      f.made[0]!.context.onNativeId!('thread-1');
      f.store.save({ ...draftRecord(f.dir, 'codex-a'), native: { kind: 'thread', id: 'thread-1' } });
      f.made[0]!.context.onSendFailed(msgId(1), failure);
      expect(f.engines.get(id)).toEqual({ engine: 'codex', accountId: 'codex-a' });
      await Promise.resolve(); // 等本次草稿作废的清理回调
      expect(f.store.get(id)).toBeUndefined();
      const errBefore = f.errors().length;
      // 此处测试绑定拒绝，不模拟账号缺配置（另有专例）。
      vi.spyOn(f.dual.local.registry, 'checkAccount').mockResolvedValue(undefined);
      // 显式传新引擎不存在的账号（例如旧引擎账号）：拒绝，不静默改绑
      await f.post(2, true, 'agy', 'codex-a');
      await vi.waitFor(() => expect(f.errors().slice(errBefore).at(-1)?.message ?? '').toContain('引擎账号不可用'));
      expect(f.made).toHaveLength(1);
      const errBeforeOk = f.errors().length;
      // 换引擎且未显式指定账号：按新引擎默认账号，不沿用 codex-a
      await f.post(3, true, 'agy');
      expect(f.errors().slice(errBeforeOk)).toEqual([]);
      expect(f.made).toHaveLength(2);
      expect(f.made[1]!.context.engine).toBe('agy');
      expect(f.made[1]!.context.accountId).toBe('agy-default');
      expect(f.made[1]!.context.init.sessionId).toBe(id);
      expect(f.made[1]!.context.nativeId).toBeUndefined();
      expect(f.engines.get(id)).toEqual({ engine: 'agy', accountId: 'agy-default' });
    } finally { await f.close(); }
  });

  it('非 Claude 退回草稿后换到 Claude 再发：清除旧引擎绑定并发送成功', async () => {
    const f = setup();
    try {
      await f.post(1, true, 'codex', 'dev');
      f.made[0]!.context.onNativeId!('thread-1');
      f.made[0]!.context.onSendFailed(msgId(1), failure);
      const errBefore = f.errors().length;
      await f.post(2, true, 'claude');
      expect(f.errors().slice(errBefore)).toEqual([]);
      expect(f.engines.has(id)).toBe(false);
      expect(f.made).toHaveLength(2);
      expect(f.made[1]!.context.engine).toBe('claude');
    } finally { await f.close(); }
  });

  it('已有消息被接收的会话换引擎仍拒绝', async () => {
    const f = setup();
    try {
      await f.post(1, true, 'codex', 'dev');
      f.made[0]!.context.onNativeId!('thread-1');
      f.made[0]!.context.onDelivery!(msgId(1));
      await f.post(2, true, 'agy');
      expect(f.errors().at(-1)?.message).toContain('不能更换已有会话引擎');
      expect(f.made).toHaveLength(1);
    } finally { await f.close(); }
  });

  it.each(['回合已结束', '回合查询失败'] as const)('%s：未收到发送回执也不退回草稿', async state => {
    const f = setup();
    try {
      await f.post(1, true);
      const { context, runner } = f.made[0]!;
      context.onNativeId!('thread-1');
      f.store.save(draftRecord(f.dir));
      if (state === '回合已结束') {
        f.store.start(id, oldTurn);
        f.store.end(id, oldTurn, { outcome: 'ok' }, 2);
      } else {
        vi.spyOn(f.store, 'hasAnyTurn').mockImplementation(() => { throw new Error('query failed'); });
      }
      context.onSendFailed(msgId(1), failure);
      expect(f.rejected()).toEqual([{ t: 'send.rejected', sessionId: id, id: msgId(1) }]);
      expect(f.engines.get(id)).toEqual({ engine: 'codex', accountId: 'dev', nativeId: 'thread-1' });
      expect(f.manager['profiles'].isBound(id)).toBe(true);
      expect(runner.shutdown).not.toHaveBeenCalled();
      expect(f.discard).not.toHaveBeenCalled();
    } finally { await f.close(); }
  });

  it.each(['当前实例', '退出中的旧实例'] as const)('%s关闭期间落库的回合会保留并阻止改绑', async kind => {
    const f = setup();
    let finish!: () => void;
    const closed = new Promise<void>(done => { finish = done; });
    const closeOwner = () => { f.dual['owners'].delete(id); f.dual['retiring'].delete(id); finish(); };
    const target = { engine: 'agy', model: 'm1', effort: 'high' } as const;
    try {
      await f.post(1, true);
      const { context, runner } = f.made[0]!;
      f.store.save(draftRecord(f.dir));
      const owner = { ...runner, whenClosed: () => closed } as never;
      if (kind === '当前实例') f.dual['owners'].set(id, owner);
      else f.dual['retiring'].set(id, new Set([owner]));
      context.onSendFailed(msgId(1), failure);
      expect(f.manager['revertedDrafts'].has(id)).toBe(true);
      expect(() => f.manager.validateSessionConfig(id, target, true)).toThrow('旧会话尚未退出');
      await new Promise<void>(done => setImmediate(done));
      expect(f.store.get(id)).toBeDefined();
      f.store.start(id, oldTurn);
      f.store.end(id, oldTurn, { outcome: 'ok' }, 2);
      closeOwner();
      await new Promise<void>(done => setImmediate(done));
      expect(f.dual['unused'].has(id)).toBe(false);
      expect(f.store.hasTurn(id, oldTurn.turnId)).toBe(true);
      expect(() => f.manager.validateSessionConfig(id, target, true)).toThrow('不能更换已有会话引擎');
      expect(f.engines.get(id)).toEqual({ engine: 'codex', accountId: 'dev' });
    } finally { closeOwner(); await f.close(); }
  });

  it('引擎服务尚未打开时也检查已落库的回合，不初始化引擎服务', async () => {
    const f = setup();
    const runtime = f.dual['runtime'];
    try {
      f.store.save({ ...draftRecord(f.dir), account: { machine: 'local', type: 'claude', accountId: 'dev' } });
      f.store.start(id, oldTurn);
      f.store.end(id, oldTurn, { outcome: 'ok' }, 2);
      f.options.mockClear();
      f.dual['runtime'] = undefined;
      expect(() => f.manager.validateSessionConfig(id, { engine: 'codex', model: 'm1', effort: 'high' }, true))
        .toThrow('不能更换已有会话引擎');
      expect(f.engines.has(id)).toBe(false);
      expect(f.options).not.toHaveBeenCalled();
    } finally { f.dual['runtime'] = runtime; await f.close(); }
  });

  it('真实信箱撤回最后一条只退一次；重复撤回和晚到的失败不再退', async () => {
    const f = setup();
    try {
      const box = f.dual.local.mailbox;
      vi.mocked(box.accept).mockRestore();
      const revert = vi.spyOn(f.manager as never, 'revertDraft');
      await f.post(1, true);
      await f.post(2, false);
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

  it('连发两条：全部失败才退回草稿', async () => {
    const f = setup();
    try {
      await f.post(1, true); await f.post(2, false);
      const { context } = f.made[0]!;
      context.onSendFailed(msgId(1), failure);
      expect(f.rejected()).toEqual([{ t: 'send.rejected', sessionId: id, id: msgId(1) }]);
      expect(f.manager['profiles'].isBound(id)).toBe(true);
      context.onSendFailed(msgId(2), failure);
      expect(f.rejected()[1]).toEqual({ t: 'send.rejected', sessionId: id, id: msgId(2), retryNew: true });
    } finally { await f.close(); }
  });

  it('已有消息被接收：后面的失败不退回草稿', async () => {
    const f = setup();
    try {
      await f.post(1, true); await f.post(2, false);
      const { context, runner } = f.made[0]!;
      context.onDelivery!(msgId(1));
      context.onSendFailed(msgId(2), failure);
      expect(f.rejected()).toEqual([{ t: 'send.rejected', sessionId: id, id: msgId(2) }]);
      expect(runner.shutdown).not.toHaveBeenCalled();
      expect(f.discard).not.toHaveBeenCalled();
    } finally { await f.close(); }
  });

  it('发送者已断线：会话照样还原，不发通知', async () => {
    const f = setup();
    try {
      await f.post(1, true);
      f.manager.removeClient(f.client);
      f.made[0]!.context.onSendFailed(msgId(1), failure);
      expect(f.manager['drafts'].has(id)).toBe(true);
      expect(f.manager['profiles'].isBound(id)).toBe(false);
      expect(f.rejected()).toEqual([]);
    } finally { await f.close(); }
  });

  it('投递不明：不退回草稿，也不通知', async () => {
    const f = setup();
    try {
      await f.post(1, true);
      vi.spyOn(f.store, 'seen').mockReturnValue(true);
      f.made[0]!.context.onSendFailed(msgId(1), failure);
      expect(f.rejected()).toEqual([]);
      expect(f.manager['profiles'].isBound(id)).toBe(true);
    } finally { await f.close(); }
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
    await Promise.resolve();
    expect(!!store.get(id)).toBe(kept);
    expect(store.hasTurn(id, oldTurn.turnId)).toBe(turn);
    expect(forget).toHaveBeenCalledTimes(kept ? 0 : 1);
    expect(release).toHaveBeenCalledTimes(kept ? 0 : 1);
    expect(registry.isCurrent(session)).toBe(kept);
  } finally { await dual.dispose(); }
});
