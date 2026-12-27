// 生产装配（Manager → DualApplication → V2MainEngine → Runtime Session → 假命令行）行为锁定。
import fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DIRECT_NAMESPACE_ID, type AccountRef, type EgressInfo, type ServerMsg } from '@cosyee/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TopologyService } from '../../egress/topology.js';
import type { EngineAdapter } from '../contract.js';
import { RuntimeGate } from '../runtime/gate.js';
import { Store } from '../runtime/store.js';
import { seedLegacyQueue } from '../testing/legacyQueue.js';
import { RuntimePlacement } from '../runtime/placement.js';
import { CONFIG, crashFixture, SID, until, untilTurn, type Host } from './crashFixture.js';

// 仅用于“打开 Cosyee 不启动虚拟机”目标用例，绝不碰本机真实发行版。
const fakeBootVm = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock('./virtualPlacement.js', async original => {
  const real = await original<typeof import('./virtualPlacement.js')>();
  return { ...real, placementVm: (home: string) => fakeBootVm.current ?? real.placementVm(home) };
});

const { openProcessPlacement, VM_SETTING } = await import('./processPlacement.js');
const { virtualPlacement } = await import('./virtualPlacement.js');

const SID_HOST = SID;
const SID_VM = '33333333-3333-4333-8333-333333333333';
const SID_BAD = '44444444-4444-4444-8444-444444444444';
const M = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;

const samples = 200;
function latency(label: string, times: number[]) {
  expect(times).toHaveLength(samples);
  expect(times.every(Number.isFinite)).toBe(true);
  times.sort((a, b) => a - b);
  console.log(`${label} n=${samples} ms p50=${times[99]!.toFixed(3)} p95=${times[189]!.toFixed(3)}`);
}

const settled = (h: Host, sessionId = SID_HOST) => until(
  () => !h.dual.local.mailbox.hasOutstanding(sessionId)
    && h.manager['runners'].get(sessionId)?.status === 'idle',
  `会话 ${sessionId} 没有回到空闲`,
);

function mixedFixture() {
  return crashFixture('claude', undefined, {
    accounts: [
      { id: 'host-a', label: '本机A', placement: 'host' },
      { id: 'vm-a', label: '虚拟机A', placement: 'vm', namespaceId: 'ns-a' },
      { id: 'vm-bad', label: '虚拟机坏配置', placement: 'vm', namespaceId: '' },
    ],
  });
}

function attachClient(h: Host, sessionId: string) {
  const messages: ServerMsg[] = [];
  const snapshots = new Map<string, number>();
  const send = vi.fn((msg: ServerMsg) => {
    if (msg.t === 'queue') for (const q of msg.items) if (!snapshots.has(q.id)) snapshots.set(q.id, performance.now());
    messages.push(msg);
  });
  const client = { send };
  h.manager.addClient(client);
  return {
    client,
    send,
    messages,
    snapshots,
    sendLater: (text: string, id: string) => h.manager.handle(client as never, {
      t: 'send', sessionId, isNew: false, cwd: h.cwd, config: CONFIG, text, id, mode: 'later',
    }),
    subscribe: () => h.manager['subscribe'](client as never, sessionId),
    cancel: (msgId: string) => h.manager['queueCancel'](client as never, sessionId, msgId),
    detach: () => h.manager.removeClient(client),
  };
}

let activeFixture: ReturnType<typeof crashFixture> | undefined;
const tempDirs: string[] = [];

afterEach(async ctx => {
  fakeBootVm.current = undefined;
  if (ctx.task.result?.state === 'fail' && activeFixture) {
    console.log(JSON.stringify(activeFixture.dump(), null, 1));
  }
  if (activeFixture) {
    const target = activeFixture;
    activeFixture = undefined;
    await target.dispose();
  }
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('生产装配：旧队列与热会话', () => {
  it.each(['pending', 'held'] as const)('旧文件 %s：跳过 started，只有纯重启暂扣自动恢复', async state => {
    const f = activeFixture = crashFixture('claude');
    const h = f.boot();
    h.send('首轮', M(1), true);
    await untilTurn(h, 'idle', M(1), '首轮没有结束');
    seedLegacyQueue(h.dots.stateDir, SID, [
      { id: M(1), text: '首轮', createdAt: 1, state: 'started', mode: 'later' },
      { id: M(2), text: '旧消息', createdAt: 2, state, mode: 'later', ...(state === 'held' && { heldReason: 'restart' as const }) },
    ]);
    const snapshot = f.crash();
    await h.close();
    const next = f.boot(snapshot, { manualMailbox: true });
    const schedule = vi.spyOn(next.manager.coordinator.recovery as never, 'deferResume');
    await next.mainMailbox.start();
    expect(next.dual.local.mailbox.queue(SID).map(q => q.id)).toEqual([M(2)]);
    expect(schedule.mock.calls.map(([id]) => id)).toEqual(state === 'held' ? [SID] : []);
    if (state === 'held') await untilTurn(next, 'idle', M(2), '重启暂扣未恢复');
    else expect(f.received()).toEqual(['首轮']);
    next.send('新消息', M(3));
    await untilTurn(next, 'idle', M(3), '新消息未结束');
    expect(f.received()).toEqual(['首轮', '旧消息', '新消息']);
  });

  it('旧文件混合 pending 和 restart：启动不拆队抢发，显式恢复按文件顺序送达一次', async () => {
    const f = activeFixture = crashFixture('claude');
    const h = f.boot();
    h.send('首轮', M(1), true);
    await untilTurn(h, 'idle', M(1), '首轮没有结束');
    seedLegacyQueue(h.dots.stateDir, SID, [
      { id: M(2), text: '前', createdAt: 2, state: 'pending', mode: 'later' },
      { id: M(3), text: '后', createdAt: 3, state: 'held', heldReason: 'restart', mode: 'later' },
    ]);
    const snapshot = f.crash();
    await h.close();
    const next = f.boot(snapshot);
    await next.mainMailbox.start();
    expect(next.manager.coordinator.recovery['pendingResume'].has(SID)).toBe(false);
    expect(f.received()).toEqual(['首轮']);
    next.dual.local.mailbox.continueSession(SID);
    await untilTurn(next, 'idle', M(3), '混合队列没有恢复');
    next.dual.local.mailbox.continueSession(SID);
    expect(f.received()).toEqual(['首轮', '前', '后']);
  });

  it('忙时按编号推送快照，撤回归还原文，立即发送打断当前轮', async () => {
    const f = activeFixture = crashFixture('claude');
    const h = f.boot();
    const client = attachClient(h, SID);
    h.send('首轮 HOLD', M(1), true);
    await untilTurn(h, 'running', M(1), '首轮未开始');
    await client.subscribe();
    const times: number[] = [];
    const accepted: number[] = [];
    for (let i = 2; i <= samples + 1; i++) {
      const start = performance.now();
      const id = M(i);
      client.sendLater(`撤回${i}`, id);
      accepted.push(performance.now() - start);
      expect(h.dual.local.mailbox.queue(SID).map(x => x.id)).toEqual([id]);
      await until(() => client.snapshots.has(id));
      times.push(client.snapshots.get(id)! - start);
      await client.cancel(id);
      expect(client.messages).toContainEqual({ t: 'queue.cancelled', sessionId: SID, id, ok: true, text: `撤回${i}` });
    }
    latency('热会话受理返回', accepted);
    latency('热会话受理快照', times);
    const urgent = M(samples + 2);
    h.send('立即执行', urgent);
    await until(() => h.dual.local.mailbox.queue(SID).some(q => q.id === urgent));
    await h.manager['queueSendNow'](client.client as never, SID, urgent);
    await untilTurn(h, 'idle', urgent, '立即发送未完成');
    expect(f.received()).toEqual(['首轮 HOLD', '立即执行']);
    expect(f.interrupts()).toBe(1);
    client.detach();
  }, 60_000);

  it('本机热会话按消息编号核对命令行接收时间', async () => {
    const f = activeFixture = crashFixture('claude');
    const h = f.boot();
    h.send('预热', M(1), true);
    await untilTurn(h, 'idle', M(1), '预热未完成');
    const client = attachClient(h, SID);
    const times: number[] = [];
    for (let i = 2; i <= samples + 1; i++) {
      const start = performance.timeOrigin + performance.now();
      client.sendLater(`热会话${i}`, M(i));
      await untilTurn(h, 'idle', M(i), '热会话未完成');
      const row = f.inputs().find(r => r.uuid === M(i));
      expect(row?.user).toBe(`热会话${i}`);
      times.push(row!.receivedAt! - start);
    }
    client.detach();
    expect(f.starts()).toHaveLength(1);
    latency('热会话命令行', times);
  }, 60_000);
});

describe('生产装配：升级前后恢复资格', () => {
  const oldSend = (h: Host) => ({ cwd: h.cwd, engine: 'claude', accountId: 'a', isNew: false,
    args: ['旧意图', CONFIG, M(2), 'later'] });

  async function seed() {
    const f = activeFixture = crashFixture();
    const h = f.boot();
    h.send('首轮', M(1), true);
    await untilTurn(h, 'idle', M(1), '首轮未完成');
    return { f, h };
  }

  it('只订阅残留队列：完整快照可撤回，不启动命令行', async () => {
    const { f, h } = await seed();
    seedLegacyQueue(h.dots.stateDir, SID, [
      { id: M(2), text: '前\n原文', createdAt: 2, state: 'pending', mode: 'next' },
      { id: M(3), text: '后', createdAt: 3, state: 'held', heldReason: 'restart', mode: 'later' },
    ]);
    const copy = f.crash();
    await h.close();
    f.clear();
    const next = f.boot(copy);
    await next.mainMailbox.start();
    const client = attachClient(next, SID);
    await client.subscribe();
    const snapshots = () => client.messages.filter(m => m.t === 'queue').at(-1)?.items;
    expect(snapshots()).toMatchObject([{ id: M(2), text: '前\n原文', mode: 'next' },
      { id: M(3), text: '后', mode: 'later', held: 'restart' }]);
    await client.cancel(M(2));
    expect(client.messages).toContainEqual({ t: 'queue.cancelled', sessionId: SID, id: M(2), ok: true, text: '前\n原文' });
    expect(snapshots()?.map(q => q.id)).toEqual([M(3)]);
    expect(next.manager['runners'].has(SID)).toBe(false);
    expect(f.starts()).toEqual([]);
    client.detach();
  });

  for (const state of ['pending', 'mixed', 'restart'] as const) {
    it(`决策67 导入 ${state} 后连续两次重启不改变资格`, async () => {
      const { f, h } = await seed();
      seedLegacyQueue(h.dots.stateDir, SID, [
        { id: M(2), text: '前', createdAt: 2, mode: 'later', ...(state === 'restart'
          ? { state: 'held' as const, heldReason: 'restart' as const } : { state: 'pending' as const }) },
        { id: M(3), text: '后', createdAt: 3, mode: 'later', ...(state !== 'pending'
          ? { state: 'held' as const, heldReason: 'restart' as const } : { state: 'pending' as const }) },
      ]);
      let copy = f.crash();
      await h.close();
      f.clear();
      for (let generation = 0; generation < 3; generation++) {
        const next = f.boot(copy);
        await next.mainMailbox.start();
        if (state === 'restart' && !generation) await untilTurn(next, 'idle', M(3), '纯重启暂扣应续发');
        const file = path.join(next.home, 'state', 'queues', `${SID}.json`);
        expect(fs.existsSync(file + '.imported')).toBe(true);
        expect(fs.existsSync(file)).toBe(false);
        expect(next.store.pending(SID, true).map(q => q.messageId)).toEqual(state === 'restart' ? [] : [M(2), M(3)]);
        expect(f.received()).toEqual(state === 'restart' ? ['前', '后'] : []);
        if (state !== 'restart') {
          expect(next.manager.coordinator.recovery['pendingResume'].has(SID)).toBe(false);
          expect(next.dual.local.mailbox.queue(SID)[0]?.held).toBeUndefined();
        }
        if (generation === 2) {
          next.send('新消息', M(4));
          await untilTurn(next, 'idle', M(4), '新消息未完成');
          expect(f.received()).toEqual(['前', '后', '新消息']);
        } else copy = f.crash();
        await next.close();
      }
    });
  }

  it('首条受理时无 sessions 行，重启按旧 send 的目录、引擎与账号只发一次', async () => {
    const f = activeFixture = crashFixture();
    const h = f.boot();
    h.bindAccount(SID, 'a');
    h.store.intent(SID, 'send', 'waiting', { ...oldSend(h), isNew: true, args: ['首条', CONFIG, M(1), 'later'] }, M(1));
    const copy = f.crash();
    await h.close();
    f.clear();
    const next = f.boot(copy);
    next.manager['cwdOf'].delete(SID);
    expect(next.store.get(SID)).toBeFalsy();
    expect(next.store.pending(SID)).toEqual([]);
    expect(next.store.intents('send', SID)).toMatchObject([{ id: M(1), data: {
      cwd: h.cwd, engine: 'claude', accountId: 'a', isNew: true,
    } }]);
    next.recover();
    await untilTurn(next, 'idle', M(1), '首条未恢复');
    expect(next.store.get(SID)).toMatchObject({ cwd: h.cwd, account: { type: 'claude', accountId: 'a' } });
    expect(next.store.intents('send', SID)).toEqual([]);
    expect(f.starts()).toMatchObject([{ account: 'claude', resume: false }]);
    expect(f.received()).toEqual(['首条']);
  });

  it('决策66 首条仅信箱受理，无 sessions 和旧 send 时也能恢复原绑定', async () => {
    const f = activeFixture = crashFixture();
    const h = f.boot();
    h.send('新会话首条', M(1), true);
    const copy = f.crash();
    await h.close();
    f.clear();
    const next = f.boot(copy);
    next.manager['cwdOf'].delete(SID);
    expect(next.store.get(SID)).toBeFalsy();
    expect(next.store.pending(SID).map(q => q.messageId)).toEqual([M(1)]);
    expect(next.store.intents('send', SID)).toEqual([]);
    next.recover();
    await untilTurn(next, 'idle', M(1), '首条丢失');
    expect(next.store.get(SID)).toMatchObject({ cwd: h.cwd, account: { type: 'claude', accountId: 'a' } });
    expect(f.starts()).toMatchObject([{ resume: false }]);
    expect(f.received()).toEqual(['新会话首条']);
  });

  it('旧意图已由 inputs 接管：同号再受理被拒，重启只投原件', async () => {
    const { f, h } = await seed();
    h.store.intent(SID, 'send', 'waiting', oldSend(h), M(2));
    h.store.enqueue(SID, { messageId: M(2), mode: 'queue', at: 2, content: [{ type: 'text', text: '原件' }] });
    expect(await h.dual.local.mailbox.accept({ sessionId: SID, messageId: M(2), text: '旧意图', mode: 'later' })).toMatchObject({ duplicate: true });
    const copy = f.crash();
    await h.close();
    f.clear();
    const next = f.boot(copy);
    expect(next.store.intents('send', SID)).toEqual([]);
    next.recover();
    await untilTurn(next, 'idle', M(2), '原件未送达');
    expect(f.received()).toEqual(['原件']);
  });

  for (const state of ['未受理', '同号已受理', '账号已变', '目录已变'] as const) {
    const changed = state === '账号已变' || state === '目录已变';
    async function restart() {
      const { f, h } = await seed();
      const data = oldSend(h);
      if (state === '账号已变') data.accountId = 'b';
      if (state === '目录已变') data.cwd = f.root;
      if (state === '同号已受理') h.store.enqueue(SID, {
        messageId: M(2), mode: 'queue', at: 2, content: [{ type: 'text', text: '原件' }],
      });
      // 构造升级前两份同号记录共存的数据库。
      h.store.intent(SID, 'send', 'waiting', data, M(2));
      const copy = f.crash();
      await h.close();
      f.clear();
      const next = f.boot(copy);
      await next.mainMailbox.start();
      return { f, next };
    }
    if (changed) it(`旧意图${state}：不投给当前绑定，以绑定暂扣保留原文`, async () => {
      const { f, next } = await restart();
      expect(next.dual.local.mailbox.queue(SID)).toMatchObject([{ id: M(2), text: '旧意图', held: 'binding' }]);
      expect(next.store.intents('send', SID)).toEqual([]);
      expect(next.store.pending(SID, true).map(item => item.messageId)).toEqual([M(2)]);
      expect(f.received()).toEqual([]);
      expect(f.starts()).toEqual([]);
    });
    it(`决策66 ${state}的旧 send 转受理一次，绑定不符暂扣`, async () => {
      const { f, next } = await restart();
      expect(next.store.intents('send', SID)).toEqual([]);
      expect(next.store.pending(SID, true).map(q => q.messageId)).toEqual([M(2)]);
      if (changed) {
        expect(next.store.pending(SID)[0]?.heldReason).toBeTruthy();
        expect(f.starts()).toEqual([]);
        expect(next.dual.local.mailbox.queue(SID)).toMatchObject([{ id: M(2), text: '旧意图' }]);
        const client = attachClient(next, SID);
        await client.cancel(M(2));
        expect(client.messages).toContainEqual({ t: 'queue.cancelled', sessionId: SID, id: M(2), ok: true, text: '旧意图' });
        client.detach();
      } else {
        await untilTurn(next, 'idle', M(2), '未恢复旧意图');
        expect(f.received()).toEqual([state === '未受理' ? '旧意图' : '原件']);
        expect(f.inputs().filter(row => row.uuid === M(2))).toHaveLength(1);
      }
    });
  }
});

describe('生产装配：混合位置与等待虚拟机', () => {
  it('本机账号发送不碰虚拟机；虚拟机账号发送等待就绪后只投递一次；状态库正常落盘并在崩溃副本可读回', async () => {
    const f = activeFixture = mixedFixture();
    const h = f.boot();
    h.bindAccount(SID_HOST, 'host-a');
    h.bindAccount(SID_VM, 'vm-a');

    // 验证混合夹具中 StateStore 未进入 loadFailed，能正常落盘
    const stateFile = path.join(h.home, 'state', 'state.json');
    h.stops.set(SID_HOST, {
      kind: 'transient', reason: '持久化校验', cwd: h.cwd, attempts: 1, state: 'stopped', at: 123456,
    });
    h.state.save();
    await h.state.idle();
    expect(fs.existsSync(stateFile)).toBe(true);
    const snapshotHome = f.crash();
    h.stops.clear(SID_HOST);
    h.state.save();
    await h.state.idle();

    // 1. 本机账号发送完全不触发虚拟机启动或沙箱打开
    h.sendTo(SID_HOST, '本机一', M(1), true);
    await until(() => f.received().includes('本机一'));
    await settled(h, SID_HOST);
    expect(f.vm.startCount).toBe(0);
    expect(f.vm.openCount).toBe(0);
    expect(f.vmSpawns()).toBe(0);
    expect(f.starts().map(s => s.account)).toEqual(['claude']);

    // 2. 虚拟机账号在虚拟机阻塞时发送：并发 ensure 合并为一次启动，等待就绪前不会投递，就绪后只投递一次
    const gate = f.vm.block();
    const concurrentEnsure = f.vm.vm.ensure();
    h.sendTo(SID_VM, '虚拟机一', M(2), true);
    await until(() => gate.waiting && h.dual.local.mailbox.queue(SID_VM).some(q => q.held === 'env'));
    expect(f.vm.startCount).toBe(1);
    expect(f.received()).toEqual(['本机一']);

    gate.resolve();
    await concurrentEnsure;
    await until(() => f.received().includes('虚拟机一'));
    await settled(h, SID_VM);
    // 已运行时再次 ensure 不重复计入启动次数
    await f.vm.vm.ensure();
    expect(f.vm.startCount).toBe(1);
    expect(f.vm.openCount).toBe(1);
    expect(f.vmSpawns()).toBe(1);
    expect(f.received()).toEqual(['本机一', '虚拟机一']);
    expect(f.starts().map(s => s.account)).toEqual(['claude', 'claude-vm-vm-a']);

    // 3. 关闭旧宿主后，从刚才的崩溃副本重启并读回之前保存的状态
    await h.close();
    const copyHost = f.boot(snapshotHome);
    expect(copyHost.stopOf(SID_HOST)?.reason).toBe('持久化校验');
    await copyHost.close();
  });

  it('虚拟机启动失败时不回落本机，再次发送可重新启动并投递一次', async () => {
    const f = activeFixture = mixedFixture();
    const h = f.boot();
    h.bindAccount(SID_VM, 'vm-a');

    f.vm.failNext();
    h.sendTo(SID_VM, '首次启动失败', M(1), true);
    await until(() => h.stopOf(SID_VM) !== null || h.errorsOf(SID_VM).length > 0);
    const failReason = [h.stopOf(SID_VM)?.reason ?? '', ...h.errorsOf(SID_VM)].join('\n');
    expect(failReason).toMatch(/虚拟机|沙箱|不可用/);
    expect(f.vm.startCount).toBe(1);
    expect(f.vmSpawns()).toBe(0);
    expect(f.starts()).toEqual([]);
    expect(f.received()).toEqual([]);

    // 再次发送：重新启动虚拟机并成功投递一次
    h.sendTo(SID_VM, '重试启动成功', M(2));
    await until(() => f.received().includes('重试启动成功'));
    await settled(h, SID_VM);
    expect(f.vm.startCount).toBe(2);
    expect(f.vmSpawns()).toBe(1);
    expect(f.received()).toEqual(['首次启动失败', '重试启动成功']);
    expect(f.starts().map(s => s.account)).toEqual(['claude-vm-vm-a']);
  });

  it('两个同类型账号一本机一虚拟机并存：队列、占用、停止记录不串，放置出错不影响另一方也不回落本机', async () => {
    const f = activeFixture = mixedFixture();
    const h = f.boot();
    h.bindAccount(SID_HOST, 'host-a');
    h.bindAccount(SID_VM, 'vm-a');
    h.bindAccount(SID_BAD, 'vm-bad');

    // 本机账号保持运行中并带一条排队消息
    h.sendTo(SID_HOST, '本机 HOLD', M(1), true);
    await until(() => f.received().includes('本机 HOLD') && h.manager['runners'].get(SID_HOST)?.status === 'running');
    h.sendTo(SID_HOST, '本机后续', M(2));
    await until(() => h.dual.local.mailbox.queue(SID_HOST).some(q => q.id === M(2)));

    // 虚拟机账号并发完成一轮，队列与占用互不干扰
    h.sendTo(SID_VM, '虚拟机独立', M(3), true);
    await until(() => f.received().includes('虚拟机独立'));
    await settled(h, SID_VM);

    const gate = h.dual.local.registry.gate;
    expect(gate.holders({ machine: 'local', type: 'claude', accountId: 'host-a' }).some(x => x.sessionId === SID_HOST)).toBe(true);
    expect(gate.holders({ machine: 'local', type: 'claude', accountId: 'vm-a' }).some(x => x.sessionId === SID_HOST)).toBe(false);
    expect(h.dual.local.mailbox.queue(SID_VM)).toEqual([]);
    expect(h.dual.local.mailbox.queue(SID_HOST).map(q => q.id)).toEqual([M(2)]);

    // 给本机账号写入停止记录，不影响虚拟机账号
    h.stops.set(SID_HOST, {
      kind: 'transient', reason: '本机故障', cwd: h.cwd, attempts: 1, state: 'stopped', at: Date.now(),
    });
    expect(h.stopOf(SID_HOST)?.state).toBe('stopped');
    expect(h.stopOf(SID_VM)).toBeNull();

    // 放置出错的虚拟机账号发送被阻断：不启动虚拟机，不改走本机或直连
    const startsBeforeBad = f.starts().length;
    const vmStartsBeforeBad = f.vm.startCount;
    const vmSpawnsBeforeBad = f.vmSpawns();
    h.sendTo(SID_BAD, '坏配置消息', M(4), true);
    await until(() => h.stopOf(SID_BAD) !== null || h.errorsOf(SID_BAD).length > 0);
    const badReason = [h.stopOf(SID_BAD)?.reason ?? '', ...h.errorsOf(SID_BAD)].join('\n');
    expect(badReason).toMatch(/选择网络|不可用|出口/);
    expect(f.vm.startCount).toBe(vmStartsBeforeBad);
    expect(f.vmSpawns()).toBe(vmSpawnsBeforeBad);
    expect(f.starts().length).toBe(startsBeforeBad);
    expect(f.received()).not.toContain('坏配置消息');

    // 坏账号出错后，本机账号和正常虚拟机账号都继续正常工作
    h.sendTo(SID_VM, '虚拟机再发', M(5));
    await until(() => f.received().includes('虚拟机再发'));
    await settled(h, SID_VM);

    f.release(SID_HOST);
    await until(() => f.received().includes('本机后续'));
    await settled(h, SID_HOST);
    expect(f.received().filter(x => x === '本机后续')).toHaveLength(1);
    expect(f.received().filter(x => x === '虚拟机再发')).toHaveLength(1);
  });

  it('生产 virtualPlacement 与 RuntimePlacement：空 namespace 或 blocked 绝不回落本机', async () => {
    const f = activeFixture = mixedFixture();
    const nsByAccount = new Map<string, string | null>([
      ['acc-empty', ''],
      ['acc-direct', DIRECT_NAMESPACE_ID],
      ['acc-blocked', 'ns-blocked'],
    ]);
    const infoByAccount = new Map<string, EgressInfo>([
      ['acc-blocked', { mode: 'proxy', label: 'ns-blocked', state: 'blocked', reason: '代理未启动' }],
      ['acc-direct', { mode: 'direct', state: 'ok' }],
    ]);
    const fakeTopology = {
      lifecycle: f.vm.lifecycle,
      bindings: {
        namespaceOf: (ref: AccountRef) => nsByAccount.get(ref.accountId) ?? null,
        info: (ref: AccountRef) => infoByAccount.get(ref.accountId) ?? { mode: 'proxy', state: 'blocked', reason: '请先为账号选择网络' },
        onChange: () => () => {},
      },
      network: { ensure: vi.fn(async () => {}) },
    } as unknown as TopologyService;
    const gate = new RuntimeGate();
    const route = {
      routeOf: (ref: AccountRef) => {
        const ns = nsByAccount.get(ref.accountId);
        if (!ns) return { place: 'vm' as const, via: 'unset' as const };
        if (ns === DIRECT_NAMESPACE_ID) return { place: 'vm' as const, via: 'direct' as const };
        return { place: 'vm' as const, via: 'node' as const, nodeId: ns };
      },
      onChange: () => () => {},
    };
    const placed = virtualPlacement(f.vm.vm, fakeTopology, gate, { codex: '0.177.1', pi: '0.1.0' }, f.vm.lifecycle, route);
    const hostSpawn = vi.fn();
    const createDriver = vi.fn();
    const adapter = {
      type: 'claude',
      site: vi.fn(async (_id: string, mode: 'host' | 'sandbox') => ({ home: '/tmp', env: {}, mode })),
      guestInstall: vi.fn(async () => placed.claudeGuest),
      createDriver,
    } as unknown as EngineAdapter;
    const placement = new RuntimePlacement(
      { ...placed.routing, spawn: hostSpawn },
      () => adapter,
      () => ({}) as never,
      gate,
    );

    const emptyRef: AccountRef = { machine: 'local', type: 'claude', accountId: 'acc-empty' };
    const missingRef: AccountRef = { machine: 'local', type: 'claude', accountId: 'acc-missing' };
    const directRef: AccountRef = { machine: 'local', type: 'claude', accountId: 'acc-direct' };
    const blockedRef: AccountRef = { machine: 'local', type: 'claude', accountId: 'acc-blocked' };

    // 1. 空/缺失 namespace 在 virtualPlacement 与 RuntimePlacement 下必须保持 vm 目标并被拦截，绝不回落 host
    expect(placed.routing.bindings.namespaceOf(emptyRef)).toBe('');
    expect(placed.routing.bindings.namespaceOf(missingRef)).toBe('');
    expect(placement.resolve(emptyRef)).toEqual({ mode: 'vm', namespaceId: '' });
    expect(placement.resolve(missingRef)).toEqual({ mode: 'vm', namespaceId: '' });
    expect(() => placement.check(emptyRef)).toThrow(/选择网络|出口/);
    await expect(placement.driver(emptyRef)).rejects.toThrow(/选择网络|出口/);

    // 2. claude 即使绑定 DIRECT_NAMESPACE_ID 也不在 virtualPlacement 里变成本机目标
    expect(placed.routing.bindings.namespaceOf(directRef)).toBe(DIRECT_NAMESPACE_ID);
    expect(placement.resolve(directRef)).toEqual({ mode: 'vm', namespaceId: DIRECT_NAMESPACE_ID });

    // 3. 命名空间非空但出口 blocked 时必须拦截，绝不回落本机或启动虚拟机
    expect(placement.resolve(blockedRef)).toEqual({ mode: 'vm', namespaceId: 'ns-blocked' });
    expect(() => placement.check(blockedRef)).toThrow(/代理未启动|出口/);
    await expect(placement.driver(blockedRef)).rejects.toThrow(/代理未启动|出口/);

    expect(createDriver).not.toHaveBeenCalled();
    expect(hostSpawn).not.toHaveBeenCalled();
    expect(f.vm.startCount).toBe(0);
  });
});

describe('生产装配：三时点崩溃恢复、用户停止、恢复中关闭', () => {
  it('受理后崩溃再恢复：不发新消息也会自动按序送达，同一编号最多投递一次', async () => {
    const f = activeFixture = crashFixture();
    const h = f.boot();
    h.send('预热', M(1), true);
    await until(() => f.received().length === 1);
    await settled(h);

    // 受理暂存第 2 条后立刻断电（尚未发给驱动）
    const copy = f.crashAt(h.dual.local.mailbox, 'accept', { nth: 2 });
    h.send('序一', M(2));
    h.send('序二', M(3));
    const home = await copy;
    await h.close();
    f.clear();

    // 不发任何新消息，先断言启动恢复自动把“序一、序二”按原序与原编号送达
    const next = f.boot(home);
    next.recover();
    await until(() => f.received().length === 2);
    await settled(next);
    expect(f.received()).toEqual(['序一', '序二']);
    expect(next.raw().filter(t => t.user !== undefined).map(t => t.uuid)).toEqual([M(2), M(3)]);

    // 随后再发“序三”，接在后面只投递一次
    next.send('序三', M(4));
    await until(() => f.received().length === 3);
    await settled(next);
    expect(f.received()).toEqual(['序一', '序二', '序三']);
    expect(next.raw().filter(t => t.user !== undefined).map(t => t.uuid)).toEqual([M(2), M(3), M(4)]);
  });

  it('开轮前崩溃再恢复：同一编号最多投递一次，顺序与编号可核对', async () => {
    const f = activeFixture = crashFixture();
    const h = f.boot();
    h.send('预热', M(1), true);
    await until(() => f.received().length === 1);
    await settled(h);

    // 预留投递回执后、驱动尚未落盘开轮前断电
    const copy = new Promise<string>(resolve => f.atCommit(h.store, SID, M(2), 'reserved', () => resolve(f.crash())));
    h.send('开轮前一', M(2));
    h.send('开轮前二', M(3));
    const home = await copy;
    await h.close();
    f.clear();

    const next = f.boot(home);
    expect(next.store.receipts.blocked(SID).map(r => r.item.messageId)).toEqual([M(2)]);
    expect(next.store.hasAnyInflight(SID)).toBe(false);
    await next.mainMailbox.start();
    // 历史可证尚未开轮，恢复流程自动重发，无需人工选择。
    await until(() => f.received().length === 2);
    await settled(next);
    const delivered = next.raw().filter(t => t.user !== undefined);
    expect(delivered.map(t => t.user)).toEqual(['开轮前一', '开轮前二']);
    // 预留回执但未开轮的首条由 retryReceipt 分配新 UUID 重投（不复用 M(2)），后续排队的第二条保留原编号 M(3)
    expect(delivered[0]?.uuid).toMatch(/^[0-9a-f-]{36}$/);
    expect(delivered[0]?.uuid).not.toBe(M(2));
    expect(delivered[1]?.uuid).toBe(M(3));
    expect(new Set(delivered.map(t => t.uuid)).size).toBe(2);
  });

  it('开轮后崩溃再恢复：不重复投递已开轮消息，后续队列按序各出现一次并核对编号', async () => {
    const f = activeFixture = crashFixture();
    const h = f.boot();
    h.send('预热', M(1), true);
    await until(() => f.received().length === 1);
    await settled(h);

    // 开轮后（store.inflight 非空）挂两条后续消息，然后断电
    const committed = new Promise<string>(resolve => f.atCommit(h.store, SID, M(2), 'started', () => resolve(f.crash())));
    h.send('开轮后 HOLD', M(2));
    const saved = new Store(f.databaseOf(await committed));
    try {
      expect(saved.hasAnyInflight(SID)).toBe(true);
      expect(saved.receipts.hasPending(SID)).toBe(false);
      expect(saved.pending(SID)).toEqual([]);
      expect(saved.turnInput(SID, [...saved.inflight()][0]!.turnId)).toEqual([{ id: M(2), text: '开轮后 HOLD' }]);
    } finally { saved.close(); }
    await until(() => [...h.store.inflight()].some(x => x.sessionId === SID_HOST) && f.received().length === 2);
    h.send('开轮后续一', M(3));
    h.send('开轮后续二', M(4));
    await until(() => h.dual.local.mailbox.queue(SID_HOST).map(q => q.id).join(',') === `${M(3)},${M(4)}`);
    const home = f.crash();
    await h.close();
    f.clear();

    const next = f.boot(home);
    next.recover();
    await until(() => f.received().some(x => x.includes('开轮后续二')));
    await settled(next);
    const delivered = next.raw().filter(t => t.user !== undefined);
    const joined = delivered.map(t => t.user!).join('\n');
    // 已开轮的消息只续跑中断回合，不会再用原编号重发原文；后续两条按原序各出现一次（当前实现与续跑提示合并成单次投递）
    expect(joined).not.toContain('开轮后 HOLD');
    expect(delivered.filter(t => t.uuid === M(2))).toHaveLength(0);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.uuid).toMatch(/^[0-9a-f-]{36}$/);
    expect([M(2), M(3), M(4)]).not.toContain(delivered[0]?.uuid);
    const idx1 = joined.indexOf('开轮后续一');
    const idx2 = joined.indexOf('开轮后续二');
    expect(idx1).toBeGreaterThanOrEqual(0);
    expect(idx2).toBeGreaterThan(idx1);
    expect(joined.split('开轮后续一').length - 1).toBe(1);
    expect(joined.split('开轮后续二').length - 1).toBe(1);
  });

  it('用户停止后重启、重新订阅、轮询，都不会再续跑', async () => {
    const f = activeFixture = crashFixture();
    const h = f.boot();
    h.send('停前 HOLD', M(1), true);
    await until(() => f.received().length === 1 && h.manager['runners'].get(SID_HOST)?.status === 'running');

    expect(h.manager.interruptSession(SID_HOST)).toBe(true);
    await until(() => f.interrupts() === 1 && h.manager['runners'].get(SID_HOST)?.status === 'idle');
    await h.state.idle();
    const home = f.crash();
    await h.close();
    f.clear();

    // 重启、恢复、重新订阅、手动轮询重试
    const next = f.boot(home);
    next.recover();
    const client = attachClient(next, SID_HOST);
    await client.subscribe();
    await next.manager.coordinator.retry.poll();
    await until(() => !next.manager.coordinator.recovery.hasPendingResume(SID_HOST));
    // 发一条新消息并等其完整送达，确保任何异步恢复任务都已落地，再断言全程没有收到续跑提示
    next.send('停后新消息', M(2));
    await until(() => f.received().includes('停后新消息'));
    await settled(next);
    expect(f.received()).toEqual(['停后新消息']);
    expect(next.raw().filter(t => t.user !== undefined).map(t => t.uuid)).toEqual([M(2)]);
    client.detach();
  });

  it('恢复中再次关闭（续跑定时器未触发）：能退出，不遗留占用、定时器、监听', async () => {
    const f = activeFixture = crashFixture();
    const h = f.boot();
    h.send('预热', M(1), true);
    await until(() => f.received().length === 1);
    await settled(h);

    h.send('恢复中 HOLD', M(2));
    await until(() => [...h.store.inflight()].some(x => x.sessionId === SID_HOST) && f.received().length === 2);
    // 首个恢复名额立即执行，用第二个独立会话覆盖尚未触发的错峰定时器。
    h.bindAccount(SID_BAD, 'a');
    h.sessionStore.setConfig(SID_BAD, CONFIG);
    h.sendTo(SID_BAD, '错峰消息', M(3), true);
    const home = f.crash();
    await h.close();
    f.clear();

    const next = f.boot(home);
    const gate = next.dual.local.registry.gate;
    await next.mainMailbox.start();
    expect(next.manager.coordinator.recovery['pendingResume'].size).toBeGreaterThan(0);
    // 定时器尚未触发时立刻关闭
    await next.close();

    expect(next.manager.coordinator.recovery['pendingResume'].size).toBe(0);
    expect(next.manager.coordinator.retry['registered']).toBe(false);
    expect(next.manager['unsubStops']).toBeNull();
    expect(next.manager['turnEndListeners'].size).toBe(0);
    expect(next.manager['runners'].size).toBe(0);
    expect(next.dual.hasOwner(SID_HOST)).toBe(false);
    expect(gate.holders({ machine: 'local', type: 'claude', accountId: 'a' })).toEqual([]);
  });

  it('恢复中再次关闭（恢复进程已启动并运行中）：能退出进程，不遗留占用、定时器、监听', async () => {
    const f = activeFixture = crashFixture();
    const h = f.boot();
    h.send('预热', M(1), true);
    await until(() => f.received().length === 1);
    await settled(h);

    // 受理暂存一条 HOLD 消息后断电，使重启恢复时真正拉起进程并停在运行中一轮
    const copy = f.crashAt(h.dual.local.mailbox, 'accept');
    h.send('恢复进程 HOLD', M(2));
    const home = await copy;
    await h.close();
    f.clear();

    const next = f.boot(home);
    const gate = next.dual.local.registry.gate;
    next.recover();
    await until(() => f.received().includes('恢复进程 HOLD')
      && next.manager['runners'].get(SID_HOST)?.status === 'running'
      && gate.holders({ machine: 'local', type: 'claude', accountId: 'a' }).length > 0);

    // 恢复进程正处于一轮运行中时关闭 Manager：先验证 shutdown 本身已停掉恢复进程并释放占用，再做完整收尾
    await next.manager.shutdown();

    expect(next.manager.coordinator.recovery['pendingResume'].size).toBe(0);
    expect(next.manager.coordinator.retry['registered']).toBe(false);
    expect(next.manager['unsubStops']).toBeNull();
    expect(next.manager['turnEndListeners'].size).toBe(0);
    expect(next.manager['runners'].size).toBe(0);
    expect(next.dual.hasOwner(SID_HOST)).toBe(false);
    expect(gate.holders({ machine: 'local', type: 'claude', accountId: 'a' })).toEqual([]);
    await next.close();
  });
});

describe('虚拟机准备、撤回与关闭', () => {
  it('准备中断点：等待虚拟机时副本已持久受理，尚无预留和开轮', async () => {
    const f = activeFixture = mixedFixture();
    const h = f.boot();
    h.bindAccount(SID_VM, 'vm-a');
    const gate = f.vm.block();
    try {
      h.sendTo(SID_VM, '准备中', M(10), true);
      await until(() => gate.waiting);
      const saved = new Store(f.databaseOf(f.crash()));
      try {
        expect(saved.pending(SID_VM, true).map(i => i.messageId)).toEqual([M(10)]);
        expect(saved.receipts.hasPending(SID_VM)).toBe(false);
        expect(saved.hasAnyInflight(SID_VM)).toBe(false);
        expect(f.starts()).toEqual([]);
      } finally { saved.close(); }
    } finally { gate.resolve(); }
    await until(() => f.received().includes('准备中'));
    await settled(h, SID_VM);
    expect(f.received()).toEqual(['准备中']);
  });

  it('决策49 等虚拟机期间消息在队列里看得见且撤得回', async () => {
    const f = activeFixture = mixedFixture();
    const h = f.boot();
    h.bindAccount(SID_VM, 'vm-a');
    const client = attachClient(h, SID_VM);
    await client.subscribe();

    const gate = f.vm.block();
    const msgId = h.sendTo(SID_VM, '等虚拟机撤回测试', M(10), true);
    await until(() => gate.waiting);

    try {
      // 期望：等虚拟机期间，持久队列和推送给前端的 queue 快照里都能看到这条消息
      const queueEvents = client.messages.filter(m => m.t === 'queue');
      const visibleInPush = queueEvents.some(m => m.items.some(item => item.id === msgId && item.held === 'env'));
      expect(visibleInPush).toBe(true);
      expect(h.store.pending(SID_VM).map(item => item.messageId)).toEqual([msgId]);

      // 期望：能撤回并拿到原文，且虚拟机就绪后不会再发给命令行
      await client.cancel(msgId);
      expect(client.messages).toContainEqual(expect.objectContaining({
        t: 'queue.cancelled', sessionId: SID_VM, id: msgId, ok: true, text: '等虚拟机撤回测试',
      }));
    } finally {
      gate.resolve();
      client.detach();
    }
    expect(f.received()).not.toContain('等虚拟机撤回测试');
  });

  it('决策49、66 等虚拟机期间崩溃重启消息不丢，就绪后只发一次', async () => {
    const f = activeFixture = mixedFixture();
    const h = f.boot();
    h.bindAccount(SID_VM, 'vm-a');

    const gate = f.vm.block();
    const msgId = h.sendTo(SID_VM, '等虚拟机重启不丢', M(11), true);
    await until(() => gate.waiting);

    // gate.waiting 是准备中断点：ensure 已进入，尚未获准启动驱动。
    const persisted = h.dual.local.mailbox.queue(SID_VM).some(item => item.id === msgId);
    const home = f.crash();
    gate.reject(new Error('断电前结束等待'));
    await h.close();
    f.clear();

    expect(persisted).toBe(true);
    const next = f.boot(home);
    next.recover();
    await until(() => f.received().includes('等虚拟机重启不丢'));
    expect(next.sessionStore.boundClaudeAccount(SID_VM)).toBe('vm-a');
    await settled(next, SID_VM);
    expect(f.received()).toEqual(['等虚拟机重启不丢']);
  });

  it('虚拟机停掉后再发消息能重新启动', async () => {
    const f = activeFixture = mixedFixture();
    const h = f.boot();
    h.bindAccount(SID_VM, 'vm-a');

    h.sendTo(SID_VM, '停前第一条', M(20), true);
    await until(() => f.received().includes('停前第一条'));
    await settled(h, SID_VM);
    expect(f.vm.startCount).toBe(1);

    // 模拟虚拟机停掉（关闭沙箱链路，状态变为 stopped）
    await f.vm.stop();
    expect(f.vm.state).toBe('stopped');

    // 再发消息：期望自动重新启动虚拟机（startCount 变为 2）并成功投递
    h.sendTo(SID_VM, '停后第二条', M(21));
    await until(() => f.received().includes('停后第二条') || h.stopOf(SID_VM) !== null || h.errorsOf(SID_VM).length > 0);
    expect(h.stopOf(SID_VM)).toBeNull();
    expect(h.errorsOf(SID_VM)).toEqual([]);
    expect(f.vm.startCount).toBe(2);
    expect(f.received()).toEqual(['停前第一条', '停后第二条']);
  });

  it('打开 Cosyee 不启动虚拟机', async () => {
    const f = activeFixture = mixedFixture();
    const dir = await mkdtemp(path.join(os.tmpdir(), 'cosyee-boot-no-vm-'));
    tempDirs.push(dir);
    fakeBootVm.current = f.vm.vm;

    const opened = await openProcessPlacement(dir, VM_SETTING, {
      places: { placeOf: ref => (ref.accountId === 'vm-a' ? 'vm' : 'host') },
    });
    try {
      // 等一个确定会发生的完成点：拓扑视图查询 + 一次完整本机发送回合结束
      await opened.topology.view();
      const h = f.boot();
      h.bindAccount(SID_HOST, 'host-a');
      h.sendTo(SID_HOST, '开机本机探测', M(30), true);
      await until(() => f.received().includes('开机本机探测'));
      await settled(h, SID_HOST);
      expect(f.vm.startCount).toBe(0);
    } finally {
      await opened.close();
    }
  });

  it('关闭服务后占用归零、虚拟机已关；无虚拟机账号发本机消息全程不调 wsl 命令', async () => {
    const f = activeFixture = mixedFixture();
    const h = f.boot();
    h.bindAccount(SID_VM, 'vm-a');

    // 发送一条虚拟机消息，进程存活期间占用 > 0
    h.sendTo(SID_VM, '关闭校验 HOLD', M(40), true);
    await until(() => f.received().includes('关闭校验 HOLD'));
    expect(f.vm.lifecycle.activeUses()).toBeGreaterThan(0);

    // 正常关闭宿主并停机，占用归零、虚拟机变为 stopped
    f.release(SID_VM);
    await settled(h, SID_VM);
    await h.close();
    await f.vm.lifecycle.shutdown();
    expect(f.vm.lifecycle.activeUses()).toBe(0);
    expect(f.vm.state).toBe('stopped');

    // 无虚拟机账号发本机消息：全程不触碰任何 vm/wsl 方法
    const hostOnly = crashFixture('claude', undefined, {
      accounts: [{ id: 'host-only', label: '仅本机', placement: 'host' }],
    });
    try {
      const statusSpy = vi.spyOn(hostOnly.vm.vm, 'status');
      const ensureSpy = vi.spyOn(hostOnly.vm.vm, 'ensure');
      const execSpy = vi.spyOn(hostOnly.vm.vm, 'exec');
      const spawnSpy = vi.spyOn(hostOnly.vm.vm, 'spawn');
      const stopSpy = vi.spyOn(hostOnly.vm.vm, 'stop');
      const h2 = hostOnly.boot();
      h2.bindAccount(SID_HOST, 'host-only');
      h2.sendTo(SID_HOST, '纯本机零WSL', M(41), true);
      await until(() => hostOnly.received().includes('纯本机零WSL'));
      await settled(h2, SID_HOST);
      expect(statusSpy).not.toHaveBeenCalled();
      expect(ensureSpy).not.toHaveBeenCalled();
      expect(execSpy).not.toHaveBeenCalled();
      expect(spawnSpy).not.toHaveBeenCalled();
      expect(stopSpy).not.toHaveBeenCalled();
      await h2.close();
    } finally {
      await hostOnly.dispose();
    }
  });
});
