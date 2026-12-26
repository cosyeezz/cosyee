import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { startServer, type RunningServer } from './server.js';

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'cosyee-features-'));
  vi.stubEnv('COSYEE_HOME', dir);
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(dir, 'claude'));
  for (const key of ['COSYEE_USAGE_V2', 'COSYEE_OBSERVABILITY']) vi.stubEnv(key, undefined);
  return { port: 0, webDist: null, stateFile: join(dir, 'state.json') };
}
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

function client(server: RunningServer) {
  return (path: string, method = 'GET', body?: unknown, agent?: string) => fetch(`http://127.0.0.1:${server.port}/api/${path}`, {
    method, body: JSON.stringify(body), headers: agent ? { 'x-cosyee-agent-token': agent } : {},
  });
}
const off = { saved: false, active: false, locked: false };
const update = { id: 'observability', enabled: true };
const topoFile = (opts: { stateFile: string }) => join(dirname(opts.stateFile), 'network-topology.json');

it('观测默认关闭；代理令牌不能读写设置和引擎目录', async () => {
  const opts = setup();
  const server = await startServer(opts);
  try {
    const api = client(server);
    expect(await (await api('features')).json()).toEqual({ features: { observability: off } });
    for (const body of [{ ...update, enabled: 1 }, { ...update, id: 'constructor' }, { ...update, active: true }]) {
      expect((await api('features', 'PUT', body)).status).toBe(400);
    }
    expect(await (await api('engines?v=2')).json()).toContainEqual(expect.objectContaining({ type: 'pi' }));
    expect((await api('engines/pi/accounts')).status).toBe(200);
    expect((await api('engines/pi/models?fresh=no')).status).toBe(400);
    expect((await api('engines/pi/policy', 'PUT', { bad: true })).status).toBe(400);
    expect((await api('engine/sessions/old', 'PATCH', { title: 'test' })).status).toBe(404);
    for (const agent of [server.agentToken, 'invalid']) {
      expect((await api('features', 'GET', undefined, agent)).status).toBe(403);
      expect((await api('features', 'PUT', update, agent)).status).toBe(403);
      expect((await api('engines?v=2', 'GET', undefined, agent)).status).toBe(403);
      expect((await api('engines/pi/policy', 'PUT', {}, agent)).status).toBe(403);
      expect((await api('engine/sessions/old', 'PATCH', {}, agent)).status).toBe(403);
    }
    const list = vi.spyOn(server.manager, 'engineList').mockResolvedValue([]);
    expect((await api('engines?account=a&engine=pi&refresh=1')).status).toBe(200);
    expect(list).toHaveBeenCalledWith('a', true, 'pi');
  } finally { await server.stop(); }
});

it('启动参数固定观测开关；旧用量变量只提醒', async () => {
  const opts = setup();
  vi.stubEnv('COSYEE_USAGE_V2', '0');
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  writeFileSync(opts.stateFile, JSON.stringify({ features: { usageV2: false, observability: true } }));
  const server = await startServer({ ...opts, observability: false });
  try {
    const api = client(server);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('COSYEE_USAGE_V2'));
    expect(await (await api('features')).json()).toEqual({ features: { observability: { ...off, saved: true, locked: true } } });
    expect((await api('features', 'PUT', { ...update, enabled: false })).status).toBe(409);
    expect((await api('features', 'PUT', { ...update, id: 'usageV2' })).status).toBe(400);
    expect(await (await api('usage-v2/status')).json()).toMatchObject({ enabled: true, failure: null });
  } finally { await server.stop(); }
});

it('委派绑定失败不影响启动，保存的观测设置在重启后生效', async () => {
  const opts = setup();
  const delegates = await import('./engine/host/bindLocalDelegates.js');
  const bind = vi.spyOn(delegates, 'bindLocalDelegates').mockRejectedValueOnce(Error('failed'));
  const server = await startServer(opts);
  try {
    expect(bind).toHaveBeenCalled();
    expect(await (await client(server)('features', 'PUT', update)).json())
      .toEqual({ features: { observability: { ...off, saved: true } } });
  } finally { await server.stop(); }
  const next = await startServer(opts);
  try {
    expect(await (await client(next)('features')).json()).toEqual({ features: { observability: { saved: true, active: true, locked: false } } });
  } finally { await next.stop(); }
});

it('有账号绑定节点也能启动，不报整体故障', async () => {
  const opts = setup();
  writeFileSync(topoFile(opts), JSON.stringify({
    version: 1,
    nodes: [{ id: 'n1', name: 'N1', source: 'manual', proxy: { type: 'socks5', server: '203.0.113.1', port: 1080 } }],
    subscriptions: [],
    namespaces: [{ id: 'ns1', name: '出口一', nodeId: 'n1' }],
    bindings: [{ kind: 'account', type: 'codex', accountId: 'a1', namespaceId: 'ns1' }],
  }));
  const server = await startServer(opts);
  try {
    const topology = await client(server)('engine/topology');
    expect(topology.status).toBe(200);
    expect(await topology.json()).not.toHaveProperty('blocked');
  } finally { await server.stop(); }
});

it('网络配置损坏时照常启动，拓扑不可用，浏览器门禁说明原因且不改文件', async () => {
  const opts = setup();
  writeFileSync(topoFile(opts), '{corrupt');
  const server = await startServer(opts);
  try {
    const api = client(server);
    expect((await api('features')).status).toBe(200);
    expect((await api('engine/topology')).status).toBe(503);
    const tab = await api('browser/tab', 'POST', { action: 'new' });
    expect(tab.status).toBe(409);
    expect(await tab.json()).toMatchObject({ error: expect.stringContaining('network-topology.json') });
    expect(readFileSync(topoFile(opts), 'utf8')).toBe('{corrupt');
  } finally { await server.stop(); }
});
