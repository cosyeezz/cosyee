import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { EngineContextUsage, ModelEffortMeta, SessionConfig, StopInfo } from '@cosyee/shared';
import { retryPromptText } from '../session/coordinator/retry.js';
import { Manager } from '../claude/manager.js';
import { StopStore } from '../stops.js';
import { DotState } from '../state.js';
import { StateStore } from '../workspaces.js';
import { testSessionPorts, testSessions } from '../session/sessionFixture.js';
import { TranscriptStore } from './kit/transcript.js';
import { SessionStore } from '../session/store.js';
import type { EngineModel } from './types.js';
import { setupFault } from './runtime/ready.js';
import { testDual } from './testing/testDual.js';
import { fakeMainHost, type FakeMainHost } from './testing/fakeMain.js';

vi.mock('../delegate/agy.js', async importOriginal => ({
  ...await importOriginal<typeof import('../delegate/agy.js')>(), resolveAgy: () => 'fake-agy',
}));
vi.mock('../delegate/codex.js', async importOriginal => ({
  ...await importOriginal<typeof import('../delegate/codex.js')>(), resolveCodexInfo: () => ({ execPath: 'fake-codex' }),
}));
vi.mock('../delegate/pi.js', async importOriginal => ({
  ...await importOriginal<typeof import('../delegate/pi.js')>(), resolvePiInfo: () => ({ rawPath: 'fake-pi' }),
}));

const id = '22222222-2222-4222-8222-222222222222';
let root: string;
let stateStore: StateStore;
let sessionStore: SessionStore;
let engines: {
  get: (sid: string) => ReturnType<SessionStore['binding']>;
  set: (sid: string, b: Parameters<SessionStore['bind']>[1]) => void;
  has: (sid: string) => boolean;
};
let manager: Manager;
let host: FakeMainHost;
const codexModels = vi.fn<(account?: string, refresh?: boolean) => Promise<EngineModel[]>>();
const agyModels = vi.fn<() => Promise<{ id: string; name: string }[]>>();
const piModels = vi.fn<(account?: string, refresh?: boolean) => Promise<(EngineModel & ModelEffortMeta)[]>>();
const config = { model: 'gemini-4-neon-low', effort: 'high' } as const;

function makeEnginesAdapter(ss: SessionStore) {
  return {
    get: (sid: string) => ss.binding(sid),
    set: (sid: string, b: Parameters<SessionStore['bind']>[1]) => ss.bind(sid, b),
    has: (sid: string) => ss.hasEngineBinding(sid),
  };
}

function reloadSessionStore() {
  return new SessionStore({ state: stateStore });
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-engine-'));
  vi.stubEnv('COSYEE_HOME', root);
  vi.stubEnv('COSYEE_ACCOUNTS_DIR', path.join(root, 'accounts'));
  vi.stubEnv('COSYEE_SUBAGENT_ACCOUNTS_DIR', path.join(root, 'subagents'));
  vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(root, 'claude'));
  stateStore = new StateStore(path.join(root, 'state.json'));
  sessionStore = new SessionStore({ state: stateStore });
  sessionStore.setConfig(id, { ...config });
  engines = makeEnginesAdapter(sessionStore);
  const dots = new DotState(stateStore);
  agyModels.mockReset().mockResolvedValue([]);
  codexModels.mockReset().mockResolvedValue([]);
  piModels.mockReset().mockResolvedValue([{ id: 'provider/model', name: 'Model' }]);
  host = fakeMainHost();
  manager = new Manager({
    dual: host.dual,
    browserCardDir: root,
    agyModels, codexModels,
    sessionStore, dots, ...testSessionPorts(dots),
    engineAccount: (_engine: string, account = 'a') => ({ id: account, dir: path.join(root, account) }),
    piModels,
  } as never);
});
afterEach(() => {
  vi.unstubAllEnvs();
  if (path.dirname(fs.realpathSync.native(root)) !== fs.realpathSync.native(os.tmpdir()) || !path.basename(root).startsWith('cosyee-engine-')) throw new Error('临时目录不合法');
  fs.rmSync(root, { recursive: true, force: true });
});

it('逐会话交接只消费当前运行器的阈值一次，压缩后才重新开放', async () => {
  const advisor = manager['advisorFor'](id);
  advisor.observeContext(160_000, 200_000);
  expect(advisor.isHandoffDue()).toBe(false);
  Object.assign(manager, { accounts: {}, contextHandoff: (key: string) => key === id });
  expect(manager['advisorFor']('other').usesHandoff()).toBe(false);
  engines.set(id, { engine: 'agy', accountId: 'a', nativeId: 'native' });
  const runner = manager['createEngine'](id, root, false, config, false);
  manager['runners'].set(id, runner);
  const choice = { account: 'a', model: 'model' };
  vi.spyOn(manager.handoffs, 'resetHandoffRequest').mockReturnValue({ target: choice });
  const run = vi.fn().mockResolvedValueOnce({ ok: false, error: '拒绝交接' }).mockResolvedValue({ ok: true });
  Object.assign(manager['coordinator'], { run });
  advisor.observeContext(160_000, 200_000);
  expect(advisor.isHandoffDue()).toBe(true);
  await manager['afterContextTurn'](id, {} as never);
  host.last(id).finish({ ok: true, interrupted: true });
  expect(run).not.toHaveBeenCalled();
  host.last(id).finish();
  expect(run).toHaveBeenCalledOnce();
  await run.mock.results[0].value;
  advisor.observeContext(170_000, 200_000);
  expect(advisor.usesHandoff()).toBe(false);
  await manager['afterContextTurn'](id, runner);
  expect(run).toHaveBeenCalledOnce();
  expect(run.mock.calls[0][0]).toMatchObject({ type: 'handoff', sessionId: id });
  advisor.observeCompact();
  advisor.observeContext(160_000, 200_000);
  await manager['afterContextTurn'](id, runner);
  expect(run).toHaveBeenCalledTimes(2);
});

it('vault_cards 按会话广播并在重新订阅时补发快照', async () => {
  const send = vi.fn();
  await manager['subscribe']({ send } as never, id);
  expect(send).toHaveBeenCalledWith({ t: 'vault_cards', sessionId: id, cards: [] });
  const card = manager.vaultCards!.add(id, {
    kind: 'item', action: 'saved', itemId: 'memo', title: '备忘录', tags: [], types: ['note'],
  });
  const snapshot = { t: 'vault_cards', sessionId: id, cards: [card] };
  expect(send).toHaveBeenCalledWith(snapshot);
  const reconnect = vi.fn();
  await manager['subscribe']({ send: reconnect } as never, id);
  expect(reconnect).toHaveBeenCalledWith(snapshot);
  manager.vaultCards!.flush();
});

it.each(['claude', 'agy', 'pi', 'codex'] as const)('工厂按绑定创建 %s', engine => {
  if (engine !== 'claude') engines.set(id, { engine, accountId: 'a' });
  const runner = manager['createEngine'](id, root, true, { ...config, model: engine === 'claude' ? 'opus' : config.model }, false);
  expect(runner.engine).toBe(engine);
  expect(runner.accountId).toBe(engine === 'claude' ? 'default' : 'a');
});

it.each(['agy', 'pi', 'codex'] as const)('%s 主会话占用被拒绝时不创建实例或改绑', async engine => {
  const binding = { engine, accountId: 'a' };
  engines.set(id, binding);
  const useAccount = vi.fn(() => null);
  const engineAccount = vi.fn(() => ({ id: 'a', dir: path.join(root, 'a') }));
  const m = new Manager({
    dual: testDual(),
    dots: manager['dots'], sessions: manager['sessions'], sessionStore, deferRecover: true, engineAccount, useAccount,
  });
  try {
    const create = () => m['createEngine'](id, root, true, config, false);
    expect(create).toThrow('会话账号不可用');
    expect(engineAccount).toHaveBeenCalledWith(engine, 'a');
    expect(useAccount).toHaveBeenCalledWith({ family: engine, id: 'a' });
    useAccount.mockImplementationOnce(() => { throw new Error('fake storage failure'); });
    expect(create).toThrow('会话账号不可用');
    expect(useAccount).toHaveBeenCalledTimes(2);
    expect(m.runnerCount).toBe(0);
    expect(engines.get(id)).toEqual(binding);
  } finally {
    await m.shutdown();
  }
});

it('列表按已知类型读取时保留未知引擎的历史和账号', async () => {
  fs.writeFileSync(path.join(root, 'session-engines.json'), JSON.stringify({
    [id]: { engine: 'retired', accountId: 'old', nativeId: 'native' },
  }));
  const bindings = reloadSessionStore();
  const sessions = testSessions(manager['dots'], {
    isDeleted: () => false, pinKind: () => null,
    engineOf: sid => bindings.knownEngineId(sid),
    accountOf: sid => bindings.binding(sid).accountId ?? null,
  });
  await new TranscriptStore(id, root).user('first', '33333333-3333-4333-8333-333333333333');
  expect(await sessions.list(root)).toMatchObject([{ id, engine: undefined, account: 'old' }]);
});

it('未知绑定拒绝 WS 发送和内部执行', async () => {
  const old = { engine: 'retired', accountId: 'old', nativeId: 'native' };
  fs.writeFileSync(path.join(root, 'session-engines.json'), JSON.stringify({ [id]: old }));
  const resolve = vi.fn();
  const engineAccount = vi.fn();
  const m = new Manager({
    dual: testDual(),
    sessionStore: reloadSessionStore(), dots: manager['dots'], sessions: manager['sessions'],
    accounts: { resolve }, engineAccount, retryPollMs: 0,
  } as never);
  const build = vi.spyOn(m as any, 'buildRunner');
  const send = vi.fn();
  m.handle({ send } as never, { t: 'send', sessionId: id, cwd: root, text: 'test' } as never);
  expect(send).toHaveBeenCalledWith({ t: 'error', message: '会话引擎不可用：retired' });
  await expect(m['sendInternal'](id, root, '继续', config)).rejects.toThrow('引擎不可用');
  expect(() => m['createEngine'](id, root, false, config, false)).toThrow('引擎不可用');
  expect(build).not.toHaveBeenCalled();
  expect(resolve).not.toHaveBeenCalled();
  expect(engineAccount).not.toHaveBeenCalled();
  expect(reloadSessionStore().binding(id)).toEqual(old);
});

it('WS 新建时保存引擎与账号，拒绝更换引擎', () => {
  const send = vi.spyOn(manager as any, 'sendInternal').mockImplementation(() => {});
  manager.handle({ send: vi.fn() } as never, {
    t: 'send', sessionId: id, cwd: root, text: 'test', isNew: true, account: 'b', config: { ...config, engine: 'agy' },
  } as never);
  expect(send).toHaveBeenCalledOnce();
  expect(reloadSessionStore().binding(id)).toEqual({ engine: 'agy', accountId: 'b' });
  expect(() => manager.validateSessionConfig(id, { ...config, engine: 'pi' }, true)).toThrow();
});

it.each(['agy', 'pi'] as const)('%s 排空停机后换号，以原生会话启动', async engine => {
  const nativeId = engine === 'agy' ? 'native' : path.join(root, 'pi.jsonl');
  engines.set(id, { engine, accountId: 'a', nativeId });
  sessionStore.setConfig(id, { engine, ...config });
  const dir = path.join(root, 'a', 'conversations');
  fs.mkdirSync(dir, { recursive: true });
  for (const suffix of ['', '-wal', '-shm']) fs.writeFileSync(path.join(dir, 'native.db' + suffix), 'data' + suffix);
  manager['cwdOf'].set(id, root);
  const steps: string[] = [];
  vi.spyOn(manager.coordinator, 'drainSession').mockImplementation(async () => { steps.push('drain'); return 'idle' as const; });
  vi.spyOn(manager, 'awaitRunnerExit').mockImplementation(async () => { steps.push('exit'); });
  vi.spyOn(manager.coordinator.recovery, 'resumeSession').mockImplementation(async () => { steps.push('resume'); });
  vi.spyOn(manager as any, 'createEngine').mockReturnValue({
    setDraining: vi.fn(), setHoldForRestart: vi.fn(), loadSession: async () => { steps.push('load'); },
  });
  expect(await manager.switchSessionAccount(id, 'b')).toEqual({ ok: true });
  expect(steps).toEqual(['drain', 'exit', 'load', 'resume']);
  expect(reloadSessionStore().binding(id)).toEqual({ engine, accountId: 'b', nativeId });
  const dest = path.join(root, 'b', 'conversations');
  if (engine === 'pi') expect(fs.existsSync(dest)).toBe(false);
  else for (const suffix of ['', '-wal', '-shm']) {
    expect(fs.readFileSync(path.join(dest, 'native.db' + suffix), 'utf8')).toBe('data' + suffix);
  }
});

// afterEach 逆序执行，删除临时目录前先关闭共享夹具的 SQLite 连接。
afterEach(() => manager['dots']['store'].closeAccounts());

function observeModelSources() {
  const engineAccount = vi.fn(manager['engineAccount']!);
  const activeId = vi.fn(() => 'a');
  const cliModels = vi.fn((account: string) => account === 'a'
    ? [{ value: 'cached', displayName: 'Cached', efforts: ['high'], defaultEffort: 'high' }] : null);
  Object.assign(manager, { engineAccount, accounts: { activeId }, accountModels: { cliModels } });
  return { engineAccount, activeId, cliModels };
}

it.each(['claude', 'agy', 'codex', 'pi'] as const)('engineList 指定 %s 只访问该族，保留完整列表的能力与模型', async engine => {
  const { engineAccount, activeId, cliModels } = observeModelSources();
  agyModels.mockResolvedValue([{ id: 'agy-model', name: 'Agy model' }]);
  codexModels.mockResolvedValue([{ id: 'codex-model', name: 'Codex model' }]);
  const full = await manager.engineList();
  expect(full.map(e => e.id)).toEqual(['claude', 'agy', 'codex', 'pi', 'codebuddy', 'dsh', 'kirocli']);
  expect(full[0].models).toEqual([{ id: 'cached', name: 'Cached', efforts: ['high'], defaultEffort: 'high' }]);
  const loaders = { claude: cliModels, agy: agyModels, codex: codexModels, pi: piModels };
  for (const mock of [engineAccount, activeId, ...Object.values(loaders)]) mock.mockClear();

  const list = await manager.engineList(undefined, true, engine);
  expect(list).toEqual([full.find(e => e.id === engine)]);
  expect(list[0].caps).not.toHaveProperty('models');
  expect(activeId).toHaveBeenCalledTimes(engine === 'claude' ? 1 : 0);
  expect([...new Set(engineAccount.mock.calls.map(([family]) => family))]).toEqual(engine === 'claude' ? [] : [engine]);
  for (const [family, load] of Object.entries(loaders)) expect(load).toHaveBeenCalledTimes(family === engine ? 1 : 0);
  if (engine === 'claude') expect(cliModels).toHaveBeenCalledWith('a');
  else expect(loaders[engine]).toHaveBeenCalledWith('a', true);
});

it.each(['codebuddy', 'dsh', 'kirocli'] as const)('engineList：%s 的模型只在指定它时加载，汇总只给已有的', async engine => {
  observeModelSources();
  const acpModels = vi.fn(async (_: string, account: string) => [{ id: account + '-model', name: 'M', efforts: ['low'] }]);
  Object.assign(manager, { acpModels });
  const pick = async (account?: string) => (await manager.engineList(account)).find(e => e.id === engine)!;
  expect((await pick()).models).toEqual([]);
  expect(acpModels).not.toHaveBeenCalled();
  const [entry] = await manager.engineList('a', false, engine);
  expect(entry).toMatchObject({ id: engine, models: [{ id: 'a-model' }], caps: { steer: false, rewind: false, fork: false, images: false } });
  expect(acpModels.mock.calls).toEqual([[engine, 'a', false]]);
  expect((await pick()).models).toEqual(entry.models);
  await manager.engineList('a', false, engine);
  expect(acpModels).toHaveBeenCalledTimes(1);
  // 刷新失败沿用同账号已有的，不串到别的账号
  acpModels.mockRejectedValue(new Error('offline'));
  expect((await manager.engineList('a', true, engine))[0].models).toEqual(entry.models);
  expect((await manager.engineList('b', true, engine))[0].models).toEqual([]);
});

it('engineList：先发后到的旧模型不覆盖新的，等待时账号变了返回空', async () => {
  const waits: ((id: string) => void)[] = [];
  const acpModels = vi.fn(() => new Promise<EngineModel[]>(done => { waits.push(id => done([{ id, name: id }])); }));
  Object.assign(manager, { acpModels });
  const first = manager.engineList('a', true, 'dsh');
  const second = manager.engineList('a', true, 'dsh');
  waits[1]('new');
  expect((await second)[0].models).toMatchObject([{ id: 'new' }]);
  waits[0]('old');
  expect((await first)[0].models).toMatchObject([{ id: 'new' }]);
  const third = manager.engineList(undefined, true, 'dsh');
  Object.assign(manager, { engineAccount: () => ({ id: 'b', dir: root }) });
  waits[2]('late');
  expect((await third)[0].models).toEqual([]);
});

it('engineList 指定 Claude 账号缓存未命中时不探测其他来源', async () => {
  const { engineAccount, activeId, cliModels } = observeModelSources();
  expect(await manager.engineList('b', true, 'claude')).toMatchObject([{ id: 'claude', models: [] }]);
  expect(cliModels.mock.calls).toEqual([['b']]);
  for (const mock of [activeId, engineAccount, agyModels, codexModels, piModels]) expect(mock).not.toHaveBeenCalled();
});

it('engineList 指定账号刷新失败仅回退该族该账号的缓存', async () => {
  const { engineAccount, cliModels } = observeModelSources();
  const cached = [{ id: 'saved', name: 'Saved' }];
  for (const [engine, load] of [['agy', agyModels], ['codex', codexModels], ['pi', piModels]] as const) {
    engineAccount.mockClear();
    load.mockResolvedValueOnce(cached).mockRejectedValue(new Error('offline'));
    const list = async (account: string) => (await manager.engineList(account, true, engine))[0].models;
    expect(await list('a')).toEqual(cached);
    expect(await list('a')).toEqual(cached);
    expect(await list('b')).toEqual([]);
    expect(engineAccount.mock.calls.every(([family]) => family === engine)).toBe(true);
  }
  expect(cliModels).not.toHaveBeenCalled();
});

it('validateEngineModels 只加载待校验账号，交接只加载目标引擎、不再加载整理引擎', async () => {
  const { engineAccount, cliModels } = observeModelSources();
  await manager.validateEngineModels('pi', [{ account: 'b', model: 'provider/model' }]);
  expect(piModels.mock.calls).toEqual([['b', false]]);
  expect(engineAccount.mock.calls.every(([family, account]) => family === 'pi' && account === 'b')).toBe(true);
  expect(codexModels).not.toHaveBeenCalled();
  engines.set(id, { engine: 'codex', accountId: 'a' });
  manager['cwdOf'].set(id, root);
  codexModels.mockResolvedValue([{ id: 'source', name: 'Source' }]);
  const result = await manager.handoffSession(id, {
    target: { engine: 'pi', account: 'c', model: 'unsupported' },
  });
  expect(result).toMatchObject({ ok: false, code: 400, error: '模型不可用' });
  expect(codexModels).not.toHaveBeenCalled();
  expect(piModels.mock.calls).toEqual([['b', false], ['c', false]]);
  expect(agyModels).not.toHaveBeenCalled();
  expect(cliModels).not.toHaveBeenCalled();
});

it('Agy 按默认账号加载完整模型，刷新失败沿用同账号缓存，不借给其他账号', async () => {
  const models = [{ id: 'gemini-4-hydrogen-high', name: 'High' }];
  agyModels.mockResolvedValueOnce(models).mockRejectedValue(new Error('offline'));
  const list = async (account?: string, refresh = false) =>
    (await manager.engineList(account, refresh)).find(e => e.id === 'agy')!.models;
  expect(await list()).toEqual(models);
  expect(agyModels).toHaveBeenCalledWith('a', false);
  expect(await list('a', true)).toEqual(models);
  expect(agyModels).toHaveBeenCalledWith('a', true);
  expect(await list('b')).toEqual([]);
  expect(() => manager.createDraft(id, root, { ...config, engine: 'agy' }, 'b')).not.toThrow();
  expect(manager.validateAccountSwitch(id, 'a', { model: config.model })).toMatchObject({ ok: false, code: 400 });
});

it('Agy 草稿只接受账号动态列表内的模型', async () => {
  const model = 'gemini-4-hydrogen-high';
  agyModels.mockResolvedValue([{ id: model, name: 'High' }]);
  await manager.engineList('a');
  expect(() => manager.createDraft(id, root, { ...config, engine: 'agy' }, 'a')).toThrow('model');
  manager.createDraft(id, root, { ...config, engine: 'agy', model }, 'a');
  expect(engines.get(id)).toEqual({ engine: 'agy', accountId: 'a' });
});

it('Pi 按账号模型表校验，拒绝表外模型', async () => {
  await manager.engineList('a');
  expect(() => manager.createDraft(id, root, { ...config, engine: 'pi' }, 'a')).toThrow('model');
  expect(engines.has(id)).toBe(false);
  manager.createDraft(id, root, { ...config, engine: 'pi', model: 'provider/model' }, 'a');
  expect(engines.get(id)).toEqual({ engine: 'pi', accountId: 'a' });
});

it('Pi 模型列表透传 refresh 与档位元数据，off→none、保留顺序、空目录/不支持不补四档', async () => {
  piModels.mockResolvedValueOnce([
    {
      id: 'model-a', name: 'A', efforts: ['off', 'low', 'xhigh', 'custom'],
      defaultEffort: 'off', unsupportedEfforts: ['max'], effortDescriptions: { off: '关', low: '低' },
    },
    { id: 'model-b', name: 'B', efforts: [] },
  ]);
  const list = async (account?: string, refresh = false) =>
    (await manager.engineList(account, refresh)).find(e => e.id === 'pi')!.models;
  expect(await list('a', true)).toEqual([
    {
      id: 'model-a', name: 'A', efforts: ['none', 'low', 'xhigh', 'custom'],
      defaultEffort: 'none', unsupportedEfforts: ['max'], effortDescriptions: { none: '关', low: '低' },
    },
    { id: 'model-b', name: 'B', efforts: [] },
  ]);
  expect(piModels).toHaveBeenLastCalledWith('a', true);
  piModels.mockResolvedValueOnce([]);
  expect(await list('a', false)).toEqual([]);
  expect(piModels).toHaveBeenLastCalledWith('a', false);
  // 刷新失败保留旧缓存；空目录成功时保存空表，不回退四档
  piModels.mockRejectedValueOnce(new Error('offline'));
  expect(await list('a', true)).toEqual([]);
  piModels.mockResolvedValue([{ id: 'provider/model', name: 'Model', efforts: ['none'] }]);
  await list('a');
  piModels.mockRejectedValueOnce(new Error('offline'));
  expect(await list('a', true)).toEqual([{ id: 'provider/model', name: 'Model', efforts: ['none'] }]);
});

it('Pi 交接同账号只查一次，已加载空目录或解析到其他账号均不允许发起', async () => {
  observeModelSources();
  engines.set(id, { engine: 'pi', accountId: 'a' });
  manager['cwdOf'].set(id, root);
  const choice = { account: 'a', model: 'provider/model', effort: 'custom' };
  const start = () => manager.handoffSession(id, { target: choice });
  piModels.mockResolvedValue([]);
  expect(await start()).toMatchObject({ ok: false, code: 400, error: '模型不可用' });
  expect(piModels.mock.calls).toEqual([['a', false]]);
  Object.assign(manager, { engineAccount: () => ({ id: 'b', dir: root }) });
  expect(await start()).toMatchObject({ ok: false, code: 404 });
  expect(piModels).toHaveBeenCalledOnce();
  expect(manager.handoffs.active.get(id)?.pending ?? null).toBeNull();
});

it('Pi validateEngineModels 按目标账号模型校验 effort', async () => {
  piModels.mockResolvedValue([{ id: 'provider/model', name: 'Model', efforts: ['none', 'high', 'custom'] }]);
  await expect(manager.validateEngineModels('pi', [
    { account: 'a', model: 'provider/model', effort: 'none' },
    { account: 'a', model: 'provider/model', effort: 'custom' as never },
  ])).resolves.toBeUndefined();
  await expect(manager.validateEngineModels('pi', [
    { account: 'a', model: 'provider/model', effort: 'medium' },
  ])).rejects.toThrow('effort');
  await expect(manager.validateEngineModels('pi', [
    { account: 'a', model: 'other', effort: 'none' },
  ])).rejects.toThrow('该账号不支持模型');
});

it.each(['codex', 'agy', 'pi', 'codebuddy', 'dsh', 'kirocli'] as const)('%s 没选网络时选模型报缺什么，配好后恢复；其他错误不带原文', async engine => {
  observeModelSources();
  const load = vi.fn<(...args: unknown[]) => Promise<EngineModel[]>>();
  Object.assign(manager, { codexModels: load, agyModels: load, piModels: load, acpModels: load });
  const pick = () => manager.validateEngineModels(engine, [{ account: 'a', model: 'm' }]);
  load.mockRejectedValueOnce(setupFault('EGRESS_BLOCKED', '请先选择网络', 'network', { type: engine, accountId: 'a' }));
  await expect(pick()).rejects.toMatchObject({ status: 409, message: '请先选择网络' });
  load.mockRejectedValueOnce(new Error('upstream https://secret.example'));
  await expect(pick()).rejects.toMatchObject({ status: 400, message: '该账号不支持模型 m' });
  load.mockResolvedValueOnce([{ id: 'm', name: 'M' }]);
  await expect(pick()).resolves.toBeUndefined();
});

it('Pi 换号校验按目标账号模型元数据校验动态 effort', async () => {
  engines.set(id, { engine: 'pi', accountId: 'a' });
  piModels.mockResolvedValue([{ id: 'provider/model', name: 'Model', efforts: ['none', 'high', 'custom'] }]);
  await manager.engineList('a');
  expect(manager.validateAccountSwitch(id, 'a', { model: 'provider/model', effort: 'custom' as never })).toEqual({ ok: true });
  expect(manager.validateAccountSwitch(id, 'a', { model: 'provider/model', effort: 'medium' })).toMatchObject({ ok: false, code: 400 });
  const freshStore = reloadSessionStore();
  freshStore.bind(id, { engine: 'pi', accountId: 'a' });
  freshStore.setConfig(id, { engine: 'pi', model: 'any/model', effort: 'custom' as never });
  const fresh = new Manager({
    dual: testDual(),
    sessionStore: freshStore, dots: manager['dots'], sessions: manager['sessions'],
    engineAccount: (_engine: string, account = 'a') => ({ id: account, dir: path.join(root, account) }),
    piModels,
  } as never);
  expect(fresh.validateAccountSwitch(id, 'a', { effort: 'custom' as never })).toEqual({ ok: true });
  expect(fresh.validateAccountSwitch(id, 'a', { effort: 'bad value' as never })).toMatchObject({ ok: false, code: 400, error: 'effort 不合法' });
});

it('Pi 会话配置按模型动态档位校验，空模型表时只查语法不假造四档', async () => {
  piModels.mockResolvedValue([{ id: 'provider/model', name: 'Model', efforts: ['none', 'high', 'custom'] }]);
  await manager.engineList('a');
  expect(() => manager.createDraft(id, root, { engine: 'pi', model: 'provider/model', effort: 'custom' as never }, 'a')).not.toThrow();
  expect(() => manager.createDraft('22222222-2222-4222-8222-222222222220', root, { engine: 'pi', model: 'provider/model', effort: 'medium' }, 'a')).toThrow('effort');
  expect(() => manager.createDraft('22222222-2222-4222-8222-222222222221', root, { engine: 'pi', model: 'provider/model', effort: 'bad value' as never }, 'a')).toThrow('effort');
  // 模型表为空：允许语法安全的动态值，但拒绝不安全值
  const empty = new Manager({
    dual: testDual(),
    sessionStore, dots: manager['dots'], sessions: manager['sessions'],
    engineAccount: (_engine: string, account = 'a') => ({ id: account, dir: path.join(root, account) }),
    piModels: async () => [],
  } as never);
  await empty.engineList('a');
  expect(() => empty.createDraft('22222222-2222-4222-8222-222222222222', root, { engine: 'pi', model: 'any-model', effort: 'custom-1' as never }, 'a')).not.toThrow();
  expect(() => empty.createDraft('22222222-2222-4222-8222-222222222223', root, { engine: 'pi', model: 'any-model', effort: 'bad value' as never }, 'a')).toThrow('effort');
});

it('Pi applyModelToSession / alignConfigToAccount 保留并拟合动态强度，空目录不改配置', async () => {
  piModels.mockResolvedValue([{ id: 'provider/model', name: 'Model', efforts: ['none', 'high', 'max'], defaultEffort: 'high' }]);
  const m = new Manager({
    dual: testDual(),
    sessionStore, dots: manager['dots'], sessions: manager['sessions'],
    engineAccount: (_engine: string, account = 'a') => ({ id: account, dir: path.join(root, account) }),
    piModels,
  } as never);
  await m.engineList('a');
  const sid = '22222222-2222-4222-8222-222222222224';
  engines.set(sid, { engine: 'pi', accountId: 'a' });
  sessionStore.setConfig(sid, { engine: 'pi', model: 'provider/model', effort: 'max' });
  expect(m.applyModelToSession(sid, 'a', 'provider/model')).toMatchObject({ effort: 'max' });
  expect(m.applyModelToSession(sid, 'a', 'provider/model', 'medium')).toMatchObject({ effort: 'high' });
  expect(m.alignConfigToAccount(sid, 'a')).toMatchObject({ model: 'provider/model', effort: 'high' });
  // 当前模型不在目标账号列表：按账号默认/首个可用模型对齐；空目录保持原样
  sessionStore.setConfig(sid, { engine: 'pi', model: 'old/model', effort: 'none' });
  expect(m.alignConfigToAccount(sid, 'a')).toMatchObject({ model: 'provider/model', effort: 'none' });
  const empty = new Manager({
    dual: testDual(),
    sessionStore, dots: manager['dots'], sessions: manager['sessions'],
    engineAccount: (_engine: string, account = 'a') => ({ id: account, dir: path.join(root, account) }),
    piModels: async () => [],
  } as never);
  await empty.engineList('a');
  sessionStore.setConfig(sid, { engine: 'pi', model: 'old/model', effort: 'custom' as never });
  expect(empty.alignConfigToAccount(sid, 'a')).toMatchObject({ model: 'old/model', effort: 'custom' });
});

it.each(['agy', 'pi'] as const)('%s 分支复制同根历史并绑定新原生会话', async engine => {
  const store = new TranscriptStore(id, root);
  await store.user('first', '33333333-3333-4333-8333-333333333333');
  engines.set(id, { engine, nativeId: 'source', accountId: 'a' });
  const fork = vi.fn(async () => 'branch');
  manager['runners'].set(id, { engine, accountId: 'a', config, caps: { fork: true }, fork } as never);
  const registered = '44444444-4444-4444-8444-444444444444';
  const forkId = vi.spyOn(host.dual, 'forkId').mockReturnValue(registered);
  const branch = await manager.fork(id, root);
  expect(forkId).toHaveBeenCalledWith(id, 'branch');
  expect(branch.sessionId).toBe(registered);
  expect(fork).toHaveBeenCalledOnce();
  expect(engines.get(branch.sessionId)).toEqual({ engine, nativeId: 'branch', accountId: 'a' });
  const copy = new TranscriptStore(branch.sessionId, root);
  expect(fs.readFileSync(copy.file, 'utf8')).toContain(branch.sessionId);
});

it('agy 复制失败时回到原账号并请求交接', async () => {
  engines.set(id, { engine: 'agy', accountId: 'a', nativeId: 'missing' });
  sessionStore.setConfig(id, { engine: 'agy', ...config });
  manager['cwdOf'].set(id, root);
  vi.spyOn(manager.coordinator, 'drainSession').mockResolvedValue('idle');
  const handoff = vi.spyOn(manager, 'handoffSession').mockResolvedValue({ ok: true });
  expect(await manager.switchSessionAccount(id, 'b')).toEqual({ ok: true });
  expect(engines.get(id).accountId).toBe('a');
  expect(sessionStore.configOf(id)).toEqual({ engine: 'agy', ...config });
  expect(handoff).toHaveBeenCalledOnce();
  expect(handoff).toHaveBeenCalledWith(id, { target: { account: 'b', ...config } }, { record: false });
});

// 账号库按状态文件所在目录定位，额度夹具不能与主夹具共用同一库。
let quotaStore: StateStore | undefined;
function createQuotaStore() {
  const dir = fs.mkdtempSync(path.join(root, 'quota-'));
  quotaStore = new StateStore(path.join(dir, 'quota.json'));
  return quotaStore;
}

afterEach(async () => {
  const store = quotaStore;
  quotaStore = undefined;
  try {
    await store?.idle();
  } finally {
    store?.closeAccounts();
    await manager['dots']['store'].idle();
  }
});

it.each(['agy', 'pi', 'codex'] as const)('%s 额度压缩往返迁移并恢复原绑定形态', async engine => {
  const store = createQuotaStore();
  const stops = new StopStore(store);
  const original: SessionConfig = { engine, model: 'original', effort: 'high' };
  let current = original;
  const target = { account: 'b', model: 'provider/compact' };
  const models = async () => [{ id: target.model, name: 'Compact' }];
  const loggedIn = vi.fn(() => true);
  const m = new Manager({
    dual: testDual(),
    sessionStore, stops, dots: new DotState(store), sessions: manager['sessions'], retryPollMs: 0,
    engineAccount: (_, account = 'a') => ({ id: account, dir: path.join(root, account) }),
    engineLoggedIn: loggedIn, agyModels: models, codexModels: models, piModels: models,
  });
  const nativeId = 'native';
  const binding = { engine, nativeId, ...(engine === 'pi' ? {} : { accountId: 'a' }) };
  engines.set(id, binding);
  sessionStore.setConfig(id, original);
  vi.stubEnv('COSYEE_CODEX_ACCOUNTS_DIR', path.join(root, 'codex-accounts'));
  const file = (account: string) => engine === 'agy' ? path.join(root, account, 'conversations', 'native.db')
    : engine === 'codex' ? path.join(root, 'codex-accounts', account, 'sessions', 'native.jsonl') : path.join(root, 'shared.jsonl');
  fs.mkdirSync(path.dirname(file('a')), { recursive: true });
  fs.writeFileSync(file('a'), 'initial');
  const events: string[] = [];
  vi.spyOn(m as any, 'createEngine').mockImplementation((...args: unknown[]) => {
    const accountId = engines.get(id).accountId!;
    const runner = {
      accountId, engine, config: args[3], status: 'idle', alive: true, exited: false, cwd: root,
      setDraining() {}, setHoldForRestart() {}, queueItems: () => [], promptItems: () => [],
      shutdown() { this.exited = true; events.push('stop ' + accountId); },
      async loadSession() {
        events.push('load ' + accountId + ' ' + fs.readFileSync(file(accountId), 'utf8'));
        if (engine === 'pi') engines.set(id, { engine, accountId, nativeId: 'updated' });
      },
      async retryHead(text: string, cfg: SessionConfig, ready: () => boolean) {
        if (!ready()) return false;
        events.push([accountId, cfg.model, text].join(' '));
        return true;
      },
      async startQuotaCompact() {
        events.push([accountId, (args[3] as SessionConfig).model, '压缩'].join(' '));
        fs.writeFileSync(file(accountId), 'compacted');
        m['quotaCompacts'].get(id)!.settle!();
      },
    };
    return runner;
  });
  const stop: StopInfo = { kind: 'rate_limit', state: 'waiting', reason: 'limit', at: 1, attempts: 0, cwd: root };
  stops.set(id, stop);
  loggedIn.mockReturnValueOnce(false);
  expect(m.setStopOnReset(id, 'compact', target)).toMatchObject({ ok: false, error: expect.stringContaining('未登录') });
  expect(await m['executeQuotaCompact'](id, stops.get(id)!, target)).toEqual({ ok: true });
  expect(events).toEqual([
    'load b initial', 'b provider/compact 压缩', 'stop b', 'load a compacted', 'a original ' + retryPromptText('rate_limit'),
  ]);
  expect(sessionStore.configOf(id)).toEqual(original);
  expect(engines.get(id)).toEqual(engine === 'pi' ? { engine, nativeId: 'updated' } : binding);
  expect(stops.get(id)?.state).toBe('retrying');
  await m.awaitRunnerExit(id);
  await m.shutdown();
  await store.idle();
});

it('等待启动恢复时不投递消息，启动后按实际绑定反向迁移 Codex，不拉起 CLI', async () => {
  const store = createQuotaStore();
  const stops = new StopStore(store);
  const originalConfig = { engine: 'codex', model: 'original', effort: 'high' } as const;
  const target = { account: 'b', model: 'borrowed' };
  const originalBinding = { kind: 'engine', binding: { engine: 'codex', nativeId: 'native' } } as const;
  const info: StopInfo = {
    kind: 'rate_limit', state: 'compacting', attempts: 0, at: 1, cwd: root, reason: 'limit',
    quotaCompact: { phase: 'switching-out', originalAccount: 'a', originalBinding, originalConfig, target },
  };
  stops.set(id, info);
  engines.set(id, { engine: 'codex', nativeId: 'native', accountId: 'b' });
  vi.stubEnv('COSYEE_CODEX_ACCOUNTS_DIR', path.join(root, 'codex-accounts'));
  const file = (account: string) => path.join(root, 'codex-accounts', account, 'sessions', 'native.jsonl');
  fs.mkdirSync(path.dirname(file('b')), { recursive: true });
  fs.writeFileSync(file('b'), 'compacted');
  const set = vi.spyOn(sessionStore, 'setConfig');
  const m = new Manager({
    dual: testDual(),
    sessionStore, stops, dots: new DotState(store), sessions: manager['sessions'], deferRecover: true, retryPollMs: 0,
    engineAccount: (_, account = 'a') => ({ id: account, dir: path.join(root, account) }),
  });
  const create = vi.spyOn(m as any, 'createEngine');
  m.handle({ send: vi.fn() }, { t: 'send', sessionId: id, id, cwd: root, text: '追加', isNew: false });
  expect(stops.get(id)).toEqual(info);
  expect(m['dual'].local.mailbox.entries(id)).toMatchObject([{ text: '追加', state: 'held' }]);
  expect(await m.switchSessionAccount(id, 'b')).toMatchObject({ ok: false, code: 409 });
  await m.coordinator.recovery.startRecovery();
  await vi.waitFor(() => expect(stops.get(id)?.state).toBe('waiting'));
  expect(stops.get(id)?.error).toContain('服务重启');
  expect(engines.get(id)).toEqual(originalBinding.binding);
  expect(set).toHaveBeenCalledWith(id, originalConfig);
  expect(fs.readFileSync(file('a'), 'utf8')).toBe('compacted');
  expect(create).not.toHaveBeenCalled();
  await m.shutdown();
  await store.idle();
});

it.each(['迁移失败', '拒绝切换模型'])('Agy 额度压缩%s 不转为交接或用其它模型发送', async mode => {
  const store = createQuotaStore();
  const stops = new StopStore(store);
  const m = new Manager({
    dual: testDual(),
    sessionStore, stops, dots: new DotState(store), sessions: manager['sessions'], retryPollMs: 0,
    engineAccount: (_, account = 'a') => ({ id: account, dir: path.join(root, account) }),
    agyModels: async () => [{ id: 'compact', name: 'Compact' }],
  });
  engines.set(id, { engine: 'agy', accountId: 'a', nativeId: 'missing' });
  sessionStore.setConfig(id, { ...config, engine: 'agy' });
  const send = vi.fn();
  if (mode === '拒绝切换模型') {
    const src = path.join(root, 'a', 'conversations');
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, 'missing.db'), 'initial');
    vi.spyOn(m as any, 'createEngine').mockReturnValue({
      config: { model: 'other' }, loadSession: vi.fn(), shutdown: vi.fn(), exited: true, send,
    });
  }
  const handoff = vi.spyOn(m, 'handoffSession');
  const events = vi.spyOn(m, 'emitAccountSwitch');
  const stop: StopInfo = { kind: 'rate_limit', state: 'waiting', reason: 'limit', at: 1, attempts: 0, cwd: root };
  stops.set(id, stop);
  const error = mode === '迁移失败' ? '复制 Agy 会话记录所需的文件或目录不存在' : 'Agy 未能切换到所选模型';
  expect(await m['executeQuotaCompact'](id, stops.get(id)!, { account: 'b', model: 'compact' })).toEqual({ ok: false, error });
  expect(events).toHaveBeenLastCalledWith({ sessionId: id, state: 'failed', from: 'a', to: 'b', error });
  expect(handoff).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
  expect(stops.get(id)).toMatchObject({ state: 'waiting', error });
  expect(engines.get(id)).toEqual({ engine: 'agy', accountId: 'a', nativeId: 'missing' });
  await m.shutdown();
  await store.idle();
});

it('agy 上下文查询失败时使用最近上报的窗口，返回静态原生+桥工具目录并开放 toolsManaged', async () => {
  engines.set(id, { engine: 'agy', accountId: 'a', nativeId: 'native' });
  const r = manager['createEngine'](id, root, false, config, false);
  const { onContext } = host.last(id).context;
  host.last(id).answers.get_context_usage = () => new Error('rpc timeout');
  const report = (usedTokens: number, windowTokens: number) => onContext!({ usedTokens, windowTokens } as EngineContextUsage);
  report(20, 1000);
  report(375, 1500);
  const usage = await manager['fetchContext'](r);
  expect(usage).toMatchObject({ usedTokens: 375, totalTokens: 1500, percent: 25, toolTokensKnown: false });
  expect(usage.toolsManaged).toBeUndefined();
  expect(usage.tools).toEqual(expect.arrayContaining(['read_file', 'run_command', 'ask_question', 'Skill', 'mcp__cosyee__AgentStart']));
  expect(usage.tools).not.toContain('invoke_subagent');
  expect(usage.toolCatalog?.ask_question).toMatchObject({ source: 'builtin', lockedReason: 'fixed_builtin' });
  expect(usage.toolCatalog?.invoke_subagent).toMatchObject({ lockedReason: 'host_blocked', active: false });
});

it('agy / pi / codex 上下文保留真实原生工具名、合并静态目录并补齐代理工具', async () => {
  const cases = [
    { engine: 'agy' as const, raw: ['Skill', 'mcp__cosyee__AgentStart', 'mcp__cosyee__AgentStart'], mustInclude: ['read_file', 'Skill', 'mcp__cosyee__AgentStart', 'mcp__cosyee__AgentAppend'] },
    { engine: 'pi' as const, raw: ['read', 'bash', 'find', 'ls', 'mcp__cosyee__AgentStart'], mustInclude: ['read', 'bash', 'find', 'ls', 'mcp__cosyee__AgentStart'] },
    { engine: 'codex' as const, raw: ['exec_command', 'view_image', 'Skill', 'mcp__cosyee__AgentStart'], mustInclude: ['exec_command', 'view_image', 'Skill', 'mcp__cosyee__AgentStart'] },
  ];
  for (const c of cases) {
    const r = {
      sessionId: `${id}-${c.engine}`,
      cwd: root,
      engine: c.engine,
      caps: { controlRequests: [] },
      initInfo: async () => ({ model: config.model, tools: c.raw, skills: [] }),
    } as never;
    const usage = await manager['fetchContext'](r);
    expect(usage.toolsManaged).toBeUndefined();
    expect(usage.toolTokensKnown).toBe(false);
    expect(usage.tools).toEqual(expect.arrayContaining(c.mustInclude));
    if (c.engine === 'pi') {
      // 不应将 pi 原生名折叠成 Claude 别名
      expect(usage.tools).not.toContain('Read');
      expect(usage.tools).not.toContain('Bash');
      expect(usage.tools).not.toContain('Glob');
    }
  }
});

it('pi 上下文通过 get_context_usage 采集真实用量与缺失值，查询失败时回退 onContext 缓存', async () => {
  engines.set(id, { engine: 'pi', accountId: 'a', nativeId: path.join(root, 'pi.jsonl') });
  const r = manager['createEngine'](id, root, false, { ...config, model: 'provider/model' }, false);
  expect(r.caps.controlRequests).toContain('get_context_usage');
  const req = vi.spyOn(r, 'request');

  req.mockResolvedValueOnce({ totalTokens: 2500, maxTokens: 10000 });
  const real = await manager['fetchContext'](r);
  expect(req).toHaveBeenCalledWith('get_context_usage');
  expect(real).toMatchObject({ usedTokens: 2500, totalTokens: 10000, percent: 25, toolTokensKnown: false });
  expect(real.toolsManaged).toBeUndefined();
  expect(real.tools).toEqual(expect.arrayContaining(['read', 'bash', 'ls', 'mcp__cosyee__AgentStart']));

  req.mockResolvedValueOnce({ totalTokens: 0, maxTokens: 0 });
  const empty = await manager['fetchContext'](r);
  expect(empty).toMatchObject({ usedTokens: 0, totalTokens: 0, percent: 0, toolTokensKnown: false });

  host.last(id).context.onContext!({ usedTokens: 400, windowTokens: 1000 } as EngineContextUsage);
  req.mockRejectedValueOnce(new Error('rpc timeout'));
  const fallback = await manager['fetchContext'](r);
  expect(fallback).toMatchObject({ usedTokens: 400, totalTokens: 1000, percent: 40, toolTokensKnown: false });
});

it('回退先回复发起连接，再通知侧栏', async () => {
  const events: string[] = [];
  manager['runners'].set(id, {
    alive: true, cwd: root, caps: { rewind: 'native' }, rewind: async () => ({ rewound: true }),
  } as never);
  vi.spyOn(manager.changes, 'structure').mockImplementation(cwd => { events.push(cwd ?? ''); });
  await manager.rewindSession(id, root, 'target', config, () => events.push('reply'));
  expect(events).toEqual(['reply', root]);
});

it('Codex 模型按账号缓存，旧响应不能覆盖强刷结果', async () => {
  let finish!: (models: { id: string; name: string }[]) => void;
  codexModels.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockImplementation(async account => [{ id: account!, name: 'new' }]);
  const list = async (id: string, refresh = false) => (await manager.engineList(id, refresh)).find(e => e.id === 'codex')!.models;
  const first = list('a');
  await list('a', true);
  finish([{ id: 'old', name: 'old' }]);
  await first;
  expect(await list('a')).toEqual([{ id: 'a', name: 'new' }]);
  expect(await list('b')).toEqual([{ id: 'b', name: 'new' }]);
  expect(codexModels).toHaveBeenCalledTimes(3);
});

it('Codex 模型能力刷新立即生效且不串账号', async () => {
  codexModels.mockImplementation(async (account, refresh) => [{
    id: account === 'a' ? (refresh ? 'a-new' : 'a-old') : 'b-new',
    name: 'Model',
    efforts: account === 'a' && refresh ? ['low', 'high', 'persistent'] : ['low'],
    defaultEffort: account === 'a' && refresh ? 'high' : 'low',
  }]);
  const list = async (account: string, refresh = false) => (await manager.engineList(account, refresh, 'codex'))[0].models;
  const latest = [{ id: 'a-new', name: 'Model', efforts: ['low', 'high', 'persistent'], defaultEffort: 'high' }];
  expect(await list('a')).toEqual([{ id: 'a-old', name: 'Model', efforts: ['low'], defaultEffort: 'low' }]);
  expect(await list('a', true)).toEqual(latest);
  expect(await list('b', true)).toEqual([{ id: 'b-new', name: 'Model', efforts: ['low'], defaultEffort: 'low' }]);
  expect(await list('a')).toEqual(latest);
});

it('Codex 缺失 rollout 时保留原绑定并报错', async () => {
  engines.set(id, { engine: 'codex', accountId: 'a', nativeId: 'missing' });
  sessionStore.setConfig(id, { engine: 'codex', ...config });
  manager['cwdOf'].set(id, root);
  vi.spyOn(manager.coordinator, 'drainSession').mockResolvedValue('idle');
  const events = vi.spyOn(manager, 'emitAccountSwitch');
  const bind = vi.spyOn(sessionStore, 'bind');
  const error = '未找到 Codex 会话记录';
  expect(await manager.switchSessionAccount(id, 'b')).toEqual({ ok: false, code: 409, error });
  expect(events).toHaveBeenLastCalledWith({ sessionId: id, state: 'failed', from: 'a', to: 'b', error });
  expect(bind).not.toHaveBeenCalled();
  expect(engines.get(id)).toEqual({ engine: 'codex', accountId: 'a', nativeId: 'missing' });
});

it('非 Claude 引擎冷启动 probeContext 不拉起 CLI 进程，直接返回静态目录与 toolCatalog', async () => {
  const startProbe = vi.spyOn(manager as any, 'startProbe');
  for (const engine of ['agy', 'pi', 'codex'] as const) {
    const sid = `cold-${engine}-0000-4000-8000-000000000001`;
    engines.set(sid, { engine, accountId: 'a' });
    const usage = await manager.refreshContext(sid, root, true);
    expect(startProbe).not.toHaveBeenCalled();
    expect(usage).not.toBeNull();
    expect(usage!.toolTokensKnown).toBe(false);
    expect(usage!.bootTools).toBeUndefined();
    expect(usage!.toolCatalog).toBeDefined();
    if (engine === 'agy') expect(usage!.tools).toContain('read_file');
    if (engine === 'pi') expect(usage!.tools).toContain('ls');
    if (engine === 'codex') expect(usage!.tools).toContain('exec_command');
  }
});

it('跨引擎 live 广播隔离：停用仅属 pi 的 ls 不触发 agy/codex/claude 的 liveApply；空提交与 session 作用域互不干扰', async () => {
  const mkRunner = (sid: string, engine: 'claude' | 'agy' | 'pi' | 'codex') => ({
    sessionId: sid,
    cwd: root,
    engine,
    alive: true,
    profileId: manager['profiles'].current().id,
    liveDisabled: [] as string[],
    resetPending: false,
    liveChangedAt: 0,
    caps: { controlRequests: [] },
    config: { model: 'm', effort: 'low' as const },
    liveApply: vi.fn(async function (this: any, deny: string[], pid: string) {
      this.liveDisabled = [...deny];
      this.profileId = pid;
      this.resetPending = true;
      this.liveChangedAt = Date.now();
    }),
  });
  const rPi = mkRunner('s-pi', 'pi');
  const rAgy = mkRunner('s-agy', 'agy');
  const rCodex = mkRunner('s-codex', 'codex');
  const rClaude = mkRunner('s-claude', 'claude');
  for (const r of [rPi, rAgy, rCodex, rClaude]) manager['runners'].set(r.sessionId, r as never);

  // 1. 空提交不触发任何 liveApply
  await manager.applyToolProfile({}, 'live');
  for (const r of [rPi, rAgy, rCodex, rClaude]) {
    expect(r.liveApply).not.toHaveBeenCalled();
    expect(r.resetPending).toBe(false);
  }

  // 2. 停用 pi 专属工具 ls：仅 pi 收到 liveApply，其余三引擎完全不受影响
  await manager.applyToolProfile({ tools: { ls: false } }, 'live');
  expect(rPi.liveApply).toHaveBeenCalledTimes(1);
  expect(rPi.liveDisabled).toContain('ls');
  for (const r of [rAgy, rCodex, rClaude]) {
    expect(r.liveApply).not.toHaveBeenCalled();
    expect(r.resetPending).toBe(false);
    expect(r.liveChangedAt).toBe(0);
  }

  // 3. apply === 'session' 仅影响目标会话 S1，另一存活未绑定会话 S2 保留原快照不受污染
  const prevAgyProfileId = rAgy.profileId;
  await manager.applyToolProfile({ tools: { record_decision: false } }, 'session', rCodex.sessionId);
  expect(rCodex.liveApply).toHaveBeenCalledTimes(1);
  expect(rCodex.liveDisabled).toContain('mcp__cosyee__record_decision');
  expect(rAgy.liveApply).not.toHaveBeenCalled();
  expect(manager['profileIdOf'](rAgy.sessionId)).toBe(prevAgyProfileId);
  expect(manager['profileOf'](rAgy.sessionId).disabledTools).not.toContain('mcp__cosyee__record_decision');

  // 4. apply === 'new' 只影响之后新建的会话，所有存活会话保留各自的快照
  const before = [rPi, rAgy, rCodex, rClaude].map(r => [r.liveApply.mock.calls.length, manager['profileIdOf'](r.sessionId)]);
  await manager.applyToolProfile({ tools: { ls: true, NotebookEdit: false } }, 'new');
  expect([rPi, rAgy, rCodex, rClaude].map(r => [r.liveApply.mock.calls.length, manager['profileIdOf'](r.sessionId)])).toEqual(before);
  expect(manager['profileOf'](rPi.sessionId).disabledTools).toContain('ls');
  expect(manager['profiles'].current().profile.disabledTools).toContain('NotebookEdit');

  // 5. 拒绝停用锁定或宿主永久封禁工具
  await expect(manager.applyToolProfile({ tools: { read_file: false } }, 'live')).rejects.toThrow('锁定');
  await expect(manager.applyToolProfile({ tools: { invoke_subagent: false } }, 'live')).rejects.toThrow('封禁');
});

it('仅本会话的混合草稿更新默认，但不影响其他已开会话', async () => {
  const open = (sid: string) => {
    engines.set(sid, { engine: 'pi', accountId: 'a' });
    manager['runners'].set(sid, manager['createEngine'](sid, root, false, { ...config, model: 'provider/model' }, false));
    const runner = host.last(sid);
    runner.start();
    vi.spyOn(runner, 'liveApply');
    return runner;
  };
  const one = open('11111111-1111-4111-8111-111111111111'), two = open('33333333-3333-4333-8333-333333333333');
  const previous = manager['profileOf'](two.sessionId);
  const tools = { tools: { ls: false }, agents: { research: false }, subagents: { ...previous.subagents, hiddenAgents: ['Explore'] } };
  const result = await manager.coordinator.run({ type: 'configure', sessionId: one.sessionId, config: { tools } }, { by: 'user' });
  expect(result).toMatchObject({ status: 'done', configured: { fields: { tools: { ok: true } } } });
  expect(one.liveDisabled).toContain('ls');
  expect(manager['profileOf'](one.sessionId).disabledAgents).toContain('research');
  expect(manager['profiles'].current().profile).toEqual(manager['profileOf'](one.sessionId));
  expect(two.liveApply).not.toHaveBeenCalled();
  expect(manager['profileOf'](two.sessionId)).toEqual(previous);
});

it('同引擎两个会话：session 只改目标会话，live 改全部，已恢复的会话不再停用', async () => {
  const open = (sid: string) => {
    engines.set(sid, { engine: 'pi', accountId: 'a' });
    manager['runners'].set(sid, manager['createEngine'](sid, root, false, { ...config, model: 'provider/model' }, false));
    const runner = host.last(sid);
    runner.start();
    vi.spyOn(runner, 'liveApply');
    return runner;
  };
  const one = open('11111111-1111-4111-8111-111111111111'), two = open('33333333-3333-4333-8333-333333333333');
  await manager.applyToolProfile({ tools: { ls: false } }, 'session', one.sessionId);
  expect(one.liveDisabled).toContain('ls');
  expect(two.liveApply).not.toHaveBeenCalled();
  expect(manager['denyForSession'](two.sessionId)).not.toContain('ls');
  await manager.applyToolProfile({ tools: { record_decision: false } }, 'live');
  for (const runner of [one, two]) expect(runner.liveDisabled).toContain('mcp__cosyee__record_decision');
  await manager.applyToolProfile({ tools: { ls: true, record_decision: true } }, 'live');
  for (const runner of [one, two]) {
    expect(runner.liveDisabled).not.toContain('mcp__cosyee__record_decision');
    expect(runner.liveDisabled).not.toContain('ls');
  }
});
