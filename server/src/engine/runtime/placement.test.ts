import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AccountRef, EgressInfo } from '@cosyee/shared';
import {
  fault, type DriverContext, type DriverStart, type EgressBindings, type EngineDriver, type SandboxHost,
} from '../contract.js';
import { createEngineRegistry, type RuntimeRegistry, type SandboxClient } from './index.js';
import { fakeAdapter } from './fake-adapter.js';
import { memoryPair } from './fake-link.js';
import { createTestResources } from './testing.js';

const machine = 'local';
const ref = { machine, type: 'scripted', accountId: 'a' };
const cwd = join(tmpdir(), 'project');
const paths = { toGuest: (p: string) => '/guest/' + p.slice(tmpdir().length).replaceAll('\\', '/'),
  toHost: (p: string) => p.startsWith('/guest/') ? join(tmpdir(), p.slice(7)) : null };
const cleanups: RuntimeRegistry[] = [];
afterEach(async () => { for (const registry of cleanups.splice(0)) await registry.dispose(); });

function setup() {
  const f = fakeAdapter();
  let namespaceId: string | null = 'space';
  let info: EgressInfo = { mode: 'proxy', state: 'ok' };
  const listeners = new Set<(refs: AccountRef[]) => void>();
  const bindings: EgressBindings = {
    namespaceOf: () => namespaceId,
    info: () => info,
    onChange(cb) { listeners.add(cb); return () => { listeners.delete(cb); }; },
  };
  function change(state: EgressInfo['state'], id: string | null = namespaceId) {
    namespaceId = id;
    info = { mode: id === null ? 'direct' : 'proxy', state };
    for (const listener of listeners) listener([ref]);
  }
  const [link, guest] = memoryPair();
  const mount = vi.fn(async () => {});
  const close = vi.fn(async () => { link.close(); });
  const open = vi.fn<SandboxHost['open']>(async () => ({ link, mount, close }));
  const hostFetch = vi.fn<typeof fetch>(async () => new Response('host'));
  const hostSpawn = vi.fn<DriverContext['spawn']>(() => { throw fault('INTERNAL', '误用直连'); });
  const vmFetch = vi.fn<typeof fetch>(async () => new Response('vm'));
  const vmSpawn = vi.fn<NonNullable<SandboxClient['spawn']>>(async () => { throw fault('CANCELLED', '模拟取消'); });
  const adapter = f.adapter;
  const create = adapter.createDriver;
  const hostDriver = vi.spyOn(adapter, 'createDriver');
  const site = vi.spyOn(adapter, 'site').mockImplementation(async (_, where) => ({
    home: where === 'host' ? tmpdir() : '/home/user', env: {}, mounts: [], loopback: [1234],
  }));
  adapter.guestInstall = async () => ({ kind: 'npm', package: 'fake', version: '1', bin: 'fake' });
  const extra = { host: join(tmpdir(), 'history'), guest: '/history', mode: 'rw' as const };
  adapter.projectMounts = async () => [extra];
  const resources = createTestResources();
  const resource = { host: join(tmpdir(), 'skill'), guest: '/skill', mode: 'ro' as const };
  const resolve = resources.resolve;
  resources.resolve = async (o) => ({ ...await resolve(o), mounts: [resource] });
  const starts: DriverStart[] = [];
  const release = vi.fn<EngineDriver['release']>(async () => {});
  const registry = createEngineRegistry({ machine, bindings, database: ':memory:', resources,
    spawn: hostSpawn, fetch: hostFetch, sandbox: {
      host: { open }, paths, network: { async ensure() { change('ok'); return { netns: 'test' }; } },
      async connect(_link, host) {
        const driver = await create({ host, workDir: '/work', log() {}, platform: 'linux', machine,
          spawn: hostSpawn, fetch: vmFetch });
        const start = driver.start;
        driver.start = (spec, emit) => { starts.push(spec); return start(spec, emit); };
        driver.release = release;
        return { driver, fetch: vmFetch, spawn: vmSpawn };
      },
    },
  });
  cleanups.push(registry);
  registry.register(adapter);
  return { ...f, registry, change, open, mount, close, site, hostFetch, hostSpawn, hostDriver, vmFetch, vmSpawn,
    release, starts, guest, extra, resource, p: registry.placement };
}

describe('账号放置', () => {
  it.each(['blocked', 'fault', 'applying'] as const)('%s 拒绝全部出口并且不启动直连', async (state) => {
    const f = setup();
    f.change(state);
    const engine = await f.registry.get(ref.type);
    for (const work of [
      () => engine.open({ cwd }), () => engine.quota(), () => engine.models(), () => f.p.driver(ref),
      () => f.p.fetch(ref, 'https://fake.invalid'), () => f.p.spawn(ref, 'fake', []), () => f.p.mount(ref, []),
    ]) await expect(work()).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
    expect(f.open).not.toHaveBeenCalled();
    expect(f.hostDriver).not.toHaveBeenCalled();
    expect(f.hostFetch).not.toHaveBeenCalled();
    expect(f.hostSpawn).not.toHaveBeenCalled();
    expect(f.registry.gate.holders(ref)).toEqual([]);
  });

  it('idle 启动核验，复用账号沙箱，挂项目及资源，历史保留宿主路径', async () => {
    const f = setup();
    f.change('idle');
    const engine = await f.registry.get(ref.type);
    const [s] = await Promise.all([engine.open({ cwd }), engine.quota()]);
    expect((await s.info()).paths).toContainEqual({ host: cwd, guest: paths.toGuest(cwd) });
    expect(f.open).toHaveBeenCalledTimes(1);
    expect(f.site).toHaveBeenCalledWith('a', 'sandbox');
    expect(f.open).toHaveBeenCalledWith(expect.objectContaining({ namespaceId: 'space', type: ref.type,
      site: expect.objectContaining({ loopback: [1234] }) }));
    const file = join(cwd, 'file');
    await s.send({ messageId: 'one', content: [{ type: 'file', path: file }] });
    expect(f.mount).toHaveBeenCalledWith([{ host: cwd, guest: paths.toGuest(cwd), mode: 'rw' }, f.extra, f.resource]);
    expect(f.starts[0]).toMatchObject({ cwd: paths.toGuest(cwd), account: { home: '/home/user' } });
    expect(f.lastRequest()?.messages[0].content).toEqual([{ type: 'file', path: paths.toGuest(file) }]);
    expect((await s.history()).entries[0]).toMatchObject({ content: [{ path: file }] });
    expect((await s.info()).paths).toContainEqual({ host: cwd, guest: paths.toGuest(cwd) });
    expect(await (await f.p.fetch(ref, 'https://fake.invalid')).text()).toBe('vm');
    await expect(f.p.spawn(ref, 'fake', [])).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(f.vmSpawn).toHaveBeenCalledOnce();
    expect(f.hostDriver).not.toHaveBeenCalled();
    expect(f.hostFetch).not.toHaveBeenCalled();
    expect(f.hostSpawn).not.toHaveBeenCalled();
    f.change('fault');
    expect(s.state().egress.state).toBe('fault');
    await expect(s.send({ messageId: 'two', content: [{ type: 'text', text: 'x' }] }))
      .rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
    await f.registry.gate.exclusive(ref, '移出', async () => {
      expect(f.release).toHaveBeenCalledOnce();
      expect(f.close).toHaveBeenCalledOnce();
      f.change('ok', null);
    });
    await s.warm();
    expect(f.hostDriver).toHaveBeenCalledOnce();
    expect((await s.info()).paths).toBeUndefined();
  });

  it('直连切到沙箱后旧驱动仍禁止直连', async () => {
    const f = setup();
    f.change('ok', null);
    await f.p.driver(ref);
    const [ctx] = f.hostDriver.mock.calls[0];
    await f.registry.gate.exclusive(ref, '绑定', async () => f.change('ok', 'space'));
    await f.p.driver(ref);
    expect(() => ctx.fetch('https://fake.invalid')).toThrowError(expect.objectContaining({ code: 'EGRESS_BLOCKED' }));
    expect(() => ctx.spawn('fake', [])).toThrowError(expect.objectContaining({ code: 'EGRESS_BLOCKED' }));
    expect(f.hostFetch).not.toHaveBeenCalled();
    expect(f.hostSpawn).not.toHaveBeenCalled();
  });

  it('打开沙箱失败、核验未通过或绑定中途改变均阻断', async () => {
    const f = setup();
    f.open.mockRejectedValueOnce(new Error('offline'));
    await expect(f.p.driver(ref)).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
    f.change('idle');
    f.registry.options.sandbox!.network = undefined;
    await expect(f.p.driver(ref)).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
    f.change('ok');
    f.open.mockImplementationOnce(async () => {
      f.change('ok', 'another');
      return { link: f.guest, mount: f.mount, close: f.close };
    });
    await expect(f.p.driver(ref)).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
    expect(f.close).toHaveBeenCalledOnce();
    expect(f.hostDriver).not.toHaveBeenCalled();
  });

  it('默认 Link 驱动失联收尾一次，未接入的沙箱代发不走宿主机', async () => {
    const f = setup();
    f.registry.options.sandbox!.connect = undefined;
    for (const name of ['init', 'release', 'dispose']) f.guest.handle('driver.' + name, async () => {});
    f.guest.handle('driver.probe', async () => ({ available: true }));
    f.guest.handle('driver.models', async () => [{ id: 'one', label: 'one', efforts: [] }]);
    f.guest.handle('driver.start', async () => ({ native: null }));
    f.guest.handle('session.prompt', async (p) => {
      const { id, args: [turn] } = p as { id: string; args: [{ turnId: string }] };
      f.guest.emit('driver.event', { id, event: { kind: 'turn.start', data: {
        turnId: turn.turnId, messageIds: ['one'], startedBy: 'message', startedAt: Date.now(),
      } } });
    });
    const s = await (await f.registry.get(ref.type)).open({ cwd });
    await expect(f.p.fetch(ref, 'https://fake.invalid')).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
    await expect(f.p.spawn(ref, 'fake', [])).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
    const cursor = await s.info();
    await s.send({ messageId: 'one', content: [{ type: 'text', text: 'hi' }] });
    f.guest.close();
    expect(s.state().lastTurn).toMatchObject({ outcome: 'error', error: { code: 'TRANSPORT_LOST' } });
    let ends = 0;
    for await (const e of s.events({ epoch: cursor.epoch, seq: cursor.lastSeq })) {
      if (e.kind === 'turn.end') ends++;
      if (e.kind === 'closed') break;
    }
    expect(ends).toBe(1);
    expect(f.hostDriver).not.toHaveBeenCalled();
    expect(f.hostFetch).not.toHaveBeenCalled();
    expect(f.hostSpawn).not.toHaveBeenCalled();
  });
});
