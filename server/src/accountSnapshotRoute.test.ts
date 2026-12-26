import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AccountDelta, AccountKey, AccountLogin, AccountMutationResult, AccountPurgeRequest, AccountUsage } from '@cosyee/shared';
import type { AccountSnapshots } from './accountSnapshotRoute.js';
import { acquireAccountUse } from './accounts/account-purge.js';
import { AccountService } from './accounts/account-service.js';
import { AccountSnapshotIndex } from './accounts/account-snapshot.js';
import { readApiConfig, writeApiConfig } from './accounts/api-config.js';
import { AccountDatabase } from './accounts/database.js';
import { Accounts } from './accounts/index.js';
import { delegateLimiter } from './delegate/limiter.js';
import { createHandler, type HttpDeps } from './http.js';
import { HttpError, StateStore } from './workspaces.js';

const key = { family: 'claude', id: 'work001' } as const;
const other = { family: 'codex', id: key.id } as const;
const token = 'test-only';
const group = '/api/accounts/display-group';
const refresh = '/api/accounts/refresh';
const purge = '/api/accounts/purge';
const opt = '?accountDelta=1';
let server: http.Server;
let db: AccountDatabase;

async function serve(store?: StateStore) {
  db = store?.accountDb ?? new AccountDatabase({ file: ':memory:' });
  for (const { family, id } of [key, other]) {
    db.write([{ op: 'add', family, account: { id, dir: path.join(os.tmpdir(), family, id), label: '', createdAt: 1 } }]);
  }
  const index = new AccountSnapshotIndex(db.snapshot());
  const frames: AccountDelta[] = [];
  let defaults = {};
  db.subscribe(event => {
    const state = db.readCommit(event);
    defaults = state.delegateDefaults;
    frames.push(index.apply(event, state));
  });
  const service = {
    snapshot: vi.fn(() => index.snapshot()),
    revision: () => db.revision,
    refresh: vi.fn(async (key: AccountKey) => !!db.write([{ op: 'patch', key, patch: { label: '已刷新' } }])),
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
  const remove = vi.fn(async () => { throw new HttpError(409, '正在运行'); });
  const manager = {
    list, listAsync: list, activeId: () => 'default', remove,
    dedupe: async () => ({ removed: 1, skipped: 2 }),
    setResetProbe: () => ({ list: [{ id: 'private' }] }),
    saveApi: vi.fn(async (_input: Record<string, unknown>) => 'resolved'),
    modelList: vi.fn(async (_input: Record<string, unknown>) => ({ models: [] })),
    currentLogin: vi.fn((): AccountLogin | null => null),
    startLogin: () => ({ status: 'done', accountId: 'existing' }),
    setLabel: (id: string, label: string) => db.write([{ op: 'patch', key: { family: 'claude', id }, patch: { label } }]),
  };
  const notify = vi.fn();
  let port = 0;
  const deps = {
    port: () => port, authToken: token, agentToken: 'agent', accountSnapshots: service,
    store: store ?? { accountDb: db, getDelegateDefaultAccounts: () => defaults },
    manager: { notifySubagents: notify }, sessions: {}, accounts: manager, agyAccounts: manager,
    codebuddyAccounts: manager, codexAccounts: manager, dshAccounts: manager, piAccounts: manager,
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
  return { request, service, list, remove, notify, fullRead, deps, manager, frames };
}

afterEach(async () => {
  if (server?.listening) {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
  db?.close();
  vi.restoreAllMocks();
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

function mockAccountUsage({ id }: AccountKey) {
  return { isDefault: id === 'default', delegateDefault: [], running: 0 };
}

describe('按账号查询占用', () => {
  const query = (family: string, id = String(key.id)) => '/api/account-usage?family=' + family + '&id=' + id;
  const idle = { running: 0, boundSessions: 0, isDefault: false, delegateDefault: [] };

  it('投影不能按键读取时拒绝猜测默认值，保留缺失账号响应，不调用列表或凭据读取', async () => {
    const { request, service, manager, list } = await serve();
    Object.assign(manager, { activeId: list, runningCount: () => 0 });
    const before = db.revision;
    expect((await request(query('codex'))).status).toBe(503);
    expect((await request('/api/account-disabled', { ...other, disabled: true })).status).toBe(503);
    expect(await request(query('codex', 'gone'))).toEqual({ status: 200, json: idle });
    expect(db.revision).toBe(before);
    expect(service.snapshot).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
  });

  it('六族同名缺失账号只读取本族运行数，Pi 使用 running，只有 Claude 查询历史绑定', async ({ onTestFinished }) => {
    const store = new StateStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'usage-')), 'state.json'),
      { groupsFile: null, defaultDirs: {} });
    onTestFinished(() => store.closeAccounts());
    const { request, deps, list } = await serve(store);
    store.state.accounts.sessions = { one: 'gone', two: 'gone', three: 'gone', four: key.id };
    store.state.deleted.three = { cwd: os.tmpdir(), title: '', deletedAt: 1 };
    for (const [i, family] of ['claude', 'agy', 'codex', 'codebuddy', 'dsh', 'pi'].entries()) {
      const count = vi.fn(() => i + 1);
      Object.assign(deps, { [family === 'claude' ? 'accounts' : family + 'Accounts']: {
        running: family === 'pi' ? count : list, runningCount: family === 'pi' ? list : count, list,
      } });
      expect(await request(query(family, 'gone'))).toEqual({
        status: 200, json: { ...idle, running: i + 1, boundSessions: family === 'claude' ? 2 : 0 },
      });
      expect(count.mock.calls).toEqual([['gone']]);
    }
    expect(list).not.toHaveBeenCalled();
  });

  it('未安装 agy 也复用快照的生效默认值，只读目标，保留旧响应和同名账号隔离', async () => {
    const { request, service, deps, list, fullRead } = await serve();
    const agy = { ...key, family: 'agy' } as const;
    db.write([{ op: 'add', family: 'agy', account: {
      id: agy.id, dir: path.join(os.tmpdir(), 'agy', agy.id), label: '', createdAt: 1,
    } }]);
    const snapshot = service.snapshot();
    expect(snapshot.families.agy.installed).toBe(false);
    expect(snapshot.rows.find(row => row.family === 'agy' && row.id === agy.id))
      .toMatchObject({ active: true, delegateDefault: true });
    service.snapshot.mockClear();
    const accountUsage = vi.fn(({ family }: AccountKey): Omit<AccountUsage, 'boundSessions'> & { private?: string } => family === 'agy'
      ? { isDefault: true, nextDefault: null, delegateDefault: ['agy'], running: 3, private: 'PRIVATE' }
      : { isDefault: false, nextDefault: 'unused', delegateDefault: [], running: 0 });
    deps.accountSnapshots = { ...service, accountUsage };
    const boundSessionCount = vi.fn(() => 2);
    Object.assign(deps.store, { boundSessionCount });
    const runningCount = vi.fn(() => 1);
    Object.assign(deps, {
      agyAccounts: { runningCount, list, activeId: list, installed: list },
      accounts: { runningCount: () => 4, list, activeId: list },
      codexAccounts: { runningCount: () => 0, list, activeId: list },
    });
    const get = vi.spyOn(db, 'get');
    const readCommit = vi.spyOn(db, 'readCommit');
    expect(await request(query('agy'))).toEqual({ status: 200, json: {
      running: 3, boundSessions: 0, isDefault: true, nextDefault: null, delegateDefault: ['agy'],
    } });
    expect(boundSessionCount).not.toHaveBeenCalled();
    expect(await request(query('claude'))).toEqual({ status: 200, json: { ...idle, running: 4, boundSessions: 2 } });
    expect(await request(query('codex'))).toEqual({ status: 200, json: idle });
    expect(await request(query('codex', 'gone'))).toEqual({ status: 200, json: idle });
    expect((await request(query('invalid'))).status).toBe(400);
    expect((await request(query('pi', '../bad'))).status).toBe(400);
    expect(get.mock.calls).toEqual([[agy], [key], [other], [{ ...other, id: 'gone' }]]);
    expect(accountUsage.mock.calls).toEqual([[agy], [key], [other]]);
    expect(boundSessionCount.mock.calls).toEqual([[key.id]]);
    expect(runningCount.mock.calls).toEqual([[agy.id]]);
    expect((await request('/api/account-disabled', { ...agy, disabled: true })).status).toBe(409);
    expect(db.get(agy)?.disabled).toBe(false);
    for (const read of [list, fullRead, readCommit, service.snapshot, service.refresh]) expect(read).not.toHaveBeenCalled();
  });

  it('只统计 operation，不把 collection、其他族或同一任务的重复占用计入运行数', async () => {
    const { request, service, manager, list, deps } = await serve();
    const runningCount = vi.fn(() => 0);
    Object.assign(manager, { runningCount });
    deps.accountSnapshots = { ...service, accountUsage: () => ({ ...idle, isDefault: true, nextDefault: 'next01' }) };
    Object.assign(deps.store, { boundSessionCount: () => 1 });
    const collection = acquireAccountUse(db, other, 'collection');
    const operation = acquireAccountUse(db, key, 'operation');
    expect(collection && operation).toBeTruthy();
    try {
      expect((await request(query('codex'))).json.running).toBe(0);
      expect((await request(query('claude'))).json).toEqual({
        ...idle, running: 1, boundSessions: 1, isDefault: true, nextDefault: 'next01',
      });
      runningCount.mockReturnValueOnce(1);
      expect((await request(query('claude'))).json.running).toBe(1);
    } finally {
      operation?.release();
      collection?.release();
    }
    expect((await request(query('claude'))).json.running).toBe(0);
    db.write([{ op: 'remove', key, at: 1 }]);
    expect(await request(query('claude'))).toEqual({ status: 200, json: { ...idle, boundSessions: 1 } });
    expect(list).not.toHaveBeenCalled();
  });
});

describe('账号快照 HTTP', () => {
  it('实际 AccountService 在提交广播时 stop，已提交的增量写成功，后续写拒绝', async () => {
    const { request, service, deps, fullRead, list } = await serve();
    const { families } = service.snapshot();
    const source = { isLoggingIn: () => true, supportsSnapshotRefresh: () => false, refreshSnapshot: list };
    // 服务初始化允许建立一次索引，之后禁止任何 HTTP 请求重新读全表。
    fullRead.mockRestore();
    const live: AccountService = new AccountService({
      db, scheduler: { upsertKeyed: list, unregister: vi.fn(), wake: vi.fn(), disposeOwner: vi.fn() },
      families: () => families, running: () => 0, occupied: () => false,
      sources: { claude: { isLoggingIn: () => true, observeStatus: list }, agy: source, codex: source,
        codebuddy: source, dsh: source, pi: source },
      usage: list, balance: list, record: list, cleanupKiro: list, broadcast: () => live.stop(),
    });
    try {
      vi.spyOn(db, 'snapshot').mockImplementation(list);
      deps.accountSnapshots = live;
      const since = live.revision();
      const runs = '/api/account-max-runs' + opt;
      const saved = await request(runs, { ...key, maxRuns: 6 });
      expect(db.revision).toBe(since + 1);
      expect(saved).toEqual({ status: 200, json: { value: { ok: true }, revision: db.revision, delta: null } });
      expect(() => live.revision()).toThrow();
      expect((await request(runs, { ...key, maxRuns: 5 })).status).toBe(503);
      expect(db.get(key)?.maxRuns).toBe(6);
      expect(list).not.toHaveBeenCalled();
    } finally {
      live.stop();
    }
  });

  it('服务缺失或已停止时禁止启动新写入和增量写入，旧请求仍按旧协议处理', async () => {
    const { request, deps, service } = await serve();
    const since = db.revision;
    const body = { ...key, maxRuns: 4 };
    const runs = '/api/account-max-runs';
    vi.spyOn(service, 'revision').mockImplementation(() => { throw new Error('PRIVATE'); });
    for (const missing of [false, true]) {
      if (missing) delete deps.accountSnapshots;
      for (const [url, data] of [[runs + opt, body], [refresh, key], [group, { family: 'agy', op: 'create', name: '组' }],
        [purge, { ...key, confirm: 'purge' }]] as const) {
        expect(await request(url, data)).toEqual({ status: 503, json: { error: '账号快照暂不可用' } });
      }
    }
    expect(db.revision).toBe(since);
    expect(service.refresh).not.toHaveBeenCalled();
    expect(service.purge).not.toHaveBeenCalled();
    expect(await request(runs, { ...body, extra: true })).toEqual({ status: 200, json: { ok: true } });
    expect(db.get(key)?.maxRuns).toBe(4);
  });

  it('提交后服务停止或回执失败，用实际版本补读，保留业务结果且不重试写入', async () => {
    const { request, service, notify } = await serve();
    const runs = '/api/account-max-runs' + opt;
    const since = db.revision;
    const fail = () => { throw new Error('PRIVATE'); };
    service.result.mockImplementation(fail);
    const saved = await request(runs, { ...other, maxRuns: 3 });
    expect(db.revision).toBe(since + 1);
    expect(saved).toEqual({ status: 200, json: { value: { ok: true }, revision: db.revision, delta: null } });
    expect(db.get(other)?.maxRuns).toBe(3);
    expect(notify).toHaveBeenCalledOnce();
    const created = await request(group, { op: 'create', family: 'agy', name: '组' });
    expect(db.revision).toBe(since + 2);
    expect(created).toEqual({ status: 200, json: { revision: db.revision, delta: null } });
    service.refresh.mockImplementationOnce(async target => {
      db.write([{ op: 'patch', key: target, patch: { label: '刷新' } }]);
      db.write([{ op: 'patch', key: other, patch: { label: '并发' } }]);
      vi.spyOn(service, 'revision').mockImplementation(fail);
      return true;
    });
    const refreshed = await request(refresh, key);
    expect(db.revision).toBe(since + 4);
    expect(refreshed).toEqual({ status: 200, json: { revision: db.revision, delta: null } });
    expect(service.refresh).toHaveBeenCalledOnce();
    expect(service.result.mock.calls).toEqual([[since], [since + 1], [since + 2]]);
  });

  it('上限唤醒和通知独立失败不改变提交结果，写失败不产生成功回执，也不泄漏原错', async () => {
    const { request, service, notify, deps } = await serve();
    Object.assign(service, { accountUsage: mockAccountUsage });
    const fail = () => { throw new Error('PRIVATE'); };
    const limiter = vi.spyOn(delegateLimiter, 'updateLimit').mockImplementation(fail);
    notify.mockImplementation(fail);
    const runs = '/api/account-max-runs' + opt;
    const body = { ...key, maxRuns: 4 };
    const saved = await request(runs, body);
    expect(saved).toMatchObject({ status: 200, json: { value: { ok: true }, revision: db.revision } });
    expect(limiter).toHaveBeenCalledOnce();
    expect(notify).toHaveBeenCalledOnce();
    const changed = vi.fn(fail);
    deps.onDelegateDefaultChanged = changed;
    const ok = { status: 200, json: { ok: true } };
    expect(await request('/api/quota-panel-account', { ...key, shown: false, extra: 1 })).toEqual(ok);
    expect(await request('/api/account-disabled', { ...key, disabled: true, extra: 1 })).toEqual(ok);
    expect(changed.mock.calls).toEqual([['claude'], ['claude']]);
    expect(db.get(key)).toMatchObject({ shown: false, maxRuns: 4, disabled: true });
    const before = db.revision;
    vi.spyOn(db, 'write').mockImplementationOnce(fail);
    expect(await request(runs, { ...body, maxRuns: 5 })).toEqual({ status: 500, json: { error: '账号或引擎操作失败' } });
    expect(db.revision).toBe(before);
    expect(service.result).toHaveBeenCalledOnce();
    expect(limiter).toHaveBeenCalledOnce();
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it('走原有鉴权与 Origin 检查，GET 只读投影，服务未接入时不回退列表', async () => {
    const { request, service, list, deps } = await serve();
    const url = '/api/accounts/snapshot';
    expect((await request(url, undefined, { 'x-cosyee-token': '', 'x-cosyee-agent-token': 'agent' })).status).toBe(403);
    const agent = { 'x-cosyee-agent-token': 'agent' };
    expect((await request(refresh, key, agent)).status).toBe(403);
    expect((await request('/api/accounts/label' + opt, { id: key.id, label: 'x' }, agent)).status).toBe(403);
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
    expect((await request('/api/accounts/label' + opt, { id: key.id, label: 'x' })).status).toBe(503);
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
    expect(service.refresh).toHaveBeenCalledWith(key);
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
    service.refresh.mockResolvedValueOnce(false);
    service.result.mockImplementationOnce(() => { throw new Error('PRIVATE'); });
    expect(await request(refresh, key)).toEqual({ status: 200, json: { revision: db.revision, delta: null, refreshed: false } });
    expect((await request(refresh, key)).json).not.toHaveProperty('refreshed');
  });

  it('新写与旧增量包装只透传连续原帧及允许字段，refreshed 仅取本次刷新结果', async () => {
    const { request, service, frames } = await serve();
    for (const [url, body, count] of [
      [refresh, key, 2],
      [group, { op: 'create', family: key.family, name: '研发' }, 128],
      [purge, { ...other, confirm: 'purge' }, 2],
      ['/api/account-max-runs' + opt, { ...key, maxRuns: 4 }, 2],
    ] as const) {
      if (url === purge) db.write([{ op: 'remove', key: other, at: 1 }]);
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
          value: { at: Date.now(), quotaFailed: true } }]);
        return false;
      });
      const response = await request(url, body);
      expect(db.revision).toBe(since + count);
      expect(frames.length - start).toBe(count);
      const expected = { revision: db.revision, delta: null, deltas: frames.slice(start), ...(url === refresh && { refreshed: false }),
        ...(url.endsWith(opt) && { value: { ok: true } }) };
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

  it('旧增量写拒绝非法单帧和不可信版本，保留已提交业务结果且不重试', async () => {
    const { request, service, frames, list, fullRead, notify } = await serve();
    const corruptions: ((delta: AccountDelta) => AccountMutationResult)[] = [
      delta => ({ revision: delta.revision, delta: { ...delta, internal: 'PRIVATE' } }),
      delta => ({ revision: delta.revision, delta: Object.assign(new Date(0), delta) }),
      delta => ({ revision: delta.revision, delta: { ...delta, displayGroupRemovals: new Array(1) } }),
      delta => ({ revision: delta.revision, delta: { ...delta, revision: delta.revision + 1 } }),
      delta => ({ revision: delta.revision + 1, delta: { ...delta, revision: delta.revision + 1 } }),
      delta => ({ revision: Number.MAX_SAFE_INTEGER + 1, delta }),
      delta => ({ revision: delta.revision, delta: new Proxy(delta, {
        getPrototypeOf() { throw new Error('PRIVATE'); },
      }) }),
    ];
    for (const [i, corrupt] of corruptions.entries()) {
      const since = db.revision;
      const maxRuns = i + 1;
      service.result.mockImplementationOnce(() => corrupt(frames.at(-1)!));
      const saved = await request('/api/account-max-runs' + opt, { ...key, maxRuns });
      expect(db.revision).toBe(since + 1);
      expect(db.get(key)?.maxRuns).toBe(maxRuns);
      expect(saved).toEqual({ status: 200, json: { value: { ok: true }, revision: db.revision, delta: null } });
    }
    expect(notify).toHaveBeenCalledTimes(corruptions.length);
    for (const read of [list, fullRead, service.snapshot]) expect(read).not.toHaveBeenCalled();
  });

  it('嵌套循环导致序列化失败时整批补读，保留旧 value 和刷新失败标记', async () => {
    const { request, service, frames, list, fullRead } = await serve();
    function cyclic(frame: AccountDelta) {
      const broken = { ...frame, families: {} };
      Object.defineProperty(broken.families, 'claude', { enumerable: true, value: broken });
      return broken;
    }
    service.result.mockImplementationOnce(() => ({ revision: db.revision, delta: cyclic(frames[0]) }));
    const saved = await request('/api/accounts/label' + opt, { id: key.id, label: '更新' });
    expect(db.get(key)?.label).toBe('更新');
    expect(saved).toEqual({ status: 200, json: { value: { ok: true }, revision: db.revision, delta: null } });

    const since = db.revision;
    service.refresh.mockImplementationOnce(async target => {
      db.write([{ op: 'patch', key: target, patch: { label: '刷新' } }]);
      db.write([{ op: 'patch', key: other, patch: { label: '并发' } }]);
      return false;
    });
    service.result.mockImplementationOnce(() => ({
      revision: db.revision, delta: null, deltas: [frames[1], cyclic(frames[2])],
    }));
    expect(await request(refresh, key)).toEqual({
      status: 200, json: { revision: since + 2, delta: null, refreshed: false },
    });
    expect(service.refresh).toHaveBeenCalledOnce();
    for (const read of [list, fullRead, service.snapshot]) expect(read).not.toHaveBeenCalled();
  });

  it('委派默认通知抛错仍回传已提交的业务值，不重复或改用其他通知', async () => {
    const { request, deps, notify } = await serve();
    const changed = vi.fn(() => { throw new Error('PRIVATE'); });
    deps.onDelegateDefaultChanged = changed;
    const choice = { group: key.family, accountId: key.id };
    const url = '/api/delegate-default-account';
    const saved = await request(url + opt, choice);
    expect(saved).toMatchObject({ status: 200, json: {
      revision: db.revision, value: { ok: true, ...choice, defaultAccounts: { claude: key.id } },
    } });
    expect(changed.mock.calls).toEqual([['claude']]);
    expect(notify).not.toHaveBeenCalled();
    delete deps.onDelegateDefaultChanged;
    notify.mockImplementationOnce(() => { throw new Error('PRIVATE'); });
    expect(await request(url, { group: 'claude', accountId: null })).toEqual({
      status: 200, json: { ok: true, group: 'claude', accountId: null, defaultAccounts: {} },
    });
    expect(notify).toHaveBeenCalledOnce();
  });

  it('展示组按族校验，组删除和取消归组同帧，重复设置不产生提交', async () => {
    const { request, list, fullRead } = await serve();
    const create = { op: 'create', family: key.family, name: '  开发  ' };
    for (const body of [{ ...create, groupId: 'bad' }, { ...create, name: ' ' }, { ...create, name: 'a'.repeat(65) },
      { ...create, name: 'bad\n' }, { ...create, op: 'rename', groupId: '../bad' }, { op: 'set', ...key }]) {
      expect((await request(group, body)).status).toBe(400);
    }
    const result = await request(group, create);
    expect(result.status).toBe(200);
    const { groupId } = (result.json.delta as AccountDelta).displayGroupUpserts![0];
    const ref = { family: key.family, groupId };
    expect(db.displayGroup(key.family, groupId)?.name).toBe('开发');
    const before = db.revision;
    for (const op of ['rename', 'delete', 'set']) {
      const extra = op === 'rename' ? { name: 'x' } : op === 'set' ? { id: key.id } : {};
      expect((await request(group, { op, family: other.family, groupId, ...extra })).status).toBe(404);
    }
    expect((await request(group, { op: 'set', ...ref, id: 'gone' })).status).toBe(404);
    expect(db.revision).toBe(before);
    expect((await request(group, { op: 'rename', ...ref, name: '新名' })).status).toBe(200);
    expect(db.displayGroup(key.family, groupId)?.name).toBe('新名');
    const set = { op: 'set', ...key, groupId };
    expect((await request(group, set)).status).toBe(200);
    expect((await request(group, set)).json).toEqual({ revision: db.revision, delta: null });
    expect((await request(group, { ...set, groupId: null })).status).toBe(200);
    expect(db.get(key)?.displayGroup).toBeUndefined();
    await request(group, set);
    const since = db.revision;
    expect((await request(group, { op: 'delete', ...ref })).json).toMatchObject({
      revision: since + 1, delta: { baseRevision: since, displayGroupRemovals: [ref], upserts: [{ ...key, displayGroupId: null }] },
    });
    expect((await request(group, set)).status).toBe(404);
    expect(list).not.toHaveBeenCalled();
    expect(fullRead).not.toHaveBeenCalled();
  });

  it('展示组预检后发生并发删除，重命名不会把组重建', async () => {
    const { request } = await serve();
    const family = key.family;
    const groupId = 'old';
    db.write([{ op: 'displayGroup', value: { family, id: groupId, name: '原名', position: 1 } }]);
    const existing = db.displayGroup(family, groupId);
    vi.spyOn(db, 'displayGroup').mockImplementationOnce(() => {
      db.write([{ op: 'deleteGroup', family, id: groupId }]);
      return existing;
    });
    expect((await request(group, { op: 'rename', family, groupId, name: '新名' })).status).toBe(409);
    expect(db.displayGroup(family, groupId)).toBeUndefined();
  });

  it('purge 只接收明确确认的墓碑，受保护时不回显服务异常', async () => {
    const { request, service } = await serve();
    const valid = { ...key, confirm: 'purge' };
    for (const body of [key, { ...valid, force: false }, { ...valid, id: 'default' }, { ...valid, dir: 'x' }]) {
      expect((await request(purge, body)).status).toBe(400);
    }
    expect((await request(purge, valid)).status).toBe(409);
    expect(service.purge).not.toHaveBeenCalled();
    db.write([{ op: 'remove', key, at: 1 }]);
    expect((await request(refresh, key)).status).toBe(404);
    expect((await request(group, { op: 'set', ...key, groupId: null })).status).toBe(404);
    service.purge.mockRejectedValueOnce(new Error('PRIVATE'));
    expect(await request(purge, valid)).toEqual({ status: 409, json: { error: '账号暂不可清理' } });
    expect((await request(purge, valid)).json).toMatchObject({ delta: { removedRemovals: [key] } });
    expect(service.purge).toHaveBeenCalledWith(valid);
    expect(db.get(other)).toBeDefined();
  });
});

describe('继续登录', () => {
  const url = '/api/accounts/current-login';
  const waiting = { loginId: 'job1', status: 'waiting', url: 'https://login.test/next', accountId: key.id, error: null } as const;

  it('按族只读当前登录，拒绝非界面授权和多余查询参数', async () => {
    const { request, deps, list, service, manager } = await serve();
    const path = url + '?family=claude';
    const denied: Record<string, string>[] = [
      { 'x-cosyee-token': '' }, { 'x-cosyee-agent-token': 'agent' }, { origin: 'https://invalid.test' },
    ];
    for (const headers of denied) {
      expect((await request(path, undefined, headers)).status).toBe(403);
    }
    for (const suffix of ['', '?family=api', '?family=kiro', '?family=pi&family=pi', '?family=codex&refresh=1']) {
      expect((await request(url + suffix)).status).toBe(400);
    }
    expect(manager.currentLogin).not.toHaveBeenCalled();
    const get = vi.spyOn(db, 'get');
    for (const [family, field] of [
      ['claude', 'accounts'], ['agy', 'agyAccounts'], ['codex', 'codexAccounts'],
      ['codebuddy', 'codebuddyAccounts'], ['dsh', 'dshAccounts'], ['pi', 'piAccounts'],
    ] as const) {
      const currentLogin = vi.fn(() => ({ ...waiting, loginId: family }));
      Object.assign(deps, { [field]: { currentLogin, list } });
      expect(await request(url + '?family=' + family)).toEqual({ status: 200, json: { ...waiting, loginId: family } });
      expect(currentLogin).toHaveBeenCalledOnce();
    }
    expect(manager.currentLogin).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
    expect(service.snapshot).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
  });

  it('只给未完成进度，Pi 提示和选项逐层筛选，异常不回显', async () => {
    const { request, manager } = await serve();
    const path = url + '?family=pi';
    const { currentLogin } = manager;
    expect(await request(path)).toEqual({ status: 200, json: null });
    for (const status of ['done', 'failed'] as const) {
      currentLogin.mockReturnValueOnce({ ...waiting, status });
      expect(await request(path)).toEqual({ status: 200, json: null });
    }
    const option = { id: 'one', label: '一' };
    const prompt = { id: 'p1', kind: 'select', message: '请选择' } as const;
    const details = { ...waiting, provider: 'demo', userCode: 'TEST', progress: '等待选择' };
    const raw = { ...details, dir: 'PRIVATE', error: 'PRIVATE', prompt: { ...prompt, value: 'PRIVATE',
      options: [{ ...option, secret: 'PRIVATE' }] } };
    currentLogin.mockReturnValueOnce(raw);
    expect((await request(path)).json).toEqual({ ...details, prompt: { ...prompt, options: [option] } });
    const codex = { ...waiting, status: 'starting', method: 'deviceAuth', userCode: 'TEST' } as const;
    currentLogin.mockReturnValueOnce(codex);
    expect((await request(url + '?family=codex')).json).toEqual(codex);
    currentLogin.mockImplementationOnce(() => { throw new Error('PRIVATE'); });
    expect(await request(path)).toEqual({ status: 503, json: { error: '暂时无法读取登录进度' } });
  });
});

describe('兼容旧账号写接口', () => {
  it('旧 API 账号编辑省略地址时原样交给管理器，新建必须显式提供地址', async () => {
    const { request, manager, list } = await serve();
    for (const [url, call] of [
      ['/api/accounts/api/models', manager.modelList], ['/api/accounts/api', manager.saveApi],
    ] as const) {
      for (const body of [{}, { id: '' }, { id: 'default' }, { id: '../bad' }, { id: key.id, baseUrl: null }, { baseUrl: 1 }]) {
        expect((await request(url, body)).status).toBe(400);
      }
      expect(call).not.toHaveBeenCalled();
      for (const body of [{ id: key.id }, { id: key.id, apiKey: 'test-key' }]) {
        expect((await request(url, body)).status).toBe(200);
        const input = call.mock.calls.at(-1)![0];
        expect(input).toMatchObject(body);
        expect(input).not.toHaveProperty('baseUrl');
      }
      for (const baseUrl of ['', 'https://example.test/custom/v1']) {
        const body = { baseUrl, apiKey: 'test-key' };
        expect((await request(url, body)).status).toBe(200);
        expect(call.mock.calls.at(-1)![0]).toMatchObject(body);
      }
    }
    expect(list).not.toHaveBeenCalled();
  });

  it('真实管理器按原地址的完整路径拉模型并保存，HTTP 响应不带路径或密钥', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'account-http-api-'));
    const store = new StateStore(path.join(root, 'state.json'), { groupsFile: null, defaultDirs: {} });
    try {
      await store.load();
      const { request, deps } = await serve(store);
      const id = 'edit01';
      const dir = path.join(root, id);
      const origin = 'https://example.test';
      const baseUrl = origin + '/private-path/v1';
      writeApiConfig(dir, { baseUrl, apiKey: 'fake-old', authType: 'apiKey' });
      db.write([{ op: 'add', family: 'claude', account: { id, dir, label: '', createdAt: 1 },
        api: { kind: 'api', origin, authType: 'apiKey' } }]);
      deps.accounts = new Accounts({ store, running: () => 0, stop: async () => {}, onChanged: () => {} });
      const provider = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ models: ['demo'] }));
      for (const body of [{ id }, { id, apiKey: 'fake-new' }]) {
        expect(await request('/api/accounts/api/models', body)).toEqual({
          status: 200, json: { url: origin, models: ['demo'] },
        });
        expect(provider.mock.calls.at(-1)?.[0]).toBe(baseUrl + '/models');
      }
      expect(await request('/api/accounts/api', { id, apiKey: 'fake-new' })).toEqual({ status: 200, json: { ok: true, id } });
      expect(readApiConfig(dir)).toMatchObject({ baseUrl, apiKey: 'fake-new' });
      expect((await request('/api/accounts/api/models', { id, baseUrl: '' })).status).toBe(400);
      expect(provider).toHaveBeenCalledTimes(2);
    } finally {
      store.closeAccounts();
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it('已加载的 StateStore 同步单行提交，重开后仍保留面板、上限、委派默认和历史绑定', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'account-http-'));
    const file = path.join(dir, 'state.json');
    const store = new StateStore(file, { groupsFile: null, defaultDirs: {} });
    try {
      await store.load();
      const { request } = await serve(store);
      const sid = '55555555-5555-4555-8555-555555555555';
      store.state.accounts.sessions[sid] = key.id;
      store.save();
      await store.idle();
      expect((await request('/api/quota-panel-account', { ...key, shown: false })).status).toBe(200);
      expect((await request('/api/account-max-runs', { ...key, maxRuns: 3 })).status).toBe(200);
      const choice = { group: key.family, accountId: key.id };
      expect((await request('/api/delegate-default-account' + opt, choice)).json).toMatchObject({
        value: { ok: true, ...choice, defaultAccounts: { claude: key.id } },
      });
      store.closeAccounts();
      const next = new StateStore(file);
      try {
        await next.load();
        expect(next.accountDb.get(key)).toMatchObject({ shown: false, maxRuns: 3 });
        expect(next.getDelegateDefaultAccounts()).toEqual({ claude: key.id });
        expect(next.state.accounts.sessions[sid]).toBe(key.id);
      } finally {
        next.closeAccounts();
      }
    } finally {
      store.closeAccounts();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it('保持旧回执，增量模式保留业务结果并去掉整表', async () => {
    const { request, service } = await serve();
    const label = { id: key.id, label: '一' };
    expect((await request('/api/accounts/label', label)).json).toEqual({ ok: true });
    expect(service.result).not.toHaveBeenCalled();
    const since = db.revision;
    expect((await request('/api/accounts/label' + opt, { ...label, label: '二' })).json).toMatchObject({
      value: { ok: true }, revision: since + 1, delta: { baseRevision: since, upserts: [{ ...key, label: '二' }] },
    });
    const same = { revision: db.revision, delta: null };
    expect((await request('/api/accounts/api' + opt, { id: key.id, label: '二' })).json).toEqual({ ...same, value: { ok: true, id: 'resolved' } });
    expect((await request('/api/dsh-accounts/login' + opt, { accountId: key.id })).json).toEqual({
      ...same, value: { status: 'done', accountId: 'existing' },
    });
    const probe = { id: key.id, enabled: true };
    expect((await request('/api/accounts/reset-probe', probe)).json).toEqual({ list: [{ id: 'private' }] });
    expect((await request('/api/accounts/reset-probe' + opt, probe)).json).toEqual({ ...same, value: { ok: true } });
  });

  it.each(['accounts', 'agy-accounts', 'codex-accounts'])('%s 列表、开关和立即探测隔离内部诊断，增量开关不取列表', async prefix => {
    const { request, manager, service, fullRead } = await serve();
    const url = '/api/' + prefix;
    const claude = prefix === 'accounts';
    const agy = prefix === 'agy-accounts';
    const id = key.id;
    const marker = 'synthetic-probe-detail';
    const internal = 'https://example.invalid/internal';
    const lastTest = { at: 101, ok: false, ms: 9, model: 'gemini-4-hydrogen-low' };
    const lastRun = { at: 102, ok: false, window: 'weekly', resetsAt: 801 };
    const status = { enabled: true, state: agy ? 'checking' : 'sending', window: 'weekly', nextAt: 200, checks: 2 };
    const rawTest = { ...lastTest, error: marker, internal };
    const rawStatus = {
      ...status, warning: marker, internal, lastTest: rawTest, lastRun: { ...lastRun, error: marker, internal },
    };
    const safeTest = { ...lastTest, error: '连通性测试失败' };
    const safeStatus = {
      ...status, warning: '重置探测失败', lastTest: safeTest, lastRun: { ...lastRun, error: '重置探测失败' },
    };
    const login = { status: 'waiting', loginId: 'synthetic', accountId: id, url: null, error: null };
    const fields = claude ? { subagent: { claude: id }, duplicateKinds: { claude: 1 } } : { installed: true };
    const entry = {
      id, label: '测试', plan: null, active: true, isDefault: false, loggedIn: true, showInQuota: true,
      ...(claude ? { name: '合成账号' } : { running: 1, email: null, quota: null }),
    };
    const source = {
      ...fields, login: { ...login, internal }, duplicates: 1, internal,
      list: [{ ...entry, internal, resetProbe: rawStatus, ...(!agy && { lastTest: rawTest }) }],
    };
    const original = structuredClone(source);
    expect(JSON.stringify(source).split(marker).length - 1).toBe(agy ? 3 : 4);
    const expected = {
      ...fields, login, duplicates: 1,
      list: [{ ...entry, resetProbe: safeStatus, ...(!agy && { lastTest: safeTest }) }],
    };
    const read = vi.fn(() => source);
    const receipt = () => ({ ...fields, login, duplicates: 1, get list() { return read().list; } });
    const list = vi.fn(() => source);
    Object.assign(manager, {
      list, listAsync: list, setResetProbe: receipt, setSubagentClaude: receipt, runResetProbe: () => rawStatus,
    });
    const same = { revision: db.revision, delta: null };
    const body = { id, enabled: true };
    expect(await request(url)).toEqual({ status: 200, json: expected });
    expect(list).toHaveBeenCalledOnce();
    for (const path of claude ? ['/reset-probe', '/subagent'] : ['/reset-probe']) {
      read.mockClear();
      expect(await request(url + path + opt, body)).toEqual({ status: 200, json: { ...same, value: { ok: true } } });
      expect(read).not.toHaveBeenCalled();
      expect(await request(url + path, body)).toEqual({ status: 200, json: expected });
      expect(read).toHaveBeenCalledOnce();
    }
    expect(await request(url + '/reset-probe/run', { id })).toEqual({ status: 200, json: safeStatus });
    expect(await request(url + '/reset-probe/run' + opt, { id })).toEqual({
      status: 200, json: { ...same, value: safeStatus },
    });
    expect(source).toEqual(original);
    expect(list).toHaveBeenCalledOnce();
    expect(service.snapshot).not.toHaveBeenCalled();
    expect(fullRead).not.toHaveBeenCalled();
  });

  it.each(['accounts', 'agy-accounts', 'codex-accounts'])('%s 手动测试仅返回公开诊断和合法模型，保留成功回包', async prefix => {
    const { request, manager, list, service, fullRead } = await serve();
    const url = '/api/' + prefix + '/test';
    const body = { id: key.id };
    const internal = 'https://example.invalid/private/test';
    const quota = { at: 123, groups: [{ name: 'Gemini', buckets: [
      { window: '5h', percent: 7, severity: 'normal', resetsAt: null },
    ] }] };
    const extra = prefix === 'agy-accounts' ? { quota } : {};
    const failed = { ok: false, model: internal, ms: 4, error: '请求失败：' + internal, reply: internal };
    const safe = { ok: false, model: '', ms: 4, error: '连通性测试失败', reply: '连通性测试失败', ...extra };
    const success = { ok: true, model: 'provider/model:tag', ms: 8, reply: 'OK', ...extra };
    const testAccount = vi.fn().mockResolvedValue({ ...failed, quota: { ...quota, internal }, internal });
    Object.assign(manager, { testAccount });
    expect(await request(url, body)).toEqual({ status: 200, json: safe });
    expect(await request(url + opt, body)).toEqual({
      status: 200, json: { value: safe, revision: db.revision, delta: null },
    });
    testAccount.mockResolvedValue({ ...success, internal });
    expect(await request(url, body)).toEqual({ status: 200, json: success });
    expect(testAccount).toHaveBeenCalledTimes(3);
    expect(list).not.toHaveBeenCalled();
    expect(service.snapshot).not.toHaveBeenCalled();
    expect(fullRead).not.toHaveBeenCalled();
  });

  describe('GET /api/kiro?loginOnly=1', () => {
    const url = '/api/kiro?loginOnly=1';
    const imports = { kiroIde: true, kiroCli: false };
    const form = { login: null, enabled: true, installed: false, imports, job: null };

    it('同时指定 loginOnly 和 place 时续接虚拟机登录', async () => {
      const { request, deps } = await serve();
      const loginStatus = vi.fn(() => form);
      Object.assign(deps, { kiro: { loginStatus } });
      expect((await request(`${url}&place=vm`)).status).toBe(200);
      expect(loginStatus).toHaveBeenCalledWith('vm');
      expect((await request(`${url}&place=vm&place=host`)).status).toBe(400);
    });

    it.each(['starting', 'waiting'] as const)('续接 %s 只投影当前任务，不看表单、组件、统计或账号', async status => {
      const { request, deps, service, list, fullRead } = await serve();
      const forbidden = vi.fn(() => { throw new Error('不应读取'); });
      const deviceUrl = 'https://example.invalid/device';
      const readUrl = vi.fn().mockReturnValueOnce(deviceUrl).mockReturnValue({ internal: 'synthetic' });
      const raw = Object.freeze({
        loginId: 'pending-test', status, accountId: key.id, get url() { return readUrl(); },
        userCode: 'DEMO', error: 'synthetic-error', internal: 'synthetic',
      });
      const loginStatus = vi.fn(() => ({
        login: raw, get imports() { return forbidden(); }, get job() { return forbidden(); },
        get installed() { return forbidden(); }, get enabled() { return forbidden(); },
      }));
      Object.assign(deps, {
        kiro: { loginStatus, status: forbidden, serviceStatus: forbidden, getLogin: forbidden },
        components: { peekJobState: forbidden, status: forbidden },
      });
      expect(await request(url)).toEqual({ status: 200, json: { login: {
        loginId: raw.loginId, status, accountId: key.id, error: null,
        url: status === 'waiting' ? deviceUrl : null, userCode: status === 'waiting' ? raw.userCode : null,
      } } });
      expect(readUrl).toHaveBeenCalledTimes(status === 'waiting' ? 1 : 0);
      expect(service.snapshot).not.toHaveBeenCalled();
      const snapshot = await request('/api/accounts/snapshot');
      expect(snapshot.status).toBe(200);
      expect(JSON.stringify(snapshot)).not.toContain(raw.loginId);
      expect(loginStatus).toHaveBeenCalledOnce();
      for (const spy of [forbidden, list, fullRead]) expect(spy).not.toHaveBeenCalled();
    });

    it('无待续接任务时仅取安装与导入标记，组件只读 kiro 的内存任务，缺失时保留构建状态', async () => {
      const { request, deps, list, fullRead } = await serve();
      const forbidden = vi.fn(() => { throw new Error('不应读取'); });
      const rawForm = {
        ...form, imports: { ...imports, internal: 'synthetic', toJSON: forbidden },
        service: 'synthetic', error: 'synthetic', toJSON: forbidden,
      };
      const loginStatus = vi.fn().mockReturnValue(rawForm);
      Object.assign(deps, { kiro: { loginStatus, status: forbidden } });
      expect(await request(url)).toEqual({ status: 200, json: form });
      const installed = { ...form, installed: true, enabled: false, job: 'failed' };
      loginStatus.mockReturnValue(installed);
      expect(await request(url)).toEqual({ status: 200, json: installed });
      const peekJobState = vi.fn().mockReturnValueOnce('running').mockReturnValueOnce(null).mockReturnValueOnce('failed');
      Object.assign(deps, { components: { peekJobState, status: forbidden } });
      expect(await request(url)).toEqual({ status: 200, json: { ...installed, job: 'running' } });
      expect(await request(url)).toEqual({ status: 200, json: installed });
      loginStatus.mockReturnValue(rawForm);
      expect(await request(url)).toEqual({ status: 200, json: { ...form, job: 'failed' } });
      expect(loginStatus).toHaveBeenCalledTimes(5);
      expect(peekJobState.mock.calls).toEqual([['kiro'], ['kiro'], ['kiro']]);
      for (const spy of [forbidden, list, fullRead]) expect(spy).not.toHaveBeenCalled();
    });

    it('拒绝终态进度、非法字段和任务原文，来源异常只保留状态码', async () => {
      const { request, deps } = await serve();
      const status = vi.fn();
      const loginStatus = vi.fn();
      const peekJobState = vi.fn().mockReturnValue(null);
      Object.assign(deps, { kiro: { loginStatus, status }, components: { peekJobState } });
      const failure = { status: 500, json: { error: '无法读取 Kiro 登录状态' } };
      for (const terminal of ['done', 'failed']) {
        loginStatus.mockReturnValueOnce({ login: {
          loginId: 'expired', status: terminal, error: 'synthetic', accountId: key.id,
          url: 'https://example.invalid/expired', userCode: 'OLD',
        } });
        expect(await request(url)).toEqual(failure);
      }
      expect(peekJobState).not.toHaveBeenCalled();
      for (const invalid of [
        { enabled: 'synthetic' }, { installed: 1 }, { imports: { ...imports, kiroCli: 'synthetic' } },
        { imports: { ...imports, kiroIde: {} } }, { job: { state: 'failed', error: 'synthetic' } },
      ]) {
        loginStatus.mockReturnValueOnce({ ...form, ...invalid });
        expect(await request(url)).toEqual(failure);
      }
      loginStatus.mockReturnValue(form);
      peekJobState.mockReturnValueOnce({ state: 'running', error: 'synthetic' });
      expect(await request(url)).toEqual(failure);
      peekJobState.mockImplementationOnce(() => { throw new Error('synthetic'); });
      expect(await request(url)).toEqual(failure);
      loginStatus.mockImplementationOnce(() => { throw new HttpError(502, 'synthetic'); });
      expect(await request(url)).toEqual({ ...failure, status: 502 });
      expect(status).not.toHaveBeenCalled();
    });

    it('鉴权、Host、Origin 和参数先于读取，缺依赖不降级到旧状态，无参数保持旧回包', async () => {
      const { request, deps } = await serve();
      expect((await request(url)).status).toBe(404);
      const legacy = {
        service: { enabled: true, accounts: 2, running: 1, failed: 0, busySessions: 1, outdated: 0, usable: 1 },
        imports, login: null,
      };
      const status = vi.fn(() => legacy);
      Object.assign(deps, { kiro: { status } });
      expect((await request(url)).status).toBe(503);
      const loginStatus = vi.fn(() => form);
      const peekJobState = vi.fn();
      Object.assign(deps, { kiro: { status, loginStatus }, components: { peekJobState } });
      for (const query of ['loginOnly', 'loginOnly=', 'loginOnly=0', 'loginOnly=true', 'loginOnly=01',
        'loginOnly=1&loginOnly=1', 'loginOnly=1&extra=1', 'refresh=1&loginOnly=1']) {
        expect((await request('/api/kiro?' + query)).status).toBe(400);
      }
      expect((await request(url, undefined, { 'x-cosyee-token': '' })).status).toBe(403);
      expect((await request(url, undefined, { 'x-cosyee-agent-token': 'agent' })).status).toBe(403);
      expect((await request(url, undefined, { origin: 'https://example.invalid' })).status).toBe(403);
      for (const path of [url, '/api/kiro', '/api/kiro?turn=1']) {
        const hostStatus = await new Promise<number | undefined>((resolve, reject) => {
          http.get({
            hostname: '127.0.0.1', port: deps.port(), path,
            headers: { host: 'example.invalid', 'x-cosyee-token': token },
          }, res => { res.resume(); resolve(res.statusCode); }).on('error', reject);
        });
        expect(hostStatus).toBe(403);
      }
      expect(status).not.toHaveBeenCalled();
      expect(await request('/api/kiro')).toEqual({ status: 200, json: legacy });
      expect(status).toHaveBeenCalledOnce();
      expect(loginStatus).not.toHaveBeenCalled();
      expect(peekJobState).not.toHaveBeenCalled();
    });

    it('未指定 loginOnly 时无关查询与无参请求使用同一鉴权和旧状态白名单', async () => {
      const { request, deps, list, fullRead } = await serve();
      const service = { enabled: true, accounts: 2, running: 1, failed: 0, busySessions: 1, outdated: 0, usable: 1 };
      const login = { loginId: 'old', status: 'failed', accountId: key.id, url: null, error: 'Kiro 登录失败' };
      const status = vi.fn(() => ({
        service: { ...service, internal: 'synthetic' }, imports: { ...imports, internal: 'synthetic' },
        login: { ...login, error: 'synthetic', internal: 'synthetic' }, internal: 'synthetic',
      }));
      const loginStatus = vi.fn(() => form);
      const peekJobState = vi.fn();
      Object.assign(deps, { kiro: { status, loginStatus }, components: { peekJobState } });
      const expected = { status: 200, json: { service, imports, login } };
      for (const query of ['', '?turn=1', '?refresh=1', '?cached=1', '?loginonly=1', '?turn=1&cached=1']) {
        const path = '/api/kiro' + query;
        status.mockClear();
        expect((await request(path, undefined, { 'x-cosyee-token': '' })).status).toBe(403);
        expect((await request(path, undefined, { origin: 'https://example.invalid' })).status).toBe(403);
        expect(status).not.toHaveBeenCalled();
        expect(await request(path)).toEqual(expected);
        expect(status).toHaveBeenCalledOnce();
        expect(await request(path, undefined, { 'x-cosyee-agent-token': 'agent' })).toEqual(expected);
        expect(status).toHaveBeenCalledTimes(2);
      }
      for (const spy of [loginStatus, peekJobState, list, fullRead]) expect(spy).not.toHaveBeenCalled();
    });
  });

  it('Kiro 状态、进度和两种发起回执都隔离失败原文，不改内部任务或触发其他读取', async () => {
    const { request, deps, service, list, fullRead } = await serve();
    const marker = 'synthetic-upstream-detail';
    const failed = {
      loginId: 'job001', status: 'failed', accountId: key.id, url: null, userCode: null, error: 'Kiro 登录失败',
    } as const;
    const raw = Object.freeze({
      ...failed, error: '已取消\n' + marker, url: 'https://example.invalid/' + marker, userCode: marker, internal: marker,
    });
    const counts = { enabled: true, accounts: 1, running: 1, failed: 0, busySessions: 0, outdated: 0, usable: 1 };
    const imports = { kiroIde: true, kiroCli: false };
    const status = vi.fn(() => ({
      service: { ...counts, internal: marker }, imports: { ...imports, internal: marker }, login: raw, internal: marker,
    }));
    const getLogin = vi.fn((_id: string) => raw);
    const startLogin = vi.fn(() => raw);
    Object.assign(deps, { kiro: { status, getLogin, startLogin } });
    expect(await request('/api/kiro')).toEqual({
      status: 200, json: { service: counts, imports, login: failed },
    });
    expect(await request('/api/kiro/login/job001')).toEqual({ status: 200, json: failed });
    const body = { method: 'builderId', accountId: key.id };
    expect(await request('/api/kiro/login', body)).toEqual({ status: 200, json: failed });
    expect(await request('/api/kiro/login' + opt, body)).toEqual({
      status: 200, json: { value: failed, revision: db.revision, delta: null },
    });
    expect(raw.error).toContain(marker);
    expect(service.snapshot).not.toHaveBeenCalled();
    expect(service.result).toHaveBeenCalledOnce();
    const snapshot = await request('/api/accounts/snapshot');
    expect(snapshot.status).toBe(200);
    expect(JSON.stringify(snapshot)).not.toContain(marker);
    expect(JSON.stringify(snapshot)).not.toContain(raw.loginId);
    expect(status).toHaveBeenCalledOnce();
    expect(getLogin.mock.calls).toEqual([['job001']]);
    expect(startLogin).toHaveBeenCalledTimes(2);
    expect(list).not.toHaveBeenCalled();
    expect(fullRead).not.toHaveBeenCalled();
  });

  it('Kiro 授权等待保留公开链接、短码与目标，开始、完成、取消与空状态保持旧协议', async () => {
    const { request, deps, list } = await serve();
    const starting: AccountLogin = {
      loginId: 'job002', status: 'starting', accountId: key.id, url: null, userCode: null, error: null,
    };
    const waiting: AccountLogin = {
      ...starting, status: 'waiting', url: 'https://example.invalid/authorize?test=demo', userCode: 'DEMO-CODE',
    };
    const info = {
      service: { enabled: true, accounts: 1, running: 0, failed: 0, busySessions: 0, outdated: 0, usable: 0 },
      imports: { kiroIde: false, kiroCli: true },
    };
    let login: AccountLogin | null = null;
    const startLogin = vi.fn(() => starting);
    const cancelLogin = vi.fn((_id: string) => {});
    Object.assign(deps, { kiro: { status: () => ({ ...info, login }), getLogin: () => login, startLogin, cancelLogin } });
    expect((await request('/api/kiro')).json).toEqual({ ...info, login: null });
    const body = { method: 'builderId', accountId: key.id, label: '演示' };
    expect(await request('/api/kiro/login', body)).toEqual({ status: 200, json: starting });
    expect(startLogin).toHaveBeenCalledWith(expect.objectContaining(body));
    const progress = '/api/kiro/login/job002';
    login = waiting;
    expect((await request('/api/kiro')).json).toEqual({ ...info, login: waiting });
    expect((await request(progress)).json).toEqual(waiting);
    const snapshot = await request('/api/accounts/snapshot');
    expect(snapshot.status).toBe(200);
    for (const detail of [waiting.url, waiting.userCode, waiting.loginId]) {
      expect(JSON.stringify(snapshot)).not.toContain(detail);
    }
    expect(await request(progress + '/cancel', {})).toEqual({ status: 200, json: { ok: true } });
    expect(cancelLogin.mock.calls).toEqual([['job002']]);
    expect(await request(progress + '/cancel' + opt, {})).toEqual({
      status: 200, json: { value: { ok: true }, revision: db.revision, delta: null },
    });
    expect(cancelLogin.mock.calls).toEqual([['job002'], ['job002']]);
    login = { ...starting, status: 'failed', error: '已取消' };
    expect((await request(progress)).json).toEqual(login);
    login = { ...starting, status: 'done' };
    expect((await request(progress)).json).toEqual(login);
    expect(list).not.toHaveBeenCalled();
  });

  it('Kiro 登录诊断精确匹配本地提示，拒绝拼接的上游、路径和堆栈，保留异常状态码', async () => {
    const { request, deps } = await serve();
    const login: AccountLogin = { loginId: 'job003', status: 'failed', accountId: null, url: null, error: null };
    const startLogin = vi.fn(() => login);
    const getLogin = vi.fn(() => login);
    const status = vi.fn();
    const cancelLogin = vi.fn();
    Object.assign(deps, { kiro: { startLogin, getLogin, status, cancelLogin } });
    const url = '/api/kiro/login';
    const progress = url + '/job003';
    for (const message of [
      '登录超时', '已取消', '服务已关闭', '这个 Kiro 账号已经添加过了', '这个 Kiro 账号已经添加过了，原登录状态未改变',
      '凭据已存在，无法确认属于当前账号，原登录状态未改变', 'Kiro API Key 验证失败（HTTP 401）', '用户拒绝了授权',
    ]) {
      login.error = message;
      expect((await request(progress)).json).toEqual(login);
    }
    for (const message of [
      'synthetic', '已取消：synthetic', '这个 Kiro 账号已经添加过了\n    at C:\\mock\\file',
      'Kiro API Key 验证失败（HTTP 401） https://example.invalid/path', '设备码授权失败（HTTP 999）',
    ]) {
      login.error = message;
      expect((await request(progress)).json).toEqual({ ...login, error: 'Kiro 登录失败' });
    }
    for (const [code, message] of [
      [400, '不支持的 Kiro 登录方式'], [400, 'region 格式不合法（如 us-east-1）'],
      [400, 'Kiro API Key 不合法，需以 ksk_ 开头'], [409, '还没有安装 kiro.rs 引擎，请先安装'],
      [409, 'kiro.rs 服务已停止，请在客户端的「本机服务」里启动'], [409, '已有一个 Kiro 登录正在进行'],
      [409, '该账号有 2 个会话正在执行，请等它们结束后再重新登录'],
    ] as const) {
      startLogin.mockImplementationOnce(() => { throw new HttpError(code, message); });
      expect(await request(url, {})).toEqual({ status: code, json: { error: message } });
    }
    getLogin.mockImplementationOnce(() => { throw new HttpError(404, '登录已结束或不存在'); });
    expect(await request(progress)).toEqual({ status: 404, json: { error: '登录已结束或不存在' } });
    const failure = { error: 'Kiro 登录失败' };
    const reject = () => { throw new HttpError(502, '已取消 /synthetic/detail'); };
    startLogin.mockImplementationOnce(reject);
    getLogin.mockImplementationOnce(reject);
    cancelLogin.mockImplementationOnce(reject);
    status.mockImplementationOnce(() => { throw new Error('synthetic'); });
    expect(await request(url + opt, {})).toEqual({ status: 502, json: failure });
    expect(await request(progress)).toEqual({ status: 502, json: failure });
    expect(await request(progress + '/cancel', {})).toEqual({ status: 502, json: failure });
    expect(await request('/api/kiro')).toEqual({ status: 500, json: failure });
  });

  it('Kiro 登录请求在访问来源或执行取消前完成鉴权和增量预检', async () => {
    const { request, deps } = await serve();
    const source = vi.fn(() => { throw new Error('不应读取或变更登录任务'); });
    Object.assign(deps, { kiro: { status: source, getLogin: source, startLogin: source, cancelLogin: source } });
    const denied = { 'x-cosyee-token': '', 'x-cosyee-agent-token': 'agent' };
    for (const url of ['/api/kiro', '/api/kiro/login/job004']) {
      expect((await request(url, undefined, denied)).status).toBe(403);
    }
    for (const url of ['/api/kiro/login', '/api/kiro/login/job004/cancel']) {
      expect((await request(url, {}, denied)).status).toBe(403);
      expect((await request(url, {}, { origin: 'https://example.invalid' })).status).toBe(403);
      expect((await request(url + opt, {}, { 'x-cosyee-agent-token': 'agent' })).status).toBe(403);
    }
    delete deps.accountSnapshots;
    for (const url of ['/api/kiro/login', '/api/kiro/login/job004/cancel']) {
      expect((await request(url + opt, {})).status).toBe(503);
    }
    expect(source).not.toHaveBeenCalled();
  });

  it('Kiro 代理故障只显示固定诊断，旧列表与回执一致，增量及快照不读取旧列表', async () => {
    const { request, manager, service, fullRead } = await serve();
    const id = 'kiro001';
    const models = { alias: { sonnet: { id: 'provider/model:tag', label: '示例', m1: true } }, extra: [{ id: 'demo' }] };
    db.write([{ op: 'add', family: 'claude', account: { id, dir: path.join(os.tmpdir(), id), label: '', createdAt: 1 },
      api: { kind: 'kiro', kiroMethod: 'builderId', models, modelsCustom: true } }]);
    const marker = 'synthetic-kiro-internal';
    const common = {
      method: 'builderId', email: 'demo@example.invalid', proxy: 'failed', credential: 'unknown',
      modelsCustom: true, kirocli: false, kirocliDelegateDefault: true,
    };
    const raw = {
      ...common, error: marker, credentialReason: 'QuotaExceeded ' + marker, kirocliReason: '未安装 Kiro CLI ' + marker,
      models: { ...models, internal: marker, extra: [{ id: 'demo', internal: marker }] },
      internal: marker, lastCredential: { state: 'ok', at: 1 },
    };
    const login = { loginId: 'demo', status: 'waiting', accountId: id, url: null, error: null };
    const read = vi.fn(() => [{ id, loggedIn: true, kiro: raw }]);
    const receipt = () => ({ get list() { return read(); }, login, subagent: { claude: id } });
    Object.assign(manager, { listAsync: receipt, setResetProbe: receipt, setSubagentClaude: receipt });
    const expected = { login, subagent: { claude: id }, list: [{ id, loggedIn: true, kiro: {
      ...common, models, error: 'Kiro 代理服务异常', credentialReason: null, kirocliReason: null,
    } }] };
    expect(await request('/api/accounts')).toEqual({ status: 200, json: expected });
    for (const route of ['/api/accounts/reset-probe', '/api/accounts/subagent']) {
      const body = { id: key.id, enabled: true };
      expect(await request(route, body)).toEqual({ status: 200, json: expected });
      read.mockClear();
      expect(await request(route + opt, body)).toEqual({
        status: 200, json: { value: { ok: true }, revision: db.revision, delta: null },
      });
      expect(read).not.toHaveBeenCalled();
    }
    expect(raw.error).toBe(marker);
    expect(service.snapshot).not.toHaveBeenCalled();
    const snapshot = await request('/api/accounts/snapshot');
    expect(snapshot).toMatchObject({ status: 200, json: { rows: expect.arrayContaining([
      expect.objectContaining({ id, kiro: expect.objectContaining({ method: 'builderId', models }) }),
    ]) } });
    expect(JSON.stringify(snapshot)).not.toContain(marker);
    expect(read).not.toHaveBeenCalled();
    expect(fullRead).not.toHaveBeenCalled();
  });

  it('Kiro 旧列表保留合法凭据、模型与受控 CLI 原因', async () => {
    const { request, manager } = await serve();
    const reasons = [
      '未安装 Kiro CLI', 'Kiro 账号不存在', '不是 Kiro 账号', '旧版独立端口账号：重新登录后才能用于 Kiro CLI',
      '本月额度已用完', 'kiro.rs 里没有这个账号的凭据', '凭据已被 kiro.rs 停用', null,
    ];
    const list = reasons.map((kirocliReason, i) => ({ id: 'kiro' + i, kiro: {
      method: 'apiKey', proxy: 'ready', error: null, kirocliReason, kirocli: i === 4,
      ...(i === 0 ? { credential: 'unknown', lastCredential: { state: 'quota', at: 123 } }
        : { credential: 'disabled', credentialReason: i % 2 ? 'TooManyFailures' : 'QuotaExceeded' }),
      models: { fallback: 'model-1', extra: Array.from({ length: 31 }, (_, n) => ({ id: 'model-' + n, m1: false })) },
    } }));
    Object.assign(manager, { listAsync: () => ({ list, login: null }) });
    expect(await request('/api/accounts')).toEqual({ status: 200, json: { list, login: null } });
  });

  it('Claude 同步列表也脱敏，增量开关保留实际单行观察帧且不生成旧列表', async () => {
    const { request, manager, service, frames, fullRead } = await serve();
    const generation = db.get(key)!.generation;
    const resetProbe = { enabled: true, state: 'warn', window: '5h', warning: 'synthetic-probe-detail' } as const;
    const list = vi.fn(() => [{ id: key.id, resetProbe }]);
    const receipt = { get list() { return list(); }, login: null };
    Object.assign(manager, {
      listAsync: undefined, list: () => receipt,
      setResetProbe: () => {
        db.write([{ op: 'observe', key, generation, value: { at: 1, resetProbe } }]);
        return receipt;
      },
    });
    expect((await request('/api/accounts')).json).toEqual({
      login: null, list: [{ id: key.id, resetProbe: { ...resetProbe, warning: '重置探测失败' } }],
    });
    expect(list).toHaveBeenCalledOnce();
    list.mockClear();
    const since = db.revision;
    const response = await request('/api/accounts/reset-probe' + opt, { id: key.id, enabled: true });
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ baseRevision: since, upserts: [{ ...key, resetProbe: { state: 'warn' } }] });
    expect(response).toEqual({ status: 200, json: { value: { ok: true }, revision: since + 1, delta: frames[0] } });
    expect(JSON.stringify(response)).not.toContain(resetProbe.warning);
    expect(list).not.toHaveBeenCalled();
    expect(service.snapshot).not.toHaveBeenCalled();
    expect(fullRead).not.toHaveBeenCalled();
  });

  it('探测诊断仅精确匹配已知文案，非法状态、路径和额外字段不出站', async () => {
    const { request, manager } = await serve();
    const body = { id: key.id };
    const error = '上游拒绝请求（HTTP 401 authentication_failed）';
    const warning = '周窗口未固定：连续 3 次检测重置时间未固定';
    const test = { ok: false, model: 'claude-haiku-4-5', ms: 9, error };
    const run = { at: 6, ok: true, window: '5h', resetsAt: 9 };
    const raw = {
      enabled: true, state: 'private', window: 'private', checks: -2, nextAt: 'private', warning,
      lastTest: { ...test, at: 5 }, lastRun: { ...run, raw: 'private' },
    };
    const testAccount = vi.fn().mockResolvedValue(test);
    Object.assign(manager, { testAccount, runResetProbe: () => raw });
    expect((await request('/api/accounts/reset-probe/run', body)).json).toEqual({
      enabled: true, state: 'idle', window: '5h', warning, lastTest: raw.lastTest, lastRun: run,
    });
    for (const message of [error, 'Claude 连通性测试失败', '测试超时（60s）', '上游重试超时（HTTP 503）']) {
      testAccount.mockResolvedValue({ ...test, error: message });
      expect((await request('/api/accounts/test', body)).json).toEqual({ ...test, error: message });
    }
    testAccount.mockResolvedValue({ ...test, error: error + ' private', model: 'C:\\private\\file' });
    expect((await request('/api/accounts/test', body)).json).toEqual({ ...test, error: '连通性测试失败', model: '' });
  });

  it('六族移除均禁止强制中断，旧请求仍接受 false 并保留运行保护', async () => {
    const { request, remove } = await serve();
    for (const prefix of ['accounts', 'agy-accounts', 'codebuddy-accounts', 'codex-accounts', 'dsh-accounts', 'pi-accounts']) {
      const url = '/api/' + prefix;
      expect((await request(url + '/remove', { id: key.id, force: true })).status).toBe(400);
      expect((await request(url + '/dedupe' + opt, {})).json).toEqual({
        value: { removed: 1, skipped: 2 }, revision: db.revision, delta: null,
      });
    }
    expect(remove).not.toHaveBeenCalled();
    expect((await request('/api/accounts/remove' + opt, { id: key.id, force: false })).status).toBe(409);
    expect(remove).toHaveBeenCalledWith(key.id);
  });

  it('面板、上限、默认和停用按键写入，无列表或全表读取，限流和通知仍生效', async () => {
    const { request, service, list, fullRead, notify } = await serve();
    Object.assign(service, { accountUsage: mockAccountUsage });
    const panel = '/api/quota-panel-account';
    const runs = '/api/account-max-runs';
    const delegate = '/api/delegate-default-account';
    const disable = '/api/account-disabled';
    const update = vi.spyOn(delegateLimiter, 'updateLimit');
    expect((await request(panel, { ...key, shown: 1 })).status).toBe(400);
    expect((await request(panel, { ...key, id: 'gone', shown: true })).status).toBe(404);
    expect((await request(runs, { ...key, maxRuns: 0 })).status).toBe(400);
    expect((await request(delegate, { group: 'api', accountId: key.id })).status).toBe(404);
    expect((await request(disable, { ...key, id: 'default', disabled: true })).status).toBe(409);
    expect(notify).not.toHaveBeenCalled();
    expect((await request(panel + opt, { ...key, shown: false })).json).toMatchObject({ value: { ok: true }, revision: db.revision });
    expect(db.get(key)?.shown).toBe(false);
    expect(db.get(other)?.shown).toBe(true);
    expect((await request(runs, { ...key, maxRuns: 5 })).json).toEqual({ ok: true });
    expect(db.get(key)?.maxRuns).toBe(5);
    expect(update).toHaveBeenCalledOnce();
    expect((await request(runs + opt, { ...key, maxRuns: null })).status).toBe(200);
    expect(db.get(key)?.maxRuns).toBeUndefined();
    const choice = { group: key.family, accountId: key.id };
    expect((await request(delegate, choice)).json).toEqual({ ok: true, ...choice, defaultAccounts: { claude: key.id } });
    const since = db.revision;
    expect((await request(disable + opt, { ...key, disabled: true })).json).toMatchObject({
      value: { ok: true }, revision: since + 1, delta: { delegateDefaults: { claude: null } },
    });
    expect((await request(delegate, choice)).status).toBe(400);
    expect(notify).toHaveBeenCalledTimes(5);
    expect(list).not.toHaveBeenCalled();
    expect(fullRead).not.toHaveBeenCalled();
    expect(service.snapshot).not.toHaveBeenCalled();
  });
});
