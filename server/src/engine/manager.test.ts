import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ModelEffortMeta, SessionConfig, StopInfo } from '@cosyee/shared';
import { Manager, retryPromptText } from '../claude/manager.js';
import { StopStore } from '../stops.js';
import { DotState } from '../state.js';
import { StateStore } from '../workspaces.js';
import { Sessions } from '../sessions.js';
import { parseAgyUsage, parseCodexUsage } from '../usage.js';
import { TranscriptStore } from './kit/transcript.js';
import { SessionEngines } from './sessionEngines.js';
import type { EngineModel } from './types.js';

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
let engines: SessionEngines;
let manager: Manager;
const codexModels = vi.fn<(account?: string, refresh?: boolean) => Promise<EngineModel[]>>();
const agyModels = vi.fn<() => Promise<{ id: string; name: string }[]>>();
const piModels = vi.fn<(account?: string, refresh?: boolean) => Promise<(EngineModel & ModelEffortMeta)[]>>();
const config = { model: 'gemini-4-neon-low', effort: 'high' } as const;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-engine-'));
  vi.stubEnv('COSYEE_HOME', root);
  vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(root, 'claude'));
  engines = new SessionEngines();
  const dots = new DotState(new StateStore(path.join(root, 'state.json')));
  agyModels.mockReset().mockResolvedValue([]);
  codexModels.mockReset().mockResolvedValue([]);
  piModels.mockReset().mockResolvedValue([{ id: 'provider/model', name: 'Model' }]);
  manager = new Manager({
    browserCardDir: root,
    agyModels, codexModels,
    engines, dots, sessions: new Sessions(dots),
    engineAccount: (_engine: string, account = 'a') => ({ id: account, dir: path.join(root, account) }),
    piModels,
    configs: { get: () => config, set: vi.fn() },
  } as never);
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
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
  expect(runner.accountId).toBe(engine === 'claude' ? null : 'a');
});

it.each(['agy', 'pi', 'codex'] as const)('%s 主会话占用被拒绝时不创建实例或改绑', async engine => {
  const binding = { engine, accountId: 'a' };
  engines.set(id, binding);
  const useAccount = vi.fn(() => null);
  const engineAccount = vi.fn(() => ({ id: 'a', dir: path.join(root, 'a') }));
  const m = new Manager({
    dots: manager['dots'], sessions: manager['sessions'], engines, deferRecover: true, engineAccount, useAccount,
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
  const bindings = new SessionEngines();
  const sessions = manager['sessions'];
  sessions.setFlags({
    isDeleted: () => false, pinKind: () => null,
    engineOf: sid => bindings.knownEngineId(sid),
    accountOf: sid => bindings.get(sid).accountId ?? null,
  });
  await new TranscriptStore(id, root).user('first', '33333333-3333-4333-8333-333333333333');
  expect(await sessions.list(root)).toMatchObject([{ id, engine: undefined, account: 'old' }]);
});

it.each([undefined, 'claude', 'agy', 'retired'])('未知绑定拒绝 WS 发送和内部执行，指定类型 %s', engine => {
  const old = { engine: 'retired', accountId: 'old', nativeId: 'native' };
  fs.writeFileSync(path.join(root, 'session-engines.json'), JSON.stringify({ [id]: old }));
  const resolve = vi.fn();
  const engineAccount = vi.fn();
  const m = new Manager({
    engines: new SessionEngines(), dots: manager['dots'], sessions: manager['sessions'],
    accounts: { resolve }, engineAccount, retryPollMs: 0,
  } as never);
  const build = vi.spyOn(m as any, 'buildRunner');
  const send = vi.fn();
  const cfg = { model: 'sonnet', effort: 'medium', engine };
  m.handle({ send } as never, { t: 'send', sessionId: id, cwd: root, text: 'test', config: cfg } as never);
  expect(send).toHaveBeenCalledWith({ t: 'error', message: '会话引擎不可用：retired' });
  expect(() => m['sendInternal'](id, root, '继续', config)).toThrow('引擎不可用');
  expect(() => m['createEngine'](id, root, false, config, false)).toThrow('引擎不可用');
  expect(build).not.toHaveBeenCalled();
  expect(resolve).not.toHaveBeenCalled();
  expect(engineAccount).not.toHaveBeenCalled();
  expect(new SessionEngines().get(id)).toEqual(old);
});

it('WS 新建时保存引擎与账号，拒绝更换引擎', () => {
  const send = vi.spyOn(manager as any, 'sendInternal').mockImplementation(() => {});
  manager.handle({ send: vi.fn() } as never, {
    t: 'send', sessionId: id, cwd: root, text: 'test', isNew: true, account: 'b', config: { ...config, engine: 'agy' },
  } as never);
  expect(send).toHaveBeenCalledOnce();
  expect(new SessionEngines().get(id)).toEqual({ engine: 'agy', accountId: 'b' });
  expect(() => manager.validateSessionConfig(id, { ...config, engine: 'pi' }, true)).toThrow();
});

it.each(['agy', 'pi'] as const)('%s 排空停机后换号，以原生会话启动', async engine => {
  const nativeId = engine === 'agy' ? 'native' : path.join(root, 'pi.jsonl');
  engines.set(id, { engine, accountId: 'a', nativeId });
  const dir = path.join(root, 'a', 'conversations');
  fs.mkdirSync(dir, { recursive: true });
  for (const suffix of ['', '-wal', '-shm']) fs.writeFileSync(path.join(dir, 'native.db' + suffix), 'data' + suffix);
  manager['cwdOf'].set(id, root);
  const steps: string[] = [];
  vi.spyOn(manager, 'drainSession').mockImplementation(async () => { steps.push('drain'); return 'idle' as const; });
  vi.spyOn(manager, 'awaitRunnerExit').mockImplementation(async () => { steps.push('exit'); });
  vi.spyOn(manager, 'resumeSession').mockImplementation(async () => { steps.push('resume'); });
  vi.spyOn(manager as any, 'createEngine').mockReturnValue({
    setDraining: vi.fn(), setHoldForRestart: vi.fn(), loadSession: async () => { steps.push('load'); },
  });
  expect(await manager.switchSessionAccount(id, 'b')).toEqual({ ok: true });
  expect(steps).toEqual(['drain', 'exit', 'load', 'resume']);
  expect(new SessionEngines().get(id)).toEqual({ engine, accountId: 'b', nativeId });
  const dest = path.join(root, 'b', 'conversations');
  if (engine === 'pi') expect(fs.existsSync(dest)).toBe(false);
  else for (const suffix of ['', '-wal', '-shm']) {
    expect(fs.readFileSync(path.join(dest, 'native.db' + suffix), 'utf8')).toBe('data' + suffix);
  }
});

it('agy 额度映射到 UsageProvider 的窗口', () => {
  expect(parseAgyUsage({ command: { data: { groups: [{ buckets: [{ window: 'weekly', remaining_fraction: 0.25 }] }] } } }, 10))
    .toMatchObject({ at: 10, limits: [{ kind: 'weekly', percent: 75 }] });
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
  expect(full.map(e => e.id)).toEqual(['claude', 'agy', 'codex', 'pi']);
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

it('engineList 指定 Claude 账号缓存未命中时不探测其他来源', async () => {
  const { engineAccount, activeId, cliModels } = observeModelSources();
  expect(await manager.engineList('b', true, 'claude')).toMatchObject([{ id: 'claude', models: [] }]);
  expect(cliModels.mock.calls).toEqual([['b']]);
  for (const mock of [activeId, engineAccount, agyModels, codexModels, piModels]) expect(mock).not.toHaveBeenCalled();
});

it('engineList 指定账号刷新失败仅回退该族该账号的缓存或静态表', async () => {
  const { engineAccount, cliModels } = observeModelSources();
  const cached = [{ id: 'saved', name: 'Saved' }];
  for (const [engine, load] of [['agy', agyModels], ['codex', codexModels], ['pi', piModels]] as const) {
    engineAccount.mockClear();
    load.mockResolvedValueOnce(cached).mockRejectedValue(new Error('offline'));
    const list = async (account: string) => (await manager.engineList(account, true, engine))[0].models;
    expect(await list('a')).toEqual(cached);
    expect(await list('a')).toEqual(cached);
    expect(await list('b')).toEqual(engine === 'agy' ? [expect.objectContaining({ id: 'gemini-4-hydrogen-low' })] : []);
    expect(engineAccount.mock.calls.every(([family]) => family === engine)).toBe(true);
  }
  expect(cliModels).not.toHaveBeenCalled();
});

it('validateEngineModels 只加载待校验账号，交接仅加载整理和目标引擎', async () => {
  const { engineAccount, cliModels } = observeModelSources();
  await manager.validateEngineModels('pi', [{ account: 'b', model: 'provider/model' }]);
  expect(piModels.mock.calls).toEqual([['b', false]]);
  expect(engineAccount.mock.calls.every(([family, account]) => family === 'pi' && account === 'b')).toBe(true);
  expect(codexModels).not.toHaveBeenCalled();
  engines.set(id, { engine: 'codex', accountId: 'a' });
  manager['cwdOf'].set(id, root);
  codexModels.mockResolvedValue([{ id: 'source', name: 'Source' }]);
  const result = await manager.handoffSession(id, {
    organize: { account: 'a', model: 'source' },
    target: { engine: 'pi', account: 'c', model: 'unsupported' },
  });
  expect(result).toMatchObject({ ok: false, code: 400, error: '模型不可用' });
  expect(codexModels.mock.calls).toEqual([['a', false]]);
  expect(piModels.mock.calls).toEqual([['b', false], ['c', false]]);
  expect(agyModels).not.toHaveBeenCalled();
  expect(cliModels).not.toHaveBeenCalled();
});

it('Agy 按默认账号加载完整模型，刷新失败沿用同账号缓存，其他账号回退静态表', async () => {
  const models = [{ id: 'gemini-4-hydrogen-high', name: 'High' }];
  agyModels.mockResolvedValueOnce(models).mockRejectedValue(new Error('offline'));
  const list = async (account?: string, refresh = false) =>
    (await manager.engineList(account, refresh)).find(e => e.id === 'agy')!.models;
  expect(await list()).toEqual(models);
  expect(agyModels).toHaveBeenCalledWith('a', false);
  expect(await list('a', true)).toEqual(models);
  expect(agyModels).toHaveBeenCalledWith('a', true);
  expect(await list('b')).toEqual([expect.objectContaining({ id: 'gemini-4-hydrogen-low' })]);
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
  const start = () => manager.handoffSession(id, { organize: choice, target: choice });
  piModels.mockResolvedValue([]);
  expect(await start()).toMatchObject({ ok: false, code: 400, error: '模型不可用' });
  expect(piModels.mock.calls).toEqual([['a', false]]);
  Object.assign(manager, { engineAccount: () => ({ id: 'b', dir: root }) });
  expect(await start()).toMatchObject({ ok: false, code: 404 });
  expect(piModels).toHaveBeenCalledOnce();
  expect(manager.takePendingHandoff(id)).toBeNull();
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

it('Pi 换号校验按目标账号模型元数据校验动态 effort', async () => {
  engines.set(id, { engine: 'pi', accountId: 'a' });
  piModels.mockResolvedValue([{ id: 'provider/model', name: 'Model', efforts: ['none', 'high', 'custom'] }]);
  await manager.engineList('a');
  expect(manager.validateAccountSwitch(id, 'a', { model: 'provider/model', effort: 'custom' as never })).toEqual({ ok: true });
  expect(manager.validateAccountSwitch(id, 'a', { model: 'provider/model', effort: 'medium' })).toMatchObject({ ok: false, code: 400 });
  const fresh = new Manager({
    engines: new SessionEngines(), dots: manager['dots'], sessions: manager['sessions'],
    engineAccount: (_engine: string, account = 'a') => ({ id: account, dir: path.join(root, account) }),
    piModels,
    configs: { get: () => ({ engine: 'pi', model: 'any/model', effort: 'custom' }), set: vi.fn() },
  } as never);
  fresh['engines']!.set(id, { engine: 'pi', accountId: 'a' });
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
    engines, dots: manager['dots'], sessions: manager['sessions'],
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
    engines, dots: manager['dots'], sessions: manager['sessions'],
    engineAccount: (_engine: string, account = 'a') => ({ id: account, dir: path.join(root, account) }),
    piModels, configs: { get: () => null, set: vi.fn() },
  } as never);
  await m.engineList('a');
  const sid = '22222222-2222-4222-8222-222222222224';
  engines.set(sid, { engine: 'pi', accountId: 'a' });
  const cfgMap = new Map<string, SessionConfig>([[sid, { engine: 'pi', model: 'provider/model', effort: 'max' }]]);
  Object.assign(m, { configs: { get: (k: string) => cfgMap.get(k) ?? null, set: (k: string, c: SessionConfig) => void cfgMap.set(k, { ...c }) } });
  expect(m.applyModelToSession(sid, 'a', 'provider/model')).toMatchObject({ effort: 'max' });
  expect(m.applyModelToSession(sid, 'a', 'provider/model', 'medium')).toMatchObject({ effort: 'high' });
  expect(m.alignConfigToAccount(sid, 'a')).toMatchObject({ model: 'provider/model', effort: 'high' });
  // 当前模型不在目标账号列表：按账号默认/首个可用模型对齐；空目录保持原样
  cfgMap.set(sid, { engine: 'pi', model: 'old/model', effort: 'none' });
  expect(m.alignConfigToAccount(sid, 'a')).toMatchObject({ model: 'provider/model', effort: 'none' });
  const empty = new Manager({
    engines, dots: manager['dots'], sessions: manager['sessions'],
    engineAccount: (_engine: string, account = 'a') => ({ id: account, dir: path.join(root, account) }),
    piModels: async () => [],
    configs: { get: (k: string) => cfgMap.get(k) ?? null, set: (k: string, c: SessionConfig) => void cfgMap.set(k, { ...c }) },
  } as never);
  await empty.engineList('a');
  cfgMap.set(sid, { engine: 'pi', model: 'old/model', effort: 'custom' as never });
  expect(empty.alignConfigToAccount(sid, 'a')).toMatchObject({ model: 'old/model', effort: 'custom' });
});

it.each(['agy', 'pi'] as const)('%s 分支复制同根历史并绑定新原生会话', async engine => {
  const store = new TranscriptStore(id, root);
  await store.user('first', '33333333-3333-4333-8333-333333333333');
  engines.set(id, { engine, nativeId: 'source', accountId: 'a' });
  const fork = vi.fn(async () => 'branch');
  manager['runners'].set(id, { engine, accountId: 'a', config, caps: { fork: true }, fork } as never);
  const branch = await manager.fork(id, root);
  expect(fork).toHaveBeenCalledOnce();
  expect(engines.get(branch.sessionId)).toEqual({ engine, nativeId: 'branch', accountId: 'a' });
  const copy = new TranscriptStore(branch.sessionId, root);
  expect(fs.readFileSync(copy.file, 'utf8')).toContain(branch.sessionId);
});

it('agy 复制失败时回到原账号并请求交接', async () => {
  engines.set(id, { engine: 'agy', accountId: 'a', nativeId: 'missing' });
  manager['cwdOf'].set(id, root);
  vi.spyOn(manager, 'drainSession').mockResolvedValue('idle');
  const handoff = vi.spyOn(manager, 'handoffSession').mockResolvedValue({ ok: true });
  expect(await manager.switchSessionAccount(id, 'b')).toEqual({ ok: true });
  expect(engines.get(id).accountId).toBe('a');
  expect(handoff).toHaveBeenCalledOnce();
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
  const original: SessionConfig = { engine, model: 'original', effort: 'high', permissionMode: 'plan' };
  let current = original;
  const target = { account: 'b', model: 'provider/compact' };
  const models = async () => [{ id: target.model, name: 'Compact' }];
  const loggedIn = vi.fn(() => true);
  const m = new Manager({
    engines, stops, dots: new DotState(store), sessions: manager['sessions'], retryPollMs: 0,
    configs: { get: () => current, set: (_, cfg) => { current = cfg; } },
    engineAccount: (_, account = 'a') => ({ id: account, dir: path.join(root, account) }),
    engineLoggedIn: loggedIn, agyModels: models, codexModels: models, piModels: models,
  });
  const nativeId = 'native';
  const binding = { engine, nativeId, ...(engine === 'pi' ? {} : { accountId: 'a' }) };
  engines.set(id, binding);
  vi.stubEnv('COSYEE_CODEX_ACCOUNTS_DIR', path.join(root, 'codex-accounts'));
  const file = (account: string) => engine === 'agy' ? path.join(root, account, 'conversations', 'native.db')
    : engine === 'codex' ? path.join(root, 'codex-accounts', account, 'sessions', 'native.jsonl') : path.join(root, 'shared.jsonl');
  fs.mkdirSync(path.dirname(file('a')), { recursive: true });
  fs.writeFileSync(file('a'), 'initial');
  const events: string[] = [];
  vi.spyOn(m as any, 'createEngine').mockImplementation((...args: unknown[]) => {
    const accountId = engines.get(id).accountId!;
    const runner = {
      accountId, engine, config: args[3], status: 'idle', alive: true, exited: true, cwd: root,
      setDraining() {}, setHoldForRestart() {}, queueItems: () => [], promptItems: () => [],
      shutdown() { events.push('stop ' + accountId); },
      async loadSession() {
        events.push('load ' + accountId + ' ' + fs.readFileSync(file(accountId), 'utf8'));
        if (engine === 'pi') engines.set(id, { engine, accountId, nativeId: 'updated' });
      },
      send(text: string, cfg: SessionConfig) {
        events.push([accountId, cfg.model, text].join(' '));
        if (text === '/compact') {
          fs.writeFileSync(file(accountId), 'compacted');
          m['onRunnerTurnEnd'](id, runner as never, root, { ok: true, compactedInTurn: true } as never);
        }
      },
    };
    return runner;
  });
  const stop: StopInfo = { kind: 'rate_limit', state: 'waiting', reason: 'limit', at: 1, attempts: 0, cwd: root };
  stops.set(id, stop);
  loggedIn.mockReturnValueOnce(false);
  expect(m.setStopOnReset(id, 'compact', target)).toMatchObject({ ok: false, error: expect.stringContaining('未登录') });
  expect(await m['executeQuotaCompact'](id, stop, target)).toEqual({ ok: true });
  expect(events).toEqual([
    'load b initial', 'b provider/compact /compact', 'stop b', 'load a compacted', 'a original ' + retryPromptText('rate_limit'),
  ]);
  expect(current).toEqual(original);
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
  const set = vi.fn();
  const m = new Manager({
    engines, stops, dots: new DotState(store), sessions: manager['sessions'], deferRecover: true, retryPollMs: 0,
    configs: { get: () => null, set },
    engineAccount: (_, account = 'a') => ({ id: account, dir: path.join(root, account) }),
  });
  const create = vi.spyOn(m as any, 'createEngine');
  m.handle({ send: vi.fn() }, { t: 'send', sessionId: id, id, cwd: root, config: originalConfig, text: '追加', isNew: false });
  expect(stops.get(id)).toEqual(info);
  expect(m['queueStore']?.read(id)).toMatchObject([{ text: '追加', state: 'held' }]);
  expect(await m.switchSessionAccount(id, 'b')).toMatchObject({ ok: false, code: 409 });
  m.startRecovery();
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
    engines, stops, dots: new DotState(store), sessions: manager['sessions'], retryPollMs: 0,
    configs: { get: () => ({ ...config, engine: 'agy' }), set: vi.fn() },
    engineAccount: (_, account = 'a') => ({ id: account, dir: path.join(root, account) }),
    agyModels: async () => [{ id: 'compact', name: 'Compact' }],
  });
  engines.set(id, { engine: 'agy', accountId: 'a', nativeId: 'missing' });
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
  expect(await m['executeQuotaCompact'](id, stop, { account: 'b', model: 'compact' })).toEqual({ ok: false, error });
  expect(events).toHaveBeenLastCalledWith({ sessionId: id, state: 'failed', from: 'a', to: 'b', error });
  expect(handoff).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
  expect(stops.get(id)).toMatchObject({ state: 'waiting', error });
  expect(engines.get(id)).toEqual({ engine: 'agy', accountId: 'a', nativeId: 'missing' });
  await m.shutdown();
  await store.idle();
});

it('agy 上下文使用最近上报的窗口，返回静态原生+桥工具目录并开放 toolsManaged', async () => {
  engines.set(id, { engine: 'agy', accountId: 'a', nativeId: 'native' });
  const r = manager['createEngine'](id, root, false, config, false);
  (r as any).extra.onContext(20, 1000);
  (r as any).extra.onContext(375, 1500);
  const usage = await manager['fetchContext'](r);
  expect(usage).toMatchObject({ usedTokens: 375, totalTokens: 1500, percent: 25, toolTokensKnown: false });
  expect(usage.toolsManaged).toBeUndefined();
  expect(usage.tools).toEqual(expect.arrayContaining(['read_file', 'run_command', 'ask_question', 'Skill', 'mcp__cosyee__delegate']));
  expect(usage.tools).not.toContain('invoke_subagent');
  expect(usage.toolCatalog?.ask_question).toMatchObject({ source: 'builtin', lockedReason: 'fixed_builtin' });
  expect(usage.toolCatalog?.invoke_subagent).toMatchObject({ lockedReason: 'host_blocked', active: false });
});

it('agy / pi / codex 上下文保留真实原生工具名、合并静态目录并补齐 delegate 从属项', async () => {
  const cases = [
    { engine: 'agy' as const, raw: ['Skill', 'mcp__cosyee__delegate', 'mcp__cosyee__delegate'], mustInclude: ['read_file', 'Skill', 'mcp__cosyee__delegate', 'mcp__cosyee__delegate_send'] },
    { engine: 'pi' as const, raw: ['read', 'bash', 'find', 'ls', 'mcp__cosyee__delegate'], mustInclude: ['read', 'bash', 'find', 'ls', 'mcp__cosyee__delegate'] },
    { engine: 'codex' as const, raw: ['exec_command', 'view_image', 'Skill', 'mcp__cosyee__delegate'], mustInclude: ['exec_command', 'view_image', 'Skill', 'mcp__cosyee__delegate'] },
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
  expect(real.tools).toEqual(expect.arrayContaining(['read', 'bash', 'ls', 'mcp__cosyee__delegate']));

  req.mockResolvedValueOnce({ totalTokens: 0, maxTokens: 0 });
  const empty = await manager['fetchContext'](r);
  expect(empty).toMatchObject({ usedTokens: 0, totalTokens: 0, percent: 0, toolTokensKnown: false });

  (r as any).extra.onContext(400, 1000);
  req.mockRejectedValueOnce(new Error('rpc timeout'));
  const fallback = await manager['fetchContext'](r);
  expect(fallback).toMatchObject({ usedTokens: 400, totalTokens: 1000, percent: 40, toolTokensKnown: false });
});

it('宿主压缩使用窗口比例，在回合结束时进入清单轮', () => {
  engines.set(id, { engine: 'agy', accountId: 'a', nativeId: 'native' });
  const r = manager['createEngine'](id, root, false, config, false);
  manager['runners'].set(id, r);
  vi.spyOn(r, 'canReset').mockReturnValue(true);
  const check = vi.spyOn(manager as any, 'startCompactCheck').mockImplementation(() => {});
  (r as any).extra.onContext(85000, 100000);
  manager['onRunnerTurnEnd'](id, r, root, { ok: true } as never);
  expect(check).toHaveBeenCalledOnce();
});

function pausedAgy(queued = false) {
  engines.set(id, { engine: 'agy', accountId: 'a', nativeId: 'native' });
  const r = manager['createEngine'](id, root, false, config, false);
  manager['runners'].set(id, r);
  vi.spyOn(r, 'alive', 'get').mockReturnValue(true);
  vi.spyOn(manager as any, 'fetchContext').mockResolvedValue(undefined);
  const send = vi.spyOn(manager as any, 'sendToRunner').mockImplementation(() => {});
  const end = (flags = {}) => manager['onRunnerTurnEnd'](id, r, root, {
    ok: true, interrupted: false, compactedInTurn: false, compactRequestedInTurn: false, ...flags,
  });
  const init = (r as any).opts;
  (r as any).extra.onContext(149999, 1000000);
  expect(init.shouldPauseForCompact()).toBe(false);
  (r as any).extra.onContext(150000, 1000000);
  expect(init.shouldPauseForCompact()).toBe(true);
  if (queued) vi.spyOn(r, 'reclaimStdinQueued').mockReturnValue([{ id: 'q', text: '追加', at: 1, mode: 'later' }]);
  end({ pausedForCompact: true });
  expect(init.shouldPauseForCompact()).toBe(false);
  expect(send.mock.calls[0]?.[4]).toMatchObject({ origin: 'compact-check' });
  return { end, send, init };
}

it('AGY 主动暂停后仅在确认边界且轮末成功时自动继续一次', () => {
  const { end, send, init } = pausedAgy();
  end();
  expect(send.mock.calls[1]?.[2]).toBe('/compact');
  init.compression.boundary();
  init.hooks.onCompactSettled();
  expect(send).toHaveBeenCalledTimes(2);
  end({ compactedInTurn: true });
  expect(send).toHaveBeenCalledTimes(3);
  expect(send.mock.calls[2]?.[4]).toMatchObject({ origin: 'continue' });
  expect(init.shouldPauseForCompact()).toBe(false);
});

it('AGY 同一个 prompt 内已恢复业务时立即结算压缩，五分钟后不打断，也不另发继续', () => {
  vi.useFakeTimers();
  try {
    const { end, send, init } = pausedAgy();
    const interrupt = vi.spyOn(manager['runners'].get(id)!, 'interrupt');
    end();
    init.hooks.onEvent({ type: 'system', subtype: 'compact_boundary',
      compact_metadata: { post_tokens: 47290, resumed_in_turn: true } });
    expect(manager['compression'].snapshot(id)).toMatchObject({ phase: 'done', after: 47290 });
    vi.advanceTimersByTime(301000);
    expect(interrupt).not.toHaveBeenCalled();
    expect(manager['compactFlows'].has(id)).toBe(false);
    end({ compactedInTurn: true, resumedAfterCompact: true });
    expect(send).toHaveBeenCalledTimes(2);
  } finally { vi.useRealTimers(); }
});

it.each([true, false])('AGY 同轮恢复后再次越线，允许重新整理（主动暂停=%s）', pausedForCompact => {
  const { end, send, init } = pausedAgy();
  end();
  init.hooks.onEvent({ type: 'system', subtype: 'compact_boundary',
    compact_metadata: { post_tokens: 59907, resumed_in_turn: true } });
  expect(init.shouldPauseForCompact()).toBe(false);
  init.compression.usage(310866, 1000000);
  expect(init.shouldPauseForCompact()).toBe(true);
  end({ compactedInTurn: true, resumedAfterCompact: true, pausedForCompact });
  expect(send).toHaveBeenCalledTimes(3);
  expect(send.mock.calls[2]?.[4]).toMatchObject({ origin: 'compact-check' });
  expect(!!manager['compactFlows'].get(id)?.pausedTask).toBe(pausedForCompact);
});

it('AGY 暂停前未送出的追加在压缩成功后只投递一次，替代继续', () => {
  const { end, send, init } = pausedAgy(true);
  end();
  init.compression.boundary();
  end({ compactedInTurn: true });
  expect(send).toHaveBeenCalledTimes(3);
  expect(send.mock.calls[2]?.[2]).toBe('追加');
  expect(send.mock.calls[2]?.[4]).toMatchObject({ msgId: 'q', mode: 'later' });
  expect(manager['queueStore']?.read(id)).toEqual([]);
});

it.each(['整理中断', '压缩失败', '边界后停止'])('AGY %s 时不续跑，追加留在队列', reason => {
  const { end, send, init } = pausedAgy(true);
  if (reason !== '整理中断') end();
  if (reason === '边界后停止') init.compression.boundary();
  end({ ok: false, interrupted: reason !== '压缩失败', compactedInTurn: reason === '边界后停止' });
  expect(send).toHaveBeenCalledTimes(reason === '整理中断' ? 1 : 2);
  expect(manager['compression'].snapshot(id)?.phase).toBe('failed');
  expect(manager['queueStore']?.read(id)).toMatchObject([{ id: 'q', text: '追加', state: 'held', heldReason: 'paused' }]);
  expect(manager['hasUndeliveredPersistedQueue'](id)).toBe(false);
  manager['flushPersistedQueueBeforeSend'](id, root, config);
  expect(send).toHaveBeenCalledTimes(reason === '整理中断' ? 1 : 2);
});

it('AGY 压缩成功后追加投递失败，保留原消息且不自动重发', () => {
  const { end, send, init } = pausedAgy(true);
  end();
  init.compression.boundary();
  send.mockImplementationOnce(() => { throw Error('发送失败'); });
  end({ compactedInTurn: true });
  expect(manager['queueStore']?.read(id)).toMatchObject([{ id: 'q', text: '追加', heldReason: 'paused' }]);
  expect(manager['hasUndeliveredPersistedQueue'](id)).toBe(false);
});

it('回退先回复发起连接，再通知侧栏', async () => {
  const events: string[] = [];
  manager['runners'].set(id, {
    alive: true, cwd: root, caps: { rewind: 'native' }, rewind: async () => ({ rewound: true }),
  } as never);
  vi.spyOn(manager as any, 'changed').mockImplementation(() => events.push('changed'));
  await manager.rewindSession(id, root, 'target', config, () => events.push('reply'));
  expect(events).toEqual(['reply', 'changed']);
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

it('主会话 Codex 优先读取最新账号模型能力：刷新立即生效且不串账号', async () => {
  engines.set(id, { engine: 'codex', accountId: 'a' });
  codexModels.mockImplementation(async (account, refresh) => [{
    id: account === 'a' ? (refresh ? 'a-new' : 'a-old') : 'b-new',
    name: 'Model',
    efforts: account === 'a' && refresh ? ['low', 'high', 'persistent'] : ['low'],
    defaultEffort: account === 'a' && refresh ? 'high' : 'low',
  }]);
  await manager.engineList('a');
  const run = manager['createEngine'](id, root, true, { engine: 'codex', model: 'a-old', effort: 'default' }, false);
  expect(await run.caps.models()).toEqual([{ id: 'a-old', name: 'Model', efforts: ['low'], defaultEffort: 'low' }]);
  await manager.engineList('a', true);
  expect(await run.caps.models()).toEqual([{
    id: 'a-new', name: 'Model', efforts: ['low', 'high', 'persistent'], defaultEffort: 'high',
  }]);
  await manager.engineList('b', true);
  expect(await run.caps.models()).toEqual([{
    id: 'a-new', name: 'Model', efforts: ['low', 'high', 'persistent'], defaultEffort: 'high',
  }]);
});

it('Codex 缺失 rollout 时保留原绑定并报错', async () => {
  engines.set(id, { engine: 'codex', accountId: 'a', nativeId: 'missing' });
  manager['cwdOf'].set(id, root);
  vi.spyOn(manager, 'drainSession').mockResolvedValue('idle');
  const events = vi.spyOn(manager, 'emitAccountSwitch');
  const bind = vi.spyOn(engines, 'set');
  const error = '未找到 Codex 会话记录';
  expect(await manager.switchSessionAccount(id, 'b')).toEqual({ ok: false, code: 409, error });
  expect(events).toHaveBeenLastCalledWith({ sessionId: id, state: 'failed', from: 'a', to: 'b', error });
  expect(bind).not.toHaveBeenCalled();
  expect(engines.get(id)).toEqual({ engine: 'codex', accountId: 'a', nativeId: 'missing' });
});

it('Codex 额度转换为主会话用量', () => {
  expect(parseCodexUsage({ rateLimits: { primary: { usedPercent: 20 }, secondary: { usedPercent: 40 } } }, 1))
    .toMatchObject({ at: 1, limits: [{ kind: 'session', percent: 20 }, { kind: 'weekly', percent: 40 }] });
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
  await manager.applyToolProfile({ tools: { EnterPlanMode: false } }, 'session', rCodex.sessionId);
  expect(rCodex.liveApply).toHaveBeenCalledTimes(1);
  expect(rCodex.liveDisabled).toContain('EnterPlanMode');
  expect(rAgy.liveApply).not.toHaveBeenCalled();
  expect(manager['profileIdOf'](rAgy.sessionId)).toBe(prevAgyProfileId);
  expect(manager['profileOf'](rAgy.sessionId).disabledTools).not.toContain('EnterPlanMode');

  // 4. 拒绝停用锁定或宿主永久封禁工具
  await expect(manager.applyToolProfile({ tools: { read_file: false } }, 'live')).rejects.toThrow('锁定');
  await expect(manager.applyToolProfile({ tools: { invoke_subagent: false } }, 'live')).rejects.toThrow('封禁');
});
