import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { LINES_ROUTES, type LinesRequest } from '@cosyee/shared';
import { blockedVm, openProcessTopology } from '../engine/host/processPlacement.js';
import { TopologyStore, type Configuration } from './store.js';
import { migrateLines } from './lineStore.js';
import { LineService } from './lines.js';
import { regionOf } from './region.js';

const dirs: string[] = [];
async function home() {
  const path = await mkdtemp(join(tmpdir(), 'cosyee-lines-'));
  dirs.push(path);
  return path;
}
afterEach(async () => {
  for (const path of dirs.splice(0)) {
    if (!path.startsWith(join(tmpdir(), 'cosyee-lines-'))) throw Error('unexpected path');
    console.log('cleanup', path);
    await rm(path, { recursive: true });
  }
});
const ref = { machine: 'local', type: 'claude', accountId: 'a' };
function old(secret: string): Configuration {
  return { version: 1, bindings: [{ kind: 'account', type: ref.type, accountId: 'a', namespaceId: 'ns' }],
    namespaces: [{ id: 'ns', name: 'test', nodeId: 'n' }],
    subscriptions: [{ id: 's', name: 'sub', url: 'https://example.org/' + secret, nodeCount: 1, expiresAt: 123 }],
    nodes: [{ id: 'n', name: '东京', subscriptionId: 's', source: 'subscription', proxy: {
      type: 'socks5', server: '192.0.2.1', port: 1080, password: secret,
    } }] };
}

it('合并、同内容去重、冲突映射和半途重启', async () => {
  const homes = [await home(), await home(), await home()];
  const global = new TopologyStore(homes[0], 'global');
  for (const [i, dir] of homes.entries()) await new TopologyStore(dir).write(old(i ? 'second' : 'first'));
  const result = await migrateLines(global, homes);
  expect(result.nodes).toHaveLength(2);
  expect(result.subscriptions).toHaveLength(2);
  const second = new TopologyStore(homes[1], () => result);
  const migrated = await second.read();
  expect(migrated.namespaces[0].nodeId).toBe(result.nodes[1].id);
  expect(result.nodes[1].subscriptionId).toBe(result.subscriptions[1].id);
  expect(await readFile(second.file, 'utf8')).not.toContain('second');
  const backup = await readFile(second.file + '.before-lines', 'utf8');
  expect(JSON.parse(backup)).toEqual(old('second'));
  await writeFile(second.file, backup);
  expect(await migrateLines(global, homes)).toEqual(result);
  expect(await second.read()).toEqual(migrated);
});

it('源文件损坏时不发布空线路库也不改正常文件', async () => {
  const a = await home(), b = await home();
  const store = new TopologyStore(a);
  const global = new TopologyStore(a, 'global');
  await store.write(old('secret'));
  await writeFile(new TopologyStore(b).file, '{');
  await expect(migrateLines(global, [a, b])).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
  expect(await store.read()).toEqual(old('secret'));
  await expect(readFile(global.file)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('全局占用、脱敏、强删断网与停机测速', async () => {
  const a = await home(), b = await home();
  const store = new TopologyStore(a, 'global');
  await new TopologyStore(b).write(old('hidden-secret'));
  const initial = await migrateLines(store, [a, b]);
  const vm = blockedVm('stopped');
  const start = vi.spyOn(vm, 'ensure');
  let lines: LineService;
  const open = async (dir: string) => (await openProcessTopology(dir, { instanceHost: vm }, true,
    new TopologyStore(dir, () => lines?.config ?? initial))).topology;
  const root = await open(a), other = await open(b);
  const units = new Map([['legacy', root], ['second', other]]);
  lines = new LineService(store, initial, root, () => units, () => true);
  root.lines = other.lines = lines;
  try {
    const view = await lines.view();
    expect(view.nodes[0]).toMatchObject({ region: 'JP', expiresAt: 123, usedBy: [{ vmId: 'second' }] });
    expect(JSON.stringify(view)).not.toContain('hidden-secret');
    const request: LinesRequest = { version: view.version, changes: [{ op: 'node.remove', id: 'n' }] };
    expect(await lines.handle('POST', LINES_ROUTES.preview, request)).toMatchObject({ status: 409, body: { usedBy: [{ vmId: 'second' }] } });
    request.changes = [{ op: 'node.remove', id: 'n', force: true }, { op: 'node.add', id: 'new', uri: 'socks5://u:pw@192.0.2.2:1080#London' }];
    const { token } = await lines.preview(request);
    const next = await lines.apply({ ...request, token });
    expect(next.nodes[0].region).toBe('GB');
    expect(other.bindings.info(ref)).toMatchObject({ state: 'blocked', reason: '线路已删除' });
    const previous = await other.readNetworkBinding(ref);
    expect(previous).toMatchObject({ status: 'bound', route: { via: 'node', nodeId: 'n' } });
    expect(() => other.nodeIdOf('ns')).toThrow('线路已删除');
    expect((await root.view()).nodes[0].id).toBe('new');
    await expect(lines.apply({ ...request, token })).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(lines.test({ nodeId: 'new' })).rejects.toMatchObject({ code: 'vm_not_running' });
    expect(start).not.toHaveBeenCalled();
    await expect(root.preview({ version: 0, changes: [{ op: 'node.remove', id: 'new' }] })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    vi.spyOn(other.lifecycle, 'status').mockReturnValue({ kind: 'wsl2', state: 'running' });
    const test = vi.spyOn(other, 'test').mockImplementation(async id => ({ id, name: 'London', source: 'manual', protocol: 'socks5',
      region: 'US', state: 'ok', exit: { country: 'US', checkedAt: 1, ip: '192.0.2.5' } }));
    const add: LinesRequest = { version: next.version, changes: [{ op: 'node.add', id: 'auto', uri: 'socks5://192.0.2.3:1080#London' }] };
    await lines.apply({ ...add, token: (await lines.preview(add)).token });
    expect(test).toHaveBeenCalledOnce();
    expect((await lines.view()).nodes.find(n => n.id === 'auto')?.region).toBe('US');
  } finally { lines.close(); await root.close(); await other.close(); }
});

it('认不出国家的节点等虚拟机运行后自动实测一次，结果重启后仍在', async () => {
  const a = await home();
  const store = new TopologyStore(a, 'global');
  const config: Configuration = { version: 1, bindings: [], namespaces: [], subscriptions: [], nodes: ['x', 'y'].map((id, i) => ({
    id, name: '线路' + i, source: 'manual' as const, proxy: { type: 'socks5', server: '192.0.2.' + (i + 1), port: 1080 } })) };
  await store.write(config);
  let lines: LineService | undefined;
  const { topology } = await openProcessTopology(a, { instanceHost: blockedVm('stopped') }, true,
    new TopologyStore(a, () => lines?.config ?? config));
  const create = () => new LineService(store, lines?.config ?? config, topology, () => new Map([['legacy', topology]]), () => true);
  const regions = async () => (await lines!.view()).nodes.map(n => n.region);
  lines = topology.lines = create();
  const test = vi.spyOn(topology, 'test').mockImplementation(async id => {
    if (id === 'y') throw Error('offline');
    return { id, name: '线路0', source: 'manual', protocol: 'socks5', state: 'ok', region: 'SG', exit: { ip: '192.0.2.9', country: 'SG', checkedAt: 1 } };
  });
  try {
    expect(await regions()).toEqual([undefined, undefined]);
    expect(test).not.toHaveBeenCalled();
    const status = vi.spyOn(topology.lifecycle, 'status').mockReturnValue({ kind: 'wsl2', state: 'running' });
    await regions();
    await vi.waitFor(() => expect(test).toHaveBeenCalledTimes(2));
    expect(await regions()).toEqual(['SG', undefined]);
    await regions();
    expect(test).toHaveBeenCalledTimes(2);

    lines.close();
    status.mockReturnValue({ kind: 'wsl2', state: 'stopped' });
    lines = topology.lines = create();
    expect(await regions()).toEqual(['SG', undefined]);
    expect((await topology.view()).nodes[0].region).toBe('SG');

    const request: LinesRequest = { version: lines.config.version, changes: [{ op: 'node.remove', id: 'x' }] };
    await lines.apply({ ...request, token: (await lines.preview(request)).token });
    expect(JSON.parse(await readFile(join(a, 'line-regions.json'), 'utf8'))).toEqual({});
  } finally { lines.close(); await topology.close(); }
});

it('按国旗、名称、城市和独立代码识别，避免英文误判', () => {
  for (const code of 'US JP SG HK TW KR GB DE FR NL CA AU IN TR BR RU TH VN MY PH ID AR CH SE IT ES PL FI NO IE AE ZA UA'.split(' ')) {
    expect(regionOf(`[${code}] 01`)).toBe(code);
  }
  expect(['🇹🇼 1', '首尔', 'Singapore', 'Frankfurt', '大阪', '印度尼西亚', 'US-West'].map(regionOf)).toEqual(['TW', 'KR', 'SG', 'DE', 'JP', 'ID', 'US']);
  for (const text of ['business', 'RUSS', 'in use', 'it works', 'NO LIMIT', 'IN SERVICE', 'IT WORKS']) expect(regionOf(text)).toBeUndefined();
});
