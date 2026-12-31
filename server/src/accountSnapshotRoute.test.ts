import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AccountDelta, AccountKey, AccountMutationResult, AccountPurgeRequest } from '@cosyee/shared';
import type { AccountSnapshots } from './accountSnapshotRoute.js';
import { AccountSnapshotIndex } from './accounts/account-snapshot.js';
import { AccountDatabase } from './accounts/database.js';
import { createHandler, type HttpDeps } from './http.js';

import { AccountService } from './accounts/account-service.js';
import { wireQuota } from './accounts/quotaService.js';
import { Scheduler } from './scheduler/engine.js';
import { captureClaudeGeneration, recordClaudeRateLimitEvent, setClaudeRateLimitListener } from './ledger/collect/claudeSnapshots.js';

const key = { family: 'claude', id: 'work001' } as const;
const other = { family: 'codex', id: key.id } as const;
const token = 'test-only';
const refresh = '/api/accounts/refresh';
let server: http.Server;
let db: AccountDatabase;
let root: string | undefined;

async function serve() {
  db = new AccountDatabase({ file: ':memory:' });
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-snapshot-route-'));
  for (const { family, id } of [key, other]) {
    const dir = path.join(root, family, id);
    fs.mkdirSync(dir, { recursive: true });
    db.write([{ op: 'add', family, place: 'host', account: { id, dir, label: '', createdAt: 1 } }]);
  }
  await db.directoriesReady();
  const index = new AccountSnapshotIndex(db.snapshot());
  const frames: AccountDelta[] = [];
  db.subscribe(event => {
    const state = db.readCommit(event);
    frames.push(index.apply(event, state));
  });
  const service = {
    snapshot: vi.fn(() => index.snapshot()),
    revision: () => db.revision,
    refresh: vi.fn(async (key: AccountKey, _onStopped?: () => void) => !!db.write([{ op: 'patch', key, patch: { label: '已刷新' } }])),
    purge: vi.fn(async (raw: unknown) => {
      const key = raw as AccountPurgeRequest;
      db.write([{ op: 'purge', key, generation: db.get(key)!.generation }]);
    }),
    result: vi.fn((since: number): AccountMutationResult => {
      const last = frames.at(-1);
      return { revision: db.revision, delta: last?.baseRevision === since ? last : null };
    }),
  } satisfies AccountSnapshots;
  const list = vi.fn(() => { throw new Error('不应读取列表'); });
  const fullRead = vi.spyOn(db, 'snapshot').mockImplementation(list);
  let port = 0;
  const deps = {
    port: () => port, authToken: token, agentToken: 'agent', accountSnapshots: service,
    store: { accountDb: db },
    manager: {}, sessions: {}, accounts: { list, listAsync: list },
  } as unknown as HttpDeps;
  server = http.createServer(createHandler(deps));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
  const loopbackFetch = fetch;
  async function request(url: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await loopbackFetch(`http://127.0.0.1:${port}${url}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'x-cosyee-token': token, 'content-type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() as Record<string, unknown> };
  }
  return { request, service, list, fullRead, deps, frames };
}

it('轮末按会话绑定分账号、分引擎采集；拒绝未知、未登录和 API，旧代事件不污染新代', async () => {
  const { request, deps, fullRead } = await serve();
  fullRead.mockRestore();
  const scheduler = new Scheduler();
  const local = { ...key, id: 'default' };
  const at = Date.now() - 5000;
  for (const k of [key, local, other]) db.write([{ op: 'observe', key: k, generation: 1,
    value: { at, login: { status: 'loggedIn' }, ...(k === other && { authMode: 'chatgpt' as const }) } }]);
  const source = { isLoggingIn: () => false, supportsSnapshotRefresh: () => true,
    observeLocalLogin: async () => { db.write([{ op: 'observe', key: other, generation: 1,
      value: { at: Date.now(), login: { status: 'loggedIn' }, authMode: 'chatgpt' } }]); },
    refreshSnapshot: vi.fn(async () => false) };
  const usage = vi.fn(async (id: string) => ({ at: Date.now(), limits: [{ kind: 'session' as const,
    percent: id === local.id ? 7 : 42, severity: 'normal' as const, resetsAt: null }] }));
  const record = vi.fn();
  const accounts = new AccountService({ db, scheduler, running: () => 0, occupied: () => false, broadcast: () => {},
    families: () => new AccountSnapshotIndex(db.snapshot()).snapshot().families,
    sources: { claude: { isLoggingIn: () => false, currentUsageGeneration: id => db.get({ ...key, id })?.generation, observeStatus: async () => true }, agy: source, codex: source,
      pi: source, codebuddy: source, dsh: source }, usage, record, balance: async () => null, cleanupKiro: async () => 'retry' });
  const generation = (id: string) => db.get({ ...key, id })?.generation;
  const wire = wireQuota(accounts, () => true, generation, session => ({ engine: session === 'local' ? 'claude' : session,
    accountId: session === 'local' ? local.id : key.id }));
  deps.turnEnd = wire.turnEnd;
  const notify = (session: string) => request('/api/accounts/turn-end', { session });
  try {
    const current = captureClaudeGeneration(key.id, generation);
    const event = { type: 'rate_limit_event', rate_limit_info: { rateLimitType: 'seven_day', utilization: 0.31 } };
    recordClaudeRateLimitEvent(event, key.id, 'subscription', at + 1, current);
    expect(wire.quotaService.peek(key)).toMatchObject({ sampledAt: at + 1, querySucceeded: false });
    for (const session of ['pi', 'agy', 'unknown', 'claude', 'local', 'claude', 'codex']) expect((await notify(session)).status).toBe(202);
    await vi.waitFor(() => expect(record).toHaveBeenCalledTimes(2));
    expect(usage.mock.calls.map(([id]) => id)).toEqual([key.id, local.id]);
    expect(source.refreshSnapshot).toHaveBeenCalledOnce();
    expect(wire.quotaService.peek(key).windows[0].usedPercent).toBe(42);
    expect(wire.quotaService.peek(local).windows[0].usedPercent).toBe(7);
    db.write([{ op: 'invalidate', key }]);
    recordClaudeRateLimitEvent(event, key.id, 'subscription', Date.now() + 10, current);
    expect(wire.quotaService.peek(key).windows).toEqual([]);
    db.write([{ op: 'observe', key: other, generation: 1, value: { at: Date.now() + 20, login: { status: 'loggedIn' }, authMode: 'apiKey' } }]);
    const get = vi.spyOn(wire.quotaService, 'get');
    for (const session of ['claude', 'codex']) await notify(session);
    wire.quotaService.turnEnd({ engine: 'claude', accountId: 'missing' });
    expect(get).not.toHaveBeenCalled();
  } finally { setClaudeRateLimitListener(null); accounts.stop(); await scheduler.shutdown(); }
});

afterEach(async () => {
  if (server?.listening) {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
  db?.close();
  vi.restoreAllMocks();
  if (root) {
    expect(path.dirname(root)).toBe(path.resolve(os.tmpdir()));
    expect(path.basename(root)).toMatch(/^cosyee-snapshot-route-/);
    fs.rmSync(root, { recursive: true, force: true });
    root = undefined;
  }
});

it('轮末仅接受本机界面的单个会话编号，不接受指定账号或强刷，旧接口已移除', async () => {
  const { request, deps } = await serve();
  const turnEnd = vi.fn();
  Object.assign(deps, { turnEnd });
  const url = '/api/accounts/turn-end';
  const body = { session: 's1' };
  expect((await request(url, body, { 'x-cosyee-agent-token': 'agent' })).status).toBe(403);
  expect((await request(url, body, { 'x-forwarded-for': '192.0.2.1' })).status).toBe(403);
  for (const extra of [{ account: 'a' }, { engine: 'claude' }, { refresh: true }, { machine: 'other' }, { session: '../' }]) {
    expect((await request(url, { ...body, ...extra })).status).toBe(400);
  }
  expect((await request(url + '?refresh=1', body)).status).toBe(400);
  expect(turnEnd).not.toHaveBeenCalled();
  expect(await request(url, body)).toEqual({ status: 202, json: {} });
  expect(turnEnd.mock.calls).toEqual([['s1']]);
  expect((await request('/api/usage?session=s1')).status).toBe(404);
});

it('已移除的 90 个方法和地址均返回 404，不转发给管理门面', async () => {
  const { request, deps } = await serve();
  const manage = vi.fn();
  Object.assign(deps, { kiro: {}, manageRoutes: manage });
  const id = 'abc123';
  const routes: string[] = [];
  function add(prefix: string, gets: string[], posts: string[]) {
    for (const suffix of gets) routes.push(`GET /api/${prefix}${suffix}`);
    for (const suffix of posts) routes.push(`POST /api/${prefix}${suffix}`);
  }
  add('accounts', ['', '/quota', '/model-map', '/group-model-map', `/login/${id}`, `/login/${id}/open`, '/current-login'],
    ['/api/models', '/model-map', '/group-model-map', '/login', `/login/${id}/code`, `/login/${id}/cancel`, '/remove',
      '/dedupe', '/subagent', '/label', '/api', '/api-tag', '/test', '/reset-probe', '/reset-probe/run', '/display-group', '/purge']);
  for (const family of ['agy', 'codebuddy', 'dsh', 'codex', 'pi']) {
    add(`${family}-accounts`, ['', `/login/${id}`], ['/switch', '/login', `/login/${id}/cancel`, '/remove', '/dedupe', '/label', '/test']);
  }
  add('agy-accounts', [], [`/login/${id}/code`, '/reset-probe', '/reset-probe/run']);
  add('codebuddy-accounts', [], [`/${id}/main`]);
  add('codex-accounts', [], ['/reset-probe', '/reset-probe/run']);
  add('pi-accounts', [], ['/models', `/login/${id}/answer`]);
  add('kiro', ['', `/login/${id}`, '/balance'], ['/login', `/login/${id}/callback`, `/login/${id}/cancel`]);
  add('', ['account', 'account-usage'], ['account-place', 'account-disabled', 'quota-panel-account', 'account-max-runs', 'delegate-default-account']);
  expect(new Set(routes).size).toBe(90);
  for (const route of routes) {
    const [method, url] = route.split(' ');
    expect((await request(url!, method === 'POST' ? {} : undefined)).status, route).toBe(404);
  }
  expect(manage).not.toHaveBeenCalled();
  delete deps.manageRoutes;
  expect((await request('/api/manage/accounts')).status).toBe(404);
});

it('本机原生 Kiro 内网管理三个入口保留响应结构，浏览器不能读取', async () => {
  const { deps, request } = await serve();
  const tailnetKey = { enabled: vi.fn(() => false), setEnabled: vi.fn() };
  Object.assign(deps, { kiro: { tailnetKey } });
  for (const suffix of ['', '/rotate', '/enabled?enabled=0']) {
    const url = '/api/kiro/tailnet' + suffix;
    expect((await request(url, {})).status).toBe(403);
    const result = await new Promise<unknown>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: deps.port(), path: url, method: 'POST', headers: { 'x-cosyee-token': token } }, res => {
        let data = '';
        res.on('data', chunk => { data += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, data }));
      });
      req.on('error', reject);
      req.end();
    });
    expect(result).toEqual({ status: 200, data: JSON.stringify({ enabled: false, available: false, reason: '内网访问已关闭，只有本机能用' }) });
  }
  expect(tailnetKey.enabled).toHaveBeenCalledTimes(3);
  expect(tailnetKey.setEnabled.mock.calls).toEqual([[false]]);
});

describe('按引擎查询', () => {
  it('不传保持四引擎，指定时只传目标，重复或非法参数不能触发查询', async () => {
    const { request, deps } = await serve();
    const ids = ['claude', 'agy', 'codex', 'pi'];
    const engineList = vi.fn(async (_account?: string, _refresh?: boolean, target?: string) => target ? [target] : ids);
    Object.assign(deps.manager, { engineList });
    for (const query of ['engine=', 'engine=other', 'engine=pi&engine=pi', 'engine=agy&engine=codex']) {
      expect((await request('/api/engines?' + query)).status).toBe(400);
    }
    expect(engineList).not.toHaveBeenCalled();
    expect(await request('/api/engines')).toEqual({ status: 200, json: ids });
    expect(engineList).toHaveBeenLastCalledWith(undefined, false);
    for (const engine of ids) {
      const res = await request('/api/engines?account=work001&refresh=1&engine=' + engine);
      expect(res).toEqual({ status: 200, json: [engine] });
      expect(engineList).toHaveBeenLastCalledWith('work001', true, engine);
    }
  });

  it('HTTP 与实际 engineList 联调只访问指定引擎的模型源', async () => {
    const { Manager } = await import('./claude/manager.js');
    const { request, deps, list } = await serve();
    const codexModels = vi.fn(async () => [{ id: 'demo', name: 'Demo' }]);
    const engineAccount = vi.fn((engine: string, id: string) => {
      if (engine !== 'codex') throw new Error('不应访问其他引擎');
      return { id };
    });
    Object.assign(deps.manager, {
      modelBlocks: new Map(), modelsOrBlock: Manager.prototype['modelsOrBlock'], noteModelBlock: Manager.prototype['noteModelBlock'],
      engineList: Manager.prototype.engineList, engineAccount, codexModels, agyModels: list, piModels: list,
      accountModels: { cliModels: list }, modelLists: new Map(), modelRequests: new Map(),
    });
    const result = await request('/api/engines?engine=codex&account=work001&refresh=1');
    expect(result).toMatchObject({ status: 200, json: [{ id: 'codex', models: [{ id: 'demo' }] }] });
    expect(codexModels.mock.calls).toEqual([[key.id, true]]);
    expect(engineAccount.mock.calls.every(([engine, id]) => engine === 'codex' && id === key.id)).toBe(true);
    expect(list).not.toHaveBeenCalled();
  });

  it('Pi 自动同步失败返回错误，不以缓存冒充刷新成功且不清空旧目录', async () => {
    const { Manager } = await import('./claude/manager.js');
    const { PiModelManagementError } = await import('./accounts/pi-status.js');
    const { request, deps } = await serve();
    const previous = [{ id: 'custom/old', name: 'Old' }];
    const modelLists = new Map([['pi:' + key.id, previous]]);
    Object.assign(deps.manager, {
      modelBlocks: new Map(), modelsOrBlock: Manager.prototype['modelsOrBlock'], noteModelBlock: Manager.prototype['noteModelBlock'],
      engineList: Manager.prototype.engineList, engineAccount: () => ({ id: key.id }),
      piModels: async () => { throw new PiModelManagementError('自定义接口未返回有效模型'); },
      modelLists, modelRequests: new Map(),
    });
    const url = '/api/engines?engine=pi&account=' + key.id;
    expect((await request(url + '&refresh=1')).status).toBe(502);
    expect(await request(url)).toMatchObject({ status: 200, json: [{ id: 'pi', models: previous }] });
  });

  it('Pi 草稿只校验指定账号的 Pi 模型', async () => {
    const { request, deps } = await serve();
    const engineList = vi.fn(async () => []);
    const createDraft = vi.fn();
    Object.assign(deps.manager, { engineList, createDraft });
    Object.assign(deps.store, { state: {} });
    const result = await request('/api/sessions', { cwd: os.tmpdir(), engine: 'pi', account: key.id });
    expect(result.status).toBe(200);
    expect(engineList).toHaveBeenCalledOnce();
    expect(engineList).toHaveBeenCalledWith(key.id, false, 'pi');
    expect(createDraft).toHaveBeenCalledOnce();
  });
});

describe('账号快照 HTTP', () => {
  it('走原有鉴权与 Origin 检查，GET 只读投影，服务未接入时不回退列表', async () => {
    const { request, service, list, deps } = await serve();
    const url = '/api/accounts/snapshot';
    expect((await request(url, undefined, { 'x-cosyee-token': '', 'x-cosyee-agent-token': 'agent' })).status).toBe(403);
    const agent = { 'x-cosyee-agent-token': 'agent' };
    expect((await request(refresh, key, agent)).status).toBe(403);
    expect((await request(refresh, key, { origin: 'https://invalid.test' })).status).toBe(403);
    expect((await request(url + '?refresh=1')).status).toBe(400);
    expect(service.snapshot).not.toHaveBeenCalled();
    expect(service.refresh).not.toHaveBeenCalled();
    const get = vi.spyOn(db, 'get');
    expect(await request(url)).toMatchObject({ status: 200, json: { revision: db.revision, rows: expect.arrayContaining([expect.objectContaining(key)]) } });
    expect(get).not.toHaveBeenCalled();
    service.snapshot.mockImplementationOnce(() => { throw new Error('PRIVATE'); });
    expect(await request(url)).toEqual({ status: 503, json: { error: '账号快照暂不可用' } });
    delete deps.accountSnapshots;
    expect((await request(url)).status).toBe(404);
    expect(db.get(key)?.label).toBe('');
    expect(list).not.toHaveBeenCalled();
  });

  it('新写接口对声明长度和分块请求都按字节限制 4 KiB', async () => {
    const { request, service } = await serve();
    const data = JSON.stringify(key).padEnd(4096);
    function chunked(body: string) {
      return new Promise<number | undefined>((resolve, reject) => {
        const req = http.request({
          host: '127.0.0.1', port: (server.address() as AddressInfo).port, path: refresh, method: 'POST',
          headers: { 'x-cosyee-token': token, 'content-type': 'application/json', 'transfer-encoding': 'chunked' },
        }, res => {
          res.on('end', () => resolve(res.statusCode));
          res.resume();
        });
        req.on('error', reject);
        req.write(body.slice(0, 4095));
        req.end(body.slice(4095));
      });
    }
    for (const [body, status] of [[data, 200], [data + ' ', 413]] as const) {
      expect((await request(refresh, body)).status).toBe(status);
      expect(await chunked(body)).toBe(status);
    }
    expect(service.refresh).toHaveBeenCalledTimes(2);
  });

  it('仅刷新目标，拒绝坏 JSON、额外字段和超长请求，失败不回显异常', async () => {
    const { request, service } = await serve();
    for (const body of ['{', 'null', [], { ...key, family: 'api' }, { ...key, id: '../a' }, { ...key, force: false }]) {
      expect((await request(refresh, body)).status).toBe(400);
    }
    expect((await request(refresh, { ...key, extra: 'x'.repeat(4096) })).status).toBe(413);
    expect((await request(refresh, { ...key, id: 'gone' })).status).toBe(404);
    expect(service.refresh).not.toHaveBeenCalled();
    const since = db.revision;
    expect(await request(refresh, key)).toMatchObject({ status: 200, json: { revision: since + 1, delta: { baseRevision: since } } });
    expect(service.refresh).toHaveBeenCalledWith(key, expect.any(Function));
    expect(db.get(other)?.label).toBe('');
    expect(await request(refresh, key)).toEqual({ status: 200, json: { revision: since + 1, delta: null, refreshed: false } });
    service.refresh.mockResolvedValueOnce(true);
    expect((await request(refresh, key)).json).toEqual({ revision: since + 1, delta: null });
    service.refresh.mockRejectedValueOnce(new Error('PRIVATE'));
    expect(await request(refresh, key)).toEqual({ status: 503, json: { error: '账号刷新失败' } });
  });

  it('刷新返回 false 仍回传失败观察，保留上一次成功时间，不影响后续响应', async () => {
    const { request, service } = await serve();
    const generation = db.get(key)!.generation;
    const fetchedAt = Date.now() - 1000;
    const checkedAt = fetchedAt + 500;
    db.write([{ op: 'observe', key, generation, value: {
      at: fetchedAt, quota: { kind: 'claude', info: { at: fetchedAt, limits: [
        { kind: 'weekly', percent: 20, severity: 'normal', resetsAt: null },
      ] } },
    } }]);
    expect(db.get(key)?.observation?.quota).toMatchObject({ status: 'ok', fetchedAt });
    const since = db.revision;
    service.refresh.mockImplementationOnce(async target => {
      db.write([{ op: 'observe', key: target, generation, value: { at: checkedAt, quotaFailed: true } }]);
      return false;
    });
    expect(await request(refresh, key)).toMatchObject({ status: 200, json: {
      revision: since + 1, refreshed: false, delta: { baseRevision: since, revision: since + 1,
        upserts: [{ ...key, quota: { status: 'failed', checkedAt, fetchedAt } }] },
    } });
    service.refresh.mockImplementationOnce(async (_key, stopped) => { stopped?.(); return false; });
    expect((await request(refresh, key)).json).toEqual({ revision: db.revision, delta: null, refreshed: false, refreshError: 'vm_not_running' });
    service.refresh.mockResolvedValueOnce(false);
    service.result.mockImplementationOnce(() => { throw new Error('PRIVATE'); });
    expect(await request(refresh, key)).toEqual({ status: 200, json: { revision: db.revision, delta: null, refreshed: false } });
    expect((await request(refresh, key)).json).not.toHaveProperty('refreshed');
  });

  it('刷新回执只透传连续原帧及允许字段，refreshed 仅取本次刷新结果', async () => {
    const { request, service, frames } = await serve();
    for (const [url, body, count] of [
      [refresh, key, 2], [refresh, key, 128],
    ] as const) {
      const since = db.revision;
      const start = frames.length;
      // 首次提交后模拟并发写。版本和原帧都来自实际的 SQLite 提交及投影。
      const unsubscribe = db.subscribe(() => {
        unsubscribe();
        for (let i = 1; i < count; i++) {
          db.write([{ op: 'patch', key, patch: { label: String(since + i) } }]);
        }
      });
      service.result.mockImplementationOnce(() => ({
        revision: db.revision, delta: null, deltas: frames.slice(start), refreshed: false as const, internal: 'PRIVATE',
      }));
      if (url === refresh) service.refresh.mockImplementationOnce(async target => {
        db.write([{ op: 'observe', key: target, generation: db.get(target)!.generation,
          value: { at: Date.now() + count, quotaFailed: true } }]);
        return false;
      });
      const response = await request(url, body);
      expect(db.revision).toBe(since + count);
      expect(frames.length - start).toBe(count);
      const expected = { revision: db.revision, delta: null, deltas: frames.slice(start), refreshed: false };
      expect(response).toEqual({ status: 200, json: expected });
      expect(service.result).toHaveBeenLastCalledWith(since);
    }
  });

  it('缺口、损坏、单帧数组、超限及只有末帧时均按真实版本补读', async () => {
    const { request, service, frames, list, fullRead } = await serve();
    const cases: [number, (frames: AccountDelta[]) => Pick<AccountMutationResult, 'delta' | 'deltas'>][] = [
      [3, ([a, , c]) => ({ delta: null, deltas: [a, c] })],
      [3, ([a, b]) => ({ delta: null, deltas: [a, b] })],
      [3, ([a, b, c]) => ({ delta: null, deltas: [{ ...a, revision: b.revision }, c] })],
      [3, ([, b, c]) => ({ delta: null, deltas: [b, c] })],
      [3, deltas => {
        delete deltas[1];
        return { delta: null, deltas };
      }],
      [2, ([a, b]) => ({ delta: null, deltas: [a, Object.assign({}, b, { internal: 'PRIVATE' })] })],
      [2, ([a, b]) => ({ delta: null, deltas: [Object.assign(new Date(0), a), b] })],
      [2, ([a, b]) => ({ delta: null, deltas: [a, { ...b, removedUpserts: new Array(1) }] })],
      [2, ([a, b]) => ({ delta: { ...b, baseRevision: a.baseRevision }, deltas: [a, b] })],
      [2, ([a, b]) => ({ delta: null, deltas: [a, { ...b, revision: NaN }] })],
      [1, deltas => ({ delta: null, deltas })],
      [129, deltas => ({ delta: null, deltas })],
      [3, ([, , c]) => ({ delta: c })],
    ];
    for (const [count, corrupt] of cases) {
      const since = db.revision;
      const start = frames.length;
      service.refresh.mockImplementationOnce(async target => {
        for (let i = 0; i < count; i++) {
          db.write([{ op: 'patch', key: target, patch: { label: String(since + i) } }]);
        }
        return true;
      });
      service.result.mockImplementationOnce(() => ({ revision: db.revision, ...corrupt(frames.slice(start)) }));
      expect(await request(refresh, key)).toEqual({ status: 200, json: { revision: since + count, delta: null } });
      expect(db.revision).toBe(since + count);
    }
    for (const read of [list, fullRead, service.snapshot]) expect(read).not.toHaveBeenCalled();
  });

  it('单帧仍可跨版本，回执只包含原帧和版本', async () => {
    const { request, service, frames } = await serve();
    const since = db.revision;
    service.refresh.mockImplementationOnce(async target => {
      db.write([{ op: 'patch', key: target, patch: { label: '初始' } }]);
      db.write([{ op: 'patch', key: target, patch: { label: '最终' } }]);
      return true;
    });
    service.result.mockImplementationOnce(() => ({
      revision: db.revision, delta: { ...frames[1], baseRevision: since }, internal: 'PRIVATE',
    }));
    const response = await request(refresh, key);
    expect(db.revision).toBe(since + 2);
    expect(response).toEqual({ status: 200, json: {
      revision: db.revision, delta: { ...frames[1], baseRevision: since },
    } });
  });

  it('嵌套循环导致序列化失败时整批补读，保留刷新失败标记', async () => {
    const { request, service, frames, list, fullRead } = await serve();
    function cyclic(frame: AccountDelta) {
      const broken = { ...frame, families: {} };
      Object.defineProperty(broken.families, 'claude', { enumerable: true, value: broken });
      return broken;
    }
    const since = db.revision;
    service.refresh.mockImplementationOnce(async target => {
      db.write([{ op: 'patch', key: target, patch: { label: '刷新' } }]);
      db.write([{ op: 'patch', key: other, patch: { label: '并发' } }]);
      return false;
    });
    service.result.mockImplementationOnce(() => ({
      revision: db.revision, delta: null, deltas: [frames[0], cyclic(frames[1])],
    }));
    expect(await request(refresh, key)).toEqual({
      status: 200, json: { revision: since + 2, delta: null, refreshed: false },
    });
    expect(service.refresh).toHaveBeenCalledOnce();
    for (const read of [list, fullRead, service.snapshot]) expect(read).not.toHaveBeenCalled();
  });
});
