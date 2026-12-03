// 会话级切换账号：HTTP 路由、按账号分段用量、额度汇总缓存、accountOf 两种模式、StopInfo.suggest、WS 广播与 sendToRunner 等待旧进程退出
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import {
  BUILTIN_PRICES,
  type ServerMsg,
  type SessionConfig,
  type UsageInfo,
} from '@cosyee/shared';
import { Accounts, DEFAULT_ID } from './accounts/index.js';
import { writeApiConfig } from './accounts/api-config.js';
import { AccountSwitchLog } from './accounts/switchLog.js';
import { Manager, type AccountSwitchEvent, type Client } from './claude/manager.js';
import type { RunnerStopInfo } from './claude/runner.js';
import { createHandler, type HttpDeps } from './http.js';
import { buildAccountUsageSegments, createLedger } from './ledger/service.js';
import type { LedgerRequest } from './ledger/sink.js';
import { Pins } from './pins.js';
import { Previews } from './preview.js';
import { suggestAccountFromQuota } from './server.js';
import { Sessions } from './sessions.js';
import { DotState } from './state.js';
import { StopStore } from './stops.js';
import { Trash } from './trash.js';
import { UsageProvider } from './usage.js';
import { StateStore, Workspaces } from './workspaces.js';

const temps: string[] = [];
const savedEnvs: Array<Record<string, string | undefined>> = [];

function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function saveEnv(keys: string[]): void {
  const snap: Record<string, string | undefined> = {};
  for (const k of keys) snap[k] = process.env[k];
  savedEnvs.push(snap);
}

function writeCreds(dir: string, token = 'tok'): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, '.credentials.json'),
    JSON.stringify({ claudeAiOauth: { accessToken: token, refreshToken: 'ref' } }),
    'utf8',
  );
}

function encodeCwd(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-');
}

function writeSessionJsonl(claudeDir: string, cwd: string, sessionId: string, text = 'hello'): void {
  const projDir = path.join(claudeDir, 'projects', encodeCwd(cwd));
  fs.mkdirSync(projDir, { recursive: true });
  const lines = [
    JSON.stringify({
      type: 'user',
      cwd,
      sessionId,
      uuid: 'u-1',
      timestamp: '2026-12-01T00:00:00.000Z',
      message: { role: 'user', content: text },
    }),
    JSON.stringify({
      type: 'assistant',
      cwd,
      sessionId,
      uuid: 'a-1',
      timestamp: '2026-12-01T00:00:01.000Z',
      message: { id: 'msg-1', role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: 'hi' }] },
    }),
  ];
  fs.writeFileSync(path.join(projDir, `${sessionId}.jsonl`), lines.join('\n') + '\n', 'utf8');
}

async function startTestHttp(deps: HttpDeps): Promise<{ base: string; close: () => Promise<void> }> {
  let port = 0;
  const handler = createHandler({ ...deps, port: () => port });
  const srv = http.createServer((req, res) => void handler(req, res));
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  port = (srv.address() as AddressInfo).port;
  return {
    base: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        srv.closeAllConnections?.();
        srv.close(() => resolve());
      }),
  };
}

afterEach(() => {
  while (savedEnvs.length) {
    const snap = savedEnvs.pop()!;
    for (const [k, v] of Object.entries(snap)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  while (temps.length) {
    const d = temps.pop()!;
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch { /* ignore */ }
  }
});

describe('HTTP 路由：单会话切换 / 取消 / 强停 / unpin / force-switch / quota / by-account', () => {
  it('覆盖 400 / 404 / 200（同账号） / 202（异步切号） / 409（并发冲突）与取消、强停、unpin、force-switch', async () => {
    const tmp = mkTmp('cosyee-acc-http-');
    saveEnv(['CLAUDE_CONFIG_DIR', 'COSYEE_HOME']);
    const claudeDir = path.join(tmp, 'claude');
    const accA = path.join(tmp, 'accounts', 'acca');
    const accNoLogin = path.join(tmp, 'accounts', 'nologin1');
    const cwd = path.join(tmp, 'proj');
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(accNoLogin, { recursive: true });
    writeCreds(claudeDir, 'tok-default');
    writeCreds(accA, 'tok-a');
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
    process.env.COSYEE_HOME = path.join(tmp, 'home');

    const sid = '11111111-1111-4111-8111-111111111111';
    writeSessionJsonl(claudeDir, cwd, sid);

    const stateFile = path.join(tmp, 'state.json');
    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        accounts: {
          list: [
            { id: 'acca', label: 'A', dir: accA, createdAt: 1 },
            { id: 'nologin1', label: 'NoLogin', dir: accNoLogin, createdAt: 2 },
          ],
          active: null,
          mode: 'switch',
          sessions: {},
        },
      }),
    );

    const store = new StateStore(stateFile);
    const dots = new DotState(store);
    const sessions = new Sessions(dots);
    const workspaces = new Workspaces(store);
    const pins = new Pins(store);
    const trash = new Trash(store, dots, pins);
    const previews = new Previews();
    const switchLog = new AccountSwitchLog(tmp);

    let accounts!: Accounts;
    let releaseDrain!: () => void;
    const drainGate = new Promise<void>((resolve) => {
      releaseDrain = resolve;
    });

    const manager = new Manager({
      dots,
      sessions,
      pins,
      switchLog,
      accounts: {
        resolve: (id) => accounts.resolve(id),
        activeDir: () => accounts.activeDir(),
        prepare: () => {},
        bind: (s, a) => accounts.bind(s, a),
        validateTarget: (id) => accounts.validateTarget(id),
        mode: () => accounts.mode(),
        setPin: (s, a, k) => accounts.setPin(s, a, k),
        clearPin: (s) => accounts.clearPin(s),
        pinOf: (s) => accounts.pinOf(s),
      },
    });

    // 模拟排空挂起，验证 HTTP 立即返回 202 且期间并发切换返回 409
    const drainSpy = vi.spyOn(manager, 'drainSession').mockImplementation(async (_id, opts) => {
      if (opts?.force) {
        releaseDrain();
        return 'forced';
      }
      await drainGate;
      return 'idle';
    });
    vi.spyOn(manager, 'resumeSession').mockResolvedValue(undefined);

    accounts = new Accounts({
      store,
      running: () => 0,
      stop: async () => {},
      onChanged: () => {},
    });
    const forceGlobalSpy = vi.spyOn(accounts, 'forceGlobalSwitch').mockReturnValue(2);

    const { base, close } = await startTestHttp({
      port: () => 0,
      version: '0.1.0-test',
      webDist: null,
      workspaces,
      sessions,
      manager,
      account: { get: async () => null },
      accounts,
      usage: { get: async () => null },
      store,
      previews,
      pins,
      trash,
      pricing: { table: () => BUILTIN_PRICES },
    });

    try {
      const post = (p: string, body: unknown) =>
        fetch(`${base}${p}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });

      // 400：缺 account / 非法 mode
      expect((await post(`/api/sessions/${sid}/account`, { mode: 'pin' })).status).toBe(400);
      expect((await post(`/api/sessions/${sid}/account`, { account: 'acca', mode: 'bad' })).status).toBe(400);

      // 404：目标账号不存在
      expect((await post(`/api/sessions/${sid}/account`, { account: 'nope', mode: 'pin' })).status).toBe(404);

      // 400：目标账号未登录
      expect((await post(`/api/sessions/${sid}/account`, { account: 'nologin1', mode: 'pin' })).status).toBe(400);

      // 404：会话不存在
      expect((await post('/api/sessions/22222222-2222-4222-8222-222222222222/account', { account: 'acca', mode: 'pin' })).status).toBe(404);

      // 200：同账号直接成功（写 pin，不排空）
      const sameRes = await post(`/api/sessions/${sid}/account`, { account: DEFAULT_ID, mode: 'pin' });
      expect(sameRes.status).toBe(200);
      expect(await sameRes.json()).toEqual({ ok: true });
      expect(accounts.pinOf(sid)).toEqual({ account: DEFAULT_ID, kind: 'pin' });
      expect(drainSpy).not.toHaveBeenCalled();

      // unpin：清除 pin
      const unpinRes = await post(`/api/sessions/${sid}/account/unpin`, {});
      expect(unpinRes.status).toBe(200);
      expect(await unpinRes.json()).toEqual({ ok: true });
      expect(accounts.pinOf(sid)).toBeNull();

      // 202：切到不同账号，不阻塞等待安全点
      const swRes = await post(`/api/sessions/${sid}/account`, { account: 'acca', mode: 'once' });
      expect(swRes.status).toBe(202);
      expect(await swRes.json()).toEqual({ ok: true, pending: true });

      // 等待 switchSessionAccount 进入 waiting 状态
      await vi.waitFor(() => {
        expect(manager.pendingAccountSwitch(sid)?.to).toBe('acca');
      });

      // 409：进行中再切另一个账号
      const conflictRes = await post(`/api/sessions/${sid}/account`, { account: DEFAULT_ID, mode: 'pin' });
      expect(conflictRes.status).toBe(409);

      // 202：进行中再切同一账号幂等返回 202
      const samePendingRes = await post(`/api/sessions/${sid}/account`, { account: 'acca', mode: 'once' });
      expect(samePendingRes.status).toBe(202);

      // DELETE：取消等待中的切换
      const cancelRes = await fetch(`${base}/api/sessions/${sid}/account`, { method: 'DELETE' });
      expect(cancelRes.status).toBe(200);
      expect(await cancelRes.json()).toEqual({ ok: true, cancelled: true });
      releaseDrain();
      await vi.waitFor(() => {
        expect(manager.pendingAccountSwitch(sid)).toBeNull();
      });

      // 再次发起切换并通过 POST /force 强制中断
      let releaseDrain2!: () => void;
      const drainGate2 = new Promise<void>((resolve) => {
        releaseDrain2 = resolve;
      });
      drainSpy.mockImplementation(async (_id, opts) => {
        if (opts?.force) {
          releaseDrain2();
          return 'forced';
        }
        await drainGate2;
        return 'forced';
      });
      const sw2 = await post(`/api/sessions/${sid}/account`, { account: 'acca', mode: 'pin' });
      expect(sw2.status).toBe(202);
      await vi.waitFor(() => {
        expect(manager.pendingAccountSwitch(sid)?.to).toBe('acca');
      });
      const forceRes = await post(`/api/sessions/${sid}/account/force`, {});
      expect(forceRes.status).toBe(200);
      expect(await forceRes.json()).toEqual({ ok: true, forced: true });
      await vi.waitFor(() => {
        expect(manager.pendingAccountSwitch(sid)).toBeNull();
      });
      expect(accounts.pinOf(sid)).toEqual({ account: 'acca', kind: 'pin' });

      // POST /api/accounts/force-switch
      const fgRes = await post('/api/accounts/force-switch', {});
      expect(fgRes.status).toBe(200);
      expect(await fgRes.json()).toEqual({ forced: 2 });
      expect(forceGlobalSpy).toHaveBeenCalledTimes(1);
    } finally {
      await close();
    }
  });

  it('wait: true 等切换完成再返回 200，失败按错误码返回', async () => {
    const tmp = mkTmp('cosyee-acc-wait-');
    saveEnv(['CLAUDE_CONFIG_DIR', 'COSYEE_HOME']);
    const claudeDir = path.join(tmp, 'claude');
    const accA = path.join(tmp, 'accounts', 'acca');
    const cwd = path.join(tmp, 'proj');
    fs.mkdirSync(cwd, { recursive: true });
    writeCreds(claudeDir, 'tok-default');
    writeCreds(accA, 'tok-a');
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
    process.env.COSYEE_HOME = path.join(tmp, 'home');
    const sid = '11111111-1111-4111-8111-111111111111';
    writeSessionJsonl(claudeDir, cwd, sid);
    const stateFile = path.join(tmp, 'state.json');
    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        accounts: { list: [{ id: 'acca', label: 'A', dir: accA, createdAt: 1 }], active: null, mode: 'switch', sessions: {} },
      }),
    );
    const store = new StateStore(stateFile);
    const dots = new DotState(store);
    const sessions = new Sessions(dots);
    const pins = new Pins(store);
    const accounts = new Accounts({ store, running: () => 0, stop: async () => {}, onChanged: () => {} });
    const manager = new Manager({
      dots,
      sessions,
      pins,
      accounts: {
        resolve: (id) => accounts.resolve(id),
        prepare: () => {},
        bind: (s, a) => accounts.bind(s, a),
        validateTarget: (id) => accounts.validateTarget(id),
      },
    });
    let release!: (r: { ok: true } | { ok: false; error: string; code: 409 }) => void;
    const switchSpy = vi.spyOn(manager, 'switchSessionAccount').mockImplementation(
      () => new Promise((resolve) => { release = resolve; }),
    );
    const sidebarSpy = vi.spyOn(manager, 'notifySidebar');
    const { base, close } = await startTestHttp({
      port: () => 0,
      version: '0.1.0-test',
      webDist: null,
      workspaces: new Workspaces(store),
      sessions,
      manager,
      account: { get: async () => null },
      accounts,
      usage: { get: async () => null },
      store,
      previews: new Previews(),
      pins,
      trash: new Trash(store, dots, pins),
      pricing: { table: () => BUILTIN_PRICES },
    });
    try {
      const post = (body: unknown) =>
        fetch(`${base}/api/sessions/${sid}/account`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
      let done = false;
      const resP = post({ account: 'acca', mode: 'pin', wait: true }).then((r) => { done = true; return r; });
      await vi.waitFor(() => expect(switchSpy).toHaveBeenCalledTimes(1));
      expect(switchSpy).toHaveBeenCalledWith(sid, 'acca', { mode: 'pin', force: false });
      await new Promise((r) => setTimeout(r, 30));
      expect(done).toBe(false);
      release({ ok: true });
      const res = await resP;
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
      expect(sidebarSpy).toHaveBeenCalled();

      const failP = post({ account: 'acca', mode: 'pin', wait: true });
      await vi.waitFor(() => expect(switchSpy).toHaveBeenCalledTimes(2));
      release({ ok: false, error: '已取消', code: 409 });
      const fail = await failP;
      expect(fail.status).toBe(409);
      expect(await fail.json()).toEqual({ error: '已取消' });
    } finally {
      await close();
    }
  });

  it('GET /api/accounts/quota：汇总各账号额度、命中缓存且 API/未登录账号为 null', async () => {
    const tmp = mkTmp('cosyee-quota-http-');
    saveEnv(['CLAUDE_CONFIG_DIR', 'COSYEE_HOME']);
    const claudeDir = path.join(tmp, 'claude');
    const accSub = path.join(tmp, 'accounts', 'sub1');
    const accApi = path.join(tmp, 'accounts', 'api1');
    const accOff = path.join(tmp, 'accounts', 'off1');
    writeCreds(claudeDir, 'tok-def');
    writeCreds(accSub, 'tok-sub');
    fs.mkdirSync(accApi, { recursive: true });
    writeApiConfig(accApi, { baseUrl: 'https://api.example.com', apiKey: 'sk-test', authType: 'apiKey' });
    fs.mkdirSync(accOff, { recursive: true });
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
    process.env.COSYEE_HOME = path.join(tmp, 'home');

    const stateFile = path.join(tmp, 'state.json');
    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        accounts: {
          list: [
            { id: 'sub1', label: 'Sub', dir: accSub, createdAt: 1 },
            { id: 'api1', label: 'Api', dir: accApi, createdAt: 2 },
            { id: 'off1', label: 'Off', dir: accOff, createdAt: 3 },
          ],
          active: null,
          mode: 'switch',
          sessions: {},
        },
      }),
    );

    const store = new StateStore(stateFile);
    const dots = new DotState(store);
    const sessions = new Sessions(dots);
    const workspaces = new Workspaces(store);
    const pins = new Pins(store);
    const trash = new Trash(store, dots, pins);
    const previews = new Previews();
    const manager = new Manager({ dots, sessions, pins });
    const accounts = new Accounts({ store, running: () => 0, stop: async () => {}, onChanged: () => {} });

    const fetchCount: Record<string, number> = {};
    const providers = new Map<string, UsageProvider>();
    const usage = {
      get: (refresh: boolean, _session?: string | null, accountId?: string | null) => {
        const id = accountId ?? DEFAULT_ID;
        let p = providers.get(id);
        if (!p) {
          p = new UsageProvider(async () => {
            fetchCount[id] = (fetchCount[id] ?? 0) + 1;
            const pct = id === 'sub1' ? 25 : 60;
            return { limits: [{ kind: 'session', percent: pct, severity: 'normal', resetsAt: 2_000_000_000_000 }], at: 1000 };
          });
          providers.set(id, p);
        }
        return p.get(refresh);
      },
    };

    const { base, close } = await startTestHttp({
      port: () => 0,
      version: '0.1.0-test',
      webDist: null,
      workspaces,
      sessions,
      manager,
      account: { get: async () => null },
      accounts,
      usage,
      store,
      previews,
      pins,
      trash,
      pricing: { table: () => BUILTIN_PRICES },
    });

    try {
      const r1 = await fetch(`${base}/api/accounts/quota`);
      expect(r1.status).toBe(200);
      const q1 = (await r1.json()) as Record<string, UsageInfo | null>;
      expect(q1[DEFAULT_ID]?.limits[0]?.percent).toBe(60);
      expect(q1.sub1?.limits[0]?.percent).toBe(25);
      expect(q1.api1).toBeNull();
      expect(q1.off1).toBeNull();

      // 二次请求命中 UsageProvider 缓存，不再重复拉远端
      const r2 = await fetch(`${base}/api/accounts/quota`);
      expect(r2.status).toBe(200);
      const q2 = (await r2.json()) as Record<string, UsageInfo | null>;
      expect(q2).toEqual(q1);
      expect(fetchCount).toEqual({ [DEFAULT_ID]: 1, sub1: 1 });
    } finally {
      await close();
    }
  });

  it('GET /api/sessions/:id/usage/by-account：按 ledger 与 switchLog 连续分段并计算 tokens 与 cost', async () => {
    const tmp = mkTmp('cosyee-byacc-http-');
    const stateFile = path.join(tmp, 'state.json');
    const store = new StateStore(stateFile);
    const dots = new DotState(store);
    const sessions = new Sessions(dots);
    const workspaces = new Workspaces(store);
    const pins = new Pins(store);
    const trash = new Trash(store, dots, pins);
    const previews = new Previews();
    const switchLog = new AccountSwitchLog(tmp);
    const manager = new Manager({ dots, sessions, pins, switchLog });

    const ledger = createLedger({
      path: ':memory:',
      prices: () => BUILTIN_PRICES,
      accountInfo: () => null,
    });

    const sid = '33333333-3333-4333-8333-333333333333';
    const baseReq = (id: string, at: number, account: string, session: string, input: number, output: number): LedgerRequest => ({
      backend: 'claude',
      id,
      at,
      account,
      accountKind: 'subscription',
      session,
      layer: 'main',
      agent: null,
      toolUseId: null,
      model: 'claude-sonnet-4-6',
      effort: null,
      input,
      create5m: 0,
      create1h: 0,
      read: 0,
      output,
      reasoning: 0,
      fast: false,
      usGeo: false,
      estimated: false,
    });

    // 目标会话的 4 条请求 + 其它会话的干扰请求
    ledger.sink.record(baseReq('m1', 1000, 'default', sid, 1000, 500));
    ledger.sink.record(baseReq('m2', 2000, 'default', sid, 2000, 500));
    ledger.sink.record(baseReq('other', 2500, 'accB', 'other-session', 9999, 9999));
    switchLog.append({ sessionId: sid, at: 3000, from: 'default', to: 'accA', mode: 'pin', forced: false });
    ledger.sink.record(baseReq('m3', 3500, 'accA', sid, 4000, 1000));
    switchLog.append({ sessionId: sid, at: 5000, from: 'accA', to: 'accB', mode: 'once', forced: true });
    ledger.sink.record(baseReq('m4', 5500, 'accB', sid, 1000, 1000));

    const { base, close } = await startTestHttp({
      port: () => 0,
      version: '0.1.0-test',
      webDist: null,
      workspaces,
      sessions,
      manager,
      account: { get: async () => null },
      usage: { get: async () => null },
      ledger,
      store,
      previews,
      pins,
      trash,
      pricing: { table: () => BUILTIN_PRICES },
    });

    try {
      const r = await fetch(`${base}/api/sessions/${sid}/usage/by-account`);
      expect(r.status).toBe(200);
      const data = (await r.json()) as {
        segments: Array<{
          account: string;
          from: number;
          to: number | null;
          tokens: number;
          cost: number;
          switch?: { mode: 'once' | 'pin'; forced: boolean };
        }>;
      };
      expect(data.segments).toHaveLength(3);
      expect(data.segments[0]).toMatchObject({
        account: 'default',
        from: 1000,
        to: 3000,
        tokens: 4000,
      });
      expect(data.segments[0]!.switch).toBeUndefined();
      expect(data.segments[0]!.cost).toBeGreaterThan(0);

      expect(data.segments[1]).toMatchObject({
        account: 'accA',
        from: 3000,
        to: 5000,
        tokens: 5000,
        switch: { mode: 'pin', forced: false },
      });
      expect(data.segments[1]!.cost).toBeGreaterThan(0);

      expect(data.segments[2]).toMatchObject({
        account: 'accB',
        from: 5000,
        to: null,
        tokens: 2000,
        switch: { mode: 'once', forced: true },
      });
      expect(data.segments[2]!.cost).toBeGreaterThan(0);
    } finally {
      ledger.close();
      await close();
    }
  });
});

describe('buildAccountUsageSegments 边界行为', () => {
  it('无切换日志时按账号变化拆段（不带 switch），同时间戳且目标匹配时归入切换后新段', () => {
    const req = (id: string, at: number, account: string): LedgerRequest => ({
      backend: 'claude',
      id,
      at,
      account,
      accountKind: 'subscription',
      session: 's1',
      layer: 'main',
      agent: null,
      toolUseId: null,
      model: 'claude-sonnet-4-6',
      effort: null,
      input: 100,
      create5m: 0,
      create1h: 0,
      read: 0,
      output: 50,
      reasoning: 0,
      fast: false,
      usGeo: false,
      estimated: false,
    });
    const segs = buildAccountUsageSegments(
      [req('r1', 100, 'default'), req('r2', 200, 'accA'), req('r3', 300, 'accB')],
      [{ sessionId: 's1', at: 300, from: 'accA', to: 'accB', mode: 'once', forced: false }],
      BUILTIN_PRICES,
    );
    expect(segs).toHaveLength(3);
    expect(segs[0]).toMatchObject({ account: 'default', from: 100, to: 200, tokens: 150 });
    expect(segs[1]).toMatchObject({ account: 'accA', from: 200, to: 300, tokens: 150 });
    expect(segs[1]!.switch).toBeUndefined();
    expect(segs[2]).toMatchObject({ account: 'accB', from: 300, to: null, tokens: 150, switch: { mode: 'once', forced: false } });

    // 委派请求（记在父会话名下、用委派自己的账号或其它后端）不计入轨迹，不会把主会话切成碎段
    const mixed = buildAccountUsageSegments(
      [
        req('m1', 100, 'default'),
        { ...req('d1', 150, 'dlg-acc'), layer: 'delegate', agent: 'research' },
        { ...req('d2', 160, 'codex-acc'), backend: 'codex', layer: 'delegate' },
        { ...req('n1', 170, 'default'), layer: 'native' },
        req('m2', 200, 'default'),
      ],
      [],
      BUILTIN_PRICES,
    );
    expect(mixed).toHaveLength(1);
    expect(mixed[0]).toMatchObject({ account: 'default', from: 100, to: null, tokens: 450 });
  });
});

describe('accountOf 两种模式、accountPin 与 accountSwitching', () => {
  it('切换模式与并行模式均返回实际账号 id，并填 accountPin 与实时 accountSwitching', async () => {
    const tmp = mkTmp('cosyee-accof-');
    saveEnv(['CLAUDE_CONFIG_DIR', 'COSYEE_HOME']);
    const claudeDir = path.join(tmp, 'claude');
    const accA = path.join(tmp, 'accounts', 'acca');
    const cwd = path.join(tmp, 'proj');
    fs.mkdirSync(cwd, { recursive: true });
    writeCreds(claudeDir, 'tok-def');
    writeCreds(accA, 'tok-a');
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
    process.env.COSYEE_HOME = path.join(tmp, 'home');

    const sid = '44444444-4444-4444-8444-444444444444';
    writeSessionJsonl(claudeDir, cwd, sid);

    const stateFile = path.join(tmp, 'state.json');
    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        accounts: {
          list: [{ id: 'acca', label: '工作', dir: accA, createdAt: 1 }],
          active: null,
          mode: 'switch',
          sessions: {},
        },
      }),
    );
    const store = new StateStore(stateFile);
    const dots = new DotState(store);
    const sessions = new Sessions(dots);
    const accounts = new Accounts({ store, running: () => 0, stop: async () => {}, onChanged: () => {} });
    let pendingSwitch: { to: string; mode: 'once' | 'pin'; since: number } | null = null;

    sessions.setFlags({
      isDeleted: () => false,
      pinKind: () => null,
      accountOf: (id) => accounts.resolve(id).id,
      accountPinOf: (id) => accounts.pinOf(id)?.kind ?? null,
      accountSwitchingOf: () => pendingSwitch,
    });

    // 切换模式：未 pin 时返回全局账号 default，accountPin 为 null
    const s1 = await sessions.get(sid, cwd);
    expect(s1?.account).toBe(DEFAULT_ID);
    expect(s1?.accountPin).toBeNull();
    expect(s1?.accountSwitching).toBeNull();

    // 切换模式：once pin 到 acca
    accounts.setPin(sid, 'acca', 'once');
    pendingSwitch = { to: 'acca', mode: 'once', since: 12345 };
    const s2 = await sessions.get(sid, cwd);
    expect(s2?.account).toBe('acca');
    expect(s2?.accountPin).toBe('once');
    expect(s2?.accountSwitching).toEqual({ to: 'acca', mode: 'once', since: 12345 });

    // SessionDetail 实时附带 accountSwitching（且不污染缓存）
    const d1 = await sessions.detail(sid, cwd);
    expect(d1.accountSwitching).toEqual({ to: 'acca', mode: 'once', since: 12345 });
    pendingSwitch = null;
    const d2 = await sessions.detail(sid, cwd);
    expect(d2.accountSwitching).toBeNull();

    // 并行模式：清 pin 后返回并行绑定或当前全局账号
    accounts.clearPin(sid);
    await accounts.setMode('parallel', false);
    accounts.bind(sid, 'acca');
    const s3 = await sessions.get(sid, cwd);
    expect(s3?.account).toBe('acca');
    expect(s3?.accountPin).toBeNull();
  });
});

describe('StopInfo.account 与 StopInfo.suggest 选择', () => {
  it('suggestAccountFromQuota 排除限流账号/未登录/API/无缓存/已满账号，选剩余百分比最多者', () => {
    const mkUsage = (percents: number[]): UsageInfo => ({
      limits: percents.map((percent, i) => ({
        kind: i === 0 ? 'session' : 'weekly',
        percent,
        severity: percent >= 100 ? 'critical' : percent >= 80 ? 'warning' : 'normal',
        resetsAt: 2_000_000_000_000,
      })),
      at: 1000,
    });

    const picked = suggestAccountFromQuota('default', [
      { id: 'default', loggedIn: true, usage: mkUsage([10]) }, // excluded
      { id: 'a_api', loggedIn: true, isApi: true, usage: mkUsage([0]) }, // API ignored
      { id: 'a_off', loggedIn: false, usage: mkUsage([0]) }, // not logged in
      { id: 'a_nocache', loggedIn: true, usage: null }, // no cache
      { id: 'a_full', loggedIn: true, usage: mkUsage([30, 100]) }, // remain = 0
      { id: 'a_mid', loggedIn: true, usage: mkUsage([65, 40]) }, // remain = 35
      { id: 'a_best', loggedIn: true, usage: mkUsage([20, 30]) }, // remain = 70
    ]);
    expect(picked).toEqual({ account: 'a_best', remainPct: 70 });

    // 无可用候选返回 null
    const none = suggestAccountFromQuota('default', [
      { id: 'default', loggedIn: true, usage: mkUsage([99]) },
      { id: 'a_full', loggedIn: true, usage: mkUsage([100]) },
      { id: 'a_nocache', loggedIn: true, usage: null },
    ]);
    expect(none).toBeNull();
  });

  it('Manager onRunnerStopped 在 rate_limit 时记录 account 与 suggest，且 StopStore 落盘恢复后保留', async () => {
    const tmp = mkTmp('cosyee-stop-suggest-');
    const stateFile = path.join(tmp, 'state.json');
    const store1 = new StateStore(stateFile);
    const dots = new DotState(store1);
    const sessions = new Sessions(dots);
    const stops1 = new StopStore(store1, { now: () => 10_000 });
    const suggestSpy = vi.fn((exclude: string) => (exclude === 'acc1' ? { account: 'acc2', remainPct: 82 } : null));

    const manager = new Manager({
      dots,
      sessions,
      stops: stops1,
      now: () => 10_000,
      accounts: {
        resolve: () => ({ id: 'acc1', dir: null }),
        activeDir: () => null,
        prepare: () => {},
        bind: () => {},
      },
      suggestAccount: suggestSpy,
    });

    const sid = '55555555-5555-4555-8555-555555555555';
    const ev: RunnerStopInfo = { kind: 'rate_limit', reason: 'rate limit reached', resetsAt: 2_000_000 };
    (manager as unknown as { onRunnerStopped(id: string, e: RunnerStopInfo): void }).onRunnerStopped(sid, ev);

    expect(suggestSpy).toHaveBeenCalledWith('acc1');
    const saved = stops1.get(sid);
    expect(saved?.account).toBe('acc1');
    expect(saved?.suggest).toEqual({ account: 'acc2', remainPct: 82 });

    // 重新从磁盘加载 StateStore，account 与 suggest 不丢失
    await store1.idle();
    const store2 = new StateStore(stateFile);
    const stops2 = new StopStore(store2, { now: () => 10_000 });
    expect(stops2.get(sid)?.account).toBe('acc1');
    expect(stops2.get(sid)?.suggest).toEqual({ account: 'acc2', remainPct: 82 });
  });
});

describe('WS account-switch 事件推送与 sendToRunner 等待旧进程退出', () => {
  it('单会话事件仅推给该会话订阅者，全局 "*" 事件推给所有已连接客户端', () => {
    const tmp = mkTmp('cosyee-ws-acc-');
    const store = new StateStore(path.join(tmp, 'state.json'));
    const dots = new DotState(store);
    const sessions = new Sessions(dots);
    const onSwitch = vi.fn();
    const manager = new Manager({ dots, sessions, onAccountSwitch: onSwitch });

    const recvA: ServerMsg[] = [];
    const recvB: ServerMsg[] = [];
    const recvC: ServerMsg[] = [];
    const clientA: Client = { send: (m) => recvA.push(m) };
    const clientB: Client = { send: (m) => recvB.push(m) };
    const clientC: Client = { send: (m) => recvC.push(m) };
    manager.addClient(clientA);
    manager.addClient(clientB);
    manager.addClient(clientC);
    manager.handle(clientA, { t: 'subscribe', sessionId: 's1' });
    manager.handle(clientB, { t: 'subscribe', sessionId: 's2' });
    // clientC 未订阅任何会话

    recvA.length = 0;
    recvB.length = 0;
    recvC.length = 0;

    const singleEv: AccountSwitchEvent = {
      sessionId: 's1',
      state: 'waiting',
      from: 'default',
      to: 'accA',
      mode: 'pin',
      phase: 'tool-running',
    };
    manager.emitAccountSwitch(singleEv);

    expect(recvA).toEqual([{ t: 'account-switch', ...singleEv }]);
    expect(recvB).toEqual([]);
    expect(recvC).toEqual([]);

    const globalEv: AccountSwitchEvent = {
      sessionId: '*',
      state: 'waiting',
      from: 'default',
      to: 'accA',
      waiting: 2,
    };
    manager.emitAccountSwitch(globalEv);

    expect(recvA).toContainEqual({ t: 'account-switch', ...globalEv });
    expect(recvB).toEqual([{ t: 'account-switch', ...globalEv }]);
    expect(recvC).toEqual([{ t: 'account-switch', ...globalEv }]);
    expect(onSwitch).toHaveBeenCalledTimes(2);
  });

  it('sendToRunner 遇到空闲进程账号不符时，先 shutdown 并等待旧进程真正退出再 createRunner', async () => {
    const tmp = mkTmp('cosyee-send-wait-');
    const store = new StateStore(path.join(tmp, 'state.json'));
    const dots = new DotState(store);
    const sessions = new Sessions(dots);
    let resolvedAccount = 'default';
    const manager = new Manager({
      dots,
      sessions,
      accounts: {
        resolve: () => ({ id: resolvedAccount, dir: null }),
        activeDir: () => null,
        prepare: () => {},
        bind: () => {},
      },
    });

    const sid = '66666666-6666-4666-8666-666666666666';
    const order: string[] = [];
    const oldRunner = {
      sessionId: sid,
      cwd: tmp,
      accountId: 'accA',
      profileId: null,
      status: 'idle' as const,
      alive: true,
      exited: false,
      shutdown: vi.fn(() => {
        order.push('old.shutdown');
        setTimeout(() => {
          oldRunner.exited = true;
          oldRunner.alive = false;
          order.push('old.exited');
        }, 80);
      }),
      killSync: vi.fn(),
      send: vi.fn(),
    };
    const newRunner = {
      sessionId: sid,
      cwd: tmp,
      accountId: 'default',
      profileId: null,
      status: 'idle' as const,
      alive: true,
      exited: false,
      send: vi.fn(() => {
        order.push('new.send');
      }),
    };

    const runnersMap = (manager as unknown as { runners: Map<string, unknown> }).runners;
    runnersMap.set(sid, oldRunner);
    const createSpy = vi
      .spyOn(manager as unknown as { createRunner: (...args: unknown[]) => unknown }, 'createRunner')
      .mockImplementation(() => {
        order.push('createRunner');
        return newRunner;
      });

    const cfg: SessionConfig = { model: 'sonnet', effort: 'medium', permissionMode: 'auto' };
    (manager as unknown as { sendToRunner: (...args: unknown[]) => void }).sendToRunner(sid, tmp, 'hello after unpin', cfg, {});

    // 同步阶段：旧进程尚未退出，不应立即 createRunner
    expect(oldRunner.shutdown).toHaveBeenCalledTimes(1);
    expect(createSpy).not.toHaveBeenCalled();

    // 等旧进程真正退出后，才 createRunner 并发送
    await vi.waitFor(() => {
      expect(newRunner.send).toHaveBeenCalledTimes(1);
    });
    expect(order).toEqual(['old.shutdown', 'old.exited', 'createRunner', 'new.send']);
  });
});
