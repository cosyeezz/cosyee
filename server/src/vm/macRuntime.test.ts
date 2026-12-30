import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { it } from 'vitest';
import { fault, type DriverProcess } from '../engine/contract.ts';
import { createMacHost, type MacHostOptions } from './macHost.ts';
import { createMacRuntime } from './macRuntime.ts';

const plan = { revision: 'account-a', shares: [{ tag: 'project', hostPath: '/work', readOnly: false }] };
function gate() {
  let open!: () => void;
  const done = new Promise<void>(resolve => { open = resolve; });
  return { open, done };
}

function fixture() {
  const state = { boots: 0, probes: 0, drains: 0, stops: 0, commands: 0, uncertain: false,
    failDrain: false, failStop: false, failStart: false, failDisk: false, waitProbe: false, waitExec: false };
  const pending = gate(), probing = gate(), command = gate();
  const stopping = gate();
  let resumeStop: ReturnType<typeof gate> | undefined;
  const runtime = createMacRuntime({
    disk: '/data', privateDir: '/private/vm', socketPath: '/private/vm/run.sock', vsockPort: 7001,
    guestSource: 'guest',
  }, {
    async cloud(dir, instanceId, port, source) {
      assert.equal(instanceId, 'stable-id');
      assert.equal(port, 7001);
      assert.equal(source, 'guest');
      return { cmdline: 'root=/dev/vda', userData: dir + '/user-data', metaData: dir + '/meta-data' };
    },
    assets: async () => ({ vfkit: '/vfkit', kernel: '/kernel', initrd: '/initrd', nodeArchive: '/node', mihomoArchive: '/mihomo' }),
    async disk() {
      if (state.failDisk) throw new Error('disk failed');
      return { instanceId: 'stable-id', rootDisk: '/data/root.img' };
    },
    transport({ socketPath, port }) {
      assert.equal(socketPath, '/private/vm/run.sock');
      assert.equal(port, 7001);
      return {
        get cleanupUncertain() { return state.uncertain; },
        async probe(o) {
          state.probes++;
          probing.open();
          if (state.waitProbe) await new Promise<void>((done, reject) => {
            o?.signal?.addEventListener('abort', () => reject(o.signal?.reason), { once: true });
            void pending.done.then(done);
          });
        },
        async drain() { state.drains++; if (state.failDrain) throw new Error('drain failed'); },
        async exec(argv) {
          state.commands++;
          if (state.waitExec) await command.done;
          return { code: 0, stdout: argv.join(' '), stderr: '' };
        },
        spawn(): DriverProcess {
          state.commands++;
          return { child: new ChildProcess(), pid: -1, exited: command.done.then(() => ({ code: 0, signal: null })),
            async stop() { command.open(); } };
        },
      };
    },
    host(options: MacHostOptions) {
      assert.equal(arguments.length, 1);
      assert.equal(options.disk, '/data/root.img');
      assert.equal(options.cmdline, 'root=/dev/vda');
      assert.deepEqual(options.cloudInit, { userData: '/private/vm/user-data', metaData: '/private/vm/meta-data' });
      const host = createMacHost(options, (_, args) => {
        state.boots++;
        assert.ok(args.includes('virtio-fs,sharedDir=/work,mountTag=project'));
        assert.equal(args[args.indexOf('--cloud-init') + 1], '/private/vm/user-data,/private/vm/meta-data');
        if (state.failStart) throw new Error('start failed');
        const child = new ChildProcess();
        Object.defineProperty(child, 'pid', { value: 42 });
        child.kill = signal => { queueMicrotask(() => child.emit('close', null, signal)); return true; };
        return child;
      });
      return { ...host, async stop() {
        state.stops++;
        if (state.failStop) throw new Error('stop failed');
        await host.stop();
        stopping.open();
        if (resumeStop) await resumeStop.done;
      } };
    },
  });
  return { runtime, state, pending, probing, command, stopping, pauseStop: () => (resumeStop = gate()) };
}

it('同授权并发共用一次启动，取消单个等待者不影响其他会话', async () => {
  const { runtime, state, probing, pending } = fixture();
  state.waitProbe = true;
  const controller = new AbortController();
  const cancelled = assert.rejects(runtime.acquire(plan, controller.signal), { name: 'AbortError' });
  const waiting = runtime.acquire(plan);
  await probing.done;
  controller.abort();
  await cancelled;
  assert.equal(state.stops, 0);
  pending.open();
  const session = await waiting;
  assert.equal(session.instanceId, 'stable-id');
  assert.equal((await session.exec(['test'])).stdout, 'test');
  assert.equal(state.boots, 1);
  assert.equal(state.probes, 1);
  session.release();
  session.release();
  await Promise.all([runtime.stop(), runtime.stop()]);
  assert.equal(state.stops, 1);
  await assert.rejects(session.exec(['late']));
});

it('最后等待者取消会中止正在探活的 host 并回收后再启动', async () => {
  const { runtime, state, probing } = fixture();
  state.waitProbe = true;
  const controller = new AbortController();
  const cancelled = assert.rejects(runtime.acquire(plan, controller.signal), { name: 'AbortError' });
  await probing.done;
  controller.abort();
  await cancelled;
  assert.equal(state.stops, 1);
  assert.equal(state.drains, 1);
  state.waitProbe = false;
  (await runtime.acquire(plan)).release();
  assert.equal(state.boots, 2);
  await runtime.stop();
});

it('授权修订或物理共享变化不得复用旧实例，现有租约仍能工作', async () => {
  const { runtime, state } = fixture();
  const lease = await runtime.acquire(plan);
  const changed = { ...plan, revision: 'account-b' };
  await assert.rejects(runtime.acquire(changed), { code: 'CONFLICT' });
  await assert.rejects(runtime.acquire({ ...plan, shares: [] }), { code: 'CONFLICT' });
  await assert.rejects(runtime.acquire({ ...plan, revision: '' }));
  await assert.rejects(runtime.stop(), { code: 'CONFLICT' });
  assert.equal(state.stops, 0);
  await lease.exec(['still-active']);
  lease.release();
  await assert.rejects(runtime.acquire(changed));
  await runtime.stop();
  const next = await runtime.acquire(changed);
  assert.equal(next.instanceId, lease.instanceId);
  assert.equal(state.boots, 2);
  next.release();
  await runtime.stop();
});

it('租约释放后 exec 与 spawn 仍阻止排空，未确认清理封锁新请求', async () => {
  const { runtime, state, command } = fixture();
  const lease = await runtime.acquire(plan);
  state.waitExec = true;
  const running = lease.exec(['long']);
  const proc = lease.spawn(['other']);
  state.uncertain = true;
  await assert.rejects(lease.exec(['late']), { code: 'TRANSPORT_LOST' });
  assert.throws(() => lease.spawn(['late']));
  assert.equal(state.commands, 2);
  lease.release();
  await assert.rejects(runtime.acquire(plan));
  await assert.rejects(runtime.stop(), { code: 'CONFLICT' });
  assert.equal(state.drains, 0);
  command.open();
  await Promise.all([running, proc.exited]);
  await assert.rejects(runtime.stop(), { code: 'TRANSPORT_LOST' });
  assert.equal(state.stops, 1);
  state.uncertain = false;
  await assert.rejects(runtime.acquire(plan), { code: 'TRANSPORT_LOST' });
  await runtime.stop();
  (await runtime.acquire(plan)).release();
  assert.equal(state.boots, 2);
  await runtime.stop();
});

it('排空和停止均失败时不能重启，旧 host 确认退出才允许新一代', async () => {
  const { runtime, state } = fixture();
  (await runtime.acquire(plan)).release();
  state.failDrain = state.failStop = true;
  await assert.rejects(runtime.stop(), { code: 'TRANSPORT_LOST' });
  assert.ok(!runtime.isRunning());
  await assert.rejects(runtime.acquire(plan), { code: 'TRANSPORT_LOST' });
  assert.equal(state.boots, 1);
  state.failStop = false;
  await assert.rejects(runtime.stop(), { code: 'TRANSPORT_LOST' });
  state.failDrain = false;
  await assert.rejects(runtime.acquire(plan), { code: 'TRANSPORT_LOST' });
  await runtime.stop();
  (await runtime.acquire(plan)).release();
  assert.equal(Number(state.boots), 2);
  await runtime.stop();
});

it('客体清理失败封锁本代，不误停活跃任务；旧租约迟到通知不影响同盘同授权新代', async () => {
  const { runtime, state } = fixture();
  const old = await runtime.acquire(plan);
  const peer = await runtime.acquire(plan);
  const oldSource = old.registerCleanupSource();
  const peerSource = peer.registerCleanupSource();
  old.release();
  oldSource.fail('guest');
  assert.ok(!runtime.isRunning());
  await assert.rejects(runtime.acquire(plan), { code: 'TRANSPORT_LOST' });
  await assert.rejects(peer.exec(['blocked']));
  assert.throws(() => peer.spawn(['blocked']));
  await assert.rejects(runtime.stop(), { code: 'CONFLICT' });
  assert.equal(state.stops, 0);
  peerSource.clean();
  peer.release();
  await runtime.stop();
  const next = await runtime.acquire(plan);
  assert.equal(next.instanceId, old.instanceId);
  oldSource.fail('host');
  peerSource.fail('guest');
  assert.equal((await next.exec(['ok'])).stdout, 'ok');
  assert.equal(state.boots, 2);
  next.release();
  await runtime.stop();
});

it('未收回宿主授权不能由 VM 退出、重复停止或换授权解锁', async () => {
  const { runtime, state } = fixture();
  const lease = await runtime.acquire(plan);
  const source = lease.registerCleanupSource();
  source.fail();
  source.fail('guest');
  lease.release();
  await assert.rejects(runtime.stop(), /宿主授权/);
  assert.equal(state.stops, 1);
  await assert.rejects(runtime.stop(), /宿主授权/);
  await assert.rejects(runtime.acquire(plan), /宿主授权/);
  await assert.rejects(runtime.acquire({ ...plan, revision: 'changed' }), /宿主授权/);
  assert.equal(state.boots, 1);
});

it('释放使用权不结算独立来源，取消等待者和重复结算不能提前交盘', async () => {
  const { runtime, state } = fixture();
  const lease = await runtime.acquire(plan);
  const first = lease.registerCleanupSource();
  const last = lease.registerCleanupSource();
  lease.release();
  lease.release();
  assert.throws(() => lease.registerCleanupSource(), { code: 'CONFLICT' });
  first.clean();
  first.clean();
  const cancel = new AbortController();
  const pending = runtime.acquire(plan, cancel.signal);
  cancel.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await assert.rejects(runtime.stop(), { code: 'CONFLICT' });
  assert.equal(state.drains, 0);
  assert.equal(state.stops, 0);
  last.clean();
  await runtime.stop();
  assert.throws(runtime.macGeneration);
  const next = await runtime.acquire(plan);
  last.fail();
  assert.equal((await next.exec(['ok'])).stdout, 'ok');
  assert.equal(state.boots, 2);
  next.release();
  await runtime.stop();
});

it('早释放后仍接受首次宿主失败，先封锁再等其余来源结算，VM 退出也不解锁', async () => {
  const { runtime, state } = fixture();
  const lease = await runtime.acquire(plan);
  const source = lease.registerCleanupSource();
  const other = lease.registerCleanupSource();
  lease.release();
  await assert.rejects(runtime.stop(), { code: 'CONFLICT' });
  source.fail('host');
  source.clean();
  await assert.rejects(runtime.acquire(plan), /宿主授权/);
  await assert.rejects(runtime.stop(), { code: 'CONFLICT' });
  assert.equal(state.stops, 0);
  other.clean();
  await assert.rejects(runtime.stop(), /宿主授权/);
  assert.equal(state.stops, 1);
  source.fail('host');
  await assert.rejects(runtime.acquire(plan), /宿主授权/);
  assert.equal(state.boots, 1);
});

it('旧 VM 已退出但 stop 尚未完成时，同代宿主失败仍阻止交盘', async () => {
  const { runtime, state, stopping, pauseStop } = fixture();
  const lease = await runtime.acquire(plan);
  const owner = runtime.macGeneration();
  lease.release();
  const resume = pauseStop();
  const retired = assert.rejects(runtime.stop(), /宿主授权/);
  await stopping.done;
  assert.equal(runtime.macGeneration(), owner);
  assert.throws(() => runtime.holdMacGeneration(owner), { code: 'TRANSPORT_LOST' });
  await assert.rejects(runtime.acquire(plan), { code: 'TRANSPORT_LOST' });
  runtime.onMacCleanupUncertain(owner, fault('ENGINE_UNAVAILABLE', 'cleanup'));
  resume.open();
  await retired;
  assert.equal(runtime.macGeneration(), owner);
  await assert.rejects(runtime.stop(), /宿主授权/);
  assert.equal(state.stops, 1);
  await assert.rejects(runtime.acquire(plan), /宿主授权/);
  assert.equal(state.boots, 1);
});

it('mount-v4 按启动代际通知，旧代迟到无效，本代回收失败不因 VM 退出解锁', async () => {
  const { runtime, state } = fixture();
  const { macGeneration, onMacCleanupUncertain } = runtime;
  const error = Object.assign(fault('ENGINE_UNAVAILABLE', 'cleanup',
    { detail: { cleanupUncertain: true } }), { cleanupUncertain: true });
  assert.throws(macGeneration);
  const first = await runtime.acquire(plan);
  const old = macGeneration();
  const peer = await runtime.acquire(plan);
  assert.equal(macGeneration(), old);
  assert.notEqual(old, first.instanceId);
  assert.notEqual(old, first.revision);
  first.release();
  peer.release();
  await runtime.stop();
  const next = await runtime.acquire(plan);
  const owner = macGeneration();
  assert.notEqual(owner, old);
  assert.equal(JSON.parse(JSON.stringify([owner]))[0], owner);
  onMacCleanupUncertain(old, error);
  assert.equal((await next.exec(['ok'])).stdout, 'ok');
  onMacCleanupUncertain(owner, error);
  assert.equal(macGeneration(), owner);
  await assert.rejects(next.exec(['blocked']));
  await assert.rejects(runtime.acquire(plan), /宿主授权/);
  assert.equal(state.stops, 1);
  next.release();
  await assert.rejects(runtime.stop(), /宿主授权/);
  await assert.rejects(runtime.acquire(plan), /宿主授权/);
  assert.equal(state.boots, 2);
});

it('沙箱持有独立于租约和取消，重复结算及旧代迟到不能扣减新代引用', async () => {
  const { runtime, state } = fixture();
  const lease = await runtime.acquire(plan);
  const owner = runtime.macGeneration();
  const finish = runtime.holdMacGeneration(owner);
  lease.release();
  const cancel = new AbortController();
  const pending = runtime.acquire(plan, cancel.signal);
  cancel.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await assert.rejects(runtime.stop(), { code: 'CONFLICT' });
  assert.equal(state.stops, 0);
  finish('clean');
  finish('clean');
  await runtime.stop();
  const next = await runtime.acquire(plan);
  assert.throws(() => runtime.holdMacGeneration(owner), { code: 'CONFLICT' });
  finish('uncertain');
  assert.equal((await next.exec(['ok'])).stdout, 'ok');
  const fail = runtime.holdMacGeneration(runtime.macGeneration());
  next.release();
  fail('uncertain');
  fail('clean');
  await assert.rejects(runtime.stop(), /宿主授权/);
  await assert.rejects(runtime.acquire(plan), /宿主授权/);
});

it('准备或启动失败不残留实例，可重试', async () => {
  const { runtime, state } = fixture();
  state.failDisk = true;
  await assert.rejects(runtime.acquire(plan), /disk failed/);
  state.failDisk = false;
  state.failStart = true;
  await assert.rejects(runtime.acquire(plan), /start failed/);
  assert.equal(state.drains, 1);
  assert.equal(state.stops, 1);
  state.failStart = false;
  (await runtime.acquire(plan)).release();
  await runtime.stop();
});
