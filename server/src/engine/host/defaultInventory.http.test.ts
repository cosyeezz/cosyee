// 默认清单的真实 HTTP 层联验：createHandler、真实账号库与工作空间；临时目录与环回端口，不启动应用服务。
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ENGINE_ROUTES as routes } from '@cosyee/shared';
import { Accounts, DEFAULT_ID } from '../../accounts/index.js';
import { createHandler, type HttpDeps } from '../../http.js';
import { claudeHome, setActiveConfigDir } from '../../paths.js';
import { StateStore, Workspaces } from '../../workspaces.js';
import { MainSessions } from '../consumers/main.js';
import { createMockFixture } from '../testing/mock-engine.js';
import { configuredClaudeAccount, createDefaultInventory } from './defaultInventory.js';

const spawned = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async importOriginal => {
  const real = await importOriginal<typeof import('node:child_process')>();
  const guard = (name: string) => (...args: unknown[]) => { spawned(name, args[0]); throw Error('不应启动进程'); };
  return { ...real, ...Object.fromEntries(['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']
    .map(name => [name, guard(name)])) };
});

const token = 'ui-token', agentToken = 'agent-token';
const cleanups: (() => unknown)[] = [];
let tmp: string;

const skill = (root: string, name: string, description: string) => {
  const dir = path.join(root, 'skills', name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\ndescription: ${description}\n---\nbody`);
};
const web = { type: 'http', url: 'https://example.invalid' };
const stdio = { command: 'cosyee-missing-command', args: ['--secret'] };

function login(dir: string, uuid: string, config: object) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.credentials.json'),
    JSON.stringify({ claudeAiOauth: { accessToken: 'synthetic', refreshToken: 'synthetic' } }));
  fs.writeFileSync(path.join(dir, '.claude.json'),
    JSON.stringify({ oauthAccount: { accountUuid: uuid, emailAddress: uuid + '@example.invalid' }, ...config }));
}

beforeEach(() => {
  spawned.mockClear();
  tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-default-http-')));
  for (const key of ['HOME', 'USERPROFILE', 'COSYEE_HOME', 'APPDATA', 'LOCALAPPDATA', 'CLAUDE_SECURESTORAGE_CONFIG_DIR']) {
    vi.stubEnv(key, path.join(tmp, key));
  }
  vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(tmp, 'claude'));
  vi.stubEnv('COSYEE_ACCOUNTS_DIR', path.join(tmp, 'accounts'));
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  setActiveConfigDir(null);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

async function setup() {
  // 先完成新装，再写模拟凭据；非空账号根目录不能当作新装。
  const store = new StateStore(path.join(tmp, 'state.json'));
  cleanups.push(async () => { try { await store.idle(); } finally { store.closeAccounts(); } });
  await store.load();
  const [one, two, foreign, plugin] = ['one', 'two', 'foreign', 'plugin'].map(name => {
    const dir = path.join(tmp, name);
    fs.mkdirSync(dir);
    return dir;
  });
  const approve = (...names: string[]) => ({ enabledMcpjsonServers: names });
  login(path.join(tmp, 'claude'), 'default', { mcpServers: { fromDefault: web } });
  const dirs = { first: path.join(tmp, 'accounts', 'first'), second: path.join(tmp, 'accounts', 'second') };
  login(dirs.first, 'first', { mcpServers: { fromFirst: stdio, off: web },
    projects: { [one]: { ...approve('shared', 'onlyOne'), disabledMcpServers: ['off'] }, [two]: approve('onlyTwo') } });
  login(dirs.second, 'second', { mcpServers: { fromSecond: web }, projects: { [one]: approve('shared') } });
  fs.writeFileSync(path.join(one, '.mcp.json'), JSON.stringify({ mcpServers: { shared: web, onlyOne: stdio, unapproved: web } }));
  fs.writeFileSync(path.join(two, '.mcp.json'), JSON.stringify({ mcpServers: { onlyTwo: web } }));
  skill(path.join(one, '.agents'), 'one-skill', 'one');
  skill(path.join(one, '.agents'), 'same', 'project');
  skill(path.join(one, '.agents'), 'off-skill', 'disabled');
  skill(path.join(two, '.agents'), 'two-skill', 'two');
  for (const root of [foreign, path.join(tmp, 'HOME'), path.join(tmp, 'USERPROFILE')]) skill(path.join(root, '.agents'), 'same', 'foreign');
  skill(plugin, 'toolkit', 'trusted');

  for (const [id, dir] of Object.entries(dirs)) {
    store.accountDb.write([{ op: 'add', family: 'claude', account: { id, label: id, dir, createdAt: 1 } }]);
  }
  const accounts = new Accounts({ store, running: () => 0, stop: async () => {}, onChanged: () => {} });
  cleanups.push(() => accounts.dispose());
  const workspaces = new Workspaces(store);
  workspaces.add(one);
  workspaces.add(two);

  const f = createMockFixture();
  const sessions = new MainSessions(f.registry);
  cleanups.push(async () => { await sessions.dispose(); await f.dispose(); });
  await sessions.open({ type: f.type, cwd: f.cwd, sessionId: 'live' });
  const registry = vi.fn(() => f.registry);
  const off: string[] = [];
  const skills: Record<string, 'on' | 'off'> = { 'off-skill': 'off', 'one-skill': 'on' };
  const inventory = createDefaultInventory({
    workspaces: () => workspaces.list().list, pluginDir: () => plugin, disabledTools: () => off,
    skillOverrides: () => skills, recall: true,
    claudeAccount: () => configuredClaudeAccount(store.state.accounts.active, {
      dirFor: id => accounts.dirFor(id), disabled: id => store.isAccountDisabled('claude', id),
    }),
  });
  let port = 0;
  const handler = createHandler({
    port: () => port, version: 'test', webDist: null, store, workspaces, accounts, authToken: token, agentToken,
    sessions: {}, manager: {}, sessionActivity: {}, account: { get: async () => null }, usage: { get: async () => null },
    engineApi: { get registry() { return registry(); }, ownsChat: (id: string) => id === 'live', defaultInventory: inventory },
  } as unknown as HttpDeps);
  const server = http.createServer((req, res) => void handler(req, res));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
  cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));

  const request = async (url: string, init: RequestInit = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${url}`, { ...init,
      headers: { 'x-cosyee-token': token, 'content-type': 'application/json', ...init.headers } });
    const body = await response.json();
    // 联验证据：请求、状态与返回名称。目录换成代号，不含配置内容。
    if (process.env.COSYEE_HTTP_EVIDENCE) {
      const shown = decodeURIComponent(url).replaceAll(tmp, '<tmp>');
      const names = Array.isArray(body) ? body.map((x: { name: string }) => x.name) : body;
      fs.appendFileSync(process.env.COSYEE_HTTP_EVIDENCE,
        JSON.stringify({ test: expect.getState().currentTestName, method: init.method ?? 'GET', url: shown, status: response.status, body: names }) + '\n');
    }
    return { status: response.status, body };
  };
  const list = (kind: 'tools' | 'skills' | 'mcp', cwd: string, type = 'claude', extra: Record<string, string> = {}, init?: RequestInit) =>
    request(`${routes[kind](type)}?${new URLSearchParams({ cwd, ...extra })}`, init);
  const names = async (...args: Parameters<typeof list>) => {
    const { status, body } = await list(...args);
    expect(status, JSON.stringify(body)).toBe(200);
    return body.map((x: { name: string }) => x.name) as string[];
  };
  return { one, two, foreign, dirs, store, accounts, workspaces, registry, off, skills, request, list, names, type: f.type };
}

it('两个工作空间和两个账号各得各的清单，只取账号页的设置，全程不写入、不启动', async () => {
  const s = await setup();
  s.accounts.setDefaultAccount('first');
  await s.store.idle();
  const active = vi.spyOn(s.accounts, 'activeId');
  const save = vi.spyOn(s.store, 'save');
  const write = vi.spyOn(s.store.accountDb, 'write');
  const home = claudeHome();
  const state = fs.readFileSync(path.join(tmp, 'state.json'));
  const statted = vi.spyOn(fs, 'statSync');

  expect(await s.names('mcp', s.one)).toEqual(['fromFirst', 'shared', 'onlyOne']);
  expect(await s.names('mcp', s.two)).toEqual(['fromFirst', 'off', 'onlyTwo']);
  // 只列名称和来源；没有按 PATH 查找命令，也不带命令、参数或地址。
  expect(JSON.stringify((await s.list('mcp', s.one)).body)).not.toMatch(/missing-command|secret|example/);
  expect(statted.mock.calls.some(([file]) => String(file).includes('cosyee-missing-command'))).toBe(false);

  // 同一位置换个写法仍是同一工作空间。
  expect(await s.names('skills', s.one + path.sep)).toEqual(['cosyee:toolkit', 'one-skill', 'same']);
  const skills = (await s.list('skills', s.one)).body;
  expect(skills.find((x: { name: string }) => x.name === 'same').description).toBe('project');
  expect(skills.find((x: { name: string }) => x.name === 'one-skill').mode).toBe('user-invocable-only');
  expect(await s.names('skills', s.two)).toEqual(['cosyee:toolkit', 'two-skill']);
  for (const type of ['codex', 'pi', 'agy']) expect(await s.names('mcp', s.one, type)).toEqual([]);

  expect(active).not.toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  expect(claudeHome()).toBe(home);
  expect(fs.readFileSync(path.join(tmp, 'state.json'))).toEqual(state);
  expect(s.registry).not.toHaveBeenCalled();
  expect(spawned).not.toHaveBeenCalled();

  s.accounts.setDefaultAccount('second');
  expect(await s.names('mcp', s.one)).toEqual(['fromSecond', 'shared']);
});

it('账号设置失效时为空，不换账号；未单独设置表示内置默认账号', async () => {
  const s = await setup();
  const write = vi.spyOn(s.store.accountDb, 'write');
  const quiet = async (expected: string[]) => {
    write.mockClear();
    const save = vi.spyOn(s.store, 'save').mockClear();
    expect(await s.names('mcp', s.one)).toEqual(expected);
    expect(write).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  };
  expect(s.store.state.accounts.active).toBeNull();
  await quiet(['fromDefault']);
  // 账号库不允许停用当前默认账号，这里模拟旧数据或并发留下的停用状态。
  const disabled = new Set<string>();
  vi.spyOn(s.store, 'isAccountDisabled').mockImplementation((family, id) => family === 'claude' && disabled.has(id));
  disabled.add(DEFAULT_ID);
  await quiet([]);
  disabled.clear();

  s.accounts.setDefaultAccount('first');
  await quiet(['fromFirst', 'shared', 'onlyOne']);
  disabled.add('first');
  expect(s.accounts.activeId()).not.toBe('first'); // 新会话会回退，清单不会
  await quiet([]);
  disabled.clear();
  fs.renameSync(s.dirs.first, s.dirs.first + '-moved');
  await quiet([]);
  fs.renameSync(s.dirs.first + '-moved', s.dirs.first);
  await quiet(['fromFirst', 'shared', 'onlyOne']);

  const missing = { dirFor: (id: string) => s.accounts.dirFor(id), disabled: () => false };
  expect(configuredClaudeAccount('removed', missing)).toBeUndefined();
  expect(configuredClaudeAccount('', missing)).toBeUndefined();

  s.accounts.setDefaultAccount(DEFAULT_ID);
  await s.accounts.remove(DEFAULT_ID);
  s.store.accountDb.write([{ op: 'active', family: 'claude', id: null }]);
  expect(s.store.state.accounts.active).toBeNull();
  expect(s.accounts.dirFor(DEFAULT_ID)).toBeUndefined();
  await quiet([]);
  // 账号无关的清单不受影响。
  expect(await s.names('skills', s.one)).toContain('same');
});

it('禁用策略生效，各引擎自带的子代理工具不出现', async () => {
  const s = await setup();
  for (const type of ['claude', 'codex', 'pi', 'agy']) {
    s.off.splice(0);
    const before = await s.names('tools', s.one, type);
    expect(before).toEqual(expect.arrayContaining(['delegate', 'delegate_send', 'CapabilitySearch', 'record_decision']));
    for (const native of ['Agent', 'Task', 'spawn_agent', 'invoke_subagent', 'swarm']) expect(before).not.toContain(native);
    expect(before.some(name => name.startsWith('vault_'))).toBe(false);
    const locked = { claude: 'WebFetch', codex: 'exec_command', pi: 'bash', agy: 'run_command' }[type]!;
    const optional = ['session_send', ...(type === 'claude' ? ['NotebookEdit'] : [])];
    expect(before).toEqual(expect.arrayContaining([locked, ...optional]));
    // 核心原生工具和委派是锁定项，与会话内一样不受停用设置影响。
    s.off.push(locked, 'mcp__cosyee__delegate', ...optional.map(name => name === 'session_send' ? 'mcp__cosyee__' + name : name));
    expect(await s.names('tools', s.one, type)).toEqual(before.filter(name => !optional.includes(name)));
  }
  for (const type of ['codebuddy', 'dsh', 'kirocli']) {
    s.off.splice(0);
    const before = await s.names('tools', s.one, type);
    expect(before).toEqual(expect.arrayContaining(['delegate', 'delegate_send', 'CapabilitySearch', 'record_decision', 'session_send']));
    for (const native of ['Agent', 'Task', 'spawn_agent', 'subagent', 'swarm']) expect(before).not.toContain(native);
    s.off.push('mcp__cosyee__delegate', 'mcp__cosyee__session_send');
    expect(await s.names('tools', s.one, type)).toEqual(before.filter(name => name !== 'session_send'));
  }
  s.skills['cosyee:toolkit'] = 'off';
  expect(await s.names('skills', s.one)).toEqual(['one-skill', 'same']);
  expect(s.registry).not.toHaveBeenCalled();
});

it('链接、硬链接和越界的配置文件不打开目标', async () => {
  const s = await setup();
  s.accounts.setDefaultAccount('first');
  const target = path.join(s.foreign, 'config.json');
  fs.writeFileSync(target, JSON.stringify({ mcpServers: { shared: web, leaked: web }, projects: {} }));
  const opened = vi.spyOn(fs, 'openSync');
  const project = path.join(s.one, '.mcp.json');
  for (const link of [() => fs.symlinkSync(target, project, 'file'), () => fs.linkSync(target, project)]) {
    fs.rmSync(project);
    link();
    expect(await s.names('mcp', s.one)).toEqual(['fromFirst']);
  }
  expect(opened.mock.calls.some(([file]) => [target, project].includes(String(file)))).toBe(false);

  // 此前账号配置是普通文件，正常打开过；换成链接后重新计数。
  const json = path.join(s.dirs.first, '.claude.json');
  fs.rmSync(json);
  opened.mockClear();
  fs.symlinkSync(target, json, 'file');
  expect(await s.names('mcp', s.one)).toEqual([]);
  expect(opened.mock.calls.some(([file]) => [target, project, json].includes(String(file)))).toBe(false);

  // 已授权的目录后来被换成链接，不能借此读到别处。
  fs.renameSync(s.two, s.two + '-moved');
  fs.symlinkSync(s.foreign, s.two, process.platform === 'win32' ? 'junction' : 'dir');
  await linked(s, s.two);
  fs.unlinkSync(s.two);
  for (const kind of ['tools', 'skills', 'mcp'] as const) {
    const { status, body } = await s.list(kind, s.two);
    expect(status).toBe(400);
    expect(body.error.message).toBe('工作空间目录不存在或无法访问');
  }
});

/** 工具清单不读目录，照常列出；技能和 MCP 说明拒绝原因，且没有打开链接目标里的文件。 */
async function linked(s: Awaited<ReturnType<typeof setup>>, cwd: string) {
  expect(await s.names('tools', cwd)).toEqual(await s.names('tools', s.one));
  const opened = vi.spyOn(fs, 'openSync').mockClear();
  for (const kind of ['skills', 'mcp'] as const) {
    const { status, body } = await s.list(kind, cwd);
    expect(status).toBe(400);
    expect(body.error.message).toBe('工作空间路径经过目录链接，为安全不读取其中的技能和 MCP');
  }
  expect(opened).not.toHaveBeenCalled();
  expect(s.registry).not.toHaveBeenCalled();
  expect(spawned).not.toHaveBeenCalled();
}

it('上级目录是链接的工作空间同样只列工具', async () => {
  const s = await setup();
  const real = path.join(tmp, 'real-parent'), link = path.join(tmp, 'link-parent');
  skill(path.join(real, 'ws', '.agents'), 'hidden', 'behind link');
  fs.symlinkSync(real, link, process.platform === 'win32' ? 'junction' : 'dir');
  const cwd = path.join(link, 'ws');
  s.workspaces.add(cwd);
  await linked(s, cwd);
  // 真实路径没有单独加入列表，不因链接指向它而获得授权。
  expect((await s.list('tools', path.join(real, 'ws'))).status).toBe(403);
});

it('越权范围、错误参数和代理令牌均被拒绝，且不启动引擎', async () => {
  const s = await setup();
  for (const kind of ['tools', 'skills', 'mcp'] as const) {
    for (const cwd of [s.foreign, path.join(s.one, '..', 'foreign'), path.join(s.one, '.agents'), tmp]) {
      expect((await s.list(kind, cwd)).status).toBe(403);
    }
    for (const cwd of ['', ' ', 'one', '.']) expect((await s.list(kind, cwd)).status).toBe(400);
    expect((await s.request(routes[kind]('claude'))).status).toBe(400);
    expect((await s.list(kind, s.one, 'claude', { accountId: 'second' })).status).toBe(400);
    expect((await s.list(kind, s.one, 'claude', { machine: 'other' })).status).toBe(422);
    expect((await s.list(kind, s.one, 'claude', { machine: 'local' })).status).toBe(200);
    for (const type of ['codebuddy', 'dsh', 'kirocli']) expect((await s.list(kind, s.one, type)).status).toBe(200);
    expect((await s.list(kind, s.one, 'unknown')).status).toBe(422);
    expect((await s.list(kind, s.one, 'claude', {}, { headers: { 'x-cosyee-agent-token': agentToken } })).status).toBe(403);
    expect((await s.list(kind, s.one, 'claude', {}, { headers: { 'x-cosyee-token': 'wrong' } })).status).toBe(403);
    expect((await s.list(kind, s.one, 'claude', {}, { method: 'PUT', body: '{}' })).status).toBe(405);
  }
  s.workspaces.remove(s.one);
  expect((await s.list('skills', s.one)).status).toBe(403);
  expect(s.registry).not.toHaveBeenCalled();
  expect(spawned).not.toHaveBeenCalled();
});

it('带会话的请求走原有校验，失效会话不降级；策略写入不受影响', async () => {
  const s = await setup();
  for (const kind of ['tools', 'skills', 'mcp'] as const) {
    expect((await s.list(kind, s.one, s.type, { sessionId: '' })).status).toBe(400);
    expect((await s.list(kind, s.one, s.type, { sessionId: 'expired' })).status).toBe(404);
    expect((await s.request(`${routes[kind](s.type)}?sessionId=live`)).status).toBe(200);
    // 会话 → 默认 → 会话，互不影响。
    const live = await s.request(`${routes[kind](s.type)}?sessionId=live`);
    expect((await s.list(kind, s.one)).status).toBe(200);
    expect(await s.request(`${routes[kind](s.type)}?sessionId=live`)).toEqual(live);
  }
  const policy = { tools: { disable: ['shell'] } };
  expect(await s.request(routes.policy(s.type), { method: 'PUT', body: JSON.stringify(policy) })).toEqual({ status: 200, body: policy });
  expect((await s.request(routes.policy(s.type))).body).toEqual(policy);
  const session = await s.request(routes.session('live'), { method: 'PATCH', body: JSON.stringify({ resources: policy }) });
  expect(session.status).toBe(200);
});
