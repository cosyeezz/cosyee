import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionConfig } from '@cosyee/shared';
import { Manager } from '../claude/manager.js';
import { setUserAssetsRoot } from '../evolve/userAssets.js';
import { Sessions } from '../sessions.js';
import { DotState } from '../state.js';
import { ToolProfiles } from '../toolProfiles.js';
import { StateStore } from '../workspaces.js';
import { stubFixtureHome } from '../../test-setup/fixture-home.js';
import { TestStores } from '../../test-setup/state-stores.js';
import type { AgyEngine } from './agy/index.js';
import type { CodexEngine } from './codex/index.js';
import { engineToolLoad } from './kit/catalog.js';
import { engineRpc } from './kit/mcpBridge.js';
import type { PiEngine } from './pi/index.js';
import { SessionEngines } from './sessionEngines.js';
import type { MainEngine } from './types.js';

const fakeAgyPath = fileURLToPath(new URL('./agy/fake.mjs', import.meta.url));
const fakePiPath = fileURLToPath(new URL('./pi/fake-pi.mjs', import.meta.url));
const fakeCodexPath = fileURLToPath(new URL('./codex/fake-app-server.mjs', import.meta.url));

vi.mock('../delegate/agy.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../delegate/agy.js')>()),
  resolveAgy: () => 'fake-agy',
}));

vi.mock('../delegate/pi.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../delegate/pi.js')>()),
  resolvePiInfo: () => ({ rawPath: fakePiPath, cliJs: fakePiPath }),
}));

vi.mock('../delegate/codex.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../delegate/codex.js')>();
  return {
    ...actual,
    resolveCodexInfo: (env?: NodeJS.ProcessEnv) =>
      actual.resolveCodexInfo({ ...process.env, ...env, COSYEE_CODEX: fakeCodexPath }),
  };
});

vi.mock('./agy/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./agy/index.js')>();
  return {
    ...actual,
    createAgyEngine: (init: Parameters<typeof actual.createAgyEngine>[0], extra: Parameters<typeof actual.createAgyEngine>[1]) =>
      actual.createAgyEngine(
        init,
        extra.agyPath === 'fake-agy'
          ? { ...extra, agyPath: process.execPath, prefixArgs: [fakeAgyPath] }
          : extra,
      ),
  };
});

type NonClaudeEngine = 'agy' | 'pi' | 'codex';

const CONFIGS: Record<NonClaudeEngine, SessionConfig> = {
  agy: { model: 'gemini-4-hydrogen-low', effort: 'low' },
  pi: { model: 'test/one', effort: 'low' },
  codex: { model: 'gpt-5.3-codex', effort: 'low' },
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const stores = new TestStores();
let sessions: Sessions;
let root: string;
let assetsDir: string;
let engines: SessionEngines;
let profiles: ToolProfiles;
let manager: Manager;
let turnEvents: EventEmitter;
let shutdownCounts: Map<string, number>;
let createdRunners: Map<string, MainEngine[]>;
let seq = 0;

function makeSessionId(prefix: string): string {
  seq += 1;
  return `${prefix}-${String(seq).padStart(4, '0')}`;
}

function getShutdownCount(sessionId: string): number {
  return shutdownCounts.get(sessionId) ?? 0;
}

function getRunner(sessionId: string): MainEngine | undefined {
  return (manager as any).runners.get(sessionId);
}

function cwdFor(engine: NonClaudeEngine, sessionId: string): string {
  // fake.mjs 在进程 cwd 下查找 config/cosyee-main.mjs（由 COSYEE_HOME 写入 root/config）
  if (engine === 'agy') return root;
  const dir = path.join(root, 'cwds', sessionId);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function setCodexCompactMode(cwd: string, mode: string): void {
  fs.writeFileSync(path.join(cwd, 'compact-mode'), mode);
}

function waitTurnEnd(sessionId: string, timeoutMs = 15_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      turnEvents.off(sessionId, onDone);
      reject(new Error(`Timed out waiting for turnEnd of ${sessionId}`));
    }, timeoutMs);
    const onDone = () => {
      clearTimeout(timer);
      resolve();
    };
    turnEvents.once(sessionId, onDone);
  });
}

async function startSession(engine: NonClaudeEngine, label: string = engine): Promise<{
  sessionId: string;
  cwd: string;
  runner: MainEngine;
}> {
  const sessionId = makeSessionId(label);
  const cwd = cwdFor(engine, sessionId);
  engines.set(sessionId, {
    engine,
    accountId: 'acc',
    ...(engine === 'pi' ? { nativeId: path.join(root, 'pi-sessions', `${sessionId}.jsonl`) } : {}),
  });
  if (engine === 'codex') setCodexCompactMode(cwd, 'ok');
  const done = waitTurnEnd(sessionId);
  (manager as any).sendToRunner(sessionId, cwd, 'hello', CONFIGS[engine], { isNew: true });
  await done;
  const runner = getRunner(sessionId);
  expect(runner).toBeDefined();
  expect(runner!.alive).toBe(true);
  return { sessionId, cwd, runner: runner! };
}

async function runCompact(
  engine: NonClaudeEngine,
  sessionId: string,
  cwd: string,
  cmd = '/compact',
): Promise<void> {
  const done = waitTurnEnd(sessionId);
  (manager as any).sendToRunner(sessionId, cwd, cmd, CONFIGS[engine], { origin: 'compact-request' });
  await done;
}

function bridgeTokenOf(runner: MainEngine): string {
  if (runner.engine === 'agy') {
    const token = (runner as unknown as { mcp?: { token: string } }).mcp?.token;
    if (!token) throw new Error('agy mcp token missing');
    return token;
  }
  if (runner.engine === 'pi') {
    const token = (runner as unknown as { bridge?: { mcp?: { token: string } } }).bridge?.mcp?.token;
    if (!token) throw new Error('pi bridge token missing');
    return token;
  }
  if (runner.engine === 'codex') {
    const url = (runner as unknown as { bridge?: { config?: { url?: string } } }).bridge?.config?.url;
    const token = url?.split('/').pop();
    if (!token) throw new Error('codex bridge token missing');
    return token;
  }
  throw new Error(`Unsupported engine ${runner.engine}`);
}

async function callBridgeTool(runner: MainEngine, name: string, args: Record<string, unknown> = {}) {
  const token = bridgeTokenOf(runner);
  return engineRpc(token, async () => ({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args },
  }));
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-tool-parity-'));
  assetsDir = path.join(root, 'assets');
  fs.mkdirSync(path.join(assetsDir, 'hello'), { recursive: true });
  stubFixtureHome(root);
  setUserAssetsRoot(assetsDir);

  engines = new SessionEngines();
  const dots = new DotState(stores.track(new StateStore(path.join(root, 'state.json'))));
  profiles = new ToolProfiles(ToolProfiles.migrate({}), () => {});
  turnEvents = new EventEmitter();
  shutdownCounts = new Map();
  createdRunners = new Map();

  sessions = new Sessions(dots);
  manager = new Manager({
    browserCardDir: root,
    engines,
    dots,
    sessions,
    toolProfiles: profiles,
    engineAccount: (_engine: string, account = 'acc') => {
      const dir = path.join(root, account);
      fs.mkdirSync(dir, { recursive: true });
      return { id: account, dir };
    },
    extraEnv: () => ({ COSYEE_BROWSER_CALLER: 'test', COSYEE_API_URL: 'http://127.0.0.1:12345' }),
    agyModels: async () => [{ id: 'gemini-4-hydrogen-low', name: 'Hydrogen Low' }],
    codexModels: async () => [{ id: 'gpt-5.3-codex', name: 'GPT-5.3 Codex' }],
    piModels: async () => [{ id: 'test/one', name: 'Test One' }],
    configs: {
      get: (sid: string) => CONFIGS[(engines.get(sid)?.engine as NonClaudeEngine) ?? 'agy'] ?? CONFIGS.agy,
      set: vi.fn(),
    },
  } as never);

  const origCreate = (manager as any).createEngine.bind(manager);
  vi.spyOn(manager as any, 'createEngine').mockImplementation((...args: unknown[]) => {
    const runner: MainEngine = origCreate(...args);
    const sid = runner.sessionId;
    const list = createdRunners.get(sid) ?? [];
    list.push(runner);
    createdRunners.set(sid, list);
    const origShutdown = runner.shutdown.bind(runner);
    vi.spyOn(runner, 'shutdown').mockImplementation((timeoutMs?: number) => {
      shutdownCounts.set(sid, (shutdownCounts.get(sid) ?? 0) + 1);
      return origShutdown(timeoutMs);
    });
    return runner;
  });

  const origTurnEnd = (manager as any).onRunnerTurnEnd.bind(manager);
  vi.spyOn(manager as any, 'onRunnerTurnEnd').mockImplementation((id: any, ...rest: any[]) => {
    origTurnEnd(id, ...rest);
    turnEvents.emit(id);
  });
});

afterEach(async () => {
  try {
    await manager.shutdown(2000);
    const all = [...createdRunners.values()].flat();
    for (const r of all) {
      if (!r.exited) r.killSync();
    }
    const deadline = Date.now() + 3000;
    while (all.some((r) => !r.exited) && Date.now() < deadline) {
      await sleep(25);
    }
  } finally {
    setUserAssetsRoot(null);
    sessions?.titles.close();
    try { await stores.close(); } finally { vi.unstubAllEnvs(); }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

describe('跨引擎无效重建与会话隔离 (T1-T10)', () => {
  it.each(['agy', 'pi', 'codex'] as const)(
    'T1 %s 无修改压缩不重建：resetPending === false 且 shutdown === 0',
    async (engine) => {
      const { sessionId, cwd, runner } = await startSession(engine, `t1-${engine}`);
      expect(runner.resetPending).toBe(false);
      await runCompact(engine, sessionId, cwd);
      expect(runner.compactedAt).toBeGreaterThan(0);
      expect(runner.resetPending).toBe(false);
      expect(getShutdownCount(sessionId)).toBe(0);
      expect(getRunner(sessionId)).toBe(runner);
      expect(runner.alive).toBe(true);
    },
  );

  it.each(['agy', 'pi', 'codex'] as const)(
    'T2 %s 空 Patch 与同值重复保存不污染 resetPending / liveChangedAt，压缩后不重建',
    async (engine) => {
      const { sessionId, cwd, runner } = await startSession(engine, `t2-${engine}`);
      // 空 Patch
      await manager.applyToolProfile({}, 'live');
      expect(runner.resetPending).toBe(false);
      expect(runner.liveChangedAt).toBe(0);

      // 与当前一致的同值保存（EnterPlanMode 默认启用）
      await manager.applyToolProfile({ tools: { EnterPlanMode: true } }, 'live');
      expect(runner.resetPending).toBe(false);
      expect(runner.liveChangedAt).toBe(0);

      await runCompact(engine, sessionId, cwd);
      expect(runner.compactedAt).toBeGreaterThan(0);
      expect(getShutdownCount(sessionId)).toBe(0);
      expect(getRunner(sessionId)).toBe(runner);
    },
  );

  it.each(['agy', 'pi', 'codex'] as const)(
    'T3 %s 停用可选桥工具触发 resetPending 与实时拦截，压缩前撤销回启动快照后不重建',
    async (engine) => {
      const { sessionId, cwd, runner } = await startSession(engine, `t3-${engine}`);
      const toolName = engine === 'pi' ? 'EnterPlanMode' : 'mcp__cosyee__confirm_intent';

      // 运行中停用
      await manager.applyToolProfile({ tools: { [toolName]: false } }, 'live');
      expect(runner.resetPending).toBe(true);
      expect(runner.liveChangedAt).toBeGreaterThan(0);

      // 验证实时桥拦截生效
      const blocked = await callBridgeTool(runner, toolName, {});
      expect(blocked.status).toBe(200);
      expect((blocked.body as any).result?.isError).toBe(true);
      expect((blocked.body as any).result?.content?.[0]?.text).toMatch(/disabled/i);

      // 压缩前重新启用撤销回启动快照
      await manager.applyToolProfile({ tools: { [toolName]: true } }, 'live');
      expect(runner.resetPending).toBe(false);
      expect(runner.liveChangedAt).toBe(0);

      // 随后压缩不触发重建
      await runCompact(engine, sessionId, cwd);
      expect(runner.compactedAt).toBeGreaterThan(0);
      expect(getShutdownCount(sessionId)).toBe(0);
      expect(getRunner(sessionId)).toBe(runner);
    },
  );

  it('T4 跨引擎配置广播隔离：live 修改仅属 pi 的 ls 只影响 pi，不影响 agy 与 codex', async () => {
    const agy = await startSession('agy', 't4-agy');
    const pi = await startSession('pi', 't4-pi');
    const codex = await startSession('codex', 't4-codex');

    await manager.applyToolProfile({ tools: { ls: false } }, 'live');

    expect(pi.runner.resetPending).toBe(true);
    expect(agy.runner.resetPending).toBe(false);
    expect(codex.runner.resetPending).toBe(false);

    const agyCtx = await (manager as any).fetchContext(agy.runner);
    const codexCtx = await (manager as any).fetchContext(codex.runner);
    const piCtx = await (manager as any).fetchContext(pi.runner);
    expect(agyCtx.disabledTools ?? []).not.toContain('ls');
    expect(codexCtx.disabledTools ?? []).not.toContain('ls');
    expect(piCtx.disabledTools ?? []).toContain('ls');

    // 三个会话分别压缩：只有 pi 重建，agy 与 codex 保持原进程
    await runCompact('agy', agy.sessionId, agy.cwd);
    await runCompact('codex', codex.sessionId, codex.cwd);
    await runCompact('pi', pi.sessionId, pi.cwd);

    expect(getShutdownCount(agy.sessionId)).toBe(0);
    expect(getShutdownCount(codex.sessionId)).toBe(0);
    expect(getShutdownCount(pi.sessionId)).toBe(1);
  });

  it('T5 三种作用域（new / session / live）隔离', async () => {
    const s1 = await startSession('pi', 't5-s1');
    const s2 = await startSession('pi', 't5-s2');

    // 1. 'new' 不影响任何存活会话
    await manager.applyToolProfile({ tools: { ls: false } }, 'new');
    expect(s1.runner.resetPending).toBe(false);
    expect(s2.runner.resetPending).toBe(false);

    // 2. 'session' 仅更新目标会话 S1，不影响同引擎另一存活会话 S2
    await manager.applyToolProfile({ tools: { mcp__cosyee__confirm_intent: false } }, 'session', s1.sessionId);
    expect(s1.runner.resetPending).toBe(true);
    expect(s2.runner.resetPending).toBe(false);

    // 3. 'live' 更新所有同引擎存活会话（含未单独覆盖的 S2）
    await manager.applyToolProfile({ tools: { EnterPlanMode: false } }, 'live');
    expect(s1.runner.resetPending).toBe(true);
    expect(s2.runner.resetPending).toBe(true);
  });

  it('T6 忙时 / 委派未排空时压缩完成暂缓重建，排空后单次触发重建', async () => {
    const { sessionId, cwd, runner } = await startSession('pi', 't6-pi');

    await manager.applyToolProfile({ tools: { ls: false } }, 'live');
    expect(runner.resetPending).toBe(true);

    // 模拟后台常驻委派任务未排空（delegates=0, awaited=0, persistent=1）
    (runner as unknown as PiEngine).setBackground(0, 0, 1);
    expect(runner.canReset()).toBe(false);

    await sleep(15);
    await runCompact('pi', sessionId, cwd);
    // 压缩已完成，但因后台任务未排空，暂缓重建
    expect(runner.compactedAt).toBeGreaterThan(runner.liveChangedAt);
    expect(getShutdownCount(sessionId)).toBe(0);
    expect(getRunner(sessionId)).toBe(runner);

    // 排空后通过 onTasksEmpty 单次触发重建
    (runner as unknown as PiEngine).setBackground(0, 0, 0);
    expect(getShutdownCount(sessionId)).toBe(1);
    expect(getRunner(sessionId)).toBeUndefined();
  });

  it('T7 先压缩后停用工具不立即销毁进程，仅实时拦截，待第二次压缩成功后单次重建', async () => {
    const { sessionId, cwd, runner } = await startSession('codex', 't7-codex');

    // 第一次压缩（无变更）
    await runCompact('codex', sessionId, cwd);
    expect(runner.compactedAt).toBeGreaterThan(0);
    expect(getShutdownCount(sessionId)).toBe(0);

    // 压缩之后停用可选桥工具，确保 liveChangedAt > compactedAt
    await sleep(15);
    await manager.applyToolProfile({ tools: { mcp__cosyee__confirm_intent: false } }, 'live');
    expect(runner.resetPending).toBe(true);
    expect(runner.liveChangedAt).toBeGreaterThan(runner.compactedAt);
    // 不立即销毁进程
    expect(getShutdownCount(sessionId)).toBe(0);
    expect(getRunner(sessionId)).toBe(runner);

    // 实时拦截生效
    const blocked = await callBridgeTool(runner, 'mcp__cosyee__confirm_intent', {});
    expect((blocked.body as any).result?.isError).toBe(true);
    expect((blocked.body as any).result?.content?.[0]?.text).toMatch(/disabled/i);

    // 第二次压缩后单次重建
    await sleep(15);
    await runCompact('codex', sessionId, cwd);
    expect(getShutdownCount(sessionId)).toBe(1);
    expect(getRunner(sessionId)).toBeUndefined();
  });

  it('T8 单次重建幂等：停用后压缩重建拉起新 runner，新 runner 不再改配置再压缩一次不会重复重建', async () => {
    const { sessionId, cwd, runner: firstRunner } = await startSession('pi', 't8-pi');

    await manager.applyToolProfile({ tools: { ls: false } }, 'live');
    expect(firstRunner.resetPending).toBe(true);

    await sleep(15);
    await runCompact('pi', sessionId, cwd);
    expect(getShutdownCount(sessionId)).toBe(1);
    expect(getRunner(sessionId)).toBeUndefined();

    // 再次发送消息拉起新 runner
    const secondTurn = waitTurnEnd(sessionId);
    (manager as any).sendToRunner(sessionId, cwd, 'after rebuild', CONFIGS.pi);
    await secondTurn;

    const secondRunner = getRunner(sessionId)!;
    expect(secondRunner).toBeDefined();
    expect(secondRunner).not.toBe(firstRunner);
    expect(secondRunner.resetPending).toBe(false);

    // 新 runner 不再改配置直接再压缩一次，不会重复重建
    await runCompact('pi', sessionId, cwd);
    expect(getShutdownCount(sessionId)).toBe(1);
    expect(getRunner(sessionId)).toBe(secondRunner);
    expect(secondRunner.alive).toBe(true);
  });

  it.each(['agy', 'pi', 'codex'] as const)(
    'T9 %s 全局注入提示词变更联动：工具未改但全局主提示词变化触发 resetPending，下次压缩单次重建',
    async (engine) => {
      const { sessionId, cwd, runner } = await startSession(engine, `t9-${engine}`);
      expect(runner.resetPending).toBe(false);

      // 写入全局主提示词并触发广播
      fs.writeFileSync(path.join(assetsDir, 'hello', 'global.md'), '- [主] 回答一律简短直接\n');
      manager.onGlobalInjectionChanged();

      expect(runner.resetPending).toBe(true);
      expect(runner.liveChangedAt).toBeGreaterThan(0);

      await sleep(15);
      await runCompact(engine, sessionId, cwd);
      expect(getShutdownCount(sessionId)).toBe(1);
      expect(getRunner(sessionId)).toBeUndefined();
    },
  );

  it('T10 压缩失败 / 中断不销毁原进程（codex compacting && !turnId 取消保留原进程；agy 压缩空/报错不误标 markCompacted）', async () => {
    const agy = await startSession('agy', 't10-agy');
    const codex = await startSession('codex', 't10-codex');

    // 1. agy: 停用工具使 resetPending=true，然后分别触发 /compact fail-error 与 /compact fail-empty
    await manager.applyToolProfile({ tools: { mcp__cosyee__confirm_intent: false } }, 'session', agy.sessionId);
    expect(agy.runner.resetPending).toBe(true);

    await sleep(15);
    await runCompact('agy', agy.sessionId, agy.cwd, '/compact fail-error');
    expect((agy.runner as unknown as AgyEngine).compactedAt).toBe(0);
    expect(getShutdownCount(agy.sessionId)).toBe(0);
    expect(getRunner(agy.sessionId)).toBe(agy.runner);
    expect(agy.runner.alive).toBe(true);

    await runCompact('agy', agy.sessionId, agy.cwd, '/compact fail-empty');
    expect((agy.runner as unknown as AgyEngine).compactedAt).toBe(0);
    expect(getShutdownCount(agy.sessionId)).toBe(0);
    expect(getRunner(agy.sessionId)).toBe(agy.runner);
    expect(agy.runner.alive).toBe(true);

    // 2. codex: 停用工具使 resetPending=true，在 compacting && !turnId 窗口调用 interrupt 保留原进程
    await manager.applyToolProfile({ tools: { mcp__cosyee__confirm_intent: false } }, 'session', codex.sessionId);
    expect(codex.runner.resetPending).toBe(true);

    setCodexCompactMode(codex.cwd, 'delayed-interrupt');
    const codexDone = waitTurnEnd(codex.sessionId);
    (manager as any).sendToRunner(codex.sessionId, codex.cwd, '/compact', CONFIGS.codex, { origin: 'compact-request' });
    // 等待进入 compacting 状态但 turn/started 尚未到达（delayed-interrupt 延迟 80ms）
    await vi.waitFor(() => {
      const ce = codex.runner as unknown as Record<string, unknown>;
      expect(ce.compacting).toBeDefined();
      expect(ce.turnId).toBeUndefined();
    });
    codex.runner.interrupt();
    await codexDone;

    expect((codex.runner as unknown as CodexEngine).compactedAt).toBe(0);
    expect(getShutdownCount(codex.sessionId)).toBe(0);
    expect(getRunner(codex.sessionId)).toBe(codex.runner);
    expect(codex.runner.alive).toBe(true);
  });
});

describe('引擎加载策略', () => {
  const aux = 'mcp__cosyee__delegate_agents';
  it('Agy 区分常驻核心、按需桥和未收录工具', () => {
    expect(engineToolLoad('agy', ['EnterPlanMode', aux, 'WebFetch'])).toEqual({
      EnterPlanMode: { load: 'resident' }, [aux]: { load: 'deferred' }, WebFetch: { load: 'unknown' },
    });
  });
  it('Pi 根据搜索入口和当前激活集区分加载、待发现和兼容回退', () => {
    const classify = (active: string[]) => engineToolLoad('pi', [aux], { active })[aux];
    expect(classify(['tool_search'])).toEqual({ load: 'deferred' });
    expect(classify(['tool_search', aux])).toEqual({ load: 'deferred', loaded: true });
    expect(classify(['read', aux])).toEqual({ load: 'resident' });
  });
  it('Codex 缺少模型策略时不继承 CC 静态表', () => {
    expect(engineToolLoad('codex', ['Skill']).Skill?.load).toBe('unknown');
    expect(engineToolLoad('codex', ['Skill'], { codexMcp: 'deferred' }).Skill).toEqual({ load: 'deferred' });
  });
});
