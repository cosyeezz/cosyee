// 新会话首条消息在打开引擎阶段失败：整体退回草稿，不自动重发
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Manager } from '../../claude/manager.js';
import { QueueStore } from '../../claude/queueStore.js';
import { Sessions } from '../../sessions.js';
import { DotState } from '../../state.js';
import { StopStore } from '../../stops.js';
import { StateStore } from '../../workspaces.js';
import { SessionEngines } from '../sessionEngines.js';
import { Store } from '../runtime/store.js';
import { ApplicationQueue } from './applicationQueue.js';
import { DualApplication } from './application.js';

const id = '22222222-2222-4222-8222-222222222222';
const msgId = (n: number) => `0000000${n}-0000-4000-8000-000000000000`;
const failure = { code: 'ENGINE_UNAVAILABLE' };
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

function setup(engineAccount?: (engine: unknown, account?: string) => { id: string; dir: string } | null) {
  const dir = mkdtempSync(join(tmpdir(), 'cosyee-host-'));
  vi.stubEnv('COSYEE_HOME', dir);
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(dir, 'claude'));
  const state = new StateStore(join(dir, 'state.json')), dots = new DotState(state), stops = new StopStore(state);
  const engines = new SessionEngines(join(dir, 'bindings.json'));
  const dual = new DualApplication(vi.fn(() => { throw new Error('unexpected'); }), undefined, join(dir, 'saved.sqlite'));
  const store = new Store(join(dir, 'engine.sqlite'));
  vi.spyOn(dual, 'queue', 'get').mockReturnValue(new ApplicationQueue(store));
  const discard = vi.spyOn(dual, 'discard').mockImplementation(() => {});
  const saved = new Map<string, unknown>();
  const configs = { get: (s: string) => saved.get(s) ?? null, set: (s: string, c: unknown) => { saved.set(s, c); } };
  const manager = new Manager({
    dual, engines, dots, stops, configs, queues: new QueueStore(dir), sessions: new Sessions(dots),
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
  const sent = vi.fn();
  manager.addClient({ send: sent });
  const client = [...manager['clients']].at(-1)!;
  const post = (n: number, isNew: boolean, engine: 'claude' | 'codex' | 'pi' | 'agy' = 'codex', account?: string) => manager.handle(client, {
    t: 'send', sessionId: id, cwd: dir, isNew, text: '正文' + n, id: msgId(n), ...(account ? { account } : {}),
    config: { engine, model: 'm1', effort: 'high' } } as never);
  const rejected = () => sent.mock.calls.map(([m]) => m).filter(m => m.t === 'send.rejected');
  const errors = () => sent.mock.calls.map(([m]) => m).filter(m => m.t === 'error');
  const close = async () => { manager['runners'].clear(); await manager.shutdown(); await dual.dispose(); store.close(); };
  return { manager, engines, stops, saved, store, create, made, discard, client, post, rejected, errors, close };
}

describe('新会话首条消息打开失败', () => {
  it.each(['claude', 'codex'] as const)('%s：退回草稿，账号、模型、强度保留，只通知一次且不重发', async engine => {
    const f = setup();
    try {
      f.post(1, true, engine);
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
      f.post(2, true, engine);
      expect(f.errors().filter(e => !/引擎/.test(e.message))).toEqual([]);
      expect(f.made).toHaveLength(2);
      expect(f.made[1]!.context.init.isNew).toBe(true);
      expect(f.made[1]!.context.nativeId).toBeUndefined();
      expect(f.manager['profiles'].isBound(id)).toBe(true);
    } finally { await f.close(); }
  });

  it('退回草稿后可以改用别的账号再发', async () => {
    const f = setup();
    try {
      f.post(1, true);
      f.made[0]!.context.onNativeId!('thread-1');
      f.made[0]!.context.onSendFailed(msgId(1), failure);
      f.post(2, true, 'codex', 'other');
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
      f.post(1, true, 'codex', 'codex-a');
      f.made[0]!.context.onNativeId!('thread-1');
      f.made[0]!.context.onSendFailed(msgId(1), failure);
      expect(f.engines.get(id)).toEqual({ engine: 'codex', accountId: 'codex-a' });
      const errBefore = f.errors().length;
      // 显式传新引擎不存在的账号（例如旧引擎账号）：拒绝，不静默改绑
      f.post(2, true, 'agy', 'codex-a');
      expect(f.errors().slice(errBefore).at(-1)?.message).toContain('引擎账号不可用');
      expect(f.made).toHaveLength(1);
      const errBeforeOk = f.errors().length;
      // 换引擎且未显式指定账号：按新引擎默认账号，不沿用 codex-a
      f.post(3, true, 'agy');
      expect(f.errors().slice(errBeforeOk)).toEqual([]);
      expect(f.made).toHaveLength(2);
      expect(f.made[1]!.context.engine).toBe('agy');
      expect(f.made[1]!.context.accountId).toBe('agy-default');
      expect(f.engines.get(id)).toEqual({ engine: 'agy', accountId: 'agy-default' });
    } finally { await f.close(); }
  });

  it('非 Claude 退回草稿后换到 Claude 再发：清除旧引擎绑定并发送成功', async () => {
    const f = setup();
    try {
      f.post(1, true, 'codex', 'dev');
      f.made[0]!.context.onNativeId!('thread-1');
      f.made[0]!.context.onSendFailed(msgId(1), failure);
      const errBefore = f.errors().length;
      f.post(2, true, 'claude');
      expect(f.errors().slice(errBefore)).toEqual([]);
      expect(f.engines.has(id)).toBe(false);
      expect(f.made).toHaveLength(2);
      expect(f.made[1]!.context.engine).toBe('claude');
    } finally { await f.close(); }
  });

  it('已有消息被接收的会话换引擎仍拒绝', async () => {
    const f = setup();
    try {
      f.post(1, true, 'codex', 'dev');
      f.made[0]!.context.onNativeId!('thread-1');
      f.made[0]!.context.onDelivery!(msgId(1));
      f.post(2, true, 'agy');
      expect(f.errors().at(-1)?.message).toContain('不能更换已有会话引擎');
      expect(f.made).toHaveLength(1);
    } finally { await f.close(); }
  });

  it('连发两条：全部失败才退回草稿', async () => {
    const f = setup();
    try {
      f.post(1, true); f.post(2, false);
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
      f.post(1, true); f.post(2, false);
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
      f.post(1, true);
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
      f.post(1, true);
      vi.spyOn(f.store, 'seen').mockReturnValue(true);
      f.made[0]!.context.onSendFailed(msgId(1), failure);
      expect(f.rejected()).toEqual([]);
      expect(f.manager['profiles'].isBound(id)).toBe(true);
    } finally { await f.close(); }
  });
});

it.each([['没有回合', false, false], ['已有回合', true, true]] as const)('草稿作废后的运行时记录：%s', async (_, turn, kept) => {
  const dir = mkdtempSync(join(tmpdir(), 'cosyee-host-'));
  const dual = new DualApplication(vi.fn(() => { throw new Error('unexpected'); }), undefined, join(dir, 'saved.sqlite'));
  let row: object | undefined = { sessionId: id };
  const forget = vi.fn();
  dual['runtime'] = { store: { get: () => row, firstTurn: () => turn ? { turnId: 't' } : undefined, remove: () => { row = undefined; } },
    registry: { peekLocal: () => ({}), forget }, dispose: async () => {} } as never;
  vi.spyOn(dual, 'queue', 'get').mockReturnValue({ outstanding: () => false } as never);
  dual.discard(id);
  await new Promise(done => setTimeout(done, 0));
  expect(!!row).toBe(kept);
  expect(forget).toHaveBeenCalledTimes(kept ? 0 : 1);
  await dual.dispose();
});
