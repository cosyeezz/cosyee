import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TOPOLOGY_ROUTES as routes, type TopologyChange } from '@cosyee/shared';
import { WebSocket } from 'ws';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BrowserSession } from '../browser/manager.js';
import { startServer } from '../server.js';
import { openProcessPlacement } from '../engine/host/processPlacement.js';
import { TopologyStore } from './store.js';

const guest = vi.hoisted(() => ({
  ensure: vi.fn(), stop: vi.fn(), status: vi.fn(async () => ({ kind: 'wsl2', state: 'missing' })),
  drain: vi.fn(async () => {}), paths: {}, onState: () => () => {},
}));
vi.mock('../vm/vm.js', async original => ({ ...await original<typeof import('../vm/vm.js')>(), createVmHost: () => guest, unregisterVm: vi.fn() }));
vi.mock('../vm/instances.js', async original => ({ ...await original<typeof import('../vm/instances.js')>(),
  createInstanceHost: () => guest, unregisterInstance: vi.fn() }));
const setting = 'wsl2:1.2.3:4.5.6';
/** 模拟旧状态迁移，不能限制用户管理虚拟机。 */
const setPlacement = (placement: 'direct' | 'wsl2') => writeFile(join(home, 'state.json'), JSON.stringify({ features: { placement } }));
const account = { machine: 'local', type: 'codex', accountId: 'local-test' };
let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'cosyee-topology-http-'));
  guest.ensure.mockReset();
  guest.status.mockResolvedValue({ kind: 'wsl2', state: 'missing' });
  guest.stop.mockResolvedValue(undefined);
  guest.drain.mockResolvedValue(undefined);
  vi.stubEnv('COSYEE_HOME', home);
  vi.stubEnv('COSYEE_ENGINE_VM_NAME', 'cosyee-engine-test-topology');
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(home, 'claude'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

it.each(['direct', 'missing', 'bound'])('界面拓扑 %s：读取不安装，拒绝代理令牌，应用后推送', async mode => {
  await setPlacement(mode === 'direct' ? 'direct' : 'wsl2');
  if (mode === 'bound') await new TopologyStore(home).write({ version: 1, subscriptions: [],
    nodes: [{ id: 'node', name: 'one', source: 'manual', proxy: { type: 'socks5', server: '127.0.0.1', port: 1081 } }],
    namespaces: [{ id: 'ns', name: 'first', nodeId: 'node' }],
    bindings: [{ kind: 'account', accountId: account.accountId, type: account.type, namespaceId: 'ns' }],
  });
  const srv = await startServer({ port: 0, stateFile: join(home, 'state.json') });
  const base = `http://127.0.0.1:${srv.port}`;
  const post = (route: string, body: unknown) => fetch(base + route, { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    const result = await fetch(base + routes.view);
    expect(result.status).toBe(200);
    const version = mode === 'bound' ? 1 : 0;
    expect(await result.json()).toMatchObject({ version, vm: { state: 'missing' },
      namespaces: version ? [{ id: 'ns', nodeId: 'node', state: 'idle' }] : [] });
    for (const path of Object.values(routes)) {
      const response = await fetch(base + path, { method: path === routes.view ? 'GET' : 'POST',
        headers: { 'x-cosyee-agent-token': srv.agentToken } });
      expect(response.status).toBe(403);
    }
    if (mode === 'bound') {
      const member = { kind: 'account', accountId: account.accountId, type: account.type };
      const changes = [{ op: 'bind', member, namespaceId: null }];
      for (const route of [routes.preview, routes.apply]) {
        expect((await post(route, { version, changes })).status).toBe(403);
      }
      expect(await (await fetch(base + routes.view)).json()).toMatchObject({ version,
        members: expect.arrayContaining([expect.objectContaining({ member, namespaceId: 'ns' })]) });
    }
    if (mode === 'direct') {
      expect(guest.ensure).not.toHaveBeenCalled();
      guest.ensure.mockImplementationOnce(async () => {
        guest.status.mockResolvedValue({ kind: 'wsl2', state: 'running' });
      });
      expect((await post(routes.vm, { action: 'start' })).status).toBe(200);
      expect(guest.ensure).toHaveBeenCalledOnce();
      return;
    }
    const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`);
    try {
      await once(ws, 'open');
      const frames: number[] = [];
      ws.on('message', data => {
        const msg = JSON.parse(data.toString());
        if (msg.t === 'engine.topology') frames.push(msg.view.version);
      });
      const request = { version, changes: [{ op: 'namespace.create', id: 'second', name: 'second' }] };
      const preview = await post(routes.preview, request);
      expect(preview.status).toBe(200);
      const { token } = await preview.json();
      expect((await post(routes.apply, { ...request, token })).status).toBe(200);
      await expect.poll(() => frames).toContain(version + 1);
    } finally { ws.terminate(); }
  } finally {
    await srv.stop();
    if (mode !== 'direct') expect(guest.ensure).not.toHaveBeenCalled();
  }
});

it('普通浏览器未绑定走宿主，绑定后虚拟机不可用也不回退宿主', async () => {
  await setPlacement('wsl2');
  const hostOpen = vi.spyOn(BrowserSession.prototype, 'open').mockImplementation(async url => ({ url, title: 'mock' }));
  guest.ensure.mockRejectedValue(new Error('unavailable'));
  const srv = await startServer({ port: 0, stateFile: join(home, 'state.json') });
  const post = (route: string, body: unknown) => fetch(`http://127.0.0.1:${srv.port}${route}`, { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const open = () => fetch(`http://127.0.0.1:${srv.port}/api/browser/open`, { method: 'POST',
    headers: { 'content-type': 'application/json', 'x-cosyee-browser-profile': 'default' },
    body: JSON.stringify({ profile: 'default', url: 'http://example.test' }) });
  try {
    const { members } = await (await fetch(`http://127.0.0.1:${srv.port}${routes.view}`)).json();
    const member = { kind: 'browser' as const, profileId: 'default' };
    expect(members).toContainEqual(expect.objectContaining({ member, namespaceId: null, active: 0 }));
    expect((await open()).status).toBe(200);
    expect(hostOpen).toHaveBeenCalledWith('http://example.test');
    expect(guest.ensure).not.toHaveBeenCalled();
    const changes: TopologyChange[] = [{ op: 'node.add', id: 'one', uri: 'socks5://127.0.0.1:1081' },
      { op: 'namespace.create', id: 'ns', name: 'space', nodeId: 'one' }, { op: 'bind', member, namespaceId: 'ns' }];
    const { token } = await (await post(routes.preview, { version: 0, changes })).json();
    expect((await post(routes.apply, { version: 0, changes, token })).status).toBe(200);
    expect((await open()).ok).toBe(false);
    expect(hostOpen).toHaveBeenCalledOnce();
    expect(guest.ensure).toHaveBeenCalledOnce();
    const status = await (await fetch(`http://127.0.0.1:${srv.port}/api/browser`)).json();
    expect(status.profiles.every((x: { running: boolean }) => !x.running)).toBe(true);
  } finally { await srv.stop(); }
});

it('账号管理绑定和撤销后同一放置实例立即可见，未配置出口不解释成直连', async () => {
  const placement = await openProcessPlacement(home, setting, {
    accounts: async () => [
      { ref: account, label: 'A', groupLabel: 'Codex', isDefault: false, state: 'ready' },
    ],
    places: { placeOf: () => 'vm' },
  });
  const { topology, routing } = placement;
  const member = { kind: 'account' as const, accountId: account.accountId, type: account.type };
  try {
    expect(routing.sandbox?.network).toBe(topology.network);
    expect((await topology.view()).members).toContainEqual(expect.objectContaining({ member }));
    const request = { version: 0, changes: [{ op: 'node.add' as const, id: 'one', uri: 'socks5://127.0.0.1:1081' }] };
    const { token } = await topology.preview(request);
    await topology.apply({ ...request, token });
    await topology.setNetworkBinding(account, { place: 'vm', vmId: 'legacy', via: 'node', nodeId: 'one' },
      { expected: await topology.readNetworkBinding(account) });
    expect(routing.bindings.info(account)).toMatchObject({ state: 'idle' });
    await topology.clearNetworkBinding(account, { expected: await topology.readNetworkBinding(account) });
    expect(routing.bindings.namespaceOf(account)).not.toBeNull();
    expect(routing.bindings.info(account)).toMatchObject({ mode: 'proxy', state: 'blocked' });
  } finally { await placement.close(); }
});
