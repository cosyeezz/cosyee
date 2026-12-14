import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Manager } from '../claude/manager.js';
import { DotState } from '../state.js';
import { StateStore } from '../workspaces.js';
import { Sessions } from '../sessions.js';
import { parseAgyUsage, parseCodexUsage } from '../usage.js';
import { TranscriptStore } from './kit/transcript.js';
import { SessionEngines } from './sessionEngines.js';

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
const codexModels = vi.fn<(account?: string) => Promise<{ id: string; name: string }[]>>();
const agyModels = vi.fn<() => Promise<{ id: string; name: string }[]>>();
const config = { model: 'gemini-4-neon-low', effort: 'high' } as const;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-engine-'));
  vi.stubEnv('COSYEE_HOME', root);
  vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(root, 'claude'));
  engines = new SessionEngines();
  const dots = new DotState(new StateStore(path.join(root, 'state.json')));
  agyModels.mockReset().mockResolvedValue([]);
  codexModels.mockReset().mockResolvedValue([]);
  manager = new Manager({
    browserCardDir: root,
    agyModels, codexModels,
    engines, dots, sessions: new Sessions(dots),
    engineAccount: (_engine: string, account = 'a') => ({ id: account, dir: path.join(root, account) }),
    piModels: async () => [{ id: 'provider/model', name: 'Model' }],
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

it('agy 上下文使用最近上报的窗口，工具不继承 Claude 配置', async () => {
  engines.set(id, { engine: 'agy', accountId: 'a', nativeId: 'native' });
  const r = manager['createEngine'](id, root, false, config, false);
  (r as any).extra.onContext(20, 1000);
  (r as any).extra.onContext(375, 1500);
  const usage = await manager['fetchContext'](r);
  expect(usage).toMatchObject({ usedTokens: 375, totalTokens: 1500, percent: 25, toolsManaged: false, tools: [] });
  expect(usage.disabledTools).toBeUndefined();
});

it('agy / pi / codex 上下文从 initInfo 读取真实工具并保持只读', async () => {
  const cases = [
    { engine: 'agy' as const, raw: ['Skill', 'mcp__cosyee__delegate', 'mcp__cosyee__delegate'], expected: ['Skill', 'mcp__cosyee__delegate'] },
    { engine: 'pi' as const, raw: ['read', 'bash', 'find', 'mcp__cosyee__delegate'], expected: ['Read', 'Bash', 'Glob', 'mcp__cosyee__delegate'] },
    { engine: 'codex' as const, raw: ['Bash', 'Read', 'Skill', 'mcp__cosyee__delegate'], expected: ['Bash', 'Read', 'Skill', 'mcp__cosyee__delegate'] },
  ];
  for (const c of cases) {
    const r = {
      sessionId: `${id}-${c.engine}`,
      cwd: root,
      engine: c.engine,
      caps: { controlRequests: [] },
      runningSubagent: () => 'delegate' as const,
      initInfo: async () => ({ model: config.model, tools: c.raw, skills: [] }),
    } as never;
    const usage = await manager['fetchContext'](r);
    expect(usage).toMatchObject({ toolsManaged: false, tools: c.expected });
    expect(usage.disabledTools).toBeUndefined();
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
  expect(real).toMatchObject({ usedTokens: 2500, totalTokens: 10000, percent: 25, toolsManaged: false, tools: [] });
  expect(real.disabledTools).toBeUndefined();

  req.mockResolvedValueOnce({ totalTokens: 0, maxTokens: 0 });
  const empty = await manager['fetchContext'](r);
  expect(empty).toMatchObject({ usedTokens: 0, totalTokens: 0, percent: 0, toolsManaged: false });

  (r as any).extra.onContext(400, 1000);
  req.mockRejectedValueOnce(new Error('rpc timeout'));
  const fallback = await manager['fetchContext'](r);
  expect(fallback).toMatchObject({ usedTokens: 400, totalTokens: 1000, percent: 40, toolsManaged: false });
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

it('Codex 缺失 rollout 时保留原绑定并报错', async () => {
  engines.set(id, { engine: 'codex', accountId: 'a', nativeId: 'missing' });
  manager['cwdOf'].set(id, root);
  vi.spyOn(manager, 'drainSession').mockResolvedValue('idle');
  expect(await manager.switchSessionAccount(id, 'b')).toMatchObject({ ok: false, error: expect.stringContaining('rollout') });
  expect(engines.get(id)).toMatchObject({ accountId: 'a', nativeId: 'missing' });
});

it('Codex 额度转换为主会话用量', () => {
  expect(parseCodexUsage({ rateLimits: { primary: { usedPercent: 20 }, secondary: { usedPercent: 40 } } }, 1))
    .toMatchObject({ at: 1, limits: [{ kind: 'session', percent: 20 }, { kind: 'weekly', percent: 40 }] });
});
