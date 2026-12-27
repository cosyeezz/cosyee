import { testSessions } from './session/sessionFixture.js';
import { testSessionStore } from './engine/testing/testDual.js';
import { seedLegacyQueue } from './engine/testing/legacyQueue.js';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { QueueItem, ServerMsg, SessionConfig } from '@cosyee/shared';
import { type Client, Manager } from './claude/manager.js';
import { testSessionPorts } from './session/sessionFixture.js';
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
    const manager = new Manager({ sessionStore: testSessionStore(),
      dual: host.dual,
      dots,
      ...testSessionPorts(dots),
    });
    managers.push(manager);

    manager.coordinator.setHoldForRestart(true);
    expect(manager.coordinator.holdingForRestart).toBe(true);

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

    const m2 = randomUUID();
    manager.handle(client, { t: 'send', sessionId: SID1, cwd, isNew: false, text: '排空消息B', config: CFG, id: m2 });
    expect(queueSnapshots(lateMsgs, SID1).at(-1)?.map(item => item.id)).toEqual([m1, m2]);
    manager.handle(client, { t: 'queue.cancel', sessionId: SID1, id: m1 });
    await vi.waitFor(() => {
      expect(msgs).toContainEqual({ t: 'queue.cancelled', sessionId: SID1, id: m1, ok: true, text: '排空消息A' });
    });
    expect(queueSnapshots(lateMsgs, SID1).at(-1)).toEqual([expect.objectContaining({ id: m2, text: '排空消息B', held: 'restart' })]);
    expect(host.runners).toEqual([]);
    manager.handle(client, { t: 'queue.cancel', sessionId: SID1, id: m2 });
    await vi.waitFor(() => expect(queueSnapshots(lateMsgs, SID1).at(-1)).toEqual([]));
    expect(host.dual.local.mailbox.entries(SID1)).toEqual([]);
    expect(fs.existsSync(path.join(dir, 'queues', `${SID1}.json`))).toBe(false);
  });

  it('重启恢复（有 inflight 需续接）：丢弃 started，先发续接文案，用户继续后 pending/held 按原顺序逐条送出并保留备份', async () => {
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

    seedLegacyQueue(dir, SID1, [
      { id: randomUUID(), text: '已开始的旧消息', mode: 'next', createdAt: 100, state: 'started' },
      { id: randomUUID(), text: '第一条待发消息', mode: 'next', createdAt: 200, state: 'pending' },
      { id: randomUUID(), text: '第二条压缩暂存', mode: 'later', createdAt: 300, state: 'held', heldReason: 'compact' },
      { id: randomUUID(), text: '第三条重启暂存', mode: 'next', createdAt: 400, state: 'held', heldReason: 'restart' },
    ]);

    // 模拟重启
    const host = fakeMainHost({ prepare: autoFinish });
    const store2 = stores.track(new StateStore(stateFile));
    const dots2 = new DotState(store2);
    const m2 = new Manager({
      dual: host.dual,
      dots: dots2,
      sessions: Object.assign(testSessions(dots2), { findCwd: async () => cwd }),
      sessionStore: new SessionStore({ state: store2, enginesFile: path.join(dir, 'session-engines.json') }),
      retryPollMs: 0,
    });
    managers.push(m2);

    // 启动瞬间：started 已被丢弃，pending / held 按原顺序保留
    await m2.coordinator.recovery.startRecovery();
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

    // 系统头只解除旧 compact/restart；导入队首仍须用户明确继续。
    await vi.advanceTimersByTimeAsync(1000);
    const box = host.dual.local.mailbox;
    await box.whenIdle(SID1);
    expect(host.last(SID1).sends.map(s => s.source)).toEqual(['system']);
    expect(box.entries(SID1).map(q => [q.text, q.heldReasons])).toEqual([
      ['第一条待发消息', ['imported']], ['第二条压缩暂存', []], ['第三条重启暂存', []],
    ]);
    box.continueSession(SID1);
    await box.whenIdle(SID1);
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

    // 导入后只留备份，且通知订阅者队列清空
    expect(host.dual.local.mailbox.entries(SID1)).toEqual([]);
    const file = path.join(dir, 'queues', `${SID1}.json`);
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.existsSync(`${file}.imported`)).toBe(true);
    expect(queueSnapshots(subMsgs, SID1).at(-1)).toEqual([]);
  });

  it('重启恢复（无 inflight 不需续接）：订阅只展示残留消息，下次发送时先按原顺序送出它们', async () => {
    const stateFile = path.join(dir, 'state.json');
    const store1 = stores.track(new StateStore(stateFile));
    store1.state.sessionConfigs[SID2] = CFG;
    store1.save();
    await store1.idle();

    const idStarted = randomUUID();
    const id1 = randomUUID();
    const id2 = randomUUID();
    seedLegacyQueue(dir, SID2, [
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
      sessions: Object.assign(testSessions(dots2), { findCwd: async (id: string) => (id === SID2 ? cwd : null) }),
      sessionStore: new SessionStore({ state: store2, enginesFile: path.join(dir, 'session-engines.json') }),
      retryPollMs: 0,
    });
    managers.push(m2);

    // 启动时只清理 started，不主动拉起进程
    await m2.coordinator.recovery.startRecovery();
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
    seedLegacyQueue(dir, SID1, [{ id: randomUUID(), text: '待删消息', mode: 'next', createdAt: 100, state: 'pending' }]);
    const file = path.join(dir, 'queues', `${SID1}.json`);
    expect(fs.existsSync(file)).toBe(true);

    const manager = new Manager({ sessionStore: testSessionStore(),
      dual: fakeMainHost().dual,
      dots,
      ...testSessionPorts(dots),
      retryPollMs: 0,
    });
    managers.push(manager);

    await manager.coordinator.recovery.startRecovery();
    const box = manager['dual'].local.mailbox;
    expect(box.entries(SID1)).toMatchObject([{ text: '待删消息' }]);
    expect(() => manager.forgetSession(SID1)).toThrow(/未完成/);
    expect(await box.cancel(SID1, box.entries(SID1)[0]!.id)).toMatchObject({ ok: true });
    manager.forgetSession(SID1);
    expect(box.entries(SID1)).toEqual([]);
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.existsSync(`${file}.imported`)).toBe(true);
    expect(box.recoveryPermit(SID1, () => manager)).toBeUndefined();
    expect(box.opening(SID1)).toBeUndefined();
    expect(box.importLegacyQueues(path.dirname(file)).importedMessages).toBe(0);
    expect(box.entries(SID1)).toEqual([]);
  });

  it('Manager.startPeerTurn 发出 source=peer 且空闲进程 peerPrompt 不匹配时自动重建', async () => {
    const host = fakeMainHost({ prepare: autoFinish });
    const store = stores.track(new StateStore(path.join(dir, 'state.json')));
    const dots = new DotState(store);
    const sessionStore = new SessionStore({ state: store, enginesFile: path.join(dir, 'session-engines.json') });
    const manager = new Manager({
      dual: host.dual,
      dots,
      ...testSessionPorts(dots),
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
