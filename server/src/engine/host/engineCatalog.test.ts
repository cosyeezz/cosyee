// 引擎目录随页面加载请求，不能因此启动任何 CLI、驱动或隔离环境。真实七家适配器，进程启动全部拦截。
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createAppTools } from './appTools.js';
import { createLocalDualRuntime, type LocalDualOptions } from './assemble.js';

const spawned = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async importOriginal => {
  const real = await importOriginal<typeof import('node:child_process')>();
  const guard = (name: string) => (...args: unknown[]) => { spawned(name, args[0]); throw Error('不应启动进程'); };
  return { ...real, ...Object.fromEntries(['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']
    .map(name => [name, guard(name)])) };
});

const types = ['claude', 'codex', 'pi', 'agy', 'codebuddy', 'dsh', 'kirocli'];
let dir: string;
beforeEach(() => {
  spawned.mockClear();
  dir = mkdtempSync(join(tmpdir(), 'cosyee-catalog-'));
  vi.stubEnv('COSYEE_HOME', dir);
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(dir, 'claude'));
  vi.stubEnv('COSYEE_CLAUDE', join(dir, 'claude.exe'));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

async function setup(installed: LocalDualOptions['installed'], routing?: LocalDualOptions['routing']) {
  const watch = () => () => {};
  const accounts = { list: () => ({ list: [] }), accountFor: () => null };
  const runtime = createLocalDualRuntime({ accounts: {}, codexAccounts: accounts, createAppTools, routing, installed,
    database: join(dir, 'engine.sqlite'),
    piAdapter: { type: 'pi', label: 'Pi', icon: '', history: 'native', capabilities: [], accounts: vi.fn(), defaultAccount: vi.fn(), createDriver: vi.fn() },
    agy: { accounts, watch }, codebuddy: { accounts, watch }, dsh: { accounts, watch },
    kirocli: { listKiroAccounts: () => [], watch },
  } as unknown as LocalDualOptions);
  const drivers = [];
  for (const type of types) {
    const { adapter } = await runtime.registry.get(type);
    const ref = { type, machine: 'local', accountId: 'one' };
    vi.spyOn(adapter, 'accounts').mockResolvedValue([{ ref, label: 'one', state: 'ready' }] as never);
    vi.spyOn(adapter, 'defaultAccount').mockResolvedValue('one');
    drivers.push(vi.spyOn(adapter, 'createDriver'));
  }
  return { runtime, drivers };
}

it('目录只读宿主掌握的安装状态，反复请求也不建驱动、不启动 CLI', async () => {
  const state = vi.fn((type: string) => type === 'dsh' ? { available: false, reason: 'Node.js 版本过低' }
    : { available: true, cliVersion: type === 'pi' ? undefined : '1.2.3' });
  const { runtime, drivers } = await setup(state);
  try {
    for (let i = 0; i < 3; i++) {
      const list = await runtime.registry.list();
      expect(list.map(e => e.type).sort()).toEqual([...types].sort());
      for (const e of list) {
        expect(e).toMatchObject(e.type === 'dsh' ? { available: false, reason: 'Node.js 版本过低' } : { available: true });
        expect(e.cliVersion).toBe(['dsh', 'pi'].includes(e.type) ? undefined : '1.2.3');
      }
    }
    // 安装状态变化下次请求即可见，不缓存旧结果。
    state.mockReturnValue({ available: false, reason: '未安装' });
    expect((await runtime.registry.list()).every(e => !e.available && e.reason === '未安装')).toBe(true);
    for (const driver of drivers) expect(driver).not.toHaveBeenCalled();
    expect(spawned).not.toHaveBeenCalled();
  } finally { await runtime.dispose(); }
});

it('账号绑定隔离环境时不套用本机安装状态，也不启动隔离环境', async () => {
  const open = vi.fn(), ensure = vi.fn(), state = vi.fn(() => ({ available: false, reason: '未安装' }));
  const { gate } = createAppTools();
  const info = vi.fn(() => ({ mode: 'proxy', state: 'ok' } as { mode: 'proxy'; state: 'ok' | 'fault' | 'idle'; reason?: string }));
  const { runtime } = await setup(state, { machine: 'local', gate,
    bindings: { namespaceOf: () => 'private', info, onChange: () => () => {} },
    route: { routeOf: () => ({ place: 'vm', via: 'node', nodeId: 'private' }), onChange: () => () => {} },
    sandbox: { host: { open }, network: { ensure } } } as unknown as LocalDualOptions['routing']);
  try {
    for (const value of ['ok', 'idle'] as const) {
      info.mockReturnValue({ mode: 'proxy', state: value });
      expect((await runtime.registry.list()).every(e => e.available && e.cliVersion === undefined)).toBe(true);
    }
    info.mockReturnValue({ mode: 'proxy', state: 'fault', reason: '代理不可用' });
    expect((await runtime.registry.list()).every(e => !e.available && e.reason === '代理不可用')).toBe(true);
    for (const fn of [open, ensure, state, spawned]) expect(fn).not.toHaveBeenCalled();
  } finally { await runtime.dispose(); }
});

it('打开会话仍由驱动实际检查，不因目录显示可用而放行', async () => {
  const { runtime, drivers } = await setup(() => ({ available: true, cliVersion: '1.2.3' }));
  const probe = vi.fn(async () => ({ available: false, reason: 'CLI 已损坏' }));
  try {
    const engine = await runtime.registry.get('claude');
    vi.spyOn(engine.adapter, 'site').mockResolvedValue({ home: dir, env: {}, mounts: [], loopback: [] } as never);
    drivers[0]!.mockResolvedValue({ probe, release: async () => {}, dispose: async () => {} } as never);
    await expect(engine.open({ cwd: dir, kind: 'oneshot', ephemeral: true, unattended: true, model: 'sonnet' }))
      .rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE', message: 'CLI 已损坏' });
    expect(probe).toHaveBeenCalledOnce();
  } finally { await runtime.dispose(); }
});
