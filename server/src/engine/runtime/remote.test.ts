import { expect, it, vi } from 'vitest';
import { runEngineConformance } from '../conformance/suite.js';
import { fixture } from './fake-adapter.js';
import { memoryPair } from './fake-link.js';
import { exposeRegistry } from './index.js';
import { createHostTestRegistry } from './testing.js';

function remoteFixture() {
  const machine = 'peer';
  const f = fixture(true, { machine });
  const registry = createHostTestRegistry([]);
  const [client, server] = memoryPair();
  const off = exposeRegistry(server, f.registry);
  const detach = registry.connectRemote(machine, client);
  return {
    ...f, registry, machine, client, server, detach, peer: f.registry,
    async dispose() {
      off();
      detach();
      client.close();
      await registry.dispose();
      await f.dispose();
    },
  };
}

runEngineConformance('远程注册中心 + 内存 Link', remoteFixture);

it('仅转发本机注册中心，保留机器名，断链取消挂起订阅并移除远端', async () => {
  const f = remoteFixture();
  const watch = vi.fn();
  const { machine, registry } = f;
  const off = registry.watch(watch);
  try {
    expect(await registry.machines()).toEqual(['local', machine]);
    expect(await registry.list()).toEqual([]);
    expect(() => registry.connectRemote(machine, f.client)).toThrow();
    await expect(f.client.call('registry.dispose', {})).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    const engine = await registry.get(f.type, machine);
    const s = await engine.open({ cwd: f.cwd });
    expect(watch).toHaveBeenCalledWith(expect.objectContaining({ kind: 'session', machine }));
    expect((await s.info()).account.machine).toBe(machine);
    expect(await registry.sessions()).toEqual([]);
    const iterator = s.events()[Symbol.asyncIterator]();
    await iterator.next();
    const next = iterator.next();
    f.client.close();
    await expect(next).rejects.toMatchObject({ code: 'TRANSPORT_LOST' });
    expect(await registry.machines()).toEqual(['local']);
    await expect(registry.session(s.sessionId, machine)).rejects.toMatchObject({ code: 'TRANSPORT_LOST' });
    await expect(engine.accounts()).rejects.toMatchObject({ code: 'TRANSPORT_LOST' });
    expect(await f.peer.sessions()).toHaveLength(1);
  } finally { off(); await f.dispose(); }
});
