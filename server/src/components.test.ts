import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { COMPONENT_IDS } from '@cosyee/shared';
import { RunningError } from './accounts/index.js';
import { HttpError } from './workspaces.js';
import type { AgyCommandRunner } from './delegate/agyCli.js';
import { type AdapterInfo, type ComponentAdapter, LogBuffer, fetchJsonLimited } from './components/common.js';
import { CLAUDE_LATEST_URL, createClaudeAdapter } from './components/claude.js';
import { SERVER_LATEST_URL, compareServerVersion, createServerAdapter, parseServerVersion } from './components/server.js';
import {
  CHECK_INTERVAL_MS,
  ComponentSettings,
  ComponentUpdater,
  LIST_CACHE_TTL_MS,
  RETRY_INTERVAL_MS,
  componentRoutes,
} from './components/updater.js';
import { runComponentsCli } from './components/cli.js';
import { scheduler } from './scheduler/index.js';
import { type RunningServer, startServer } from './server.js';

const H = 60 * 60_000;
const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-components-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('服务端版本比较', () => {
  it('-main.N 比同基础版本新，按（基础版本, N）排序', () => {
    expect(compareServerVersion('0.1.6-main.3', '0.1.6')).toBe(1);
    expect(compareServerVersion('0.1.6', '0.1.6-main.3')).toBe(-1);
    expect(compareServerVersion('0.1.6-main.4', '0.1.6-main.3')).toBe(1);
    expect(compareServerVersion('0.1.6-main.10', '0.1.6-main.9')).toBe(1);
    expect(compareServerVersion('0.1.7', '0.1.6-main.99')).toBe(1);
    expect(compareServerVersion('0.1.6-main.99', '0.1.7')).toBe(-1);
    expect(compareServerVersion('0.10.0', '0.9.9')).toBe(1);
    expect(compareServerVersion('1.2.3', '1.2.3')).toBe(0);
    expect(compareServerVersion('1.2.3-main.2', '1.2.3-main.2')).toBe(0);
  });

  it('无法解析时按相等处理', () => {
    expect(parseServerVersion('abc')).toBeNull();
    expect(parseServerVersion('1.2.3-beta.1')).toBeNull();
    expect(compareServerVersion('abc', '1.2.3')).toBe(0);
    expect(compareServerVersion('1.2.3', '1.2.3-beta.1')).toBe(0);
  });
});

describe('fetchJsonLimited', () => {
  it('带通用 User-Agent，超出体积上限报错', async () => {
    const f = vi.fn<typeof fetch>(async () => jsonRes({ version: '1.0.0' }));
    expect(await fetchJsonLimited(f, 'https://x.invalid/a')).toEqual({ version: '1.0.0' });
    const init = f.mock.calls[0]![1]!;
    expect((init.headers as Record<string, string>)['User-Agent']).toBe('cosyee');
    const big = vi.fn<typeof fetch>(async () => new Response('x'.repeat(200)));
    await expect(fetchJsonLimited(big, 'https://x.invalid/a', { maxBytes: 100 })).rejects.toThrow('体积');
    const bad = vi.fn<typeof fetch>(async () => jsonRes({}, 500));
    await expect(fetchJsonLimited(bad, 'https://x.invalid/a')).rejects.toThrow('HTTP 500');
  });
});

describe('claude 组件', () => {
  function make(over: { stdout?: string; code?: number; updateCode?: number; env?: NodeJS.ProcessEnv } = {}) {
    let version = over.stdout ?? '2.1.330 (Claude Code)\n';
    const run = vi.fn<AgyCommandRunner>(async (_cmd, args, opts) => {
      if (args[0] === '--version') return { code: over.code ?? 0, stdout: version, stderr: '' };
      opts.onLine?.('\x1b[32mUpdating\x1b[0m to 2.1.400');
      version = '2.1.400 (Claude Code)\n';
      return { code: over.updateCode ?? 0, stdout: '', stderr: over.updateCode ? 'boom: token=abcdef123456' : '' };
    });
    const fetchFn = vi.fn<typeof fetch>(async () => jsonRes({ version: '2.1.400', name: '@anthropic-ai/claude-code' }));
    let running = 0;
    const a = createClaudeAdapter({
      running: () => running,
      env: () => over.env ?? { PATH: '/bin', CLAUDE_CODE_ENTRYPOINT: 'x' },
      resolvePath: () => '/usr/local/bin/claude',
      runCommand: run,
      fetch: fetchFn,
      statFile: () => ({ mtimeMs: 1, size: 1 }),
      now: () => 1000,
    });
    return { a, run, fetchFn, setRunning: (n: number) => (running = n) };
  }

  it('版本取 claude --version 里的第一个版本号，busy = 运行中的会话数', async () => {
    const { a, run, setRunning } = make();
    setRunning(2);
    const info = await a.info();
    expect(info).toMatchObject({ installed: true, custom: false, version: '2.1.330', busy: 2, latest: null, updateAvailable: false });
    expect(run.mock.calls[0]![0]).toBe('/usr/local/bin/claude');
    expect(run.mock.calls[0]![1]).toEqual(['--version']);
    // 外层 Claude Code 会话的变量不传给子进程
    expect(run.mock.calls[0]![2].env).not.toHaveProperty('CLAUDE_CODE_ENTRYPOINT');
    await a.info();
    expect(run).toHaveBeenCalledTimes(1); // 文件没变：用缓存
  });

  it('没装（--version 失败）→ installed:false', async () => {
    const { a } = make({ code: 127, stdout: '' });
    expect((await a.info()).installed).toBe(false);
  });

  it('COSYEE_CLAUDE 设了就是 custom', async () => {
    const { a } = make({ env: { COSYEE_CLAUDE: '/opt/claude' } });
    expect((await a.info()).custom).toBe(true);
  });

  it('check 请求 npm registry，写入 latest 与 updateAvailable', async () => {
    const { a, fetchFn } = make();
    await a.check();
    expect(fetchFn.mock.calls[0]![0]).toBe(CLAUDE_LATEST_URL);
    expect(await a.info()).toMatchObject({ latest: '2.1.400', updateAvailable: true, checkedAt: 1000 });
    fetchFn.mockResolvedValueOnce(jsonRes({ version: 'latest' }));
    await expect(a.check()).rejects.toThrow('格式无效');
  });

  it('update 运行 `claude update`，日志去掉 ANSI，成功后重新读版本', async () => {
    const { a, run } = make();
    await a.info();
    await a.update();
    const upd = run.mock.calls.find((c) => c[1][0] === 'update')!;
    expect(upd[1]).toEqual(['update']);
    expect(a.log(0).lines).toContain('Updating to 2.1.400');
    expect((await a.info()).version).toBe('2.1.400');
  });

  it('update 失败抛错并把错误写进日志（已脱敏）', async () => {
    const { a } = make({ updateCode: 1 });
    await expect(a.update()).rejects.toThrow('退出码 1');
    expect(a.log(0).lines.join('\n')).toContain('更新失败（退出码 1）');
    expect(a.log(0).lines.join('\n')).not.toContain('abcdef123456');
  });
});

describe('server 组件', () => {
  it('latest 取 server-dist 的 package.json，-main.N 算新版', async () => {
    const fetchFn = vi.fn<typeof fetch>(async () => jsonRes({ version: '0.1.6-main.3' }));
    const a = createServerAdapter({ version: '0.1.6', custom: false, running: () => 0, fetch: fetchFn, now: () => 5 });
    await a.check();
    expect(fetchFn.mock.calls[0]![0]).toBe(SERVER_LATEST_URL);
    expect(await a.info()).toMatchObject({ latest: '0.1.6-main.3', updateAvailable: true, installed: true });
    fetchFn.mockResolvedValueOnce(jsonRes({ version: 'oops' }));
    await expect(a.check()).rejects.toThrow('格式无效');
  });

  it('update 接口 409「由桌面客户端更新」', async () => {
    const a = createServerAdapter({ version: '0.1.6', custom: false, running: () => 0 });
    const u = new ComponentUpdater({ adapters: [a], home: () => tmp });
    await expect(u.update('server')).rejects.toMatchObject({ status: 409, message: '由桌面客户端更新' });
    const r = await componentRoutes(u, { method: 'POST', pathname: '/api/components/server/update', query: new URLSearchParams(), fromLocal: true });
    expect(r).toEqual({ status: 409, body: { error: '由桌面客户端更新' } });
  });
});

/** 可控的假组件 */
function fake(id: AdapterInfoId, over: Partial<AdapterInfo> = {}, updatedBy: 'server' | 'client' = 'server') {
  const st: AdapterInfo & { checks: number; updates: number; failUpdate: boolean; checkedAt: number | null } = {
    installed: true,
    custom: false,
    version: '1.0.0',
    latest: '1.0.0',
    updateAvailable: false,
    checkedAt: null,
    checkError: null,
    busy: 0,
    job: null,
    checks: 0,
    updates: 0,
    failUpdate: false,
    ...over,
  };
  let clock: () => number = () => 0;
  const adapter: ComponentAdapter = {
    id,
    name: id,
    updatedBy,
    info: async () => ({ ...st, job: st.job }),
    check: async () => {
      st.checks++;
      st.latest = '1.1.0';
      st.updateAvailable = true;
      st.checkedAt = clock();
    },
    update: async () => {
      st.updates++;
      if (st.failUpdate) throw new Error('更新失败（退出码 1）');
      st.version = st.latest;
      st.updateAvailable = false;
    },
    log: () => ({ lines: [], next: 0 }),
  };
  return { adapter, st, useClock: (c: () => number) => (clock = c) };
}
type AdapterInfoId = ComponentAdapter['id'];

describe('调度', () => {
  let now: number;
  beforeEach(() => {
    now = 1_000_000_000_000;
  });

  function setup(f: ReturnType<typeof fake>) {
    f.useClock(() => now);
    return new ComponentUpdater({ adapters: [f.adapter], home: () => tmp, now: () => now });
  }

  it('满 24 小时才检查；检查后有新版且空闲时自动更新', async () => {
    const f = fake('claude');
    const u = setup(f);
    await u.tick();
    expect(f.st.checks).toBe(1); // 从没检查过
    await u.waitForJobs();
    expect(f.st.updates).toBe(1);
    expect(f.st.version).toBe('1.1.0');

    now += 23 * H;
    await u.tick();
    expect(f.st.checks).toBe(1); // 不满 24h 不查
    now += 2 * H;
    await u.tick();
    expect(f.st.checks).toBe(2);
  });

  it('忙时只标 pending，不更新；空闲后下一轮更新，pending 消失', async () => {
    const f = fake('claude', { busy: 2 });
    const u = setup(f);
    await u.tick();
    expect(f.st.updates).toBe(0);
    let s = await u.status('claude');
    expect(s).toMatchObject({ updateAvailable: true, pending: true, busy: 2 });
    now += H;
    f.st.busy = 0;
    await u.tick();
    await u.waitForJobs();
    expect(f.st.updates).toBe(1);
    s = await u.status('claude');
    expect(s).toMatchObject({ updateAvailable: false, pending: false, job: null });
  });

  it('custom 和没装的组件既不检查也不更新', async () => {
    const c = fake('claude', { custom: true, updateAvailable: true });
    const n = fake('agy', { installed: false });
    c.useClock(() => now);
    n.useClock(() => now);
    const u = new ComponentUpdater({ adapters: [c.adapter, n.adapter], home: () => tmp, now: () => now });
    await u.tick();
    await u.waitForJobs();
    expect(c.st.checks + n.st.checks).toBe(0);
    expect(c.st.updates + n.st.updates).toBe(0);
    expect((await u.status('claude')).pending).toBe(false);
    await expect(u.update('claude')).rejects.toMatchObject({ status: 409 });
    await expect(u.update('agy')).rejects.toMatchObject({ status: 409 });
  });

  it('自动更新开关关闭：只检查不更新，也不显示 pending；设置持久化到 components.json（0600）', async () => {
    const f = fake('claude', { busy: 1 });
    const u = setup(f);
    const s = await u.setAuto('claude', false);
    expect(s.autoUpdate).toBe(false);
    const file = path.join(tmp, 'components.json');
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ auto: { claude: false, kiro: true, kirocli: true, agy: true, codex: true, codebuddy: true, dsh: true, pi: true, gh: true, ffmpeg: true, ytdlp: true, offices: true, toolkit: true, server: true, browser: true, android: true, mihomo: true, xray: true } });
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    await u.tick();
    f.st.busy = 0;
    now += H;
    await u.tick();
    await u.waitForJobs();
    expect(f.st.checks).toBe(1);
    expect(f.st.updates).toBe(0);
    expect((await u.status('claude')).pending).toBe(false);
    // 重新读取：新实例读到同一份设置
    expect(new ComponentSettings(() => tmp).autoUpdate('claude')).toBe(false);
    expect(new ComponentSettings(() => tmp).autoUpdate('kiro')).toBe(true);
  });

  it('更新失败：记录 job.error，24 小时内不重试，之后再试', async () => {
    const f = fake('claude');
    f.st.failUpdate = true;
    const u = setup(f);
    await u.tick();
    await u.waitForJobs();
    expect(f.st.updates).toBe(1);
    let s = await u.status('claude');
    expect(s.job).toEqual({ kind: 'update', state: 'failed', error: '更新失败（退出码 1）' });
    expect(s.updateAvailable).toBe(true);

    for (let i = 0; i < 5; i++) {
      now += H;
      await u.tick();
      await u.waitForJobs();
    }
    expect(f.st.updates).toBe(1);

    now += RETRY_INTERVAL_MS;
    f.st.failUpdate = false;
    await u.tick();
    await u.waitForJobs();
    expect(f.st.updates).toBe(2);
    s = await u.status('claude');
    expect(s.job).toBeNull();
    expect(s.version).toBe('1.1.0');
  });

  it('同一组件同时只跑一个更新任务', async () => {
    const f = fake('claude');
    let release!: () => void;
    f.adapter.update = () => new Promise<void>((r) => (release = r));
    const u = setup(f);
    await u.check('claude');
    const s = await u.update('claude');
    expect(s.job).toEqual({ kind: 'update', state: 'running', error: null });
    await expect(u.update('claude')).rejects.toMatchObject({ status: 409 });
    await u.tick(); // 调度也不会再启动
    release();
    await u.waitForJobs();
    expect((await u.status('claude')).job).toBeNull();
  });

  it('手动更新：组件忙返回 409', async () => {
    const f = fake('claude', { busy: 3, updateAvailable: true });
    const u = setup(f);
    await expect(u.update('claude')).rejects.toMatchObject({ status: 409 });
    expect(f.st.updates).toBe(0);
  });

  it('检查失败记入 checkError，24 小时内不重复检查', async () => {
    const f = fake('kiro');
    f.adapter.check = async () => {
      f.st.checks++;
      throw new Error('网络不通');
    };
    const u = setup(f);
    await u.tick();
    now += H;
    await u.tick();
    expect(f.st.checks).toBe(1);
    const s = await u.status('kiro');
    expect(s.checkError).toBe('网络不通');
    expect(s.checkedAt).toBe(now - H);
    now += CHECK_INTERVAL_MS;
    await u.tick();
    expect(f.st.checks).toBe(2);
  });

  it('server 组件：服务端不更新，但有新版、开关开、忙时仍显示 pending', async () => {
    const f = fake('server', { busy: 1 }, 'client');
    const u = setup(f);
    await u.tick();
    await u.waitForJobs();
    expect(f.st.checks).toBe(1);
    expect(f.st.updates).toBe(0);
    let s = await u.status('server');
    expect(s).toMatchObject({ updatedBy: 'client', updateAvailable: true, pending: true });
    f.st.busy = 0;
    s = await u.status('server');
    expect(s.pending).toBe(false);
    expect(s.updateAvailable).toBe(true);
  });

  it('list 按 claude / kiro / agy / server 顺序返回', async () => {
    const ids = ['server', 'agy', 'kiro', 'claude'] as const;
    const u = new ComponentUpdater({ adapters: ids.map((id) => fake(id).adapter), home: () => tmp, now: () => now });
    expect((await u.list()).list.map((c) => c.id)).toEqual(['claude', 'kiro', 'agy', 'server']);
  });

  it('start：5 分钟后第一次，之后每小时一次；stop 后不再调度', async () => {
    vi.useFakeTimers();
    const f = fake('claude');
    f.useClock(() => Date.now());
    const u = new ComponentUpdater({ adapters: [f.adapter], home: () => tmp });
    const tick = u.tick.bind(u);
    const tickSpy = vi.spyOn(u, 'tick').mockImplementationOnce(async () => {
      await tick();
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    });
    scheduler.startForTest();
    try {
      u.start();
      await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
      expect(f.st.checks).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(f.st.checks).toBe(1);
      await u.waitForJobs();
      await vi.advanceTimersByTimeAsync(H);
      expect(tickSpy).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(tickSpy).toHaveBeenCalledTimes(2);
      expect(f.st.checks).toBe(1); // 不满 24h
      u.stop();
      await vi.advanceTimersByTimeAsync(48 * H);
      expect(tickSpy).toHaveBeenCalledTimes(2);
      expect(f.st.checks).toBe(1);
    } finally {
      u.stop();
      await scheduler.shutdown();
      vi.useRealTimers();
    }
  });
});

describe('路由', () => {
  const q = (s = '') => new URLSearchParams(s);

  it('非本机的写操作 403；未知 id 404；参数校验', async () => {
    const f = fake('claude');
    const u = new ComponentUpdater({ adapters: [f.adapter], home: () => tmp });
    for (const op of ['check', 'update', 'auto']) {
      const r = await componentRoutes(u, { method: 'POST', pathname: `/api/components/claude/${op}`, query: q('enabled=1'), fromLocal: false });
      expect(r?.status).toBe(403);
    }
    expect(f.st.checks + f.st.updates).toBe(0);
    for (const op of ['check', 'update', 'auto', 'log']) {
      const method = op === 'log' ? 'GET' : 'POST';
      const r = await componentRoutes(u, { method, pathname: `/api/components/nope/${op}`, query: q('enabled=1'), fromLocal: true });
      expect(r?.status).toBe(404);
    }
    expect((await componentRoutes(u, { method: 'POST', pathname: '/api/components/claude/auto', query: q(), fromLocal: true }))?.status).toBe(400);
    expect((await componentRoutes(u, { method: 'POST', pathname: '/api/components/claude/auto', query: q('enabled=1'), fromLocal: true }))?.status).toBe(200);
    expect((await componentRoutes(u, { method: 'GET', pathname: '/api/components/claude/log', query: q('from=x'), fromLocal: false }))?.status).toBe(400);
    // 方法不对 / 路径不认识 → null（调用方回 404）
    expect(await componentRoutes(u, { method: 'GET', pathname: '/api/components/claude/check', query: q(), fromLocal: true })).toBeNull();
    expect(await componentRoutes(u, { method: 'DELETE', pathname: '/api/components', query: q(), fromLocal: true })).toBeNull();
    expect(await componentRoutes(u, { method: 'GET', pathname: '/api/components/claude', query: q(), fromLocal: true })).toBeNull();
  });

  it('组件设置：任何连接可读，写和清缓存只允许本机，未知项与越界 400', async () => {
    const f = fake('ytdlp');
    let value = 30;
    const cleared = vi.fn(async () => {});
    const get = async () => ({ fields: [{ key: 'maxMinutes', label: '时长上限', unit: '分钟', value, min: 1, max: 180, hint: '' }],
      cache: { bytes: 10, hint: '' } });
    f.adapter.settings = { get, set: async (patch) => { value = patch.maxMinutes ?? value; return get(); }, clearCache: cleared };
    const plain = fake('claude');
    const u = new ComponentUpdater({ adapters: [f.adapter, plain.adapter], home: () => tmp });
    const call = (method: string, op: string, fromLocal: boolean, body?: unknown, id = 'ytdlp') =>
      componentRoutes(u, { method, pathname: `/api/components/${id}/${op}`, query: q(), fromLocal, body });
    expect((await u.status('ytdlp')).hasSettings).toBe(true);
    expect((await u.status('claude')).hasSettings).toBeUndefined();
    expect(await call('GET', 'settings', false)).toMatchObject({ status: 200, body: { fields: [{ value: 30 }] } });
    expect((await call('POST', 'settings', false, { maxMinutes: 60 }))?.status).toBe(403);
    expect((await call('POST', 'cache-clear', false))?.status).toBe(403);
    expect((await call('POST', 'settings', true, { nope: 1 }))?.status).toBe(400);
    expect((await call('POST', 'settings', true, { maxMinutes: 181 }))?.status).toBe(400);
    expect((await call('POST', 'settings', true, { maxMinutes: 1.5 }))?.status).toBe(400);
    expect((await call('POST', 'settings', true, [1]))?.status).toBe(400);
    expect(value).toBe(30);
    expect(await call('POST', 'settings', true, { maxMinutes: 60 })).toMatchObject({ status: 200, body: { fields: [{ value: 60 }] } });
    expect((await call('POST', 'cache-clear', true))?.status).toBe(200);
    expect(cleared).toHaveBeenCalledOnce();
    expect((await call('GET', 'settings', true, undefined, 'claude'))?.status).toBe(404);
    expect((await call('GET', 'settings', true, undefined, 'nope'))?.status).toBe(404);
    expect(await call('GET', 'cache-clear', true)).toBeNull();
  });

  it.each(['kiro', 'kirocli'] as const)('%s：所有公开状态遮罩适配器及调度器诊断，内部原值保留', async (id) => {
    const detail = 'synthetic-response /fake/private/file https://upstream.invalid/mock';
    const f = fake(id, { checkError: detail, job: { kind: 'install', state: 'failed', error: detail } });
    const service = { state: 'failed' as const, error: detail, enabled: true, outdated: false, port: null, accounts: { total: 3, usable: 1 } };
    f.adapter.service = { status: () => service, start: async () => {}, stop: async () => {}, restart: async () => {} };
    f.adapter.check = async () => { throw new Error(detail); };
    f.adapter.update = async () => { throw new Error(`update: ${detail}`); };
    const u = new ComponentUpdater({ adapters: [f.adapter], home: () => tmp });
    const post = (op: string) => componentRoutes(u, { method: 'POST', pathname: `/api/components/${id}/${op}`, query: q('enabled=0'), fromLocal: true });
    const get = (query: string) => componentRoutes(u, { method: 'GET', pathname: '/api/components', query: q(query), fromLocal: false });
    const expected = {
      id, checkError: '版本检查失败', job: { kind: 'install', state: 'failed', error: '安装或更新失败' },
      service: { ...service, error: '服务异常' },
    };
    const queries = ['', 'scope=kiro', id === 'kiro' ? 'group=runtime' : 'group=agent-cli'];
    for (const query of queries) {
      const response = await get(query);
      expect(response).toMatchObject({ status: 200, body: { list: [expected] } });
      expect(JSON.stringify(response)).not.toMatch(/synthetic-response|fake\/private|upstream\.invalid/);
    }
    expect(u.peekInfo(id)).toMatchObject({ checkError: detail, job: { error: detail } });
    for (const op of ['check', 'auto', 'start', 'stop', 'restart']) {
      const response = await post(op);
      expect(response).toMatchObject({ status: 200, body: expected });
      expect(JSON.stringify(response)).not.toMatch(/synthetic-response|fake\/private|upstream\.invalid/);
    }
    expect(await u.status(id)).toMatchObject({ checkError: detail, job: { error: detail }, service: { error: detail }, autoUpdate: false });
    const failed = { ...expected, job: { ...expected.job, kind: 'update' } };
    expect(await post('update')).toMatchObject({ status: 200, body: failed });
    await u.waitForJobs();
    for (const query of queries) expect(await get(query)).toMatchObject({ status: 200, body: { list: [failed] } });
    expect(await u.status(id)).toMatchObject({ job: { error: `update: ${detail}` }, service: { error: detail } });
  });

  it('Kiro：本机、运行中和忙碌保护不变，拒绝夹带原文的异常，保留状态码、running 与 force', async () => {
    const f = fake('kiro', { busy: 3 });
    f.adapter.name = 'kiro.rs';
    const detail = '有 3 个任务正在使用，等任务结束后再更新\nsynthetic-response C:\\fake\\private';
    const restart = vi.fn(async (force: boolean) => { if (!force) throw new RunningError(3, detail); });
    const start = vi.fn(async () => { throw new HttpError(409, detail); });
    f.adapter.service = {
      status: () => ({ state: 'ready', error: null, enabled: true, outdated: false, port: 1234, accounts: { total: 1, usable: 1 } }),
      start, restart, stop: async () => { throw new Error(detail); },
    };
    const u = new ComponentUpdater({ adapters: [f.adapter], home: () => tmp });
    const post = (op: string, query = '', fromLocal = true) => componentRoutes(u, {
      method: 'POST', pathname: `/api/components/kiro/${op}`, query: q(query), fromLocal,
    });
    for (const op of ['check', 'auto', 'update', 'start', 'stop', 'restart']) {
      expect(await post(op, 'force=1&enabled=1', false)).toEqual({ status: 403, body: { error: '该操作仅允许本机连接' } });
    }
    expect(start).not.toHaveBeenCalled();
    expect(restart).not.toHaveBeenCalled();
    expect(await post('auto')).toEqual({ status: 400, body: { error: 'enabled 必须为 0 或 1' } });
    expect(await post('update')).toEqual({ status: 409, body: { error: '有 3 个任务正在使用，等任务结束后再更新' } });
    f.st.busy = 0;
    f.st.custom = true;
    expect(await post('update')).toEqual({ status: 409, body: { error: '已用环境变量指定或源码运行，不支持自动更新' } });
    f.st.custom = false;
    f.st.installed = false;
    expect(await post('update')).toEqual({ status: 409, body: { error: 'kiro.rs 未安装' } });
    expect(f.st.updates + f.st.checks).toBe(0);
    f.adapter.installable = true;
    let release!: () => void;
    f.adapter.update = () => new Promise<void>(resolve => { release = resolve; });
    try {
      expect(await post('update')).toMatchObject({ status: 200, body: { installed: false, job: { kind: 'install', state: 'running', error: null } } });
      expect(await post('update')).toEqual({ status: 409, body: { error: '正在更新中，请稍候' } });
    } finally {
      release();
      await u.waitForJobs();
    }
    f.st.installed = true;
    expect(await post('start')).toEqual({ status: 409, body: { error: '组件操作失败' } });
    start.mockRejectedValueOnce(new HttpError(409, '还没有安装 kiro.rs 引擎，请先安装'));
    expect(await post('start')).toEqual({ status: 409, body: { error: '还没有安装 kiro.rs 引擎，请先安装' } });
    start.mockRejectedValueOnce(new HttpError(502, 'kiro.rs 服务运行失败: synthetic-response'));
    expect(await post('start')).toEqual({ status: 502, body: { error: '组件操作失败' } });
    expect(await post('stop')).toEqual({ status: 500, body: { error: '组件操作失败' } });
    expect(await post('restart')).toEqual({ status: 409, body: { running: 3, error: '有 3 个 Kiro 会话正在执行，重启服务会中断它们' } });
    expect(await post('restart', 'force=1')).toMatchObject({ status: 200, body: { service: { state: 'ready', error: null } } });
    expect(restart.mock.calls).toEqual([[false], [true]]);
    const missing = await componentRoutes(u, { method: 'POST', pathname: '/api/components/kirocli/check', query: q(), fromLocal: true });
    expect(missing).toEqual({ status: 404, body: { error: '未找到' } });
  });

  it('Kiro 两种日志只输出步骤与必要数值，保留截断、增量、重置游标；不信任伪造前缀', async () => {
    const detail = 'synthetic-response /fake/private/file https://upstream.invalid/mock';
    const k = fake('kiro');
    const cli = fake('kirocli');
    const raw = [
      '[cosyee] 查询最新版本', `[cosyee] ${detail}`, '[cosyee] 已是最新版 v1.2.0，无需下载',
      '[cosyee] 下载 v1.2.1', '[cosyee] 下载 SHA256SUMS.txt（0.1 MB）', '[cosyee] 下载 kiro-rs-1.2.1-Windows-x64.zip',
      '[cosyee] 下载完成 2.1 MB', '[cosyee] 校验 SHA256', '[cosyee] SHA256 校验通过', '[cosyee] 解压',
      `[cosyee] 安装 ${detail}`, '[cosyee] 安装', '[cosyee] 安装完成：v1.2.1', `[cosyee] 安装失败：${detail}`, detail,
    ];
    const read = vi.fn((from: number) => ({ lines: raw.slice(Math.max(0, from - 20)), next: 20 + raw.length }));
    k.adapter.log = read;
    const cliRaw = [
      '开始安装 Kiro CLI…', detail, `开始安装 Kiro CLI…${detail}`, '下载中：已下载 1.2 MB，50 KB/s',
      '下载中：1.0 MB / 2.0 MB（50%），20 KB/s，剩余约 1 分钟', '完成，当前版本：1.2.3',
      '安装命令已完成，但未找到 kiro-cli 可执行文件', '开始升级 Kiro CLI…', '升级后未找到 kiro-cli 可执行文件',
      '升级超时，已终止子进程', `升级失败（退出码 7）: ${detail}`, `安装失败: ${detail}`, `升级失败（退出码 123456789012345）: ${detail}`,
    ];
    cli.adapter.log = () => ({ lines: cliRaw, next: 99 });
    const u = new ComponentUpdater({ adapters: [k.adapter, cli.adapter], home: () => tmp });
    const log = (id: string, from: string) => componentRoutes(u, {
      method: 'GET', pathname: `/api/components/${id}/log`, query: q(`from=${from}`), fromLocal: false,
    });
    expect(await log('kiro', '-1')).toEqual({ status: 400, body: { error: 'from 参数必须为非负整数' } });
    expect(read).not.toHaveBeenCalled();
    expect(await log('kiro', '0')).toEqual({ status: 200, body: { lines: [
      '[cosyee] 查询最新版本', '[cosyee] 已是最新版，无需下载', '[cosyee] 下载', '[cosyee] 下载校验文件', '[cosyee] 下载安装包',
      '[cosyee] 下载完成', '[cosyee] 校验 SHA256', '[cosyee] SHA256 校验通过', '[cosyee] 解压', '[cosyee] 安装',
      '[cosyee] 安装完成', '[cosyee] 安装失败',
    ], next: 35 } });
    expect(await log('kiro', '33')).toEqual({ status: 200, body: { lines: ['[cosyee] 安装失败'], next: 35 } });
    expect(await log('kiro', '34')).toEqual({ status: 200, body: { lines: [], next: 35 } });
    expect(await log('kiro', '99')).toEqual({ status: 200, body: { lines: [], next: 35 } });
    expect(read.mock.calls).toEqual([[0], [33], [34], [99]]);
    expect(await log('kirocli', '0')).toEqual({ status: 200, body: { lines: [
      '开始安装 Kiro CLI…', '下载中', '下载中：50%', '完成', '安装命令已完成，但未找到 kiro-cli 可执行文件',
      '开始升级 Kiro CLI…', '升级后未找到 kiro-cli 可执行文件', '升级超时，已终止子进程', '升级失败（退出码 7）', '安装失败', '升级失败',
    ], next: 99 } });
    expect(u.log('kiro', 0).lines).toContain(`[cosyee] 安装失败：${detail}`);
    expect(u.log('kirocli', 0).lines).toContain(`升级失败（退出码 7）: ${detail}`);
    cli.adapter.log = () => { throw new HttpError(502, detail); };
    expect(await log('kirocli', '0')).toEqual({ status: 502, body: { error: '读取组件日志失败' } });
    k.adapter.log = () => { throw new Error(detail); };
    expect(await log('kiro', '0')).toEqual({ status: 500, body: { error: '读取组件日志失败' } });
  });

  it('非 Kiro 组件仍可读原始诊断、日志及操作错误', async () => {
    const f = fake('claude', { checkError: 'check-detail', job: { kind: 'update', state: 'failed', error: 'job-detail' } });
    f.adapter.log = () => ({ lines: ['log-detail'], next: 9 });
    f.adapter.service = {
      status: () => ({ state: 'failed', error: 'service-detail', enabled: true, outdated: false, port: null, accounts: { total: 0, usable: 0 } }),
      start: async () => { throw new HttpError(409, 'start-detail'); }, stop: async () => {},
      restart: async () => { throw new RunningError(1, 'restart-detail'); },
    };
    const u = new ComponentUpdater({ adapters: [f.adapter, fake('kirocli').adapter], home: () => tmp });
    const call = (method: string, suffix: string) => componentRoutes(u, {
      method, pathname: `/api/components${suffix}`, query: q('enabled=1'), fromLocal: true,
    });
    const expected = { checkError: 'check-detail', job: { error: 'job-detail' }, service: { error: 'service-detail' } };
    expect(await call('GET', '')).toMatchObject({ status: 200, body: { list: [expected, { id: 'kirocli' }] } });
    expect(await call('POST', '/claude/auto')).toMatchObject({ status: 200, body: expected });
    expect(await call('GET', '/claude/log')).toEqual({ status: 200, body: { lines: ['log-detail'], next: 9 } });
    expect(await call('POST', '/claude/start')).toEqual({ status: 409, body: { error: 'start-detail' } });
    expect(await call('POST', '/claude/restart')).toEqual({ status: 409, body: { error: 'restart-detail', running: 1 } });
    f.adapter.service.status = () => { throw new Error('non-kiro-detail'); };
    await expect(call('GET', '')).rejects.toThrow('non-kiro-detail');
  });

  it('GET 列表、check、log 对非本机也开放（读操作）', async () => {
    const f = fake('claude');
    const u = new ComponentUpdater({ adapters: [f.adapter], home: () => tmp });
    const r = await componentRoutes(u, { method: 'GET', pathname: '/api/components', query: q(), fromLocal: false });
    expect(r?.status).toBe(200);
    expect((r!.body as { list: unknown[] }).list).toHaveLength(1);
    const l = await componentRoutes(u, { method: 'GET', pathname: '/api/components/claude/log', query: q('from=0'), fromLocal: false });
    expect(l).toEqual({ status: 200, body: { lines: [], next: 0 } });
  });
});

describe('HTTP 接线', () => {
  let srv: RunningServer;
  beforeEach(async () => {
    srv = await startServer({ port: 0, webDist: null, stateFile: path.join(tmp, 'state.json'), claudePath: path.join(tmp, 'no-such-claude') });
  });
  afterEach(async () => {
    await srv.stop();
  });

  it('GET /api/components 返回十八项（含 kirocli、codex、codebuddy、dsh、pi、gh、ffmpeg、ytdlp、offices、toolkit、android）；源码运行的 server 是 custom；写操作按规则返回', async () => {
    const base = `http://127.0.0.1:${srv.port}`;
    const list = (await (await fetch(`${base}/api/components`)).json()) as { list: Array<{ id: string; custom: boolean; installed: boolean }> };
    expect(list.list.map((c) => c.id)).toEqual(['claude', 'kiro', 'kirocli', 'agy', 'codex', 'codebuddy', 'dsh', 'pi', 'gh', 'ffmpeg', 'ytdlp', 'offices', 'toolkit', 'browser', 'android', 'mihomo', 'xray', 'server']);
    expect(list.list.find((c) => c.id === 'server')).toMatchObject({ custom: true, installed: true });
    expect(list.list.find((c) => c.id === 'claude')).toMatchObject({ custom: true, installed: false });
    expect((await fetch(`${base}/api/components/zzz/check`, { method: 'POST' })).status).toBe(404);
    const up = await fetch(`${base}/api/components/server/update`, { method: 'POST' });
    expect(up.status).toBe(409);
    expect(((await up.json()) as { error: string }).error).toBe('由桌面客户端更新');
    const auto = await fetch(`${base}/api/components/claude/auto?enabled=0`, { method: 'POST' });
    expect(auto.status).toBe(200);
    expect(((await auto.json()) as { autoUpdate: boolean }).autoUpdate).toBe(false);
    expect(fs.existsSync(path.join(tmp, 'components.json'))).toBe(true);
  });
});

describe('LogBuffer', () => {
  it('超过上限截断头部，next 单调递增', () => {
    const b = new LogBuffer(3);
    for (let i = 0; i < 5; i++) b.append(`l${i}`);
    expect(b.read(0)).toEqual({ lines: ['l2', 'l3', 'l4'], next: 5 });
    expect(b.read(4)).toEqual({ lines: ['l4'], next: 5 });
    expect(b.read(9)).toEqual({ lines: [], next: 5 });
  });
});

describe('检查结果持久化', () => {
  it('检查后写 component-checks.json，新进程读回时间并恢复最新版；失败时保留上次的最新版', async () => {
    let now = 1000;
    const f = fake('claude', { latest: null });
    f.useClock(() => now);
    const u = new ComponentUpdater({ adapters: [f.adapter], home: () => tmp, now: () => now });
    await u.check('claude');
    const file = path.join(tmp, 'component-checks.json');
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ claude: { at: 1000, error: null, latest: '1.1.0' } });

    f.adapter.check = async () => {
      throw new Error('网络不通');
    };
    now = 2000;
    await u.check('claude');
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ claude: { at: 2000, error: '网络不通', latest: '1.1.0' } });

    const restored: Array<[string, number]> = [];
    const g = fake('claude', { latest: null });
    g.adapter.restore = (v, at) => restored.push([v, at]);
    const u2 = new ComponentUpdater({ adapters: [g.adapter], home: () => tmp });
    expect(restored).toEqual([['1.1.0', 2000]]);
    expect(await u2.status('claude')).toMatchObject({ checkedAt: 2000, checkError: '网络不通' });
  });

  it('claude 组件 restore：只在本进程没检查过时生效，版本号格式不对忽略', async () => {
    const run: AgyCommandRunner = async () => ({ code: 0, stdout: '2.1.0 (Claude Code)', stderr: '' });
    const a = createClaudeAdapter({ running: () => 0, resolvePath: () => '/x/claude', runCommand: run, statFile: () => null });
    a.restore!('bad', 5);
    expect(await a.info()).toMatchObject({ latest: null, checkedAt: null });
    a.restore!('2.2.0', 5);
    expect(await a.info()).toMatchObject({ latest: '2.2.0', checkedAt: 5, updateAvailable: true });
    a.restore!('2.3.0', 6);
    expect((await a.info()).latest).toBe('2.2.0');
  });
});

describe('组件命令行入口', () => {
  function cli(args: string[], u: ComponentUpdater) {
    const lines: unknown[] = [];
    return runComponentsCli(args, { updater: u, write: (l) => lines.push(JSON.parse(l)), pollMs: 5 }).then((code) => ({ code, lines }));
  }

  it('list / check 输出一行 result', async () => {
    const f = fake('claude');
    const u = new ComponentUpdater({ adapters: [f.adapter], home: () => tmp });
    const l = await cli(['list'], u);
    expect(l.code).toBe(0);
    expect(l.lines).toMatchObject([{ result: { list: [{ id: 'claude' }] } }]);
    const c = await cli(['check', 'claude'], u);
    expect(c).toMatchObject({ code: 0, lines: [{ result: { id: 'claude', latest: '1.1.0' } }] });
  });

  it('update 先输出日志行再输出结果；失败输出 error、退出码 1', async () => {
    const f = fake('agy');
    const log = new LogBuffer();
    f.adapter.log = (from) => log.read(from);
    const inner = f.adapter.update;
    f.adapter.update = async () => {
      log.append('下载中');
      await new Promise((r) => setTimeout(r, 20));
      log.append('完成');
      await inner();
    };
    const u = new ComponentUpdater({ adapters: [f.adapter], home: () => tmp });
    const ok = await cli(['update', 'agy'], u);
    expect(ok.code).toBe(0);
    expect(ok.lines).toEqual([{ log: '下载中' }, { log: '完成' }, { result: expect.objectContaining({ id: 'agy', job: null }) }]);

    f.st.failUpdate = true;
    const bad = await cli(['update', 'agy'], u);
    expect(bad.code).toBe(1);
    expect(bad.lines.at(-1)).toEqual({ error: '更新失败（退出码 1）' });
  });

  it('未知组件和用法错误输出 error', async () => {
    const u = new ComponentUpdater({ adapters: [fake('claude').adapter], home: () => tmp });
    expect(await cli(['update', 'server'], u)).toEqual({ code: 1, lines: [{ error: '未找到' }] });
    expect((await cli(['zzz'], u)).lines[0]).toMatchObject({ error: expect.stringContaining('用法') });
  });

  it('list --group 与 summary 命令行入口', async () => {
    let claudeProbes = 0;
    let kiroProbes = 0;
    const c = fake('claude', { installed: true, updateAvailable: true });
    const k = fake('kiro', { installed: false, updateAvailable: false });
    const cInfo = c.adapter.info;
    c.adapter.info = async () => {
      claudeProbes++;
      return cInfo();
    };
    const kInfo = k.adapter.info;
    k.adapter.info = async () => {
      kiroProbes++;
      return kInfo();
    };
    let now = 5000;
    const u = new ComponentUpdater({ adapters: [c.adapter, k.adapter], home: () => tmp, now: () => now });

    // summary 不跑任何探测
    const s0 = await cli(['summary'], u);
    expect(s0.code).toBe(0);
    expect(s0.lines).toEqual([
      {
        result: {
          groups: {
            'agent-cli': { total: 1, installed: null, updates: null, running: 0 },
            runtime: { total: 1, installed: null, updates: null, running: 0 },
            'cli-tool': { total: 0, installed: null, updates: null, running: 0 },
            pack: { total: 0, installed: null, updates: null, running: 0 },
          },
          at: null,
        },
      },
    ]);
    expect(claudeProbes + kiroProbes).toBe(0);

    // list --group 只探测对应分组
    const lg = await cli(['list', '--group', 'agent-cli'], u);
    expect(lg.code).toBe(0);
    expect(lg.lines).toMatchObject([{ result: { list: [{ id: 'claude', group: 'agent-cli' }] } }]);
    expect(claudeProbes).toBe(1);
    expect(kiroProbes).toBe(0);

    // 之后 summary 读到快照
    const s1 = await cli(['summary'], u);
    expect(s1.code).toBe(0);
    expect(s1.lines).toMatchObject([
      {
        result: {
          groups: {
            'agent-cli': { total: 1, installed: 1, updates: 1, running: 0 },
            runtime: { total: 1, installed: null, updates: null, running: 0 },
          },
          at: 5000,
        },
      },
    ]);

    // 非法分组报错
    const bad = await cli(['list', '--group', 'bad'], u);
    expect(bad).toEqual({ code: 1, lines: [{ error: '未知分组' }] });
  });

  it('part install 流式输出日志并等待完成；enable / level 返回更新后状态', async () => {
    const log = new LogBuffer();
    let failInstall = false;
    let enabled = false;
    let level = 'lite';
    let partJob: { kind: 'install' | 'update'; state: 'running' | 'failed'; error: string | null } | null = null;
    let partInstalled = false;
    let inflight: Promise<void> | null = null;

    const offices = fake('offices');
    offices.adapter.log = (from) => log.read(from);
    const baseInfo = offices.adapter.info;
    offices.adapter.info = async () => ({
      ...(await baseInfo()),
      parts: [
        { id: 'docx', name: 'Word', kind: 'skill', installed: partInstalled, version: null, latest: null, updateAvailable: false, job: partJob },
        {
          id: 'rtk',
          name: 'rtk',
          kind: 'tool',
          installed: true,
          version: '1.0.0',
          latest: null,
          updateAvailable: false,
          enabled,
          levels: [{ id: 'lite', name: '精简' }, { id: 'full', name: '极简' }],
          level,
          job: null,
        },
      ],
    });
    offices.adapter.parts = {
      async install(partId) {
        if (partId !== 'docx') throw new Error('未知部件');
        partJob = { kind: 'install', state: 'running', error: null };
        inflight = (async () => {
          log.append('准备安装 docx');
          await new Promise((r) => setTimeout(r, 15));
          if (failInstall) {
            log.append('安装出错');
            partJob = { kind: 'install', state: 'failed', error: '网络超时' };
          } else {
            log.append('docx 完成');
            partInstalled = true;
            partJob = null;
          }
        })();
      },
      async wait() {
        await inflight;
      },
      async setEnabled(_partId, on) {
        enabled = on;
      },
      async setLevel(_partId, lv) {
        level = lv;
      },
    };

    const u = new ComponentUpdater({ adapters: [offices.adapter], home: () => tmp });

    const en = await cli(['part', 'offices', 'rtk', 'enable', '1'], u);
    expect(en.code).toBe(0);
    expect((en.lines[0] as { result: { parts: Array<{ id: string; enabled?: boolean }> } }).result.parts.find((p) => p.id === 'rtk')?.enabled).toBe(true);

    const lv = await cli(['part', 'offices', 'rtk', 'level', 'full'], u);
    expect(lv.code).toBe(0);
    expect((lv.lines[0] as { result: { parts: Array<{ id: string; level?: string }> } }).result.parts.find((p) => p.id === 'rtk')?.level).toBe('full');

    const ok = await cli(['part', 'offices', 'docx', 'install'], u);
    expect(ok.code).toBe(0);
    expect(ok.lines).toEqual([
      { log: '准备安装 docx' },
      { log: 'docx 完成' },
      { result: expect.objectContaining({ id: 'offices' }) },
    ]);
    expect(partInstalled).toBe(true);

    failInstall = true;
    const bad = await cli(['part', 'offices', 'docx', 'install'], u);
    expect(bad.code).toBe(1);
    expect(bad.lines.at(-1)).toEqual({ error: '网络超时' });
  });
});

describe('分组、并行探测、短时缓存与快照概览', () => {
  it('list 并行探测组件，支持按 group 过滤并附带 group 字段（server 无 group）', async () => {
    const events: string[] = [];
    let releaseA!: () => void;
    let releaseB!: () => void;
    const a = fake('claude');
    const b = fake('kiro');
    const s = fake('server', {}, 'client');
    const aInfo = a.adapter.info;
    const bInfo = b.adapter.info;
    a.adapter.info = async () => {
      events.push('start:claude');
      await new Promise<void>((r) => (releaseA = r));
      events.push('end:claude');
      return aInfo();
    };
    b.adapter.info = async () => {
      events.push('start:kiro');
      await new Promise<void>((r) => (releaseB = r));
      events.push('end:kiro');
      return bInfo();
    };
    const u = new ComponentUpdater({ adapters: [a.adapter, b.adapter, s.adapter], home: () => tmp });
    const p = u.list();
    // 两个探测都已启动（证明是并行而非串行）
    await Promise.resolve();
    expect(events).toEqual(['start:claude', 'start:kiro']);
    releaseB();
    releaseA();
    const res = await p;
    expect(res.list.map((c) => [c.id, c.group])).toEqual([
      ['claude', 'agent-cli'],
      ['kiro', 'runtime'],
      ['server', undefined],
    ]);

    const onlyRuntime = await u.list('runtime');
    expect(onlyRuntime.list.map((c) => c.id)).toEqual(['kiro']);
  });

  it('list 10 秒内存缓存命中，超时或写操作后失效；快照持久化供新进程 summary() 零命令读取', async () => {
    let now = 10_000;
    let probes = 0;
    const c = fake('claude', { installed: true, updateAvailable: false });
    const cInfo = c.adapter.info;
    c.adapter.info = async () => {
      probes++;
      return cInfo();
    };
    const u = new ComponentUpdater({ adapters: [c.adapter], home: () => tmp, now: () => now });

    await u.list('agent-cli');
    expect(probes).toBe(1);

    // 10s 内命中缓存
    now += LIST_CACHE_TTL_MS - 1;
    await u.list('agent-cli');
    expect(probes).toBe(1);

    // 超过 10s 重新探测
    now += 1;
    await u.list('agent-cli');
    expect(probes).toBe(2);

    // setAuto / check 后缓存立即失效，下一次 list 会重新探测
    await u.setAuto('claude', false);
    probes = 0;
    await u.list('agent-cli');
    expect(probes).toBe(1);

    await u.check('claude');
    probes = 0;
    await u.list('agent-cli');
    expect(probes).toBe(1);

    // 新实例直接读 component-snapshot.json，不跑任何探测
    let probes2 = 0;
    const c2 = fake('claude');
    const c2Info = c2.adapter.info;
    c2.adapter.info = async () => {
      probes2++;
      return c2Info();
    };
    const u2 = new ComponentUpdater({ adapters: [c2.adapter], home: () => tmp });
    const sum = u2.summary();
    expect(probes2).toBe(0);
    expect(sum.at).toBe(now);
    expect(sum.groups['agent-cli']).toEqual({ total: 1, installed: 1, updates: 1, running: 0 });
  });

  it('HTTP 路由支持 GET /api/components?group=xxx 与 GET /api/components/summary', async () => {
    const c = fake('claude');
    const g = fake('gh', { installed: true, updateAvailable: true });
    const u = new ComponentUpdater({ adapters: [c.adapter, g.adapter], home: () => tmp, now: () => 2000 });

    const r1 = await componentRoutes(u, { method: 'GET', pathname: '/api/components', query: new URLSearchParams('group=cli-tool'), fromLocal: false });
    expect(r1?.status).toBe(200);
    expect((r1!.body as { list: Array<{ id: string }> }).list.map((x) => x.id)).toEqual(['gh']);

    const bad = await componentRoutes(u, { method: 'GET', pathname: '/api/components', query: new URLSearchParams('group=unknown'), fromLocal: true });
    expect(bad?.status).toBe(400);

    const sum = await componentRoutes(u, { method: 'GET', pathname: '/api/components/summary', query: new URLSearchParams(), fromLocal: false });
    expect(sum?.status).toBe(200);
    expect(sum?.body).toMatchObject({
      at: 2000,
      groups: {
        'cli-tool': { total: 1, installed: 1, updates: 1, running: 0 },
        'agent-cli': { total: 1, installed: null, updates: null, running: 0 },
      },
    });

    expect(await componentRoutes(u, { method: 'POST', pathname: '/api/components/summary', query: new URLSearchParams(), fromLocal: true })).toBeNull();
  });

  it('scope=kiro：冷读、热读和过期刷新只探测两项，保留其他组件快照及原无参列表', async () => {
    const seed = fake('gh', { updateAvailable: true });
    await new ComponentUpdater({ adapters: [seed.adapter], home: () => tmp }).list();
    let now = 10_000;
    const probes: AdapterInfoId[] = [];
    const fakes = COMPONENT_IDS.map(id => {
      const f = fake(id);
      const info = f.adapter.info;
      f.adapter.info = async () => {
        probes.push(id);
        return info();
      };
      return f;
    });
    const adapters = fakes.map(f => f.adapter);
    const u = new ComponentUpdater({ adapters, home: () => tmp, now: () => now });
    const get = (query: string) => componentRoutes(u, {
      method: 'GET', pathname: '/api/components', query: new URLSearchParams(query), fromLocal: false,
    });
    const ids = ['kiro', 'kirocli'];
    const expected = (version: string) => ({ status: 200, body: { list: ids.map(id => ({ id, version })) } });
    expect(await get('scope=kiro')).toMatchObject(expected('1.0.0'));
    expect(await get('scope=kiro')).toMatchObject(expected('1.0.0'));
    expect(probes).toEqual(ids);
    expect(u.summary().groups['cli-tool'].updates).toBe(1);
    for (const f of fakes) f.st.version = '2.0.0';
    now += LIST_CACHE_TTL_MS;
    expect(await get('scope=kiro')).toMatchObject(expected('1.0.0'));
    await u.waitForRefresh();
    expect(await get('scope=kiro')).toMatchObject(expected('2.0.0'));
    expect(probes).toEqual([...ids, ...ids]);
    const persisted = new ComponentUpdater({ adapters, home: () => tmp }).summary();
    expect(persisted.groups['cli-tool'].updates).toBe(1);
    expect(persisted.groups.runtime.installed).toBe(1);
    expect(persisted.groups['agent-cli'].installed).toBe(1);
    expect(fakes.every(f => f.st.checks === 0 && f.st.updates === 0)).toBe(true);

    expect(COMPONENT_IDS).toHaveLength(18);
    expect(await get('')).toMatchObject({ status: 200, body: { list: COMPONENT_IDS.map(id => ({ id })) } });
    expect(probes.slice(4)).toEqual(COMPONENT_IDS.filter(id => !ids.includes(id)));
  });

  it('scope=kiro：保留忙碌、安装和服务计数，与全量和分组同样只在出站时替换错误详情', async () => {
    const k = fake('kiro', {
      busy: 3, checkError: 'mock-check', job: { kind: 'update', state: 'failed', error: 'mock-job' },
    });
    const cli = fake('kirocli', { installed: false, version: null, busy: 0 });
    cli.adapter.installable = true;
    const service = {
      state: 'failed' as const, error: 'mock-service', enabled: true, outdated: true, port: null,
      accounts: { total: 5, usable: 2 },
    };
    const status = vi.fn(() => service);
    k.adapter.service = { status, start: async () => {}, stop: async () => {}, restart: async () => {} };
    const u = new ComponentUpdater({ adapters: [k.adapter, cli.adapter], home: () => tmp });
    const get = (query: string) => componentRoutes(u, {
      method: 'GET', pathname: '/api/components', query: new URLSearchParams(query), fromLocal: true,
    });
    const result = await get('scope=kiro');
    expect(result).toMatchObject({ status: 200, body: { list: [
      { id: 'kiro', group: 'runtime', installed: true, busy: 3, version: '1.0.0', checkError: '版本检查失败',
        job: { kind: 'update', state: 'failed', error: '安装或更新失败' }, service: { ...service, error: '服务异常' } },
      { id: 'kirocli', group: 'agent-cli', installed: false, installable: true, version: null, busy: 0, checkError: null, job: null },
    ] } });
    expect(JSON.stringify(result)).not.toContain('mock-');
    expect(await get('')).toEqual(result);
    const group = await get('group=runtime');
    expect(group).toMatchObject({ status: 200, body: { list: [
      { id: 'kiro', checkError: '版本检查失败', job: { error: '安装或更新失败' }, service: { ...service, error: '服务异常' } },
    ] } });
    expect(JSON.stringify(group)).not.toContain('mock-');
    expect((await u.list('runtime')).list).toMatchObject([
      { id: 'kiro', checkError: 'mock-check', job: { error: 'mock-job' }, service: { error: 'mock-service' } },
    ]);
    for (const query of ['scope=kiro', '', 'group=runtime']) {
      status.mockImplementationOnce(() => { throw new Error('mock-exception'); });
      expect(await get(query)).toEqual({ status: 500, body: { error: '读取组件状态失败' } });
    }
  });

  it('scope=kiro：缺少组件只返回已注册项，非法或冲突的 scope 不回落到全量', async () => {
    const other = fake('claude');
    const cli = fake('kirocli');
    const probeOther = vi.spyOn(other.adapter, 'info');
    const probeCli = vi.spyOn(cli.adapter, 'info');
    const u = new ComponentUpdater({ adapters: [other.adapter, cli.adapter], home: () => tmp });
    const get = (query: string) => componentRoutes(u, {
      method: 'GET', pathname: '/api/components', query: new URLSearchParams(query), fromLocal: false,
    });
    for (const query of [
      'scope=', 'scope=kirocli', 'scope=claude', 'scope=kiro,kirocli', 'scope=kiro&scope=kiro',
      'scope=kiro&scope=other', 'scope=kiro&group=', 'group=agent-cli&scope=kiro',
    ]) expect((await get(query))?.status).toBe(400);
    expect(probeCli).not.toHaveBeenCalled();
    expect(await get('scope=kiro')).toMatchObject({ status: 200, body: { list: [{ id: 'kirocli' }] } });
    expect(probeCli).toHaveBeenCalledTimes(1);
    expect(probeOther).not.toHaveBeenCalled();
  });

  it('stale-while-revalidate：缓存过期后立即返回旧值并后台刷新，限并发不超过 refreshConcurrency', async () => {
    let now = 10_000;
    let active = 0;
    let peak = 0;
    const ids = ['claude', 'codex', 'agy', 'codebuddy', 'dsh'] as const;
    const fakes = ids.map((id) => fake(id, { version: '1.0.0' }));
    const releases: Array<() => void> = [];
    for (const f of fakes) {
      const baseInfo = f.adapter.info;
      f.adapter.info = async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise<void>((r) => releases.push(r));
        active--;
        return baseInfo();
      };
    }

    const u = new ComponentUpdater({
      adapters: fakes.map((f) => f.adapter),
      home: () => tmp,
      now: () => now,
      refreshConcurrency: 2,
      warmupDelayMs: 0,
    });

    // 冷探测受并发上限 2 约束
    const coldP = u.list('agent-cli');
    await Promise.resolve();
    expect(peak).toBe(2);
    expect(releases).toHaveLength(2);
    while (releases.length > 0) {
      releases.shift()!();
      await new Promise((r) => setTimeout(r, 0));
    }
    const coldRes = await coldP;
    expect(coldRes.list.every((c) => c.version === '1.0.0')).toBe(true);
    expect(peak).toBe(2);

    // 过期后版本升级为 2.0.0：list() 立即返回旧缓存 1.0.0，不等待后台刷新
    for (const f of fakes) f.st.version = '2.0.0';
    now += LIST_CACHE_TTL_MS + 1;
    peak = 0;
    const staleRes = await u.list('agent-cli');
    expect(staleRes.list.every((c) => c.version === '1.0.0')).toBe(true);
    // 后台刷新已启动且受并发上限 2 约束
    expect(peak).toBe(2);
    expect(releases).toHaveLength(2);

    // 并发再次 list() 复用在途后台刷新，不会多起任务
    await u.list('agent-cli');
    expect(peak).toBe(2);

    while (releases.length > 0) {
      releases.shift()!();
      await new Promise((r) => setTimeout(r, 0));
    }
    await u.waitForRefresh();

    // 刷新完成后读到新版本 2.0.0
    const freshRes = await u.list('agent-cli');
    expect(freshRes.list.every((c) => c.version === '2.0.0')).toBe(true);
  });

  it('peekJobState：空闲时不回落到适配器任务，也不读取配置、探测服务或触发回调', async () => {
    const k = fake('kiro', { job: { kind: 'update', state: 'failed', error: 'mock' } });
    const status = vi.fn(() => ({
      state: 'stopped' as const, error: null, enabled: false, outdated: false, port: null, accounts: { total: 0, usable: 0 },
    }));
    k.adapter.service = { status, start: async () => {}, stop: async () => {}, restart: async () => {} };
    const info = vi.spyOn(k.adapter, 'info');
    const home = vi.fn(() => tmp);
    const onProbed = vi.fn();
    const onUpdated = vi.fn();
    const u = new ComponentUpdater({ adapters: [k.adapter], home, onProbed, onUpdated });
    await u.warmup('runtime');
    expect(u.peekInfo('kiro')?.job?.state).toBe('failed');
    for (const spy of [info, status, home, onProbed]) spy.mockClear();
    expect(u.peekJobState('kiro')).toBeNull();
    expect(u.peekJobState('kirocli')).toBeNull();
    for (const spy of [info, status, home, onProbed, onUpdated]) expect(spy).not.toHaveBeenCalled();
    expect(k.st.checks).toBe(0);
    expect(k.st.updates).toBe(0);
  });

  it('peekJobState：按 id 区分同名组件，运行、失败、重试成功后分别返回状态或 null', async () => {
    const k = fake('kiro', { installed: false });
    k.adapter.installable = true;
    const other = fake('kirocli');
    other.adapter.name = k.adapter.name;
    let fail!: () => void;
    const update = vi.spyOn(k.adapter, 'update').mockImplementationOnce(() => new Promise<void>((_, reject) => {
      fail = () => reject(new Error('mock'));
    }));
    const u = new ComponentUpdater({ adapters: [k.adapter, other.adapter], home: () => tmp });
    expect(u.peekJobState('kiro')).toBeNull();
    await u.update('kiro');
    expect(u.peekJobState('kiro')).toBe('running');
    expect(u.peekJobState('kirocli')).toBeNull();
    fail();
    await u.waitForJobs();
    expect(u.peekJobState('kiro')).toBe('failed');
    expect(u.peekJobState('kirocli')).toBeNull();
    await u.update('kiro');
    await u.waitForJobs();
    expect(u.peekJobState('kiro')).toBeNull();
    expect(update).toHaveBeenCalledTimes(2);
    expect(other.st.updates).toBe(0);
  });

  it('缓存观察：peek 不探测，预热和并发 list 只通知一次已写入的结果，过期后由后台刷新通知', async () => {
    let now = 10_000;
    const c = fake('claude');
    const probe = vi.spyOn(c.adapter, 'info');
    const seen: Array<[AdapterInfoId, string | null, string | null | undefined]> = [];
    const u = new ComponentUpdater({
      adapters: [c.adapter], home: () => tmp, now: () => now,
      onProbed(id, info) {
        seen.push([id, info.version, u.peekInfo(id)?.version]);
        info.version = 'changed';
      },
    });
    expect(u.peekInfo('claude')).toBeNull();
    expect(probe).not.toHaveBeenCalled();
    const [, cold] = await Promise.all([u.warmup('agent-cli'), u.list('agent-cli')]);
    expect(cold.list[0].version).toBe('1.0.0');
    await u.warmup('agent-cli');
    expect(seen).toEqual([['claude', '1.0.0', '1.0.0']]);
    expect(c.st.checks).toBe(0);

    now += LIST_CACHE_TTL_MS;
    c.st.version = '2.0.0';
    expect(u.peekInfo('claude')?.version).toBe('1.0.0');
    expect(probe).toHaveBeenCalledTimes(1);
    expect((await u.list('agent-cli')).list[0].version).toBe('1.0.0');
    await u.waitForRefresh();
    expect(probe).toHaveBeenCalledTimes(2);
    expect(seen).toEqual([['claude', '1.0.0', '1.0.0'], ['claude', '2.0.0', '2.0.0']]);
  });

  it('缓存观察：运行中和探测失败不通知，回调异常和修改嵌套字段不影响缓存或列表', async () => {
    const part = fake('toolkit', { parts: [{
      id: 'mock', name: 'mock', kind: 'tool', installed: true, version: '1', latest: null, updateAvailable: false,
      job: { kind: 'install', state: 'running', error: null },
    }] });
    const c = fake('claude', { job: { kind: 'update', state: 'running', error: null } });
    const p = fake('pi');
    vi.spyOn(p.adapter, 'info').mockRejectedValueOnce(new Error('probe failed'));
    const seen: AdapterInfoId[] = [];
    const u = new ComponentUpdater({
      adapters: [part.adapter, c.adapter, p.adapter], home: () => tmp,
      onProbed(id, info) {
        seen.push(id);
        if (info.parts) {
          info.parts[0].version = 'changed';
          throw new Error('watcher failed');
        }
        return Promise.reject(new Error('async watcher failed'));
      },
    });
    await u.warmup();
    expect(seen).toEqual([]);
    for (const id of ['claude', 'pi', 'toolkit'] as const) expect(u.peekInfo(id)).toBeNull();
    part.st.parts![0].job = null;
    c.st.job = null;
    const { list } = await u.list();
    expect(seen.sort()).toEqual(['claude', 'pi', 'toolkit']);
    expect(list).toHaveLength(3);
    expect(list.find(item => item.id === 'toolkit')?.parts?.[0].version).toBe('1');
    u.peekInfo('toolkit')!.parts![0].version = 'changed';
    expect(u.peekInfo('toolkit')?.parts?.[0].version).toBe('1');
  });

  it('缓存观察：更新使旧预热失效，onUpdated 后只接受新一代探测结果', async () => {
    const c = fake('claude', { latest: '2.0.0' });
    const old = await c.adapter.info();
    let release!: () => void;
    vi.spyOn(c.adapter, 'info').mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(old); }));
    const events: string[] = [];
    const u = new ComponentUpdater({
      adapters: [c.adapter], home: () => tmp,
      onUpdated: id => events.push(`updated:${id}`),
      onProbed: (id, info) => events.push(`${id}:${info.version}`),
    });
    const pending = u.warmup('agent-cli');
    await u.update('claude');
    await u.waitForJobs();
    expect(events).toEqual(['updated:claude']);
    expect(u.peekInfo('claude')).toBeNull();
    await u.warmup('agent-cli');
    release();
    await pending;
    expect(events).toEqual(['updated:claude', 'claude:2.0.0']);
    expect(u.peekInfo('claude')?.version).toBe('2.0.0');
  });

  it.each(['旧批先完成', '新批先完成'])('缓存观察：重启后独立预热，旧批不回填、不通知、不派发排队项（%s）', async order => {
    const c = fake('claude');
    const p = fake('pi');
    const queued = vi.spyOn(p.adapter, 'info');
    const base = await c.adapter.info();
    let releaseOld!: () => void;
    let releaseNew!: () => void;
    const probe = vi.spyOn(c.adapter, 'info')
      .mockImplementationOnce(() => new Promise(resolve => {
        releaseOld = () => resolve({ ...base, version: 'late-2.0.0', installed: false });
      }))
      .mockImplementationOnce(() => new Promise(resolve => {
        releaseNew = () => resolve({ ...base, version: '3.0.0' });
      }));
    const onProbed = vi.fn();
    const u = new ComponentUpdater({
      adapters: [c.adapter, p.adapter], home: () => tmp, refreshConcurrency: 1, warmupDelayMs: 0, onProbed,
    });
    try {
      u.start();
      const old = u.warmup('agent-cli');
      u.stop();
      u.start();
      const current = u.warmup('agent-cli');
      expect(probe).toHaveBeenCalledTimes(2);
      if (order === '旧批先完成') {
        releaseOld();
        await old;
        expect(queued).not.toHaveBeenCalled();
        expect(onProbed).not.toHaveBeenCalled();
        expect(u.peekInfo('claude')).toBeNull();
        expect(u.summary().at).toBeNull();
      }
      releaseNew();
      await current;
      if (order === '新批先完成') {
        releaseOld();
        await old;
      }
      expect(queued).toHaveBeenCalledTimes(1);
      expect(onProbed).toHaveBeenCalledTimes(2);
      expect(onProbed).toHaveBeenCalledWith('claude', expect.objectContaining({ version: '3.0.0' }));
      expect(onProbed).toHaveBeenCalledWith('pi', expect.objectContaining({ version: '1.0.0' }));
      expect(u.peekInfo('claude')?.version).toBe('3.0.0');
      expect(u.summary().groups['agent-cli'].installed).toBe(2);
    } finally {
      u.stop();
    }
  });

  it.each(['warmup', 'list'] as const)('缓存观察：stop 前 %s 已完成的部分保留，迟到项不回填也不落盘', async method => {
    const c = fake('claude');
    const p = fake('pi');
    const base = await c.adapter.info();
    let release!: () => void;
    vi.spyOn(c.adapter, 'info').mockImplementationOnce(() => new Promise(resolve => {
      release = () => resolve({ ...base, version: 'late-2.0.0' });
    }));
    const onProbed = vi.fn();
    const u = new ComponentUpdater({ adapters: [c.adapter, p.adapter], home: () => tmp, onProbed });
    const pending = u[method]('agent-cli');
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(u.peekInfo('pi')?.version).toBe('1.0.0');
    u.stop();
    release();
    await pending;
    expect(u.peekInfo('pi')?.version).toBe('1.0.0');
    expect(u.peekInfo('claude')).toBeNull();
    expect(onProbed).toHaveBeenCalledTimes(1);
    expect(onProbed).toHaveBeenCalledWith('pi', expect.objectContaining({ version: '1.0.0' }));
    expect(u.summary().at).toBeNull();
    expect(fs.existsSync(path.join(tmp, 'component-snapshot.json'))).toBe(false);
  });

  it('缓存观察：后台刷新跨停机不占新批槽位，迟到的运行中状态不删除缓存或覆盖快照', async () => {
    let now = 1;
    const c = fake('claude');
    const p = fake('pi');
    const onProbed = vi.fn();
    const u = new ComponentUpdater({
      adapters: [c.adapter, p.adapter], home: () => tmp, now: () => now, warmupDelayMs: 0, onProbed,
    });
    try {
      u.start();
      await u.warmup('agent-cli');
      now += LIST_CACHE_TTL_MS;
      const base = await c.adapter.info();
      let release!: () => void;
      const probe = vi.spyOn(c.adapter, 'info').mockImplementationOnce(() => new Promise(resolve => {
        release = () => resolve({ ...base, job: { kind: 'update', state: 'running', error: null } });
      }));
      await u.list('agent-cli');
      await new Promise<void>(resolve => setImmediate(resolve));
      // 同批 pi 已完成，旧批即使已有部分结果也不能覆盖新快照。
      expect(onProbed).toHaveBeenCalledTimes(3);
      u.stop();
      expect(u.peekInfo('claude')?.version).toBe('1.0.0');
      expect(u.summary().at).toBe(1);
      u.start();
      c.st.version = '3.0.0';
      await u.list('agent-cli');
      expect(probe).toHaveBeenCalledTimes(2);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(u.peekInfo('claude')?.version).toBe('3.0.0');
      expect(u.summary().at).toBe(now);
      now++;
      release();
      await u.waitForRefresh();
      expect(u.peekInfo('claude')?.version).toBe('3.0.0');
      expect(onProbed).toHaveBeenCalledTimes(4);
      expect(u.summary().at).toBe(now - 1);
    } finally {
      u.stop();
    }
  });

  it('缓存观察：首次 start 保留手动 list，stop 保留已确认值且显式检查、更新和探测仍可用', async () => {
    const c = fake('claude');
    const onProbed = vi.fn();
    const onUpdated = vi.fn();
    const u = new ComponentUpdater({ adapters: [c.adapter], home: () => tmp, warmupDelayMs: 0, onProbed, onUpdated });
    const manual = u.list('agent-cli');
    u.start();
    try {
      expect((await manual).list[0].version).toBe('1.0.0');
      expect(onProbed).toHaveBeenCalledTimes(1);
    } finally {
      u.stop();
    }
    expect(u.peekInfo('claude')?.version).toBe('1.0.0');
    expect(u.summary().groups['agent-cli'].installed).toBe(1);
    await u.check('claude');
    expect((await u.list('agent-cli')).list[0].latest).toBe('1.1.0');
    await u.update('claude');
    await u.waitForJobs();
    expect(onUpdated).toHaveBeenCalledWith('claude');
    await u.warmup('agent-cli');
    expect(u.peekInfo('claude')?.version).toBe('1.1.0');
    expect(onProbed).toHaveBeenCalledTimes(1);
  });

  it('start：延迟后台预热 agent-cli（不触发 check），stop 取消尚未触发的预热', async () => {
    vi.useFakeTimers();
    scheduler.startForTest();
    let u: ComponentUpdater | undefined;
    try {
      let claudeProbes = 0;
      let kiroProbes = 0;
      const c = fake('claude');
      const k = fake('kiro');
      const cInfo = c.adapter.info;
      c.adapter.info = async () => {
        claudeProbes++;
        return cInfo();
      };
      const kInfo = k.adapter.info;
      k.adapter.info = async () => {
        kiroProbes++;
        return kInfo();
      };

      u = new ComponentUpdater({
        adapters: [c.adapter, k.adapter],
        home: () => tmp,
        warmupDelayMs: 3_000,
      });
      u.start();
      await vi.advanceTimersByTimeAsync(2_999);
      expect(claudeProbes).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(claudeProbes).toBe(1);
      expect(kiroProbes).toBe(0); // 只预热 agent-cli
      expect(c.st.checks).toBe(0);
      u.stop();

      // stop 后不再触发新的预热
      let probes2 = 0;
      const c2 = fake('claude');
      const c2Info = c2.adapter.info;
      c2.adapter.info = async () => {
        probes2++;
        return c2Info();
      };
      const u2 = new ComponentUpdater({ adapters: [c2.adapter], home: () => tmp, warmupDelayMs: 3_000 });
      u2.start();
      u2.stop();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(probes2).toBe(0);
    } finally {
      u?.stop();
      await scheduler.shutdown();
      vi.useRealTimers();
    }
  });
});
