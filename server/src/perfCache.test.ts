import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UsageInfo } from '@cosyee/shared';
import { stubFixtureHome } from '../test-setup/fixture-home.js';
import { TestStores } from '../test-setup/state-stores.js';
import { AccountProvider } from './account.js';
import { Accounts } from './accounts/index.js';
import { writeApiConfig } from './accounts/api-config.js';
import { cachedBinLookup, clearBinLookupCache } from './cli/process.js';
import { CliModelsProvider, type FetchedModels } from './cliModels.js';
import { clearAgentsCache, listAllAgentsAsync, waitForAgentsRefresh } from './delegate/agents.js';
import { PiCli } from './delegate/piCli.js';
import { clearGitBranchCache, gitBranch, waitForGitBranchRefresh } from './git.js';
import { etagMatches, pickStaticEncoding } from './http.js';
import { startServer } from './server.js';
import { Sessions } from './sessions.js';
import { DotState } from './state.js';
import { UsageProvider } from './usage.js';
import { StateStore } from './workspaces.js';

const stores = new TestStores();
let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-perf-'));
  stubFixtureHome(tmp);
  clearAgentsCache();
  clearGitBranchCache();
  clearBinLookupCache();
});
afterEach(async () => {
  try { await stores.close(); } finally {
    vi.unstubAllEnvs();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

describe('UsageProvider stale-while-revalidate', () => {
  it('TTL 过期后立即返回旧值并后台刷新；refresh=true 等待最新结果', async () => {
    let now = 1_000_000;
    const u1: UsageInfo = { limits: [{ kind: 'session', percent: 10, severity: 'normal', resetsAt: null }], at: now };
    const u2: UsageInfo = { limits: [{ kind: 'session', percent: 42, severity: 'normal', resetsAt: null }], at: now + 70_000 };
    const u3: UsageInfo = { limits: [{ kind: 'session', percent: 88, severity: 'warning', resetsAt: null }], at: now + 90_000 };
    let release!: (v: UsageInfo | null) => void;
    const fetcher = vi.fn<() => Promise<UsageInfo | null>>()
      .mockResolvedValueOnce(u1)
      .mockImplementationOnce(() => new Promise((r) => (release = r)))
      .mockResolvedValueOnce(u3);

    const p = new UsageProvider(fetcher, () => now);
    expect(await p.get(false)).toEqual(u1);
    expect(fetcher).toHaveBeenCalledTimes(1);

    // 超过 TTL_OK（60s）：非强制刷新立即返回旧值 u1，同时触发后台刷新
    now += 61_000;
    const stale = await p.get(false);
    expect(stale).toEqual(u1);
    expect(fetcher).toHaveBeenCalledTimes(2);
    // 后台仍在途时再次调用不重复触发
    expect(await p.get(false)).toEqual(u1);
    expect(fetcher).toHaveBeenCalledTimes(2);

    release(u2);
    await p.waitForRefresh();
    expect(await p.get(false)).toEqual(u2);

    // 显式 refresh=true 不再受 MIN_REFRESH 限制，直接重新查询
    now += 1_000;
    expect(await p.get(true)).toEqual(u3);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('mergeEvent：两窗口覆盖、保留 weekly.shares 与 scoped、单窗口回退、无缓存新建', async () => {
    let now = 2_000_000;
    const initial: UsageInfo = {
      at: now,
      limits: [
        { kind: 'session', percent: 10, severity: 'normal', resetsAt: 1_700_010_000_000 },
        {
          kind: 'weekly',
          percent: 20,
          severity: 'normal',
          resetsAt: 1_700_500_000_000,
          shares: [{ model: 'Opus', percent: 12 }],
        },
        { kind: 'scoped', model: 'Opus', percent: 35, severity: 'normal', resetsAt: 1_700_500_000_000, allowance: 50 },
      ],
    };
    const fetcher = vi.fn<() => Promise<UsageInfo | null>>().mockResolvedValueOnce(initial);
    const p = new UsageProvider(fetcher, () => now);
    await p.get(false);

    // 两窗口覆盖 + 忽略 seven_day_overage_included；保留 weekly.shares 与 scoped
    now += 5_000;
    p.mergeEvent(
      {
        type: 'rate_limit_event',
        rate_limit_info: {
          unifiedWindows: {
            five_hour: { utilization: 0.82, resetsAt: 1_700_018_000, status: 'allowed_warning' },
            seven_day: { utilization: 0.45, resetsAt: 1_700_600_000 },
            seven_day_overage_included: { utilization: 0.99, resetsAt: 1_700_600_000 },
          },
        },
      },
      now,
    );
    expect(p.peek()).toEqual({
      at: now,
      limits: [
        { kind: 'session', percent: 82, severity: 'warning', resetsAt: 1_700_018_000_000 },
        {
          kind: 'weekly',
          percent: 45,
          severity: 'normal',
          resetsAt: 1_700_600_000_000,
          shares: [{ model: 'Opus', percent: 12 }],
        },
        { kind: 'scoped', model: 'Opus', percent: 35, severity: 'normal', resetsAt: 1_700_500_000_000, allowance: 50 },
      ],
    });

    // 无 unifiedWindows 时回退到顶层单窗口，rejected 映射为 critical
    now += 5_000;
    p.mergeEvent(
      {
        type: 'rate_limit_event',
        rate_limit_info: {
          rateLimitType: 'five_hour',
          utilization: 1,
          resetsAt: 1_700_020_000,
          status: 'rejected',
        },
      },
      now,
    );
    expect(p.peek()?.limits.find((l) => l.kind === 'session')).toEqual({
      kind: 'session',
      percent: 100,
      severity: 'critical',
      rejected: true,
      resetsAt: 1_700_020_000_000,
    });

    // 无缓存时 mergeEvent 新建缓存
    const empty = new UsageProvider(vi.fn(), () => now);
    expect(empty.peek()).toBeNull();
    empty.mergeEvent(
      {
        type: 'rate_limit_event',
        rate_limit_info: {
          unifiedWindows: {
            five_hour: { utilization: 0.3, resetsAt: 1_700_018_000 },
          },
        },
      },
      now,
    );
    expect(empty.peek()).toEqual({
      at: now,
      limits: [{ kind: 'session', percent: 30, severity: 'normal', resetsAt: 1_700_018_000_000 }],
    });
  });

  it('afterTurn：3 分钟内返回缓存不查询，超过 3 分钟重新查询；mergeEvent 不刷新 fetchedAt', async () => {
    let now = 3_000_000;
    const u1: UsageInfo = { limits: [{ kind: 'session', percent: 15, severity: 'normal', resetsAt: null }], at: now };
    const u2: UsageInfo = { limits: [{ kind: 'session', percent: 50, severity: 'normal', resetsAt: null }], at: now + 200_000 };
    const fetcher = vi.fn<() => Promise<UsageInfo | null>>().mockResolvedValueOnce(u1).mockResolvedValueOnce(u2);
    const p = new UsageProvider(fetcher, () => now);

    // 首次未查过 get_usage：即使先 mergeEvent，afterTurn 仍触发查询
    p.mergeEvent({
      type: 'rate_limit_event',
      rate_limit_info: { rateLimitType: 'five_hour', utilization: 0.1, resetsAt: 1_700_010_000 },
    });
    expect(await p.afterTurn()).toEqual(u1);
    expect(fetcher).toHaveBeenCalledTimes(1);

    // 3 分钟内返回缓存
    now += 179_000;
    expect(await p.afterTurn()).toEqual(u1);
    expect(fetcher).toHaveBeenCalledTimes(1);

    // 满 3 分钟后重新查询
    now += 1_000;
    expect(await p.afterTurn()).toEqual(u2);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});

describe('AccountProvider stale-while-revalidate', () => {
  it('TTL 过期后立即返回旧缓存并后台刷新', async () => {
    let now = 1_000_000;
    let release!: (v: Record<string, unknown> | null) => void;
    const authStatus = vi.fn<() => Promise<Record<string, unknown> | null>>()
      .mockResolvedValueOnce({ loggedIn: true, subscriptionType: 'pro' })
      .mockImplementationOnce(() => new Promise((r) => (release = r)));
    const readJson = vi.fn(async () => ({ oauthAccount: { displayName: 'Alice' } }));

    const p = new AccountProvider(null, { authStatus, readJson, now: () => now });
    expect(await p.get()).toEqual({ name: 'Alice', plan: 'Pro' });
    expect(authStatus).toHaveBeenCalledTimes(1);

    // 超过 10 分钟 TTL：立即返回 Pro，后台刷新
    now += 11 * 60_000;
    expect(await p.get()).toEqual({ name: 'Alice', plan: 'Pro' });
    expect(authStatus).toHaveBeenCalledTimes(2);

    release({ loggedIn: true, subscriptionType: 'max' });
    await p.waitForRefresh();
    expect(await p.get()).toEqual({ name: 'Alice', plan: 'Max' });
  });
});

describe('CliModelsProvider stale-while-revalidate', () => {
  it('24h 过期后非 refresh 立即返回旧模型列表并后台刷新', async () => {
    let now = 1_000_000;
    const fetched = (v: string): FetchedModels => ({ models: [{ value: v, displayName: v }], cli: '2.1.0' });
    let release!: (v: FetchedModels | null) => void;
    const fetcher = vi.fn<() => Promise<FetchedModels | null>>()
      .mockResolvedValueOnce(fetched('sonnet'))
      .mockImplementationOnce(() => new Promise((r) => (release = r)));

    const p = new CliModelsProvider({ id: 'acc', fetcher, now: () => now });
    expect((await p.get())?.models[0]!.value).toBe('sonnet');
    now += 25 * 60 * 60_000;
    expect((await p.get(false))?.models[0]!.value).toBe('sonnet');
    expect(fetcher).toHaveBeenCalledTimes(2);
    release(fetched('opus'));
    await vi.waitFor(async () => expect((await p.get(false))?.models[0]!.value).toBe('opus'));
  });
});

describe('gitBranch SWR 缓存', () => {
  it('短 TTL 内命中缓存，过期后立即返回旧值并后台刷新，并发冷查合并', async () => {
    let now = 10_000;
    let release!: (v: string | null) => void;
    const fetcher = vi.fn<(cwd: string) => Promise<string | null>>()
      .mockResolvedValueOnce('main')
      .mockImplementationOnce(() => new Promise((r) => (release = r)));

    const [a, b] = await Promise.all([
      gitBranch('/repo/a', { ttlMs: 5000, now: () => now, fetcher }),
      gitBranch('/repo/a', { ttlMs: 5000, now: () => now, fetcher }),
    ]);
    expect(a).toBe('main');
    expect(b).toBe('main');
    expect(fetcher).toHaveBeenCalledTimes(1);

    now += 4000;
    expect(await gitBranch('/repo/a', { ttlMs: 5000, now: () => now, fetcher })).toBe('main');
    expect(fetcher).toHaveBeenCalledTimes(1);

    // 过期后立即返回 main，后台刷 feat/x
    now += 2000;
    expect(await gitBranch('/repo/a', { ttlMs: 5000, now: () => now, fetcher })).toBe('main');
    expect(fetcher).toHaveBeenCalledTimes(2);
    release('feat/x');
    await waitForGitBranchRefresh();
    expect(await gitBranch('/repo/a', { ttlMs: 5000, now: () => now, fetcher })).toBe('feat/x');
  });
});

describe('listAllAgentsAsync 异步扫盘与 SWR 缓存', () => {
  it('异步扫描项目级 agent .md，TTL 内命中缓存，过期后台刷新后可见新增文件', async () => {
    const configDir = path.join(tmp, 'cfg');
    const cwd = path.join(tmp, 'proj');
    const projAgents = path.join(cwd, '.claude', 'agents');
    fs.mkdirSync(projAgents, { recursive: true });
    fs.writeFileSync(path.join(projAgents, 'alpha.md'), '---\nname: alpha\ndescription: Alpha agent\n---\nHello alpha\n');

    let now = 10_000;
    const first = await listAllAgentsAsync({ configDir, cwd }, { ttlMs: 5000, now: () => now });
    expect(first.some((a) => a.name === 'alpha')).toBe(true);

    // 新增 beta.md，TTL 内直接命中缓存（不扫盘）
    fs.writeFileSync(path.join(projAgents, 'beta.md'), '---\nname: beta\ndescription: Beta agent\n---\nHello beta\n');
    now += 2000;
    const cached = await listAllAgentsAsync({ configDir, cwd }, { ttlMs: 5000, now: () => now });
    expect(cached.some((a) => a.name === 'beta')).toBe(false);

    // 超过 TTL：SWR 先返回旧缓存，同时后台异步刷新
    now += 4000;
    const stale = await listAllAgentsAsync({ configDir, cwd }, { ttlMs: 5000, now: () => now });
    expect(stale.some((a) => a.name === 'beta')).toBe(false);
    await waitForAgentsRefresh();

    const refreshed = await listAllAgentsAsync({ configDir, cwd }, { ttlMs: 5000, now: () => now });
    expect(refreshed.some((a) => a.name === 'beta')).toBe(true);
  });
});

describe('PiCli 异步版本探测与 path+mtime+size 缓存', () => {
  it('无 package.json 时走异步 CliVersionProbe，按 mtime+size 缓存并在变化后重读', async () => {
    let stat = { mtimeMs: 100, size: 50 };
    let out = '1.7.0\n';
    const runCommand = vi.fn(async () => ({ code: 0, stdout: out, stderr: '' }));
    const cli = new PiCli({
      resolvePi: () => ({ rawPath: '/bin/pi', cliJs: null, pkgRoot: null, installKind: 'other' }),
      statFile: () => stat,
      runCommand,
    });
    expect((await cli.status()).version).toBe('1.7.0');
    expect((await cli.status()).version).toBe('1.7.0');
    expect(runCommand).toHaveBeenCalledTimes(1);

    stat = { mtimeMs: 200, size: 55 };
    out = '1.8.0\n';
    expect((await cli.status()).version).toBe('1.8.0');
    expect(runCommand).toHaveBeenCalledTimes(2);
  });
});

describe('Accounts.listAsync 与 list 一致', () => {
  it('异步并发读账号配置，结果与同步 list() 完全一致', async () => {
    const file = path.join(tmp, 'state.json');
    const accDir = path.join(tmp, 'acc-api');
    fs.mkdirSync(accDir, { recursive: true });
    writeApiConfig(accDir, { baseUrl: 'https://api.example.com', apiKey: 'sk-test-1234', authType: 'apiKey' });
    fs.writeFileSync(file, JSON.stringify({ accounts: {
      active: null,
      list: [{ id: 'api1', label: 'My API', dir: accDir, createdAt: 1 }],
      sessions: {},
    } }));
    const store = stores.track(new StateStore(file));
    expect(store.accountDb.get({ family: 'claude', id: 'api1' })).toMatchObject({
      dir: accDir, label: 'My API',
      api: { kind: 'api', origin: 'https://api.example.com', authType: 'apiKey' },
    });
    const accounts = new Accounts({
      store,
      running: () => 0,
      stop: async () => {},
      onChanged: () => {},
    });
    const syncList = accounts.list();
    const asyncList = await accounts.listAsync();
    expect(asyncList).toEqual(syncList);
    expect(asyncList.list.some((a) => a.id === 'api1' && a.plan === 'API')).toBe(true);
  });
});

describe('Sessions 摘要缓存落盘持久化', () => {
  it('重启后新实例直接复用 session-scans.json，文件未变时不再打开 jsonl；文件改动后自动重扫', async () => {
    const origClaudeDir = process.env.CLAUDE_CONFIG_DIR;
    const claudeDir = path.join(tmp, 'claude');
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
    try {
      const cwd = path.join(tmp, 'work');
      const encoded = cwd.replace(/[^A-Za-z0-9]/g, '-');
      const projDir = path.join(claudeDir, 'projects', encoded);
      fs.mkdirSync(projDir, { recursive: true });
      const sid = '11111111-2222-4333-8444-555555555555';
      const jsonl = path.join(projDir, `${sid}.jsonl`);
      fs.writeFileSync(
        jsonl,
        JSON.stringify({ type: 'user', uuid: 'u1', parentUuid: null, timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: 'Hello persisted cache' } }) + '\n',
      );

      const cacheFile = path.join(tmp, 'session-scans.json');
      const store = stores.track(new StateStore(path.join(tmp, 'state.json')));
      const dots = new DotState(store);

      const s1 = new Sessions(dots, null, cacheFile);
      const list1 = await s1.list(cwd);
      expect(list1).toHaveLength(1);
      expect(list1[0]!.title).toBe('Hello persisted cache');
      await s1.flushScanCache();
      expect(fs.existsSync(cacheFile)).toBe(true);

      // 模拟重启：新 Sessions 实例不应再 open jsonl 读取内容
      const openSpy = vi.spyOn(fs.promises, 'open');
      try {
        const s2 = new Sessions(dots, null, cacheFile);
        const list2 = await s2.list(cwd);
        expect(list2).toHaveLength(1);
        expect(list2[0]!.title).toBe('Hello persisted cache');
        expect(openSpy).not.toHaveBeenCalled();

        // 文件追加新标题后，size/mtime 变化，应触发重扫
        fs.appendFileSync(jsonl, JSON.stringify({ type: 'custom-title', customTitle: 'Renamed Title' }) + '\n');
        const list3 = await s2.list(cwd);
        expect(list3[0]!.title).toBe('Renamed Title');
        expect(openSpy).toHaveBeenCalled();
      } finally {
        openSpy.mockRestore();
      }
    } finally {
      if (origClaudeDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = origClaudeDir;
    }
  });
});

describe('cachedBinLookup 正向缓存', () => {
  it('命中缓存、删除文件立即失效、不缓存 null', () => {
    const f = path.join(tmp, 'tool.exe');
    let calls = 0;
    const probe = () =>
      cachedBinLookup('test-bin', 'k1', (p) => p, () => {
        calls++;
        return fs.existsSync(f) ? f : null;
      });
    // null 不缓存
    expect(probe()).toBeNull();
    expect(probe()).toBeNull();
    expect(calls).toBe(2);

    // 创建文件后命中缓存
    fs.writeFileSync(f, 'x');
    expect(probe()).toBe(f);
    expect(probe()).toBe(f);
    expect(calls).toBe(3);

    // 删除文件后立即失效
    fs.unlinkSync(f);
    expect(probe()).toBeNull();
    expect(calls).toBe(4);
  });
});

describe('静态资源压缩与协商缓存（br / gzip / ETag / 304）', () => {
  function rawGet(port: number, urlPath: string, headers: Record<string, string> = {}) {
    return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
      const req = http.request({ hostname: '127.0.0.1', port, path: urlPath, method: 'GET', headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
      });
      req.on('error', reject);
      req.end();
    });
  }

  it('pickStaticEncoding 与 etagMatches 边界行为', () => {
    expect(pickStaticEncoding('gzip, deflate, br')).toBe('br');
    expect(pickStaticEncoding('gzip, deflate')).toBe('gzip');
    expect(pickStaticEncoding('br;q=0, gzip;q=0.8')).toBe('gzip');
    expect(pickStaticEncoding('br;q=0, gzip;q=0')).toBeNull();
    expect(pickStaticEncoding(undefined)).toBeNull();

    expect(etagMatches('W/"10-20"', 'W/"10-20"')).toBe(true);
    expect(etagMatches('"10-20"', 'W/"10-20"')).toBe(true);
    expect(etagMatches('"other", W/"10-20"', 'W/"10-20"')).toBe(true);
    expect(etagMatches('*', 'W/"10-20"')).toBe(true);
    expect(etagMatches('"nope"', 'W/"10-20"')).toBe(false);
  });

  it('JS 返回 br/gzip + Vary + ETag，带 If-None-Match 返回 304；文件改动后 ETag 与内容更新；PNG 不压缩', async () => {
    const web = path.join(tmp, 'web');
    fs.mkdirSync(path.join(web, 'assets'), { recursive: true });
    const jsBody = 'export const msg = "' + 'hello-cosyee-'.repeat(100) + '";\n';
    const jsFile = path.join(web, 'assets', 'app-abc.js');
    fs.writeFileSync(path.join(web, 'index.html'), '<!doctype html><html><body>Hi</body></html>');
    fs.writeFileSync(jsFile, jsBody);
    fs.writeFileSync(path.join(web, 'assets', 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    const srv = await startServer({ port: 0, webDist: web, stateFile: path.join(tmp, 'state.json') });
    try {
      // br
      const br = await rawGet(srv.port, '/assets/app-abc.js', { 'Accept-Encoding': 'gzip, deflate, br' });
      expect(br.status).toBe(200);
      expect(br.headers['content-encoding']).toBe('br');
      expect(br.headers.vary).toBe('Accept-Encoding');
      expect(br.headers['cache-control']).toBe('public, max-age=31536000, immutable');
      expect(br.headers.etag).toBeTruthy();
      expect(br.headers['last-modified']).toBeTruthy();
      expect(zlib.brotliDecompressSync(br.body).toString('utf8')).toBe(jsBody);

      // gzip
      const gz = await rawGet(srv.port, '/assets/app-abc.js', { 'Accept-Encoding': 'gzip' });
      expect(gz.status).toBe(200);
      expect(gz.headers['content-encoding']).toBe('gzip');
      expect(gz.headers.vary).toBe('Accept-Encoding');
      expect(zlib.gunzipSync(gz.body).toString('utf8')).toBe(jsBody);

      // 无压缩
      const raw = await rawGet(srv.port, '/assets/app-abc.js', { 'Accept-Encoding': 'identity' });
      expect(raw.status).toBe(200);
      expect(raw.headers['content-encoding']).toBeUndefined();
      expect(raw.headers.vary).toBe('Accept-Encoding');
      expect(raw.body.toString('utf8')).toBe(jsBody);

      // 304 Not Modified
      const etag = String(br.headers.etag);
      const r304 = await rawGet(srv.port, '/assets/app-abc.js', { 'Accept-Encoding': 'br', 'If-None-Match': etag });
      expect(r304.status).toBe(304);
      expect(r304.body.length).toBe(0);
      expect(r304.headers.etag).toBe(etag);
      expect(r304.headers.vary).toBe('Accept-Encoding');

      // index.html 保持 no-cache + 压缩 + 304
      const idx = await rawGet(srv.port, '/', { 'Accept-Encoding': 'br' });
      expect(idx.status).toBe(200);
      expect(idx.headers['cache-control']).toBe('no-cache');
      expect(idx.headers['content-encoding']).toBe('br');
      expect((await rawGet(srv.port, '/', { 'If-None-Match': String(idx.headers.etag) })).status).toBe(304);

      // PNG 二进制不压缩且不带 Vary
      const png = await rawGet(srv.port, '/assets/logo.png', { 'Accept-Encoding': 'br, gzip' });
      expect(png.status).toBe(200);
      expect(png.headers['content-encoding']).toBeUndefined();
      expect(png.headers.vary).toBeUndefined();

      // 修改 JS 文件后，缓存失效、ETag 改变、返回新内容
      const jsBody2 = jsBody + '// updated\n';
      fs.writeFileSync(jsFile, jsBody2);
      const br2 = await rawGet(srv.port, '/assets/app-abc.js', { 'Accept-Encoding': 'br', 'If-None-Match': etag });
      expect(br2.status).toBe(200);
      expect(br2.headers.etag).not.toBe(etag);
      expect(zlib.brotliDecompressSync(br2.body).toString('utf8')).toBe(jsBody2);
    } finally {
      await srv.stop();
    }
  });
});
