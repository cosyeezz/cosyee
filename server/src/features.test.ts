import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { startServer, type RunningServer } from './server.js';

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'cosyee-features-'));
  vi.stubEnv('COSYEE_HOME', dir);
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(dir, 'claude'));
  for (const key of ['COSYEE_ENGINE_V2', 'COSYEE_USAGE_V2', 'COSYEE_OBSERVABILITY']) vi.stubEnv(key, undefined);
  return { port: 0, webDist: null, stateFile: join(dir, 'state.json') };
}
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

function client(server: RunningServer) {
  return (path: string, method = 'GET', body?: unknown, agent?: string) => fetch(`http://127.0.0.1:${server.port}/api/${path}`, {
    method, body: JSON.stringify(body), headers: agent ? { 'x-cosyee-agent-token': agent } : {},
  });
}
const off = { saved: false, active: false, locked: false };
const engine = (saved: string, active: string | null) => ({ placement: { saved, active } });
const update = { id: 'engineV2', enabled: true };

it('界面开关默认关闭，保存后重启才生效，旧引擎目录沿用旧参数', async () => {
  const opts = setup();
  const server = await startServer(opts);
  try {
    const api = client(server);
    expect(await (await api('features')).json()).toEqual({ features: { engineV2: { ...off, ...engine('direct', null) }, usageV2: off, observability: off } });
    for (const body of [{ ...update, enabled: 1 }, { ...update, id: 'constructor' }, { ...update, active: true },
      { ...update, placement: 'vm' }, { id: 'usageV2', enabled: true, placement: 'wsl2' }]) {
      expect((await api('features', 'PUT', body)).status).toBe(400);
    }
    for (const agent of [server.agentToken, 'invalid']) {
      expect((await api('features', 'GET', undefined, agent)).status).toBe(403);
      expect((await api('features', 'PUT', update, agent)).status).toBe(403);
    }
    expect(await (await api('features', 'PUT', update)).json()).toMatchObject({ features: { engineV2: { ...off, saved: true } } });
    for (const path of ['engines?v=2', 'engines/pi/accounts', 'engine/sessions/old']) expect((await api(path)).status).toBe(404);
    const list = vi.spyOn(server.manager, 'engineList').mockResolvedValue([]);
    expect((await api('engines?account=a&engine=pi&refresh=1')).status).toBe(200);
    expect(list).toHaveBeenCalledWith('a', true, 'pi');
  } finally { await server.stop(); }
  const next = await startServer(opts);
  try {
    const api = client(next);
    expect(await (await api('features')).json()).toMatchObject({ features: { engineV2: { ...off, saved: true, active: true } } });
    expect(await (await api('engines?v=2')).json()).toContainEqual(expect.objectContaining({ type: 'pi' }));
    expect((await api('engines/pi/accounts')).status).toBe(200);
    expect((await api('engines/pi/models?fresh=no')).status).toBe(400);
    expect((await api('engines/pi/policy', 'PUT', { bad: true })).status).toBe(400);
    expect((await api('engine/sessions/old', 'PATCH', { title: 'test' })).status).toBe(404);
    for (const agent of [next.agentToken, 'invalid']) {
      expect((await api('engines?v=2', 'GET', undefined, agent)).status).toBe(403);
      expect((await api('engines/pi/policy', 'PUT', {}, agent)).status).toBe(403);
      expect((await api('engine/sessions/old', 'PATCH', {}, agent)).status).toBe(403);
    }
  } finally { await next.stop(); }
});

it('环境和启动参数固定开关，非法引擎模式不降级', async () => {
  const invalid = setup();
  vi.stubEnv('COSYEE_ENGINE_V2', 'invalid');
  await expect(startServer(invalid)).rejects.toThrow();
  const opts = setup();
  vi.stubEnv('COSYEE_ENGINE_V2', 'direct');
  vi.stubEnv('COSYEE_USAGE_V2', '0');
  writeFileSync(opts.stateFile, JSON.stringify({ features: { usageV2: true } }));
  const server = await startServer({ ...opts, observability: false });
  try {
    const api = client(server);
    expect(await (await api('features')).json()).toEqual({ features: {
      engineV2: { ...off, active: true, locked: true, ...engine('direct', 'direct') }, usageV2: { ...off, saved: true, locked: true }, observability: { ...off, locked: true },
    } });
    for (const id of ['engineV2', 'usageV2', 'observability']) expect((await api('features', 'PUT', { id, enabled: false })).status).toBe(409);
  } finally { await server.stop(); }
});

it('保存虚拟机模式，重启后按固定版本启用且不启动虚拟机；只改开关时保留运行位置', async () => {
  const opts = setup();
  const { VM_SETTING, ...placement } = await import('./engine/host/processPlacement.js');
  expect(placement.parsePlacement(VM_SETTING).mode).toBe('wsl2');
  const server = await startServer(opts);
  try {
    const api = client(server);
    expect(await (await api('features', 'PUT', { ...update, placement: 'wsl2' })).json())
      .toMatchObject({ features: { engineV2: { ...off, saved: true, ...engine('wsl2', null) } } });
    expect(await (await api('features', 'PUT', { ...update, enabled: false })).json())
      .toMatchObject({ features: { engineV2: { ...off, ...engine('wsl2', null) } } });
    await api('features', 'PUT', update);
  } finally { await server.stop(); }
  const next = await startServer(opts);
  try {
    const api = client(next);
    expect(await (await api('features')).json())
      .toMatchObject({ features: { engineV2: { ...off, saved: true, active: true, ...engine('wsl2', 'wsl2') } } });
    expect(await (await api('features', 'PUT', { ...update, placement: 'direct' })).json())
      .toMatchObject({ features: { engineV2: { active: true, ...engine('direct', 'wsl2') } } });
  } finally { await next.stop(); }
});

it('已保存的虚拟机模式初始化失败时拒绝启动，不改用本机网络', async () => {
  const opts = setup();
  writeFileSync(opts.stateFile, JSON.stringify({ features: { engineV2: true, placement: 'wsl2' } }));
  const placement = await import('./engine/host/processPlacement.js');
  const open = vi.spyOn(placement, 'openProcessPlacement').mockRejectedValue(Error('failed'));
  const report = vi.spyOn(console, 'error');
  await expect(startServer(opts)).rejects.toThrow('failed');
  expect(report).toHaveBeenCalledWith(expect.stringContaining('COSYEE_ENGINE_V2=off'));
  expect(open).toHaveBeenCalledOnce();
  expect(open).toHaveBeenCalledWith(expect.anything(), placement.VM_SETTING, expect.anything());
});

it('COSYEE_ENGINE_V2=off 只关闭本次启动，仍可在界面把虚拟机改回本机', async () => {
  const opts = setup();
  vi.stubEnv('COSYEE_ENGINE_V2', 'off');
  writeFileSync(opts.stateFile, JSON.stringify({ features: { engineV2: true, placement: 'wsl2' } }));
  const placement = await import('./engine/host/processPlacement.js');
  const open = vi.spyOn(placement, 'openProcessPlacement').mockRejectedValue(Error('failed'));
  const server = await startServer(opts);
  try {
    const api = client(server);
    expect(open).not.toHaveBeenCalled();
    expect(await (await api('features')).json()).toMatchObject({ features: { engineV2: { ...off, saved: true, ...engine('wsl2', null) } } });
    expect((await api('features', 'PUT', { ...update, placement: 'direct' })).status).toBe(200);
  } finally { await server.stop(); }
});

it.each(['placement', 'registry'])('已保存的 direct 初始化失败只降级本次启动，仍可通过界面关掉：%s', async stage => {
  const opts = setup();
  writeFileSync(opts.stateFile, JSON.stringify({ features: { engineV2: true } }));
  const placement = await import('./engine/host/processPlacement.js');
  const open = vi.spyOn(placement, 'openProcessPlacement');
  if (stage === 'placement') open.mockRejectedValueOnce(Error('failed'));
  else {
    const delegates = await import('./engine/host/bindLocalDelegates.js');
    vi.spyOn(delegates, 'bindLocalDelegates').mockRejectedValueOnce(Error('failed'));
  }
  const warn = vi.spyOn(console, 'warn');
  const server = await startServer(opts);
  try {
    expect(open).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('本次关闭新引擎'));
    const api = client(server);
    expect(await (await api('features')).json()).toMatchObject({ features: { engineV2: { ...off, saved: true } } });
    expect((await api('features', 'PUT', { ...update, enabled: false })).status).toBe(200);
  } finally { await server.stop(); }
});

it('已保存的 direct 在仍有出口绑定时拒绝启动，不降级到旧引擎', async () => {
  const opts = setup();
  writeFileSync(opts.stateFile, JSON.stringify({ features: { engineV2: true, placement: 'direct' } }));
  writeFileSync(join(dirname(opts.stateFile), 'network-topology.json'), JSON.stringify({
    version: 1,
    nodes: [{ id: 'n1', name: 'N1', source: 'manual', proxy: { type: 'socks5', server: '203.0.113.1', port: 1080 } }],
    subscriptions: [],
    namespaces: [{ id: 'ns1', name: '出口一', nodeId: 'n1' }],
    bindings: [{ kind: 'account', type: 'codex', accountId: 'a1', namespaceId: 'ns1' }],
  }));
  const warn = vi.spyOn(console, 'warn');
  const report = vi.spyOn(console, 'error');
  await expect(startServer(opts)).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
  expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('本次关闭新引擎'));
  expect(report).toHaveBeenCalledWith(expect.stringContaining('COSYEE_ENGINE_V2=off'));
});

it('已保存的 direct 在拓扑文件损坏时拒绝启动，不降级且不改动文件', async () => {
  const opts = setup();
  writeFileSync(opts.stateFile, JSON.stringify({ features: { engineV2: true, placement: 'direct' } }));
  const topoFile = join(dirname(opts.stateFile), 'network-topology.json');
  writeFileSync(topoFile, '{corrupt');
  const warn = vi.spyOn(console, 'warn');
  const report = vi.spyOn(console, 'error');
  await expect(startServer(opts)).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
  expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('本次关闭新引擎'));
  expect(report).toHaveBeenCalledWith(expect.stringContaining('network-topology.json'));
  expect(readFileSync(topoFile, 'utf8')).toBe('{corrupt');
});
