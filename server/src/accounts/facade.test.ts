import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ACCOUNT_KINDS,
  ACCOUNT_KIND_FAMILY,
  type AccountFamily,
  type AccountKind,
  type AccountPlace,
  type AccountRef,
  type AccountUsage,
  type LoginFlowEvent,
  type Route,
} from '@cosyee/shared';
import { fault, type VmHost, type VmStatus } from '../engine/contract.js';
import { createVmLifecycle, type VmLease, type VmLifecycle } from '../vm/lifecycle.js';
import type { DefaultAdaptersDeps } from './adapters/index.js';
import {
  createAccountFacade,
  getLoginInProgressInfo,
  LoginInProgressFault,
  type AccountFacade,
  type AccountFacadeBaseDeps,
} from './facade.js';
import { AccountDatabase, type AccountChange } from './database.js';
import { cleanupStagingDirs, hasStagingMarker } from './loginStaging.js';
import { createRouteResolver, ROUTE_HOST_ONLY_ENGINES } from './route.js';
import type {
  AdapterLoginContext,
  AdapterLoginHandle,
  AdapterLoginOutcome,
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
  setInstallFail(fail: boolean): void;
  setNeedRestartAfterInstall(restart: boolean): void;
  ensureCalls: number;
  stopCalls: number;
}

function createFakeVmHost(initialState: VmStatus['state'] = 'stopped'): FakeVmController {
  let status: VmStatus = { kind: 'wsl2', state: initialState };
  let needInstall = initialState === 'missing';
  let installFail = false;
  let needRestartAfterInstall = false;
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
    setInstallFail(v) {
      installFail = v;
    },
    setNeedRestartAfterInstall(v) {
      needRestartAfterInstall = v;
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
          if (installFail) {
            ctrl.setStatus({ kind: 'wsl2', state: 'missing', needs: 'wsl' });
            throw new Error('模拟安装失败');
          }
          needInstall = false;
          if (needRestartAfterInstall) {
            ctrl.setStatus({ kind: 'wsl2', state: 'missing', needs: 'restart' });
            return;
          }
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

function createDeferredDriver(opts?: { hangCancel?: boolean; hangCleanup?: boolean }) {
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
      userCode: 'USER-1234',
      needsAuthCode: ctx.kind === 'agy',
    });
    return {
      done,
      submitCode(code: string) {
        entry.submittedCodes.push(code);
      },
      cancel(reason?: string) {
        entry.cancelled = true;
        if (opts?.hangCancel) {
          return new Promise<void>(() => {});
        }
        rej(new Error(reason ?? 'cancelled'));
      },
      cleanup() {
        entry.cleanedUp = true;
        if (opts?.hangCleanup) {
          return new Promise<void>(() => {});
        }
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

function makeCommitAccount(
  db: AccountDatabase,
  kind: AccountKind,
  opts?: {
    overrideReturnId?: string;
    onBeforeWrite?: (ctx: { id: string; dir: string }) => void;
    onAfterWrite?: (ctx: { id: string; dir: string }) => void;
  },
) {
  const family = ACCOUNT_KIND_FAMILY[kind];
  return (params: {
    id: string;
    dir: string;
    place: AccountPlace;
    label: string;
    identityHash: string | null;
    replaceFrom?: { family: typeof family; id: string };
    hideIdentity?: string;
  }) => {
    opts?.onBeforeWrite?.({ id: params.id, dir: params.dir });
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
        place: params.place,
        ...(api ? { api } : {}),
        account: {
          id: params.id,
          dir: params.dir,
          label: params.label,
          createdAt: now,
          ...(params.identityHash ? { identityHash: params.identityHash } : {}),
          ...(family === 'pi' ? { provider: 'openai', authType: 'oauth' as const } : {}),
        },
      },
    ];
    if (params.replaceFrom) {
      changes.push({
        op: 'replaceMoved',
        from: params.replaceFrom,
        to: { family, id: params.id },
        at: now,
        ...(params.hideIdentity ? { hideIdentity: params.hideIdentity } : {}),
      });
    }
    db.write(changes);
    opts?.onAfterWrite?.({ id: params.id, dir: params.dir });
    return opts?.overrideReturnId;
  };
}

function makeDefaultUsage(): AccountUsage {
  return { running: 0, boundSessions: 0, isDefault: false, delegateDefault: [] };
}

function createTrackedVmLifecycle(
  vm: VmHost,
  initialStatus?: VmStatus,
): VmLifecycle & { activeLeases(): number } {
  const inner = createVmLifecycle({ vm, ...(initialStatus ? { initialStatus } : {}) });
  const live = new Set<VmLease>();
  return {
    async acquire(use, opts) {
      const lease = await inner.acquire(use, opts);
      let released = false;
      const wrapped: VmLease = {
        release() {
          if (released) return;
          released = true;
          live.delete(wrapped);
          lease.release();
        },
      };
      live.add(wrapped);
      return wrapped;
    },
    status: () => inner.status(),
    onStatus: cb => inner.onStatus(cb),
    policy: () => inner.policy(),
    setPolicy: p => inner.setPolicy(p),
    start: () => inner.start(),
    stop: () => inner.stop(),
    shutdown: () => inner.shutdown(),
    activeLeases: () => live.size,
  };
}

function mergeDefined<T extends object>(base: T, patch?: Partial<T>): T {
  if (!patch) return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v !== undefined) {
      (out as Record<string, unknown>)[k] = v;
    }
  }
  return out;
}

function createDefaultRouteResolver(db: AccountDatabase, bindingsMap?: Map<string, Route>) {
  return createRouteResolver({
    placeOf: ref => {
      const fam = (ref.type === 'kirocli' ? 'claude' : ref.type) as AccountFamily;
      return db.placeOf({ family: fam, id: ref.accountId });
    },
    bindings: bindingsMap
      ? {
          namespaceOf: ref => {
            const r = bindingsMap.get(`${ref.type}:${ref.accountId}`);
            if (!r || r.place !== 'vm' || r.via === 'unset') return null;
            return r.via === 'direct' ? 'direct' : `ns:${r.nodeId}`;
          },
          onChange: () => () => {},
        }
      : undefined,
    nodeIdOfNamespace: nsId => (nsId.startsWith('ns:') ? nsId.slice(3) : null),
  });
}

function createBaseFacadeDeps(
  db: AccountDatabase,
  overrides: Partial<AccountFacadeBaseDeps> = {},
): AccountFacadeBaseDeps {
  const vmCtrl = createFakeVmHost('stopped');
  const defaultVm = createTrackedVmLifecycle(vmCtrl.host);
  return {
    db,
    routeResolver: overrides.routeResolver ?? createDefaultRouteResolver(db),
    vmLifecycle: overrides.vmLifecycle ?? defaultVm,
    checkUsage: overrides.checkUsage ?? makeDefaultUsage,
    onDelegateDefaultChanged: overrides.onDelegateDefaultChanged ?? (() => {}),
    purgeAccount: overrides.purgeAccount ?? (async () => {}),
    checkRoute: overrides.checkRoute ?? (route => {
      if (route.place === 'vm' && route.via === 'unset') {
        return { ok: false, code: 'unset', reason: '尚未选择虚拟机网络出口' };
      }
      return { ok: true };
    }),
    setNetworkBinding: overrides.setNetworkBinding ?? (() => {}),
    clearNetworkBinding: overrides.clearNetworkBinding ?? (() => {}),
    ...overrides,
  };
}

function createFullAdapterDeps(
  root: string,
  db: AccountDatabase,
  overrides: {
    [K in keyof DefaultAdaptersDeps]?: Partial<DefaultAdaptersDeps[K]>;
  } = {},
): DefaultAdaptersDeps {
  const baseFor = (kind: AccountKind) => {
    const family = ACCOUNT_KIND_FAMILY[kind];
    return {
      rootDir: (place: AccountPlace) => path.join(root, kind, place),
      inspectDir: async () => ({ loggedIn: false, identityHash: null }),
      beginLogin: async () => {
        throw new Error(`unexpected beginLogin for ${kind}`);
      },
      remove: (accountId: string) => {
        db.write([{ op: 'remove', key: { family, id: accountId }, at: Date.now() }]);
      },
      setActive: (accountId: string | null) => {
        db.write([{ op: 'active', family, id: accountId }]);
      },
      setLabel: (accountId: string, label: string) => {
        db.write([{ op: 'patch', key: { family, id: accountId }, patch: { label } }]);
      },
      test: async () => ({ ok: true, model: 'test-model', ms: 10 }),
      models: async () => [],
    };
  };

  return {
    claude: mergeDefined(
      {
        ...baseFor('claude'),
        defaultAccountDir: () => path.join(root, 'claude', 'default-home'),
        fetchRawQuota: async accountId => ({ kind: 'claude', accountId, sampledAt: Date.now(), raw: {} }),
        resetProbe: () => ({ ok: true }),
      },
      overrides.claude,
    ),
    api: mergeDefined(
      {
        ...baseFor('api'),
        updateModelMap: () => ({ ok: true }),
      },
      overrides.api,
    ),
    kiro: mergeDefined(
      {
        ...baseFor('kiro'),
        fetchRawQuota: async accountId => ({ kind: 'kiro', accountId, sampledAt: Date.now(), raw: {} }),
        serviceStatus: () => ({ running: false }),
        serviceStart: () => ({ running: true }),
        serviceStop: () => ({ running: false }),
      },
      overrides.kiro,
    ),
    agy: mergeDefined(
      {
        ...baseFor('agy'),
        fetchRawQuota: async accountId => ({ kind: 'agy', accountId, sampledAt: Date.now(), raw: {} }),
        resetProbe: () => ({ ok: true }),
      },
      overrides.agy,
    ),
    codex: mergeDefined(
      {
        ...baseFor('codex'),
        defaultAccountDir: () => path.join(root, 'codex', 'default-home'),
        fetchRawQuota: async accountId => ({ kind: 'codex', accountId, sampledAt: Date.now(), raw: {} }),
        resetProbe: () => ({ ok: true }),
      },
      overrides.codex,
    ),
    pi: mergeDefined(
      {
        ...baseFor('pi'),
        manageModels: () => ({ ok: true }),
      },
      overrides.pi,
    ),
    codebuddy: mergeDefined(
      {
        ...baseFor('codebuddy'),
        fetchRawQuota: async accountId => ({ kind: 'codebuddy', accountId, sampledAt: Date.now(), raw: {} }),
        createMain: () => ({ ok: true }),
      },
      overrides.codebuddy,
    ),
    dsh: mergeDefined(
      {
        ...baseFor('dsh'),
        fetchRawQuota: async accountId => ({ kind: 'dsh', accountId, sampledAt: Date.now(), raw: {} }),
      },
      overrides.dsh,
    ),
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

describe('AccountFacade 能力契约、必填依赖与委托语义（A2/A3/A11/B1/B5）', () => {
  it('B1/B5：capabilities 完整暴露各类型登录方式与字段、canMoveLocalDefault、ROUTE_HOST_ONLY_ENGINES 与强类型 runAction', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    const resetSpy = vi.fn().mockReturnValue({ cleared: true });
    const modelMapSpy = vi.fn().mockReturnValue({ updated: true });
    const rawQuotaSpy = vi.fn().mockResolvedValue({
      kind: 'claude',
      accountId: 'acc1',
      sampledAt: 123456,
      raw: { utilization: 0.42 },
    });

    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: { resetProbe: resetSpy, fetchRawQuota: rawQuotaSpy },
        api: { updateModelMap: modelMapSpy },
      }),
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
    // B1：各类型登录方式与结构化字段与七个管理器代码一致
    expect(caps.claude.loginMethods.map(m => m.id)).toEqual(['oauth']);
    expect(caps.api.loginMethods.map(m => m.id)).toEqual(['apiKey']);
    expect(caps.api.loginMethods[0]!.fields.map(f => f.name)).toContain('apiKey');
    expect(caps.kiro.loginMethods.map(m => m.id)).toEqual([
      'google', 'github', 'builderId', 'idc', 'kiroIde', 'kiroCli', 'apiKey',
    ]);
    expect(caps.kiro.loginMethods.find(m => m.id === 'idc')!.fields.filter(f => f.required).map(f => f.name)).toEqual([
      'startUrl', 'region',
    ]);
    expect(caps.kiro.loginMethods.find(m => m.id === 'kiroIde')!.places).toEqual(['host']);
    expect(caps.agy.loginMethods.map(m => m.id)).toEqual(['oauth']);
    expect(caps.agy.needsAuthCode).toBe(true);
    expect(caps.codex.loginMethods.map(m => m.id)).toEqual(['chatgpt', 'deviceAuth', 'apiKey']);
    expect(caps.pi.loginMethods.map(m => m.id)).toEqual(['oauth', 'apiKey', 'custom']);
    expect(caps.codebuddy.loginMethods.map(m => m.id)).toEqual(['browser', 'importLocal']);
    expect(caps.dsh.loginMethods.map(m => m.id)).toEqual(['account', 'apiKey']);

    // A4：仅 claude 与 codex 支持本机默认账号换位置
    expect(caps.claude.canMoveLocalDefault).toBe(true);
    expect(caps.codex.canMoveLocalDefault).toBe(true);
    for (const k of ['api', 'kiro', 'agy', 'pi', 'codebuddy', 'dsh'] as const) {
      expect(caps[k].canMoveLocalDefault).toBe(false);
    }

    const accDir = path.join(root, 'claude', 'host', 'acc1');
    const apiDir = path.join(root, 'api', 'host', 'api1');
    fs.mkdirSync(accDir, { recursive: true });
    fs.mkdirSync(apiDir, { recursive: true });
    db.write([
      { op: 'add', family: 'claude', place: 'host', account: { id: 'acc1', dir: accDir, label: 'Test1', createdAt: 1 } },
      { op: 'add', family: 'claude', place: 'host', api: { kind: 'api', authType: 'apiKey' }, account: { id: 'api1', dir: apiDir, label: 'API1', createdAt: 2 } },
    ]);

    await expect(facade.runAction('acc1', 'reset-probe', { kind: 'claude' })).resolves.toEqual({ cleared: true });
    expect(resetSpy).toHaveBeenCalledWith('acc1');
    await expect(
      facade.runAction('api1', 'model-map', { kind: 'api', payload: { models: { fallback: 'm1' }, tag: 'team' } }),
    ).resolves.toEqual({ updated: true });
    expect(modelMapSpy).toHaveBeenCalledWith('api1', { models: { fallback: 'm1' }, tag: 'team' });
    await expect(
      facade.runAction('acc1', 'service-status', { kind: 'claude' }),
    ).rejects.toThrow(/未声明动作/);

    const quota = await facade.fetchRawQuota('acc1', { kind: 'claude', refresh: true });
    expect(quota.raw).toEqual({ utilization: 0.42 });
  });

  it('A2：boundSessions > 0 不阻止移除与换位置（仍在 usage 返回），running > 0 才阻止', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    let running = 0;
    const boundSessions = 3;
    const removeSpy = vi.fn((id: string) => {
      db.write([{ op: 'remove', key: { family: 'claude', id }, at: Date.now() }]);
    });

    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db, {
        checkUsage: () => ({ running, boundSessions, isDefault: false, delegateDefault: [] }),
      }),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: { remove: removeSpy },
      }),
    });
    activeFacades.push(facade);

    const accDir = path.join(root, 'claude', 'host', 'acc1');
    fs.mkdirSync(accDir, { recursive: true });
    db.write([{ op: 'add', family: 'claude', place: 'host', account: { id: 'acc1', dir: accDir, label: 'Bound', createdAt: 1 } }]);

    // boundSessions = 3 且 running = 0 → 允许移除，usage 保留 boundSessions
    const previewOk = facade.previewRemove('acc1', 'claude');
    expect(previewOk.canRemove).toBe(true);
    expect(previewOk.reasons).toEqual([]);
    expect(previewOk.usage.boundSessions).toBe(3);

    // running = 1 → 拒绝移除与换位置
    running = 1;
    const previewBusy = facade.previewRemove('acc1', 'claude');
    expect(previewBusy.canRemove).toBe(false);
    await expect(facade.remove('acc1', 'claude')).rejects.toThrow(/正在使用/);
    await expect(facade.setRoute('acc1', { place: 'vm', via: 'direct' }, 'claude')).rejects.toThrow(/正在使用/);

    // running = 0 且 boundSessions = 3 → 可以正常移除
    running = 0;
    await facade.remove('acc1', 'claude');
    expect(removeSpy).toHaveBeenCalledWith('acc1');
  });

  it('A3：remove/setActive/setLabel 委托给适配器，setDisabled 拦截默认账号停用并触发委派变更回调', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    const removeSpy = vi.fn();
    const setActiveSpy = vi.fn();
    const setLabelSpy = vi.fn((id: string, label: string) => {
      db.write([{ op: 'patch', key: { family: 'claude', id }, patch: { label } }]);
    });
    const delegateChanged: AccountFamily[] = [];
    let isDefaultAcc = true;

    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db, {
        checkUsage: () => ({ running: 0, boundSessions: 0, isDefault: isDefaultAcc, delegateDefault: [] }),
        onDelegateDefaultChanged: family => delegateChanged.push(family),
      }),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: { remove: removeSpy, setActive: setActiveSpy, setLabel: setLabelSpy },
      }),
    });
    activeFacades.push(facade);

    const accDir = path.join(root, 'claude', 'host', 'acc1');
    fs.mkdirSync(accDir, { recursive: true });
    db.write([{ op: 'add', family: 'claude', place: 'host', account: { id: 'acc1', dir: accDir, label: 'Old', createdAt: 1 } }]);

    // setActive / setLabel / remove 均走适配器，不绕过写库
    await facade.setActive('claude', 'acc1');
    expect(setActiveSpy).toHaveBeenCalledWith('acc1');
    expect(db.snapshot().active.claude).toBeNull(); // 证明门面未绕过适配器直接写库

    const labeled = await facade.setLabel('acc1', 'NewName', 'claude');
    expect(setLabelSpy).toHaveBeenCalledWith('acc1', 'NewName');
    expect(labeled.label).toBe('NewName');

    // 当前默认账号禁止停用
    expect(() => facade.setDisabled('acc1', true, 'claude')).toThrow(/当前账号/);
    expect(delegateChanged).toEqual([]);

    // 非默认账号允许停用，且触发 onDelegateDefaultChanged
    isDefaultAcc = false;
    const disabledView = facade.setDisabled('acc1', true, 'claude');
    expect(disabledView.disabled).toBe(true);
    expect(delegateChanged).toEqual(['claude']);

    await facade.remove('acc1', 'claude');
    expect(removeSpy).toHaveBeenCalledWith('acc1');
    expect(db.get({ family: 'claude', id: 'acc1' })?.removedAt).toBeNull(); // 证明门面未绕过适配器直接写库
  });
});

describe('AccountFacade 七类+API 五种结局与并发/脱敏（B2/B3）', () => {
  it('全部八种对外类型分别通过成功、失败、取消、超时、崩溃重启清理验证（断言行数/目录/占用/标记）', async () => {
    const root = createTempDir();
    tempRoots.push(root);

    for (const kind of ACCOUNT_KINDS) {
      const db = createMemoryDb();
      openDbs.push(db);
      const vmCtrl = createFakeVmHost('stopped');
      const vmLifecycle = createTrackedVmLifecycle(vmCtrl.host);
      const driver = createDeferredDriver();
      const family = ACCOUNT_KIND_FAMILY[kind];
      const hostRoot = path.join(root, kind, 'host');

      const facade = createAccountFacade({
        ...createBaseFacadeDeps(db, {
          vmLifecycle,
          loginTimeoutMs: 120,
        }),
        adapterDeps: createFullAdapterDeps(root, db, {
          [kind]: { beginLogin: driver.beginLogin },
        }),
      });
      activeFacades.push(facade);

      const initialCount = db.snapshot().accounts.length;

      // 1. 成功
      const fOk = facade.startLogin({ kind, route: { place: 'host' }, label: `${kind}-ok` });
      const dOk = await waitFor(() => driver.logins[0]);
      expect(hasStagingMarker(dOk.ctx.dir)).toBe(true);
      expect(db.snapshot().accounts.length).toBe(initialCount);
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
      expect(vmLifecycle.activeLeases()).toBe(0);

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
      expect(vmLifecycle.activeLeases()).toBe(0);

      // 3. 取消
      const fCancel = facade.startLogin({ kind, route: { place: 'host' }, label: `${kind}-cancel` });
      const dCancel = await waitFor(() => driver.logins[2]);
      await facade.cancelLogin(fCancel.flowId, '用户取消');
      expect(facade.getLogin(fCancel.flowId)?.status).toBe('failed');
      expect(db.snapshot().accounts.length).toBe(initialCount + 1);
      expect(fs.existsSync(dCancel.ctx.dir)).toBe(false);
      expect(dCancel.cancelled).toBe(true);
      expect(vmLifecycle.activeLeases()).toBe(0);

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
      expect(vmLifecycle.activeLeases()).toBe(0);

      // 5. 崩溃重启清理
      const fCrash = facade.startLogin({ kind, route: { place: 'host' }, label: `${kind}-crash` });
      const dCrash = await waitFor(() => driver.logins[4]);
      const crashedDir = dCrash.ctx.dir;
      expect(fs.existsSync(crashedDir)).toBe(true);
      expect(hasStagingMarker(crashedDir)).toBe(true);
      const cleaned = cleanupStagingDirs({ roots: [hostRoot], family, db });
      expect(cleaned.cleaned).toContain(path.basename(crashedDir));
      expect(fs.existsSync(crashedDir)).toBe(false);
      expect(db.snapshot().accounts.length).toBe(initialCount + 1);
      await facade.cancelLogin(fCrash.flowId);
      expect(vmLifecycle.activeLeases()).toBe(0);

      await vmLifecycle.shutdown();
    }
  });

  it('B2/B3：listLogins 返回脱敏摘要不含敏感字段、getLogin 返回完整视图、commitAccount 可覆盖最终账号 ID', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    const logs: string[] = [];
    const events: LoginFlowEvent[] = [];
    const claudeDriver = createDeferredDriver();
    const agyDriver = createDeferredDriver();

    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db, {
        log: msg => logs.push(msg),
        onLoginEvent: ev => events.push(ev),
      }),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: { beginLogin: claudeDriver.beginLogin },
        agy: { beginLogin: agyDriver.beginLogin },
      }),
    });
    activeFacades.push(facade);

    const f1 = facade.startLogin({ kind: 'claude', route: { place: 'host' }, label: 'C1', apiKey: SYNTH_API_KEY });
    const f2 = facade.startLogin({ kind: 'agy', route: { place: 'host' }, label: 'A1' });

    const d1 = await waitFor(() => claudeDriver.logins[0]);
    const d2 = await waitFor(() => agyDriver.logins[0]);

    // B3：listLogins 不含 url / userCode / prompt / emailHint
    const summaries = facade.listLogins();
    expect(summaries.map(x => x.flowId).sort()).toEqual([f1.flowId, f2.flowId].sort());
    const summaryJson = JSON.stringify(summaries);
    expect(summaryJson).not.toContain(SYNTH_URL);
    expect(summaryJson).not.toContain('USER-1234');
    expect('waiting' in summaries[0]!).toBe(false);
    expect('duplicate' in summaries[0]!).toBe(false);

    // getLogin 返回完整视图
    expect(facade.getLogin(f2.flowId)?.waiting?.url).toBe(SYNTH_URL);

    await facade.submitLoginCode(f2.flowId, SYNTH_CODE);
    expect(d2.submittedCodes).toEqual([SYNTH_CODE]);

    // B2：commitAccount 返回合并后的账号 ID 时，done.accountId 以返回值为准
    d1.resolve({
      dir: d1.ctx.dir,
      identityHash: sha('c1'),
      emailHint: SYNTH_EMAIL,
      commitAccount: makeCommitAccount(db, 'claude', { overrideReturnId: 'merged-id-01' }),
    });
    d2.resolve({
      dir: d2.ctx.dir,
      identityHash: sha('a1'),
      emailHint: SYNTH_EMAIL,
      commitAccount: makeCommitAccount(db, 'agy'),
    });

    const done1 = await waitFor(() => {
      const v = facade.getLogin(f1.flowId);
      return v && v.status === 'done' ? v : null;
    });
    expect(done1.accountId).toBe('merged-id-01');
    await waitFor(() => facade.getLogin(f2.flowId)?.status === 'done');

    const serialized = JSON.stringify({ logs, events });
    expect(serialized).not.toContain(SYNTH_EMAIL);
    expect(serialized).not.toContain(SYNTH_CODE);
    expect(serialized).not.toContain(SYNTH_API_KEY);
    expect(serialized).not.toContain(SYNTH_URL);
  });
});

describe('AccountFacade 返工重点场景（A4/A5/A6/A7/A8/A9/A10）', () => {
  it('A4/B4：本机默认账号可换到虚拟机（隐藏并记 moved_to）且可换回本机恢复；不支持类型立即拒绝', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    const vmCtrl = createFakeVmHost('stopped');
    const vmLifecycle = createTrackedVmLifecycle(vmCtrl.host);
    const driver = createDeferredDriver();
    const sameHash = sha('local-default-identity');

    // 给 claude 本机默认账号补上 identityHash 与 displayGroup
    db.write([
      { op: 'displayGroup', value: { family: 'claude', id: 'grp1', name: '主力', position: 1 } },
      { op: 'patch', key: { family: 'claude', id: 'default' }, patch: { identityHash: sameHash, displayGroup: 'grp1', maxRuns: 4 } },
      { op: 'delegate', group: 'claude', id: 'default' },
    ]);

    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db, { vmLifecycle }),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: {
          beginLogin: driver.beginLogin,
          inspectDir: async () => ({ loggedIn: true, identityHash: sameHash }),
        },
      }),
    });
    activeFacades.push(facade);

    // 1. 本机 default → VM：走登录并单事务隐藏 default、迁移 active/delegate/displayGroup/maxRuns
    const res1 = await facade.setRoute('default', { place: 'vm', via: 'direct' }, 'claude');
    expect(res1.status).toBe('login-started');
    if (res1.status !== 'login-started') throw new Error('expected login-started');
    const d1 = await waitFor(() => driver.logins[0]);
    d1.resolve({ dir: d1.ctx.dir, identityHash: sameHash, commitAccount: makeCommitAccount(db, 'claude') });
    const done1 = await waitFor(() => {
      const v = facade.getLogin(res1.flow.flowId);
      return v && v.status === 'done' ? v : null;
    });
    const vmId = done1.accountId!;

    const hiddenDefault = db.get({ family: 'claude', id: 'default' })!;
    expect(hiddenDefault.removedAt).toBeNull();
    expect(hiddenDefault.hiddenIdentity).toBe(sameHash);
    expect(hiddenDefault.movedTo).toBe(vmId);
    expect(db.snapshot().active.claude).toBe(vmId);
    expect(db.snapshot().delegateDefaults.claude).toBe(vmId);
    expect(db.get({ family: 'claude', id: vmId })?.displayGroup).toBe('grp1');
    expect(db.get({ family: 'claude', id: vmId })?.maxRuns).toBe(4);
    expect(db.resolveMovedTo({ family: 'claude', id: 'default' }).id).toBe(vmId);
    // 隐藏的 default 不再出现在 list()
    expect(facade.list('claude').map(a => a.id)).toEqual([vmId]);

    // 2. VM → host：命中隐藏的同身份 default，直接恢复且迁回 active（隐式 null）
    const res2 = await facade.setRoute(vmId, { place: 'host' }, 'claude');
    expect(res2).toEqual({ status: 'restored', accountId: 'default', previousAccountId: vmId, route: { place: 'host' } });
    const restoredDefault = db.get({ family: 'claude', id: 'default' })!;
    expect(restoredDefault.hiddenIdentity).toBeUndefined();
    expect(restoredDefault.movedTo).toBeUndefined();
    expect(db.snapshot().active.claude).toBeNull();
    expect(db.snapshot().delegateDefaults.claude).toBe('default');
    expect(db.resolveMovedTo({ family: 'claude', id: vmId }).id).toBe('default');

    await vmLifecycle.shutdown();
  });

  it('A5：旧账号 place 为空时 setRoute(..., host) 会把 place=host 写入数据库', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db),
      adapterDeps: createFullAdapterDeps(root, db),
    });
    activeFacades.push(facade);

    const accDir = path.join(root, 'claude', 'host', 'legacy1');
    fs.mkdirSync(accDir, { recursive: true });
    db.write([{ op: 'add', family: 'claude', account: { id: 'legacy1', dir: accDir, label: 'Legacy', createdAt: 1 } }]);
    expect(db.placeOf({ family: 'claude', id: 'legacy1' })).toBeNull();

    const res = await facade.setRoute('legacy1', { place: 'host' }, 'claude');
    expect(res).toEqual({ status: 'updated', accountId: 'legacy1', route: { place: 'host' } });
    expect(db.placeOf({ family: 'claude', id: 'legacy1' })).toBe('host');
  });

  it('A6：重登遇 node-down 后重试或同位置换出口仍沿用原目录，跨位置改出口被拒绝', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    const vmCtrl = createFakeVmHost('stopped');
    const vmLifecycle = createTrackedVmLifecycle(vmCtrl.host);
    const driver = createDeferredDriver();
    let nodeOnline = false;

    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db, {
        vmLifecycle,
        checkRoute: route => {
          if (route.place === 'vm' && route.via === 'node' && !nodeOnline) {
            return { ok: false, code: 'node-down', reason: '节点离线' };
          }
          return { ok: true };
        },
      }),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: { beginLogin: driver.beginLogin },
      }),
    });
    activeFacades.push(facade);

    const vmAccDir = path.join(root, 'claude', 'vm', 'vmacc1');
    fs.mkdirSync(vmAccDir, { recursive: true });
    db.write([{ op: 'add', family: 'claude', place: 'vm', account: { id: 'vmacc1', dir: vmAccDir, label: 'VM', createdAt: 1 } }]);

    const flow = facade.startLogin({
      kind: 'claude',
      accountId: 'vmacc1',
      route: { place: 'vm', via: 'node', nodeId: 'n1' },
    });
    await waitFor(() => facade.getLogin(flow.flowId)?.status === 'node-down');

    // 重登不允许把 place 从 vm 改成 host
    await expect(facade.updateLoginRoute(flow.flowId, { place: 'host' })).rejects.toThrow(/跨位置/);

    // 同在 VM 改用直连后继续重登，仍传入原目录 vmAccDir
    await facade.updateLoginRoute(flow.flowId, { place: 'vm', via: 'direct' });
    const d = await waitFor(() => driver.logins[0]);
    expect(d.ctx.dir).toBe(vmAccDir);
    expect(d.ctx.accountId).toBe('vmacc1');
    await facade.cancelLogin(flow.flowId);
    await vmLifecycle.shutdown();
  });

  it('A7：VM 提交先写网络绑定再写库（绑定失败不写库）；写库后删暂存标记失败只记 warning 且保持 done', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    const vmCtrl = createFakeVmHost('stopped');
    const vmLifecycle = createTrackedVmLifecycle(vmCtrl.host);
    const driver = createDeferredDriver();
    const order: string[] = [];
    let failBinding = true;

    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db, {
        vmLifecycle,
        setNetworkBinding: async () => {
          order.push('binding');
          if (failBinding) throw new Error('网络绑定写入失败');
        },
      }),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: { beginLogin: driver.beginLogin },
      }),
    });
    activeFacades.push(facade);

    const initialCount = db.snapshot().accounts.length;

    // 1. 网络绑定失败 → 数据库绝不写入，流程失败并删暂存目录
    const f1 = facade.startLogin({ kind: 'claude', route: { place: 'vm', via: 'direct' }, label: 'FailBind' });
    const d1 = await waitFor(() => driver.logins[0]);
    d1.resolve({
      dir: d1.ctx.dir,
      identityHash: sha('a7-1'),
      commitAccount: makeCommitAccount(db, 'claude', { onBeforeWrite: () => order.push('db') }),
    });
    await waitFor(() => facade.getLogin(f1.flowId)?.status === 'failed');
    expect(order).toEqual(['binding']);
    expect(db.snapshot().accounts.length).toBe(initialCount);
    expect(fs.existsSync(d1.ctx.dir)).toBe(false);

    // 2. 网络绑定成功 → 先 binding 后 db；写库后若删暂存标记失败，保持 done + warning
    order.length = 0;
    failBinding = false;
    const f2 = facade.startLogin({ kind: 'claude', route: { place: 'vm', via: 'direct' }, label: 'WarnMarker' });
    const d2 = await waitFor(() => driver.logins[1]);
    const unlinkSpy = vi.spyOn(fs, 'unlinkSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('EPERM: marker locked'), { code: 'EPERM' });
    });
    try {
      d2.resolve({
        dir: d2.ctx.dir,
        identityHash: sha('a7-2'),
        commitAccount: makeCommitAccount(db, 'claude', {
          onBeforeWrite: () => order.push('db'),
        }),
      });
      const done2 = await waitFor(() => {
        const v = facade.getLogin(f2.flowId);
        return v && v.status === 'done' ? v : null;
      });
      expect(order).toEqual(['binding', 'db']);
      expect(done2.warning).toBeTruthy();
      expect(db.snapshot().accounts.length).toBe(initialCount + 1);
      expect(fs.existsSync(d2.ctx.dir)).toBe(true);
    } finally {
      unlinkSpy.mockRestore();
    }
    await vmLifecycle.shutdown();
  });

  it('A8：进入提交后取消/超时不破坏已提交状态，终态只发射一次，并发 resolveDuplicate 共用提交', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    const vmCtrl = createFakeVmHost('stopped');
    const vmLifecycle = createTrackedVmLifecycle(vmCtrl.host);
    const driver = createDeferredDriver();
    const events: LoginFlowEvent[] = [];
    let releaseBinding!: () => void;
    let bindingCalls = 0;

    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db, {
        vmLifecycle,
        loginTimeoutMs: 120,
        onLoginEvent: ev => events.push(ev),
        setNetworkBinding: () => {
          bindingCalls += 1;
          return new Promise<void>(resolve => {
            releaseBinding = resolve;
          });
        },
      }),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: { beginLogin: driver.beginLogin },
      }),
    });
    activeFacades.push(facade);

    // 1. 提交中遭遇并发 cancelLogin → 等待提交完成后返回 done，且 done 只触发一次
    const f1 = facade.startLogin({ kind: 'claude', route: { place: 'vm', via: 'direct' }, label: 'Race1' });
    const d1 = await waitFor(() => driver.logins[0]);
    d1.resolve({ dir: d1.ctx.dir, identityHash: sha('race1'), commitAccount: makeCommitAccount(db, 'claude') });
    await waitFor(() => bindingCalls === 1);

    const cancelPromise = facade.cancelLogin(f1.flowId, '晚到的取消');
    // 给未加提交锁的错误实现足够时间抢先进入 failed 并删目录
    await new Promise(r => setTimeout(r, 30));
    expect(facade.getLogin(f1.flowId)?.status).not.toBe('failed');
    releaseBinding();
    const cancelRes = await cancelPromise;
    expect(cancelRes.status).toBe('done');
    const terminalEvents1 = events.filter(e => e.flowId === f1.flowId && (e.status === 'done' || e.status === 'failed'));
    expect(terminalEvents1.map(e => e.status)).toEqual(['done']);

    // 2. duplicate 并发两次 resolveDuplicate('use-new') → 只写一次库，两次都返回 done
    const hostDir = path.join(root, 'claude', 'host', 'duporig1');
    fs.mkdirSync(hostDir, { recursive: true });
    const dupHash = sha('dup-race');
    db.write([{ op: 'add', family: 'claude', place: 'host', account: { id: 'duporig1', dir: hostDir, label: 'Orig', createdAt: 1, identityHash: dupHash } }]);

    const f2 = facade.startLogin({ kind: 'claude', route: { place: 'vm', via: 'direct' }, label: 'Race2' });
    const d2 = await waitFor(() => driver.logins[1]);
    let commitCount = 0;
    d2.resolve({
      dir: d2.ctx.dir,
      identityHash: dupHash,
      commitAccount: makeCommitAccount(db, 'claude', { onBeforeWrite: () => { commitCount += 1; } }),
    });
    await waitFor(() => facade.getLogin(f2.flowId)?.status === 'duplicate');

    const p1 = facade.resolveDuplicate(f2.flowId, 'use-new');
    const p2 = facade.resolveDuplicate(f2.flowId, 'use-new');
    await waitFor(() => bindingCalls === 2);
    releaseBinding();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe('done');
    expect(r2.status).toBe('done');
    expect(commitCount).toBe(1);
    await vmLifecycle.shutdown();
  });

  it('A9：cancel/cleanup 超时不卡死，释放 VM 占用并保留带标记暂存目录留待启动清理', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    const vmCtrl = createFakeVmHost('stopped');
    const vmLifecycle = createTrackedVmLifecycle(vmCtrl.host);
    const hangDriver = createDeferredDriver({ hangCancel: true });

    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db, {
        vmLifecycle,
        cleanupTimeoutMs: 60,
      }),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: { beginLogin: hangDriver.beginLogin },
      }),
    });
    activeFacades.push(facade);

    const f = facade.startLogin({ kind: 'claude', route: { place: 'vm', via: 'direct' }, label: 'Hang' });
    const d = await waitFor(() => hangDriver.logins[0]);
    expect(vmLifecycle.activeLeases()).toBe(1);

    const startedAt = Date.now();
    const res = await facade.cancelLogin(f.flowId);
    const elapsed = Date.now() - startedAt;

    expect(res.status).toBe('failed');
    expect(elapsed).toBeLessThan(1500);
    // 虚拟机占用已释放
    expect(vmLifecycle.activeLeases()).toBe(0);
    // 确认不了进程已退出，保留带标记目录留待下次启动清理
    expect(fs.existsSync(d.ctx.dir)).toBe(true);
    expect(hasStagingMarker(d.ctx.dir)).toBe(true);
    expect(facade.activeStagingDirs().has(d.ctx.dir)).toBe(false);
    await vmLifecycle.shutdown();
  });

  it('A10：进入 need-vm / install-failed / restart / node-down / duplicate 时均立即释放 VM 占用，重试时重新申请', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    const vmCtrl = createFakeVmHost('missing');
    vmCtrl.setInstallFail(true);
    const vmLifecycle = createTrackedVmLifecycle(vmCtrl.host, { kind: 'wsl2', state: 'missing', needs: 'wsl' });
    const driver = createDeferredDriver();
    let nodeOnline = false;

    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db, {
        vmLifecycle,
        checkRoute: route => {
          if (route.place === 'vm' && route.via === 'node' && !nodeOnline) {
            return { ok: false, code: 'node-down', reason: '节点离线' };
          }
          return { ok: true };
        },
      }),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: { beginLogin: driver.beginLogin },
      }),
    });
    activeFacades.push(facade);

    // 1. need-vm → 释放（0 占用）
    const f = facade.startLogin({ kind: 'claude', route: { place: 'vm', via: 'node', nodeId: 'n1' }, label: 'LeaseTest' });
    await waitFor(() => facade.getLogin(f.flowId)?.status === 'need-vm');
    expect(vmLifecycle.activeLeases()).toBe(0);

    // 2. install-failed → 0 占用
    await facade.confirmInstallVm(f.flowId);
    await waitFor(() => facade.getLogin(f.flowId)?.status === 'install-failed');
    expect(vmLifecycle.activeLeases()).toBe(0);

    // 3. 安装成功但节点离线 → node-down 时立即释放占用（0 占用）
    vmCtrl.setInstallFail(false);
    await facade.confirmInstallVm(f.flowId);
    await waitFor(() => facade.getLogin(f.flowId)?.status === 'node-down');
    expect(vmLifecycle.activeLeases()).toBe(0);

    // 4. 节点恢复后 retryLogin → 重新申请占用，登录中持有 1 个占用
    nodeOnline = true;
    await facade.retryLogin(f.flowId);
    const d = await waitFor(() => driver.logins[0]);
    expect(vmLifecycle.activeLeases()).toBe(1);

    // 5. duplicate 时释放占用（0 占用）
    const hostDir = path.join(root, 'claude', 'host', 'host01');
    fs.mkdirSync(hostDir, { recursive: true });
    const dupHash = sha('a10-dup');
    db.write([{ op: 'add', family: 'claude', place: 'host', account: { id: 'host01', dir: hostDir, label: 'H1', createdAt: 1, identityHash: dupHash } }]);
    d.resolve({ dir: d.ctx.dir, identityHash: dupHash, commitAccount: makeCommitAccount(db, 'claude') });
    await waitFor(() => facade.getLogin(f.flowId)?.status === 'duplicate');
    expect(vmLifecycle.activeLeases()).toBe(0);

    await facade.resolveDuplicate(f.flowId, 'discard');
    expect(vmLifecycle.activeLeases()).toBe(0);

    // 6. restart 状态也保持 0 占用
    vmCtrl.setNeedInstall(true);
    vmCtrl.setNeedRestartAfterInstall(true);
    const fRestart = facade.startLogin({ kind: 'claude', route: { place: 'vm', via: 'direct' }, label: 'RestartTest' });
    await waitFor(() => facade.getLogin(fRestart.flowId)?.status === 'need-vm');
    await facade.confirmInstallVm(fRestart.flowId);
    await waitFor(() => facade.getLogin(fRestart.flowId)?.status === 'restart');
    expect(vmLifecycle.activeLeases()).toBe(0);
    await facade.cancelLogin(fRestart.flowId);

    await vmLifecycle.shutdown();
  });
});

describe('AccountFacade 数据库事务回滚与 moved_to 成环检测', () => {
  it('单事务失败整体回滚，resolveMovedTo 检测成环与失效指向报错', () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    const d1 = path.join(root, 'a1');
    const d2 = path.join(root, 'a2');
    fs.mkdirSync(d1, { recursive: true });
    fs.mkdirSync(d2, { recursive: true });
    db.write([{ op: 'add', family: 'claude', place: 'host', account: { id: 'acc01', dir: d1, label: 'A1', createdAt: 1 } }]);

    expect(() =>
      db.write([
        { op: 'add', family: 'claude', place: 'vm', account: { id: 'acc02', dir: d2, label: 'A2', createdAt: 2 } },
        { op: 'replaceMoved', from: { family: 'claude', id: 'missing1' }, to: { family: 'claude', id: 'acc02' }, at: 3 },
      ]),
    ).toThrow();
    expect(db.get({ family: 'claude', id: 'acc02' })).toBeUndefined();
    expect(db.get({ family: 'claude', id: 'acc01' })?.removedAt).toBeNull();

    db.write([{ op: 'remove', key: { family: 'claude', id: 'acc01' }, at: 10 }]);
    expect(() => db.resolveMovedTo({ family: 'claude', id: 'acc01' })).toThrow(/无迁移目标/);
  });
});
