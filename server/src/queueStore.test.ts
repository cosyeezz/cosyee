import { testSessionStore } from './engine/testing/testDual.js';
// 主会话消息队列持久化单测：
// 覆盖 QueueStore 原子写与空删、排空开关（held: 'restart' 不建主会话）、
// 重启恢复（started 丢弃、pending/held 顺序、续接文案在前、无续接时随下次发送投递）、
// 订阅快照带持久化队列、forgetSession 删除队列文件。
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { QueueItem, ServerMsg, SessionConfig } from '@cosyee/shared';
import { type Client, Manager } from './claude/manager.js';
import { QueueStore, toQueueItems } from './claude/queueStore.js';
import { Sessions } from './sessions.js';
import { SessionStore } from './session/store.js';
import { DotState } from './state.js';
import { StateStore } from './workspaces.js';
import { TestStores } from '../test-setup/state-stores.js';
import { autoFinish, fakeMainHost } from './engine/testing/fakeMain.js';

const SID1 = '11111111-1111-4111-8111-111111111111';
const SID2 = '22222222-2222-4222-8222-222222222222';
const CFG: SessionConfig = { model: 'sonnet', effort: 'medium' };

function queueSnapshots(msgs: ServerMsg[], sid: string): QueueItem[][] {
  return msgs
    .filter((m): m is Extract<ServerMsg, { t: 'queue' }> => m.t === 'queue' && m.sessionId === sid)
    .map((m) => m.items);
}

describe('QueueStore 同步原子落盘与基本操作', () => {
  let dir = '';

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-qstore-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('使用 writeJsonAtomicSync 同步原子落盘到 <state>/queues/<sessionId>.json，队列为空时删除文件', () => {
    const qs = new QueueStore(dir);
    const renameSpy = vi.spyOn(fs, 'renameSync');

    const m1 = randomUUID();
    const m2 = randomUUID();

    qs.upsert(SID1, { id: m1, text: '第一条', mode: 'next', createdAt: 100, state: 'pending' });
    expect(renameSpy).toHaveBeenCalledTimes(1);
    const file = qs.filePath(SID1);
    expect(file).toBe(path.join(dir, 'queues', `${SID1}.json`));
    expect(fs.existsSync(file)).toBe(true);
    expect(fs.readdirSync(qs.dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    expect(qs.listSessions()).toEqual([SID1]);

    // 按 id 去重原地更新
    qs.upsert(SID1, { id: m1, text: '第一条改', mode: 'later', createdAt: 101, state: 'held', heldReason: 'compact' });
    qs.upsert(SID1, { id: m2, text: '第二条', mode: 'next', createdAt: 102, state: 'pending' });
    expect(qs.read(SID1)).toEqual([
      { id: m1, text: '第一条改', mode: 'later', createdAt: 101, state: 'held', heldReason: 'compact' },
      { id: m2, text: '第二条', mode: 'next', createdAt: 102, state: 'pending' },
    ]);

    // updateState 标为 started 时自动清除 heldReason，toQueueItems 过滤 started
    expect(qs.updateState(SID1, m1, 'started')).toBe(true);
    expect(qs.updateState(SID1, m1, 'started')).toBe(false);
    expect(qs.read(SID1)[0]).toEqual({ id: m1, text: '第一条改', mode: 'later', createdAt: 101, state: 'started' });
    expect(toQueueItems(qs.read(SID1))).toEqual([{ id: m2, text: '第二条', mode: 'next', at: 102 }]);

    // 删除全部条目后文件自动移除
    expect(qs.remove(SID1, m1)?.id).toBe(m1);
    expect(fs.existsSync(file)).toBe(true);
    expect(qs.remove(SID1, m2)?.id).toBe(m2);
    expect(fs.existsSync(file)).toBe(false);
    expect(qs.listSessions()).toEqual([]);
  });

  it('无人值守标记随条目落盘，改状态后保留，非 true 的值被丢弃', () => {
    const qs = new QueueStore(dir);
    const m1 = randomUUID();
    qs.upsert(SID1, { id: m1, text: '定时任务', mode: 'later', createdAt: 1, state: 'held', heldReason: 'restart', auto: true });
    expect(new QueueStore(dir).read(SID1)[0]).toMatchObject({ id: m1, auto: true });
    expect(qs.updateState(SID1, m1, 'pending')).toBe(true);
    expect(new QueueStore(dir).read(SID1)[0]).toMatchObject({ id: m1, state: 'pending', auto: true });
    fs.writeFileSync(qs.filePath(SID1), JSON.stringify([{ id: m1, text: 'x', mode: 'later', createdAt: 1, state: 'pending', auto: 'yes' }]));
    expect(new QueueStore(dir).read(SID1)[0]).not.toHaveProperty('auto');
  });

  it('损坏 JSON 容错返回空数组，非法 sessionId 被拦截', () => {
    const qs = new QueueStore(dir);
    fs.mkdirSync(qs.dir, { recursive: true });
    fs.writeFileSync(qs.filePath(SID1), '{not-valid-json', 'utf8');
    expect(qs.read(SID1)).toEqual([]);
    expect(() => qs.filePath('../evil')).toThrow();
    expect(qs.read('../evil')).toEqual([]);
  });
});

describe('Manager 排空、重启恢复、订阅快照与 forgetSession', () => {
  let dir = '';
  let cwd = '';
  const managers: Manager[] = [];
  const stores = new TestStores();

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-qmgr-'));
    cwd = path.join(dir, 'ws');
    fs.mkdirSync(cwd, { recursive: true });
  });

  afterEach(async () => {
    vi.useRealTimers();
    for (const m of managers.splice(0)) {
      await m.shutdown(1000);
    }
    vi.restoreAllMocks();
    await stores.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('Manager.setHoldForRestart(true) 暂存新消息为 held(restart) 不建主会话，订阅快照可见且支持撤回', async () => {
    const host = fakeMainHost();
    const store = stores.track(new StateStore(path.join(dir, 'state.json')));
    const dots = new DotState(store);
    const qs = new QueueStore(dir);
    const manager = new Manager({ sessionStore: testSessionStore(),
      dual: host.dual,
      dots,
      sessions: new Sessions(dots),
    });
    managers.push(manager);

    manager.setHoldForRestart(true);
    expect(manager.holdingForRestart).toBe(true);

    const msgs: ServerMsg[] = [];
    const client: Client = { send: (m) => msgs.push(m) };
    manager.addClient(client);

    const m1 = randomUUID();
    manager.handle(client, { t: 'send', sessionId: SID1, cwd, isNew: true, text: '排空消息A', config: CFG, id: m1 });

    expect(manager.runnerCount).toBe(0);
    expect(host.runners).toEqual([]);
    expect(host.dual.local.mailbox.entries(SID1)).toEqual([
      expect.objectContaining({ id: m1, text: '排空消息A', state: 'held', heldReasons: ['restart'] }),
    ]);
    expect(queueSnapshots(msgs, SID1).at(-1)).toEqual([
      expect.objectContaining({ id: m1, text: '排空消息A', held: 'restart' }),
    ]);

    // 新客户端订阅快照带上持久化队列
    const lateMsgs: ServerMsg[] = [];
    const lateClient: Client = { send: (m) => lateMsgs.push(m) };
    manager.addClient(lateClient);
    manager.handle(lateClient, { t: 'subscribe', sessionId: SID1 });
    await vi.waitFor(() => {
      expect(queueSnapshots(lateMsgs, SID1)).toHaveLength(1);
    });
    expect(queueSnapshots(lateMsgs, SID1)[0]).toEqual([
      expect.objectContaining({ id: m1, text: '排空消息A', held: 'restart' }),
    ]);

    // 撤回该 restart held 消息
    manager.handle(client, { t: 'queue.cancel', sessionId: SID1, id: m1 });
    await vi.waitFor(() => {
      expect(msgs.some((m) => m.t === 'queue.cancelled' && m.id === m1)).toBe(true);
    });
    expect(host.dual.local.mailbox.entries(SID1)).toEqual([]);
    expect(fs.existsSync(qs.filePath(SID1))).toBe(false);
  });

  it('重启恢复（有 inflight 需续接）：丢弃 started，先发续接文案，pending/held 再按原顺序逐条送出并删除文件', async () => {
    vi.useFakeTimers();
    const stateFile = path.join(dir, 'state.json');
    const store1 = stores.track(new StateStore(stateFile));
    store1.state.sessionConfigs[SID1] = CFG;
    store1.save();
    await store1.idle();

    // 独立会话占用立即恢复的名额，才能观察目标会话的错峰前快照。
    store1.state.sessionConfigs[SID2] = CFG;
    store1.save();
    const dots1 = new DotState(store1);
    dots1.markInflight(SID2, cwd, 'generating');
    dots1.markInflight(SID1, cwd, 'tool-running', 'tu_1');
    await store1.idle();

    const qs1 = new QueueStore(dir);
    qs1.write(SID1, [
      { id: randomUUID(), text: '已开始的旧消息', mode: 'next', createdAt: 100, state: 'started' },
      { id: randomUUID(), text: '第一条待发消息', mode: 'next', createdAt: 200, state: 'pending' },
      { id: randomUUID(), text: '第二条压缩暂存', mode: 'later', createdAt: 300, state: 'held', heldReason: 'compact' },
      { id: randomUUID(), text: '第三条重启暂存', mode: 'next', createdAt: 400, state: 'held', heldReason: 'restart' },
    ]);

    // 模拟重启
    const host = fakeMainHost({ prepare: autoFinish });
    const store2 = stores.track(new StateStore(stateFile));
    const dots2 = new DotState(store2);
    const qs2 = new QueueStore(dir);
    const m2 = new Manager({
      dual: host.dual,
      dots: dots2,
      sessions: { findCwd: async () => cwd } as any,
      sessionStore: new SessionStore({ state: store2, enginesFile: path.join(dir, 'session-engines.json') }),
      retryPollMs: 0,
    });
    managers.push(m2);

    // 启动瞬间：started 已被丢弃，pending / held 按原顺序保留
    await m2.startRecovery();
    expect(host.dual.local.mailbox.queue(SID1).map((m) => m.text)).toEqual([
      '第一条待发消息',
      '第二条压缩暂存',
      '第三条重启暂存',
    ]);

    // 在错峰触发前订阅，快照应带上这 3 条持久化消息
    const subMsgs: ServerMsg[] = [];
    const subClient: Client = { send: (m) => subMsgs.push(m) };
    m2.addClient(subClient);
    m2.handle(subClient, { t: 'subscribe', sessionId: SID1 });
    await Promise.resolve();
    expect(queueSnapshots(subMsgs, SID1)[0]!.map((q) => q.text)).toEqual([
      '第一条待发消息',
      '第二条压缩暂存',
      '第三条重启暂存',
    ]);

    // 推进定时器触发续接：续接文案先单独开一轮（source:system），用户消息原文按原顺序随后逐条送出
    await vi.advanceTimersByTimeAsync(1000);
    await host.dual.local.mailbox.whenIdle(SID1);
    expect(host.dual.local.mailbox.entries(SID1).map(q => [q.text, q.heldReasons])).toEqual([]);
    const { sends, cwd: runCwd, sessionId } = host.last(SID1);
    expect([sessionId, runCwd]).toEqual([SID1, cwd]);
    expect(sends.map((s) => ({ text: s.text, source: s.source }))).toEqual([
      { text: '服务已重启，从中断处继续。上次的工具调用在执行中被中断，结果可能不完整，先核实再继续。', source: 'system' },
      { text: '第一条待发消息', source: undefined },
      { text: '第二条压缩暂存', source: undefined },
      { text: '第三条重启暂存', source: undefined },
    ]);
    expect(sends.every((s) => s.config.model === CFG.model && s.config.effort === CFG.effort)).toBe(true);
    expect(host.last(SID1).events.map((e) => (e as { type: string; text?: string }).text)).toEqual(sends.map((s) => s.text));

    // 发出后队列文件被删除，且通知订阅者队列清空
    expect(host.dual.local.mailbox.entries(SID1)).toEqual([]);
    expect(fs.existsSync(qs2.filePath(SID1))).toBe(false);
    expect(queueSnapshots(subMsgs, SID1).at(-1)).toEqual([]);
  });

  it('重启恢复（无 inflight 不需续接）：订阅只展示残留消息，下次发送时先按原顺序送出它们', async () => {
    const stateFile = path.join(dir, 'state.json');
    const store1 = stores.track(new StateStore(stateFile));
    store1.state.sessionConfigs[SID2] = CFG;
    store1.save();
    await store1.idle();

    const qs1 = new QueueStore(dir);
    const idStarted = randomUUID();
    const id1 = randomUUID();
    const id2 = randomUUID();
    qs1.write(SID2, [
      { id: idStarted, text: '已开始的丢弃', mode: 'next', createdAt: 100, state: 'started' },
      { id: id1, text: '恢复消息1', mode: 'next', createdAt: 200, state: 'pending' },
      { id: id2, text: '恢复消息2', mode: 'later', createdAt: 300, state: 'held', heldReason: 'restart' },
    ]);

    // 模拟重启（无 inflight）
    const host = fakeMainHost({ prepare: autoFinish });
    const store2 = stores.track(new StateStore(stateFile));
    const dots2 = new DotState(store2);
    const m2 = new Manager({
      dual: host.dual,
      dots: dots2,
      sessions: { findCwd: async (id: string) => (id === SID2 ? cwd : null) } as any,
      sessionStore: new SessionStore({ state: store2, enginesFile: path.join(dir, 'session-engines.json') }),
      retryPollMs: 0,
    });
    managers.push(m2);

    // 启动时只清理 started，不主动拉起进程
    await m2.startRecovery();
    expect(host.dual.local.mailbox.queue(SID2).map((m) => m.id)).toEqual([id1, id2]);
    expect(m2.runnerCount).toBe(0);

    // 客户端订阅：快照带持久化队列，只展示不投递
    const subMsgs: ServerMsg[] = [];
    const subClient: Client = { send: (m) => subMsgs.push(m) };
    m2.addClient(subClient);
    m2.handle(subClient, { t: 'subscribe', sessionId: SID2 });

    await vi.waitFor(() => expect(queueSnapshots(subMsgs, SID2)).toHaveLength(1));
    expect(queueSnapshots(subMsgs, SID2)[0]!.map((q) => q.id)).toEqual([id1, id2]);
    expect(host.runners).toEqual([]);

    // 发新消息时，残留的两条先走
    const id3 = randomUUID();
    m2.handle(subClient, { t: 'send', sessionId: SID2, cwd, isNew: false, text: '新消息', config: CFG, id: id3 });
    await vi.waitFor(() => expect(host.last(SID2).sends).toHaveLength(3));
    expect(host.runners).toHaveLength(1);
    expect(host.last(SID2).sends.map(({ id, text }) => ({ id, text }))).toEqual([
      { id: id1, text: '恢复消息1' },
      { id: id2, text: '恢复消息2' },
      { id: id3, text: '新消息' },
    ]);
    await vi.waitFor(() => expect(host.dual.local.mailbox.entries(SID2)).toEqual([]));
  });

  it('forgetSession 时清除已导入的会话消息，旧文件不再待导入', async () => {
    const store = stores.track(new StateStore(path.join(dir, 'state.json')));
    const dots = new DotState(store);
    const qs = new QueueStore(dir);
    qs.upsert(SID1, { id: randomUUID(), text: '待删消息', mode: 'next', createdAt: 100, state: 'pending' });
    expect(fs.existsSync(qs.filePath(SID1))).toBe(true);

    const manager = new Manager({ sessionStore: testSessionStore(),
      dual: fakeMainHost().dual,
      dots,
      sessions: new Sessions(dots),
      retryPollMs: 0,
    });
    managers.push(manager);

    await manager.startRecovery();
    const box = manager['dual'].local.mailbox;
    expect(box.entries(SID1)).toMatchObject([{ text: '待删消息' }]);
    expect(() => manager.forgetSession(SID1)).toThrow(/未完成/);
    expect(await box.cancel(SID1, box.entries(SID1)[0]!.id)).toMatchObject({ ok: true });
    manager.forgetSession(SID1);
    expect(box.entries(SID1)).toEqual([]);
    expect(fs.existsSync(qs.filePath(SID1))).toBe(false);
    expect(qs.read(SID1)).toEqual([]);
  });

  it('QueueStore 落盘与 updateState 保留 source:system 与 source:peer', () => {
    const qs = new QueueStore(dir);
    const idSys = randomUUID();
    const idPeer = randomUUID();
    qs.upsert(SID1, { id: idSys, text: '内部通知', mode: 'later', createdAt: 100, state: 'held', heldReason: 'restart', source: 'system' });
    qs.upsert(SID1, { id: idPeer, text: '跨机任务', mode: 'later', createdAt: 101, state: 'held', heldReason: 'restart', source: 'peer' });
    expect(qs.read(SID1).map((m) => [m.id, m.source])).toEqual([
      [idSys, 'system'],
      [idPeer, 'peer'],
    ]);
    expect(qs.updateState(SID1, idSys, 'pending')).toBe(true);
    expect(qs.updateState(SID1, idPeer, 'pending')).toBe(true);
    expect(qs.read(SID1)).toMatchObject([
      { id: idSys, state: 'pending', source: 'system' },
      { id: idPeer, state: 'pending', source: 'peer' },
    ]);
  });

  it('Manager.startPeerTurn 发出 source=peer 且空闲进程 peerPrompt 不匹配时自动重建', async () => {
    const host = fakeMainHost({ prepare: autoFinish });
    const store = stores.track(new StateStore(path.join(dir, 'state.json')));
    const dots = new DotState(store);
    const sessionStore = new SessionStore({ state: store, enginesFile: path.join(dir, 'session-engines.json') });
    const manager = new Manager({
      dual: host.dual,
      dots,
      sessions: new Sessions(dots),
      sessionStore,
      retryPollMs: 0,
    });
    managers.push(manager);

    const msgs: ServerMsg[] = [];
    const client: Client = { send: (m) => msgs.push(m) };
    manager.addClient(client);
    manager.handle(client, { t: 'subscribe', sessionId: SID1 });

    // 先以非 peer 身份发一轮并跑完回到 idle
    manager.handle(client, { t: 'send', sessionId: SID1, cwd, id: randomUUID(), text: '本机消息', isNew: true, config: CFG });
    await vi.waitFor(() => expect(host.runners[0]?.status).toBe('idle'));
    const firstRunner = host.last(SID1);
    expect(firstRunner.sends).toHaveLength(1);

    expect(firstRunner.startPeerPrompt).toBe('');

    // 再通过 startPeerTurn 发送：peers 变为 mac-a → 空闲 runner peerPrompt 不匹配 → 销毁重建并带 peerPrompt + source:'peer'
    const peerMsgId = randomUUID();
    await manager.startPeerTurn({
      sessionId: SID1,
      cwd,
      config: CFG,
      text: '跨机检查',
      msgId: peerMsgId,
      peer: { machine: 'mac-a', sessionId: 'src-1', title: '巡检' },
      isNew: false,
    });

    await vi.waitFor(() => expect(host.runners).toHaveLength(2));
    expect(firstRunner.calls).toContain('shutdown');
    const secondRunner = host.last(SID1);
    expect(secondRunner).not.toBe(firstRunner);
    expect(secondRunner.startPeerPrompt).toContain('mac-a');
    expect(secondRunner.startPeerPrompt).not.toContain('请在本机环境里处理');

    // 同 peer 再次发送：peerPrompt 一致，复用同一空闲进程不重建
    await vi.waitFor(() => expect(secondRunner.status).toBe('idle'));
    expect(secondRunner.sends).toMatchObject([{ id: peerMsgId, source: 'peer' }]);
    await manager.startPeerTurn({
      sessionId: SID1,
      cwd,
      config: CFG,
      text: '跨机追加',
      msgId: randomUUID(),
      peer: { machine: 'mac-a', sessionId: 'src-1', title: '巡检' },
      isNew: false,
    });
    await vi.waitFor(() => expect(secondRunner.sends).toHaveLength(2));
    expect(host.runners).toHaveLength(2);

    const peerUserEv = msgs.find(
      (m) =>
        m.t === 'event' &&
        m.sessionId === SID1 &&
        (m.e as { type?: string; id?: string }).type === 'cosyee_user' &&
        (m.e as { id?: string }).id === peerMsgId,
    );
    expect(peerUserEv).toBeDefined();
    expect((peerUserEv as Extract<ServerMsg, { t: 'event' }>).e).toMatchObject({
      type: 'cosyee_user',
      id: peerMsgId,
      text: '跨机检查',
      source: 'peer',
    });
  });
});
