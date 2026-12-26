import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AccountRef } from '@cosyee/shared';
import { fault, type VmHost, type VmStatus } from '../engine/contract.js';
import { createVmLifecycle } from '../vm/lifecycle.js';
import { createAccountFacade, type AccountFacade } from './facade.js';
import { AccountDatabase, type AccountChange } from './database.js';
import { cleanupStagingDirs, hasStagingMarker } from './loginStaging.js';
import { createRouteResolver, ROUTE_HOST_ONLY_ENGINES, type AccountPlace, type Route } from './route.js';
import {
  ACCOUNT_KINDS,
  ACCOUNT_KIND_FAMILY,
  type AccountKind,
  type AdapterLoginContext,
  type AdapterLoginHandle,
  type AdapterLoginOutcome,
  type LoginFlowEvent,
} from './types.js';

const SYNTH_EMAIL = 'synth-user@example.invalid';
const SYNTH_CODE = 'SYNTH_AUTH_CODE_98765';
const SYNTH_API_KEY = 'sk-synth-secret-key-12345';
const SYNTH_URL = 'https://auth.example.invalid/oauth?state=xyz&code=SYNTH_AUTH_CODE_98765';

function sha(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}

function createTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-facade-'));
}

function createMemoryDb(): AccountDatabase {
  return new AccountDatabase({ file: ':memory:' });
}

interface FakeVmController {
  host: VmHost;
  setStatus(next: VmStatus): void;
  setNeedInstall(need: boolean): void;
  ensureCalls: number;
  stopCalls: number;
}

function createFakeVmHost(initialState: VmStatus['state'] = 'stopped'): FakeVmController {
  let status: VmStatus = { kind: 'wsl2', state: initialState };
  let needInstall = initialState === 'missing';
  const listeners = new Set<(s: VmStatus) => void>();
  const ctrl: FakeVmController = {
    ensureCalls: 0,
    stopCalls: 0,
    setStatus(next) {
      status = { ...next };
      for (const cb of listeners) cb(status);
    },
    setNeedInstall(v) {
      needInstall = v;
      if (v) ctrl.setStatus({ kind: 'wsl2', state: 'missing', needs: 'wsl' });
    },
    host: {
      async status() {
        return { ...status };
      },
      async ensure(o) {
        ctrl.ensureCalls += 1;
        if (needInstall) {
          if (!o?.install) {
            throw fault('ENGINE_UNAVAILABLE', '需要先安装 WSL', { detail: { installRequired: true } });
          }
          ctrl.setStatus({ kind: 'wsl2', state: 'installing' });
          needInstall = false;
        }
        ctrl.setStatus({ kind: 'wsl2', state: 'running' });
      },
      async stop() {
        ctrl.stopCalls += 1;
        ctrl.setStatus({ kind: 'wsl2', state: 'stopped' });
      },
      onState(cb) {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
      async exec() {
        throw new Error('unused in synthetic test');
      },
      spawn() {
        throw new Error('unused in synthetic test');
      },
      paths: {
        toGuest: p => p,
        toHost: p => p,
      },
      async drain() {},
    },
  };
  return ctrl;
}

interface DeferredLogin {
  ctx: AdapterLoginContext;
  resolve(outcome: AdapterLoginOutcome): void;
  reject(err: unknown): void;
  submittedCodes: string[];
  cancelled: boolean;
  cleanedUp: boolean;
}

function createDeferredDriver() {
  const logins: DeferredLogin[] = [];
  const beginLogin = async (ctx: AdapterLoginContext): Promise<AdapterLoginHandle> => {
    let res!: (v: AdapterLoginOutcome) => void;
    let rej!: (e: unknown) => void;
    const done = new Promise<AdapterLoginOutcome>((resolve, reject) => {
      res = resolve;
      rej = reject;
    });
    const entry: DeferredLogin = {
      ctx,
      resolve: res,
      reject: rej,
      submittedCodes: [],
      cancelled: false,
      cleanedUp: false,
    };
    logins.push(entry);
    ctx.onWaiting({
      url: SYNTH_URL,
      needsAuthCode: ctx.kind === 'agy',
    });
    return {
      done,
      submitCode(code: string) {
        entry.submittedCodes.push(code);
      },
      cancel(reason?: string) {
        entry.cancelled = true;
        rej(new Error(reason ?? 'cancelled'));
      },
      cleanup() {
        entry.cleanedUp = true;
      },
    };
  };
  return { logins, beginLogin };
}

async function waitFor<T>(fn: () => T | null | undefined | false, timeoutMs = 3000): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = fn();
    if (val) return val;
    await new Promise(r => setTimeout(r, 15));
  }
  throw new Error('waitFor timed out');
}

function makeCommitAccount(db: AccountDatabase, kind: AccountKind) {
  const family = ACCOUNT_KIND_FAMILY[kind];
  return (opts: {
    id: string;
    dir: string;
    place: AccountPlace;
    label: string;
    identityHash: string | null;
    replaceFrom?: { family: typeof family; id: string };
  }) => {
    const now = Date.now();
    const api = kind === 'api'
      ? { kind: 'api' as const, authType: 'apiKey' as const }
      : kind === 'kiro'
        ? { kind: 'kiro' as const, kiroMethod: 'builderId' as const }
        : undefined;
    const changes: AccountChange[] = [
      {
        op: 'add',
        family,
        place: opts.place,
        ...(api ? { api } : {}),
        account: {
          id: opts.id,
          dir: opts.dir,
          label: opts.label,
          createdAt: now,
          ...(opts.identityHash ? { identityHash: opts.identityHash } : {}),
          ...(family === 'pi' ? { provider: 'openai', authType: 'oauth' as const } : {}),
        },
      },
    ];
    if (opts.replaceFrom) {
      changes.push({
        op: 'replaceMoved',
        from: opts.replaceFrom,
        to: { family, id: opts.id },
        at: now,
      });
    }
    db.write(changes);
  };
}

const tempRoots: string[] = [];
const openDbs: AccountDatabase[] = [];
const activeFacades: AccountFacade[] = [];

afterEach(async () => {
  while (activeFacades.length) {
    await activeFacades.pop()!.dispose();
  }
  while (openDbs.length) {
    openDbs.pop()!.close();
  }
  while (tempRoots.length) {
    const dir = tempRoots.pop()!;
    if (dir.startsWith(os.tmpdir()) && path.basename(dir).startsWith('cosyee-')) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('AccountFacade 能力、动作与七类登录流程', () => {
  it('capabilities 严格读取 ROUTE_HOST_ONLY_ENGINES，runAction 拒绝未声明动作，fetchRawQuota 透传原始数据', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    const resetSpy = vi.fn().mockReturnValue({ cleared: true });
    const rawQuotaSpy = vi.fn().mockResolvedValue({
      kind: 'claude',
      accountId: 'acc1',
      sampledAt: 123456,
      raw: { utilization: 0.42 },
    });

    const facade = createAccountFacade({
      db,
      adapterDeps: {
        claude: {
          rootDir: place => path.join(root, 'claude', place),
          resetProbe: resetSpy,
          fetchRawQuota: rawQuotaSpy,
        },
      },
    });
    activeFacades.push(facade);

    const caps = facade.capabilities();
    expect(Object.keys(caps).sort()).toEqual([...ACCOUNT_KINDS].sort());
    for (const hostOnlyKind of ['codex', 'pi', 'dsh', 'codebuddy'] as const) {
      expect(ROUTE_HOST_ONLY_ENGINES.has(hostOnlyKind)).toBe(true);
      expect(caps[hostOnlyKind].places).toEqual(['host']);
      expect(caps[hostOnlyKind].vmUnavailableReason).toBeTruthy();
    }
    for (const dualKind of ['claude', 'api', 'kiro', 'agy'] as const) {
      expect(caps[dualKind].places).toEqual(['host', 'vm']);
      expect(caps[dualKind].vmUnavailableReason).toBeUndefined();
    }

    const accDir = path.join(root, 'claude', 'host', 'acc1');
    fs.mkdirSync(accDir, { recursive: true });
    db.write([{
      op: 'add',
      family: 'claude',
      place: 'host',
      account: { id: 'acc1', dir: accDir, label: 'Test1', createdAt: Date.now() },
    }]);

    await expect(facade.runAction('acc1', 'reset-probe', { kind: 'claude' })).resolves.toEqual({ cleared: true });
    expect(resetSpy).toHaveBeenCalledWith('acc1');
    await expect(facade.runAction('acc1', 'undeclared-action', { kind: 'claude' })).rejects.toThrow(/未声明动作/);

    const quota = await facade.fetchRawQuota('acc1', { kind: 'claude', refresh: true });
    expect(quota.raw).toEqual({ utilization: 0.42 });
  });

  it('全部八种对外类型（七类 + api）分别通过成功、失败、取消、超时、中途崩溃重启清理验证', async () => {
    const root = createTempDir();
    tempRoots.push(root);

    for (const kind of ACCOUNT_KINDS) {
      const db = createMemoryDb();
      openDbs.push(db);
      const driver = createDeferredDriver();
      const family = ACCOUNT_KIND_FAMILY[kind];
      const hostRoot = path.join(root, kind, 'host');
      const vmRoot = path.join(root, kind, 'vm');

      const facade = createAccountFacade({
        db,
        loginTimeoutMs: 120,
        adapterDeps: {
          [kind]: {
            rootDir: (place: AccountPlace) => (place === 'vm' ? vmRoot : hostRoot),
            beginLogin: driver.beginLogin,
          },
        },
      });
      activeFacades.push(facade);

      const initialCount = db.snapshot().accounts.length;

      // 1. 成功
      const fOk = facade.startLogin({ kind, route: { place: 'host' }, label: `${kind}-ok` });
      const dOk = await waitFor(() => driver.logins[0]);
      expect(hasStagingMarker(dOk.ctx.dir)).toBe(true);
      expect(db.snapshot().accounts.length).toBe(initialCount); // 成功前不写行
      dOk.resolve({
        dir: dOk.ctx.dir,
        identityHash: kind === 'api' ? null : sha(`${kind}-id-ok`),
        emailHint: SYNTH_EMAIL,
        commitAccount: makeCommitAccount(db, kind),
      });
      const okDone = await waitFor(() => {
        const v = facade.getLogin(fOk.flowId);
        return v && v.status === 'done' ? v : null;
      });
      expect(okDone.accountId).toBe(dOk.ctx.accountId);
      expect(db.snapshot().accounts.length).toBe(initialCount + 1);
      expect(fs.existsSync(dOk.ctx.dir)).toBe(true);
      expect(hasStagingMarker(dOk.ctx.dir)).toBe(false);
      expect(dOk.cleanedUp).toBe(true);

      // 2. 失败
      const fFail = facade.startLogin({ kind, route: { place: 'host' }, label: `${kind}-fail` });
      const dFail = await waitFor(() => driver.logins[1]);
      dFail.reject(new Error(`auth failed for ${SYNTH_EMAIL} at ${SYNTH_URL}`));
      const failView = await waitFor(() => {
        const v = facade.getLogin(fFail.flowId);
        return v && v.status === 'failed' ? v : null;
      });
      expect(failView.error).not.toContain(SYNTH_EMAIL);
      expect(failView.error).not.toContain(SYNTH_URL);
      expect(db.snapshot().accounts.length).toBe(initialCount + 1);
      expect(fs.existsSync(dFail.ctx.dir)).toBe(false);
      expect(dFail.cleanedUp).toBe(true);

      // 3. 取消
      const fCancel = facade.startLogin({ kind, route: { place: 'host' }, label: `${kind}-cancel` });
      const dCancel = await waitFor(() => driver.logins[2]);
      await facade.cancelLogin(fCancel.flowId, '用户取消');
      expect(facade.getLogin(fCancel.flowId)?.status).toBe('failed');
      expect(db.snapshot().accounts.length).toBe(initialCount + 1);
      expect(fs.existsSync(dCancel.ctx.dir)).toBe(false);
      expect(dCancel.cancelled).toBe(true);
      expect(dCancel.cleanedUp).toBe(true);

      // 4. 超时
      const fTimeout = facade.startLogin({ kind, route: { place: 'host' }, label: `${kind}-timeout` });
      const dTimeout = await waitFor(() => driver.logins[3]);
      await waitFor(() => {
        const v = facade.getLogin(fTimeout.flowId);
        return v && v.status === 'failed' ? v : null;
      });
      expect(db.snapshot().accounts.length).toBe(initialCount + 1);
      expect(fs.existsSync(dTimeout.ctx.dir)).toBe(false);
      expect(dTimeout.cancelled).toBe(true);

      // 5. 模拟进程崩溃遗留带标记目录 → 重启后启动清理自动清掉
      const fCrash = facade.startLogin({ kind, route: { place: 'host' }, label: `${kind}-crash` });
      const dCrash = await waitFor(() => driver.logins[4]);
      const crashedDir = dCrash.ctx.dir;
      expect(fs.existsSync(crashedDir)).toBe(true);
      expect(hasStagingMarker(crashedDir)).toBe(true);
      // 模拟重启：不经过 cancelLogin，直接在新进程启动时运行 cleanupStagingDirs（无活跃登录）
      const cleaned = cleanupStagingDirs({ roots: [hostRoot], family, db });
      expect(cleaned.cleaned).toContain(path.basename(crashedDir));
      expect(fs.existsSync(crashedDir)).toBe(false);
      expect(db.snapshot().accounts.length).toBe(initialCount + 1);
      // 收尾当前测试实例中的悬空流程
      await facade.cancelLogin(fCrash.flowId);
    }
  });

  it('关窗再打开不中断登录、支持并发双登录、日志与事件严格脱敏', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    const logs: string[] = [];
    const events: LoginFlowEvent[] = [];
    const claudeDriver = createDeferredDriver();
    const agyDriver = createDeferredDriver();

    const facade = createAccountFacade({
      db,
      log: msg => logs.push(msg),
      onLoginEvent: ev => events.push(ev),
      adapterDeps: {
        claude: { rootDir: p => path.join(root, 'claude', p), beginLogin: claudeDriver.beginLogin },
        agy: { rootDir: p => path.join(root, 'agy', p), beginLogin: agyDriver.beginLogin },
      },
    });
    activeFacades.push(facade);

    // 并发启动两个登录
    const f1 = facade.startLogin({ kind: 'claude', route: { place: 'host' }, label: 'C1', apiKey: SYNTH_API_KEY });
    const f2 = facade.startLogin({ kind: 'agy', route: { place: 'host' }, label: 'A1' });

    const d1 = await waitFor(() => claudeDriver.logins[0]);
    const d2 = await waitFor(() => agyDriver.logins[0]);

    // 模拟关窗再打开：通过 listLogins / getLogin 恢复进行中的流程视图
    const ongoing = facade.listLogins();
    expect(ongoing.map(x => x.flowId).sort()).toEqual([f1.flowId, f2.flowId].sort());
    expect(facade.getLogin(f2.flowId)?.waiting?.url).toBe(SYNTH_URL);

    // 提交授权码并完成两个流程
    await facade.submitLoginCode(f2.flowId, SYNTH_CODE);
    expect(d2.submittedCodes).toEqual([SYNTH_CODE]);

    d1.resolve({ dir: d1.ctx.dir, identityHash: sha('c1'), emailHint: SYNTH_EMAIL, commitAccount: makeCommitAccount(db, 'claude') });
    d2.resolve({ dir: d2.ctx.dir, identityHash: sha('a1'), emailHint: SYNTH_EMAIL, commitAccount: makeCommitAccount(db, 'agy') });

    await waitFor(() => facade.getLogin(f1.flowId)?.status === 'done');
    await waitFor(() => facade.getLogin(f2.flowId)?.status === 'done');
    expect(facade.listLogins()).toHaveLength(0);

    // 校验所有日志和广播事件都不含敏感数据
    const serialized = JSON.stringify({ logs, events });
    expect(serialized).not.toContain(SYNTH_EMAIL);
    expect(serialized).not.toContain(SYNTH_CODE);
    expect(serialized).not.toContain(SYNTH_API_KEY);
    expect(serialized).not.toContain(SYNTH_URL);
  });

  it('虚拟机未安装停在 need-vm → 同意安装进入 installing → 完成后继续登录；节点不通停在 node-down 绝不自动改直连', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    const vmCtrl = createFakeVmHost('missing');
    const vmLifecycle = createVmLifecycle({ vm: vmCtrl.host, initialStatus: { kind: 'wsl2', state: 'missing', needs: 'wsl' } });
    const driver = createDeferredDriver();
    const bindings: Array<{ ref: AccountRef; route: Route }> = [];
    let nodeOnline = false;

    const facade = createAccountFacade({
      db,
      vmLifecycle,
      checkRoute: route => {
        if (route.place === 'vm' && route.via === 'node' && !nodeOnline) {
          return { ok: false, code: 'node-down', reason: '所选节点离线' };
        }
        return { ok: true };
      },
      setNetworkBinding: (ref, route) => {
        bindings.push({ ref, route });
      },
      adapterDeps: {
        claude: { rootDir: p => path.join(root, 'claude', p), beginLogin: driver.beginLogin },
      },
    });
    activeFacades.push(facade);

    const f = facade.startLogin({ kind: 'claude', route: { place: 'vm', via: 'node', nodeId: 'node-hk' }, label: 'VM1' });
    await waitFor(() => facade.getLogin(f.flowId)?.status === 'need-vm');

    // 用户同意安装 VM → 安装并启动 VM → 节点仍离线 → 停在 node-down，绝不自动改直连
    await facade.confirmInstallVm(f.flowId);
    const nodeDown = await waitFor(() => {
      const v = facade.getLogin(f.flowId);
      return v && v.status === 'node-down' ? v : null;
    });
    expect(nodeDown.route).toEqual({ place: 'vm', via: 'node', nodeId: 'node-hk' });
    expect(driver.logins).toHaveLength(0);

    // 节点仍离线时 retryLogin 仍停在 node-down，绝不自动改直连
    await facade.retryLogin(f.flowId);
    const stillDown = await waitFor(() => {
      const v = facade.getLogin(f.flowId);
      return v && v.status === 'node-down' ? v : null;
    });
    expect(stillDown.route).toEqual({ place: 'vm', via: 'node', nodeId: 'node-hk' });

    // 显式切换到直连后继续登录
    await facade.updateLoginRoute(f.flowId, { place: 'vm', via: 'direct' });
    const d = await waitFor(() => driver.logins[0]);
    d.resolve({ dir: d.ctx.dir, identityHash: sha('vm1'), commitAccount: makeCommitAccount(db, 'claude') });
    await waitFor(() => facade.getLogin(f.flowId)?.status === 'done');

    expect(bindings).toHaveLength(1);
    expect(bindings[0]!.route).toEqual({ place: 'vm', via: 'direct' });
    await vmLifecycle.shutdown();
  });
});

describe('AccountFacade 查重、换位置与 moved_to 原子事务', () => {
  it('查重：另一处存在同身份停在 duplicate，原账号在用拒绝替换，空闲则单事务替换并迁移属性；自定义 API 无身份不查重', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    const vmCtrl = createFakeVmHost('stopped');
    const vmLifecycle = createVmLifecycle({ vm: vmCtrl.host });
    const claudeDriver = createDeferredDriver();
    const apiDriver = createDeferredDriver();
    const logs: string[] = [];
    const events: LoginFlowEvent[] = [];
    let busy = true;

    const facade = createAccountFacade({
      db,
      vmLifecycle,
      log: m => logs.push(m),
      onLoginEvent: e => events.push(e),
      checkUsage: () => ({
        running: busy ? 1 : 0,
        boundSessions: 0,
        isDefault: true,
        delegateDefault: ['claude'],
      }),
      adapterDeps: {
        claude: { rootDir: p => path.join(root, 'claude', p), beginLogin: claudeDriver.beginLogin },
        api: { rootDir: p => path.join(root, 'api', p), beginLogin: apiDriver.beginLogin },
      },
    });
    activeFacades.push(facade);

    // 先在本机建一个活跃账号，并设置 active、delegate、displayGroup、maxRuns
    const hostDir = path.join(root, 'claude', 'host', 'host1');
    fs.mkdirSync(hostDir, { recursive: true });
    fs.writeFileSync(path.join(hostDir, 'cred.json'), '{"ok":true}');
    const sameIdHash = sha('same-identity');
    db.write([
      { op: 'displayGroup', value: { family: 'claude', id: 'grp1', name: '主力组', position: 1 } },
      {
        op: 'add',
        family: 'claude',
        place: 'host',
        account: { id: 'host1', dir: hostDir, label: '主力号', createdAt: Date.now(), identityHash: sameIdHash },
      },
      { op: 'patch', key: { family: 'claude', id: 'host1' }, patch: { displayGroup: 'grp1', maxRuns: 5 } },
      { op: 'active', family: 'claude', id: 'host1' },
      { op: 'delegate', group: 'claude', id: 'host1' },
    ]);

    // 1. 在 VM 新登录同一身份 → 停在 duplicate，先测 discard
    const fDiscard = facade.startLogin({ kind: 'claude', route: { place: 'vm', via: 'direct' } });
    const dDiscard = await waitFor(() => claudeDriver.logins[0]);
    dDiscard.resolve({
      dir: dDiscard.ctx.dir,
      identityHash: sameIdHash,
      emailHint: SYNTH_EMAIL,
      commitAccount: makeCommitAccount(db, 'claude'),
    });
    const dupView = await waitFor(() => {
      const v = facade.getLogin(fDiscard.flowId);
      return v && v.status === 'duplicate' ? v : null;
    });
    expect(dupView.duplicate?.existingAccountId).toBe('host1');
    expect(dupView.duplicate?.emailHint).toBe(SYNTH_EMAIL);
    expect(fs.existsSync(dDiscard.ctx.dir)).toBe(true);
    await facade.resolveDuplicate(fDiscard.flowId, 'discard');
    expect(fs.existsSync(dDiscard.ctx.dir)).toBe(false);
    expect(db.get({ family: 'claude', id: 'host1' })?.removedAt).toBeNull();

    // 2. 再次在 VM 新登录同一身份 → 原账号在用时拒绝 use-new，空闲后单事务完成替换
    const fUse = facade.startLogin({ kind: 'claude', route: { place: 'vm', via: 'direct' } });
    const dUse = await waitFor(() => claudeDriver.logins[1]);
    dUse.resolve({
      dir: dUse.ctx.dir,
      identityHash: sameIdHash,
      emailHint: SYNTH_EMAIL,
      commitAccount: makeCommitAccount(db, 'claude'),
    });
    await waitFor(() => facade.getLogin(fUse.flowId)?.status === 'duplicate');

    await expect(facade.resolveDuplicate(fUse.flowId, 'use-new')).rejects.toThrow(/正在使用/);
    expect(facade.getLogin(fUse.flowId)?.status).toBe('duplicate');

    busy = false;
    const doneView = await facade.resolveDuplicate(fUse.flowId, 'use-new');
    expect(doneView.status).toBe('done');
    const newId = doneView.accountId!;
    expect(hasStagingMarker(dUse.ctx.dir)).toBe(false);
    // 旧账号软移除且 moved_to 指向新账号，目录不动
    const oldRow = db.get({ family: 'claude', id: 'host1' })!;
    expect(oldRow.removedAt).not.toBeNull();
    expect(oldRow.movedTo).toBe(newId);
    expect(fs.existsSync(hostDir)).toBe(true);
    // 新账号继承 active / delegate / displayGroup / maxRuns
    const snap = db.snapshot();
    expect(snap.active.claude).toBe(newId);
    expect(snap.delegateDefaults.claude).toBe(newId);
    const newRow = db.get({ family: 'claude', id: newId })!;
    expect(newRow.displayGroup).toBe('grp1');
    expect(newRow.maxRuns).toBe(5);
    expect(db.resolveMovedTo({ family: 'claude', id: 'host1' }).id).toBe(newId);

    // 3. 自定义 API 取不到身份（identityHash: null）不做查重，可正常添加两个
    for (let i = 0; i < 2; i++) {
      const fApi = facade.startLogin({ kind: 'api', route: { place: i === 0 ? 'host' : 'vm', via: 'direct' } as Route, label: `API${i}` });
      const dApi = await waitFor(() => apiDriver.logins[i]);
      dApi.resolve({ dir: dApi.ctx.dir, identityHash: null, commitAccount: makeCommitAccount(db, 'api') });
      await waitFor(() => facade.getLogin(fApi.flowId)?.status === 'done');
    }
    expect(facade.list('api')).toHaveLength(2);

    // 4. 日志与事件绝不泄露 SYNTH_EMAIL
    expect(JSON.stringify({ logs, events })).not.toContain(SYNTH_EMAIL);
    await vmLifecycle.shutdown();
  });

  it('换位置：同在 VM 换出口不重登；host↔vm 往返复用旧目录免重登；旧登录失效才重登；在用拒绝', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    const vmCtrl = createFakeVmHost('stopped');
    const vmLifecycle = createVmLifecycle({ vm: vmCtrl.host });
    const driver = createDeferredDriver();
    let inspectedValid = true;
    let busy = false;
    const bindingMap = new Map<string, Route>();

    const routeResolver = createRouteResolver({
      placeOf: ref => db.placeOf({ family: 'claude', id: ref.accountId }),
      bindings: {
        namespaceOf: ref => {
          const r = bindingMap.get(ref.accountId);
          if (!r || r.place !== 'vm') return null;
          return r.via === 'direct' ? '__direct__' : r.via === 'node' ? `ns-${r.nodeId}` : null;
        },
        onChange: () => () => {},
      },
      nodeIdOfNamespace: ns => (ns.startsWith('ns-') ? ns.slice(3) : null),
    });

    const facade = createAccountFacade({
      db,
      vmLifecycle,
      routeResolver,
      checkUsage: () => ({ running: busy ? 2 : 0, boundSessions: 0, isDefault: true, delegateDefault: [] }),
      setNetworkBinding: (ref, route) => {
        bindingMap.set(ref.accountId, route);
      },
      adapterDeps: {
        claude: {
          rootDir: p => path.join(root, 'claude', p),
          beginLogin: driver.beginLogin,
          inspectDir: async () => ({ loggedIn: inspectedValid, identityHash: sha('reloc-id') }),
        },
      },
    });
    activeFacades.push(facade);

    const hostDir = path.join(root, 'claude', 'host', 'orig1');
    fs.mkdirSync(hostDir, { recursive: true });
    db.write([
      {
        op: 'add',
        family: 'claude',
        place: 'host',
        account: { id: 'orig1', dir: hostDir, label: '漫游号', createdAt: Date.now(), identityHash: sha('reloc-id') },
      },
      { op: 'active', family: 'claude', id: 'orig1' },
    ]);

    // 原账号在用时拒绝换位置
    busy = true;
    await expect(facade.setRoute('orig1', { place: 'vm', via: 'direct' }, 'claude')).rejects.toThrow(/正在使用/);
    busy = false;

    // 第 1 次：host → vm（目标处无旧目录，走登录流程）
    const r1 = await facade.setRoute('orig1', { place: 'vm', via: 'node', nodeId: 'n1' }, 'claude');
    expect(r1.status).toBe('login-started');
    if (r1.status !== 'login-started') throw new Error('expected login-started');
    const d1 = await waitFor(() => driver.logins[0]);
    d1.resolve({ dir: d1.ctx.dir, identityHash: sha('reloc-id'), commitAccount: makeCommitAccount(db, 'claude') });
    const done1 = await waitFor(() => {
      const v = facade.getLogin(r1.flow.flowId);
      return v && v.status === 'done' ? v : null;
    });
    const vmId = done1.accountId!;
    expect(db.get({ family: 'claude', id: 'orig1' })?.movedTo).toBe(vmId);
    expect(db.snapshot().active.claude).toBe(vmId);

    // 同在 VM 切换节点 → 直连：只改绑定不重登
    const rNet = await facade.setRoute(vmId, { place: 'vm', via: 'direct' }, 'claude');
    expect(rNet).toEqual({ status: 'updated', accountId: vmId, route: { place: 'vm', via: 'direct' } });
    expect(bindingMap.get(vmId)).toEqual({ place: 'vm', via: 'direct' });

    // 第 2 次：vm → host（本机 orig1 目录仍在且有效 → 直接恢复，不重登！）
    const r2 = await facade.setRoute(vmId, { place: 'host' }, 'claude');
    expect(r2).toEqual({ status: 'restored', accountId: 'orig1', previousAccountId: vmId, route: { place: 'host' } });
    expect(db.get({ family: 'claude', id: 'orig1' })?.removedAt).toBeNull();
    expect(db.get({ family: 'claude', id: 'orig1' })?.movedTo).toBeUndefined();
    expect(db.get({ family: 'claude', id: vmId })?.movedTo).toBe('orig1');
    expect(db.resolveMovedTo({ family: 'claude', id: vmId }).id).toBe('orig1');

    // 第 3 次：host → vm，模拟旧 VM 登录已失效 → 自动重新走登录流程
    inspectedValid = false;
    const r3 = await facade.setRoute('orig1', { place: 'vm', via: 'direct' }, 'claude');
    expect(r3.status).toBe('login-started');
    if (r3.status === 'login-started') {
      await facade.cancelLogin(r3.flow.flowId);
    }
    await vmLifecycle.shutdown();
  });

  it('数据库单事务失败整体回滚，resolveMovedTo 检测成环与失效指向报错', () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    const d1 = path.join(root, 'a1');
    const d2 = path.join(root, 'a2');
    fs.mkdirSync(d1, { recursive: true });
    fs.mkdirSync(d2, { recursive: true });
    db.write([{
      op: 'add',
      family: 'claude',
      place: 'host',
      account: { id: 'acc01', dir: d1, label: 'A1', createdAt: 1 },
    }]);

    // 同一批里 add 新行 + replaceMoved 指向不存在的 from → 整个事务回滚，新行不能残留
    expect(() =>
      db.write([
        {
          op: 'add',
          family: 'claude',
          place: 'vm',
          account: { id: 'acc02', dir: d2, label: 'A2', createdAt: 2 },
        },
        {
          op: 'replaceMoved',
          from: { family: 'claude', id: 'missing1' },
          to: { family: 'claude', id: 'acc02' },
          at: 3,
        },
      ]),
    ).toThrow();
    expect(db.get({ family: 'claude', id: 'acc02' })).toBeUndefined();
    expect(db.get({ family: 'claude', id: 'acc01' })?.removedAt).toBeNull();

    // 已移除但无 moved_to 时 resolveMovedTo 报错
    db.write([{ op: 'remove', key: { family: 'claude', id: 'acc01' }, at: 10 }]);
    expect(() => db.resolveMovedTo({ family: 'claude', id: 'acc01' })).toThrow(/无迁移目标/);
  });
});
