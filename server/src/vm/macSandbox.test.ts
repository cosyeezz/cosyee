import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { createMacRuntime } from './macRuntime.ts';
import { expect, it, vi } from 'vitest';
import type { MacMountPlan } from './macMounts.ts';
import { createSandboxHost, type SandboxOptions } from './sandbox.ts';

vi.mock('./browserRuntime.ts', () => ({ ensureBrowserRuntime: vi.fn() }));
vi.mock('./engineHost.ts', () => ({ locateEngineHost: () => '/host' }));
vi.mock('./install.ts', () => ({ deployHost: async () => '/host' }));
vi.mock('./cliManager.js', () => ({ CliManager: class { async open() { return {}; } } }));
vi.mock('./readonly.ts', () => ({ serveRead: () => () => {} }));

function plan(revision: string): MacMountPlan {
  return { revision, shares: [], mounts: ['a', 'b'].map(key => ({
    key, tag: key === 'a' ? revision : 'stable', guest: '/Volumes/work/project', mode: 'ro',
  })), async prepare(key, mount) { return { ...mount, file: false, tag: key }; } };
}

function fixture(options: { pending?: boolean; badMarker?: boolean; failStop?: boolean; mount?: () => Promise<number>;
  hooks?: Pick<SandboxOptions, 'macGeneration' | 'holdMacGeneration' | 'onMacCleanupUncertain' | 'isolate'>;
  acquire?: () => Promise<{ release(): void }>; stop?: () => Promise<void> } = {}) {
  let generation = 1, spawns = 0;
  const notifications: { generation: number; error: unknown }[] = [];
  let running = plan('old');
  let started!: () => void;
  const spawned = new Promise<void>(resolve => { started = resolve; });
  let stops = 0;
  const links: { closed: boolean }[] = [];
  const host = createSandboxHost({
    macMounts: () => running, report() {},
    macGeneration: () => generation,
    holdMacGeneration: () => () => {},
    onMacCleanupUncertain(owner: number, error: unknown) { notifications.push({ generation: owner, error }); },
    ...options.hooks,
    vmUse: { async acquire() { return options.acquire ? options.acquire() : { release() {} }; } },
    network: { async ensure() { return { netns: 'test' }; }, state: () => 'ok' },
    vm: {
      async exec(argv: string[]) {
        if (argv.includes('mount') && options.mount) return { code: await options.mount() };
        return { code: 0, stdout: '123' };
      },
      spawn() {
        spawns++;
        const stdin = new PassThrough(), stdout = new PassThrough();
        stdin.once('data', () => { started(); if (!options.pending) stdout.write(options.badMarker ? 'NO\n' : 'OK\n'); });
        return { child: { stdin, stdout }, exited: new Promise(() => {}), async stop() {
          stops++;
          await options.stop?.();
          if (options.failStop) throw Object.assign(new Error('stop not confirmed'), { cleanupUncertain: true });
        } };
      },
    },
    connect() {
      const link = { async call() {}, closed: false, close() { this.closed = true; }, onStream: () => () => {},
        onState: () => () => {}, on(event: string, cb: () => void) {
          if (event === 'vm.ready') queueMicrotask(cb);
          return () => {};
        } };
      links.push(link);
      return link;
    },
  } as unknown as SandboxOptions);
  return { host, links, spawned, notifications, nextGeneration() { generation++; }, spawns: () => spawns,
    stops: () => stops, change() { running = plan('new'); }, open: (key: string) => host.open({
    key, namespaceId: 'test', type: 'claude', site: { home: '/storage', env: {}, mounts: [] },
  }) };
}

it('revokes cached and retained handles before rebuild without stopping other keys', async () => {
  const f = fixture();
  const a = await f.open('a'), b = await f.open('b');
  await f.host.drainMacMounts(plan('new'));
  expect(f.links.map(link => link.closed)).toEqual([true, false]);
  await expect(a.mount([])).rejects.toMatchObject({ code: 'CONFLICT' });
  await expect(f.open('a')).rejects.toMatchObject({ code: 'CONFLICT' });
  f.change();
  expect(await f.open('b')).toBe(b);
  const fresh = await f.open('a');
  expect(fresh).not.toBe(a);
  await Promise.all([fresh.close(), b.close()]);
});

it('rechecks the running revision before returning a cached or pending handle', async () => {
  const f = fixture();
  const pending = f.open('a');
  f.change();
  await expect(pending).rejects.toMatchObject({ code: 'CONFLICT' });
  const g = fixture();
  const old = await g.open('a');
  g.change();
  await expect(g.open('a')).rejects.toMatchObject({ code: 'CONFLICT' });
  await old.close();
  expect(g.links[0].closed).toBe(true);
});

for (const pending of [true, false]) {
  it(`keeps ${pending ? 'pending' : 'ready'} stop failure sticky across drains and reopen`, async () => {
    const f = fixture({ pending, failStop: true });
    const opened = f.open('a');
    const failure = { code: 'ENGINE_UNAVAILABLE', cleanupUncertain: true };
    const opening = pending ? expect(opened).rejects.toMatchObject(failure) : await opened;
    await f.spawned;
    await expect(f.host.drainMacMounts(plan('new'))).rejects.toMatchObject(failure);
    await opening;
    f.change();
    await expect(f.host.drainMacMounts(plan('new'))).rejects.toMatchObject(failure);
    await expect(f.open('a')).rejects.toMatchObject(failure);
    expect(f.stops()).toBe(1);
    expect(f.notifications.length).toBe(1);
    expect(f.notifications[0].generation).toBe(1);
    expect((f.notifications[0].error as { error: { detail: { cleanupUncertain: boolean } } }).error.detail.cleanupUncertain).toBe(true);
  });
}

it('starts the single deadline at revocation even while acquire is pending and releases a late lease', async () => {
  vi.useFakeTimers();
  try {
    let grant!: (value: { release(): void }) => void, releases = 0;
    const f = fixture({ acquire: () => new Promise(resolve => { grant = resolve; }) });
    const failure = { code: 'ENGINE_UNAVAILABLE', cleanupUncertain: true };
    const opening = expect(f.open('a')).rejects.toMatchObject(failure);
    const drain = expect(f.host.drainMacMounts(plan('new'))).rejects.toMatchObject(failure);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(f.notifications.length).toBe(0);
    const retry = expect(f.host.drainMacMounts(plan('new'))).rejects.toMatchObject(failure);
    await vi.advanceTimersByTimeAsync(1);
    await Promise.all([opening, drain, retry]);
    grant({ release() { releases++; } });
    await vi.advanceTimersByTimeAsync(0);
    expect(releases).toBe(1);
    expect(f.spawns()).toBe(0);
    await expect(f.host.drainMacMounts(plan('new'))).rejects.toMatchObject(failure);
    await expect(f.open('a')).rejects.toMatchObject(failure);
    expect(f.notifications.length).toBe(1);
  } finally { vi.useRealTimers(); }
});

it('late stop does not clear the failed handle or notify a replacement generation', async () => {
  vi.useFakeTimers();
  try {
    let finish!: () => void;
    const f = fixture({ stop: () => new Promise<void>(resolve => { finish = resolve; }) });
    const opened = f.open('a');
    await vi.advanceTimersByTimeAsync(0);
    const old = await opened;
    const failure = { code: 'ENGINE_UNAVAILABLE', cleanupUncertain: true };
    const drain = expect(f.host.drainMacMounts(plan('new'))).rejects.toMatchObject(failure);
    f.nextGeneration();
    await vi.advanceTimersByTimeAsync(30_000);
    await drain;
    finish();
    await vi.advanceTimersByTimeAsync(0);
    await expect(old.mount([])).rejects.toMatchObject(failure);
    await expect(old.close()).rejects.toMatchObject(failure);
    expect(f.notifications.map(n => n.generation)).toEqual([1]);
    f.change();
    await f.host.drainMacMounts(plan('new'));
    const fresh = f.open('a');
    await vi.advanceTimersByTimeAsync(0);
    const replacement = await fresh;
    expect(replacement).not.toBe(old);
    const closing = replacement.close();
    await vi.advanceTimersByTimeAsync(0);
    finish();
    await closing;
  } finally { vi.useRealTimers(); }
});

it('allows repeated drain after confirmed pending cancellation', async () => {
  const f = fixture({ pending: true });
  const failed = expect(f.open('a')).rejects.toMatchObject({ code: 'CONFLICT' });
  await f.spawned;
  await f.host.drainMacMounts(plan('new'));
  await failed;
  await f.host.drainMacMounts(plan('new'));
  expect(f.stops()).toBe(1);
});

const project = { host: '/Volumes/work/project', guest: '/Volumes/work/project', mode: 'ro' as const };

async function coordinated(isolate?: SandboxOptions['isolate'], acquire?: () => Promise<{ release(): void }>,
  boot?: { badMarker: boolean; stop(): Promise<void> }) {
  let boots = 0, stops = 0;
  const runtime = createMacRuntime({ disk: '/data', privateDir: '/vm', socketPath: '/vm/s', vsockPort: 7001,
    guestSource: 'test' }, {
    assets: async () => ({ vfkit: '/vfkit', kernel: '/kernel', initrd: '/initrd', nodeArchive: '/node', mihomoArchive: '/proxy' }),
    disk: async () => ({ instanceId: 'same-disk', rootDisk: '/data/root.img' }),
    cloud: async () => ({ cmdline: 'root=/dev/vda', userData: '/vm/user-data', metaData: '/vm/meta-data' }),
    transport: () => ({ cleanupUncertain: false, async probe() {}, async drain() {},
      async exec() { return { code: 0, stdout: 'ok', stderr: '' }; }, spawn() { throw new Error('unexpected'); } }),
    host() {
      let running = false;
      return { async start() { boots++; running = true; }, async stop() { stops++; running = false; }, isRunning: () => running };
    },
  });
  const lease = await runtime.acquire(plan('old'));
  const { macGeneration, holdMacGeneration, onMacCleanupUncertain } = runtime;
  return { ...fixture({ acquire, ...boot, hooks: { macGeneration, holdMacGeneration,
    onMacCleanupUncertain: boot ? undefined : onMacCleanupUncertain, isolate } }),
    lease, runtime, boots: () => boots, vmStops: () => stops };
}

for (const timeout of [false, true]) {
  it(`holds the VM through pending isolate, duplicate drains and ${timeout ? 'late cleanup' : 'normal rebuild'}`, async () => {
    vi.useFakeTimers();
    try {
      let grant!: () => void, detached!: () => void, closes = 0;
      const f = await coordinated(() => new Promise(resolve => {
        grant = () => resolve({ async acquire() { throw new Error('unused'); },
          close() { closes++; return new Promise<void>(done => { detached = done; }); } });
      }));
      const owner = f.runtime.macGeneration();
      const opening = f.open('a');
      await vi.advanceTimersByTimeAsync(0);
      const h = await opening;
      assert.equal(await f.open('a'), h);
      const mounting = Promise.allSettled([h.mount([project])]);
      await vi.advanceTimersByTimeAsync(0);
      assert.equal(typeof grant, 'function');
      const drains = Promise.allSettled([f.host.drainMacMounts(plan('new')), f.host.drainMacMounts(plan('new')), h.close()]);
      f.lease.release();
      f.lease.release();
      await assert.rejects(f.runtime.stop(), { code: 'CONFLICT' });
      const peer = await f.runtime.acquire(plan('old'));
      assert.equal(f.runtime.macGeneration(), owner);
      assert.equal(f.boots(), 1);
      await vi.advanceTimersByTimeAsync(29_999);
      if (timeout) {
        await vi.advanceTimersByTimeAsync(1);
        await assert.rejects(peer.exec(['blocked']));
        await assert.rejects(f.runtime.acquire(plan('old')), /宿主授权/);
      }
      peer.release();
      grant();
      await vi.advanceTimersByTimeAsync(0);
      assert.equal(closes, 1);
      if (!timeout) await assert.rejects(f.runtime.stop(), { code: 'CONFLICT' });
      detached();
      await vi.advanceTimersByTimeAsync(0);
      assert.equal((await mounting)[0].status, 'rejected');
      assert.ok((await drains).every(r => r.status === (timeout ? 'rejected' : 'fulfilled')));
      if (timeout) {
        await assert.rejects(f.host.drainMacMounts(plan('new')), { cleanupUncertain: true });
        await assert.rejects(f.runtime.stop(), /宿主授权/);
        await assert.rejects(f.runtime.acquire(plan('old')), /宿主授权/);
        assert.equal(f.boots(), 1);
      } else {
        await f.runtime.stop();
        const next = await f.runtime.acquire(plan('old'));
        assert.notEqual(f.runtime.macGeneration(), owner);
        assert.equal(f.boots(), 2);
        next.release();
        await f.runtime.stop();
      }
    } finally { vi.useRealTimers(); }
  });
}

it('holds before the first await, balances independent handles, and refuses missing hooks', async () => {
  const f = await coordinated();
  const opening = f.open('a');
  f.lease.release();
  await assert.rejects(f.runtime.stop(), { code: 'CONFLICT' });
  const a = await opening, b = await f.open('b');
  await Promise.all([a.close(), a.close()]);
  await assert.rejects(f.runtime.stop(), { code: 'CONFLICT' });
  await b.close();
  await f.runtime.stop();
  assert.equal(f.vmStops(), 1);
  const missing = fixture({ hooks: { holdMacGeneration: undefined } });
  await assert.rejects(missing.open('a'), { code: 'ENGINE_UNAVAILABLE' });
  assert.equal(missing.spawns(), 0);
});

it('releases a failed pre-spawn open but fences a throwing live boot lease release', async () => {
  const before = await coordinated(undefined, async () => { throw new Error('not acquired'); });
  await assert.rejects(before.open('a'));
  before.lease.release();
  await before.runtime.stop();
  assert.equal(before.vmStops(), 1);
  const live = await coordinated(undefined, async () => ({ release() { throw new Error('release'); } }));
  await assert.rejects(live.open('a'), { cleanupUncertain: true });
  live.lease.release();
  await assert.rejects(live.runtime.stop(), /宿主授权/);
  assert.equal(live.stops(), 1);
});

for (const badMarker of [false, true]) for (const failRelease of [false, true]) {
  it(`settles after boot release without notification: badMarker=${badMarker}, failRelease=${failRelease}`, async () => {
    let releases = 0, entered!: () => void, resume!: () => void;
    const stopped = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const f = await coordinated(undefined, async () => ({ release() {
      releases++;
      if (failRelease) throw new Error('boot release failed');
    } }), { badMarker, async stop() { entered(); await gate; } });
    const opening = f.open('a');
    f.lease.release();
    const failure = { cleanupUncertain: true };
    const result = failRelease ? assert.rejects(opening, failure) : badMarker
      ? assert.rejects(opening, { code: 'ENGINE_UNAVAILABLE' }) : opening.then(h => {
        assert.equal(releases, 1);
        return h.close();
      });
    await stopped;
    const drains = Promise.allSettled([f.host.drainMacMounts(plan('new')), f.host.drainMacMounts(plan('new'))]);
    if (badMarker) assert.equal(releases, 0);
    if (badMarker || !failRelease) await assert.rejects(f.runtime.stop(), { code: 'CONFLICT' });
    resume();
    await result;
    assert.equal(releases, 1);
    assert.equal(f.stops(), 1);
    assert.ok((await drains).every(r => r.status === (failRelease ? 'rejected' : 'fulfilled')));
    if (failRelease) {
      await assert.rejects(f.runtime.stop(), /宿主授权/);
      await assert.rejects(f.runtime.acquire(plan('old')), /宿主授权/);
      assert.equal(f.boots(), 1);
    } else {
      await f.runtime.stop();
      (await f.runtime.acquire(plan('old'))).release();
      assert.equal(f.boots(), 2);
      await f.runtime.stop();
    }
  });
}

for (const phase of ['isolate', 'close']) {
  it(`blocks the runtime when host ${phase} throws`, async () => {
    const f = await coordinated(async () => {
      if (phase === 'isolate') throw new Error('grant uncertain');
      return { async acquire() { throw new Error('unused'); }, async close() { throw new Error('detach failed'); } };
    });
    const h = await f.open('a');
    f.lease.release();
    if (phase === 'isolate') await assert.rejects(h.mount([project]), { cleanupUncertain: true });
    else await h.mount([project]);
    await assert.rejects(h.close(), { cleanupUncertain: true });
    await assert.rejects(f.runtime.stop(), /宿主授权/);
    await assert.rejects(f.runtime.acquire(plan('old')), /宿主授权/);
  });
}

it('waits for an in-flight mount, rejects queued work and avoids a tail/close cycle', async () => {
  let begin!: () => void, finish!: (code: number) => void;
  const started = new Promise<void>(resolve => { begin = resolve; });
  const f = fixture({ mount: () => new Promise<number>(resolve => { finish = resolve; begin(); }) });
  const handle = await f.open('a');
  const mounts = Promise.allSettled([handle.mount([project]), handle.mount([project])]);
  await started;
  let drained = false;
  const drain = f.host.drainMacMounts(plan('new')).then(() => { drained = true; });
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(drained).toBe(false);
  finish(0);
  await drain;
  expect((await mounts).map(r => r.status)).toEqual(['rejected', 'rejected']);
  expect(f.stops()).toBe(1);
});

it('mount failure can initiate close without waiting on its own queue', async () => {
  const f = fixture({ mount: async () => 1 });
  const handle = await f.open('a');
  await expect(handle.mount([project])).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
  await f.host.drainMacMounts(plan('new'));
  expect(f.stops()).toBe(1);
});
