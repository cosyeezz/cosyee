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
import { sanitize } from '../workspaces.js';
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

function createFileDb(file: string): AccountDatabase {
  const sanitized = sanitize({});
  return new AccountDatabase({
    file,
    legacy: { raw: {}, sanitized, groupsFile: path.join(path.dirname(file), 'cosyee-api-groups.json') },
  });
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
    replaces: Array<{ key: { family: typeof family; id: string }; hideIdentity?: string }>;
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
    for (let i = 0; i < params.replaces.length; i += 1) {
      const entry = params.replaces[i]!;
      changes.push({
        op: 'replaceMoved',
        from: entry.key,
        to: { family, id: params.id },
        at: now,
        ...(entry.hideIdentity ? { hideIdentity: entry.hideIdentity } : {}),
        ...(i > 0 ? { preserveTargetAttributes: true } : {}),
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

function createManualDeferred<T = void>() {
  let resolve!: (val: T | PromiseLike<T>) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('AccountFacade 返工2（第 1–15 项）', () => {
  it('第 1 项：handle.done 返回后在 cleanup 挂起期间被取消，放行后绝不写库', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    const cleanupGate = createManualDeferred<void>();
    const cleanupEntered = createManualDeferred<void>();
    const doneGate = createManualDeferred<AdapterLoginOutcome>();
    let commitCount = 0;

    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db, { cleanupTimeoutMs: 2000 }),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: {
          beginLogin: async ctx => {
            ctx.onWaiting({ url: SYNTH_URL });
            return {
              done: doneGate.promise,
              cancel: async () => {},
              cleanup: async () => {
                cleanupEntered.resolve();
                await cleanupGate.promise;
              },
            };
          },
        },
      }),
    });
    activeFacades.push(facade);

    const initialCount = db.snapshot().accounts.length;
    const flow = facade.startLogin({ kind: 'claude', route: { place: 'host' }, label: 'Item1' });
    await waitFor(() => facade.getLogin(flow.flowId)?.status === 'waiting');

    const stagedDir = [...facade.activeStagingDirs()][0]!;
    doneGate.resolve({
      dir: stagedDir,
      identityHash: sha('item1'),
      commitAccount: makeCommitAccount(db, 'claude', { onBeforeWrite: () => { commitCount += 1; } }),
    });

    // 等 runAttempt 进入登录后 cleanup 挂起点
    await cleanupEntered.promise;
    const cancelP = facade.cancelLogin(flow.flowId, '取消于清理阶段');
    cleanupGate.resolve();
    const res = await cancelP;
    // 等 runAttempt 恢复后的微任务走完，确保被取消的流程不会在之后误入 finalizeCommit
    await new Promise(r => setTimeout(r, 20));

    expect(res.status).toBe('failed');
    expect(commitCount).toBe(0);
    expect(db.snapshot().accounts.length).toBe(initialCount);
  });

  it('第 2 项：duplicate 状态下 cancel 正在收尾时并发 resolveDuplicate 绝不进入提交', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    const hostDir = path.join(root, 'claude', 'host', 'dup2orig');
    fs.mkdirSync(hostDir, { recursive: true });
    const sameHash = sha('item2-dup');
    db.write([{ op: 'add', family: 'claude', place: 'host', account: { id: 'dup2orig', dir: hostDir, label: 'Orig', createdAt: 1, identityHash: sameHash } }]);

    const driver = createDeferredDriver();
    let commitCount = 0;
    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: { beginLogin: driver.beginLogin },
      }),
    });
    activeFacades.push(facade);

    const flow = facade.startLogin({ kind: 'claude', route: { place: 'vm', via: 'direct' }, label: 'Item2' });
    const d = await waitFor(() => driver.logins[0]);
    d.resolve({
      dir: d.ctx.dir,
      identityHash: sameHash,
      commitAccount: makeCommitAccount(db, 'claude', { onBeforeWrite: () => { commitCount += 1; } }),
    });
    await waitFor(() => facade.getLogin(flow.flowId)?.status === 'duplicate');

    // 同 tick 发起 cancel 与 resolveDuplicate('use-new')
    const pCancel = facade.cancelLogin(flow.flowId, '同时取消');
    const pConfirm = facade.resolveDuplicate(flow.flowId, 'use-new');
    const [rCancel, rConfirm] = await Promise.all([pCancel, pConfirm]);

    expect(rCancel.status).toBe('failed');
    expect(rConfirm.status).toBe('failed');
    expect(commitCount).toBe(0);
    expect(db.get({ family: 'claude', id: 'dup2orig' })?.removedAt).toBeNull();
  });

  it('第 3 项：登录成功后 cleanup 超时仍照常提交，并记录 warning 与日志', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    const logs: string[] = [];
    const doneGate = createManualDeferred<AdapterLoginOutcome>();
    let capturedDir = '';

    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db, {
        cleanupTimeoutMs: 40,
        log: msg => logs.push(msg),
      }),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: {
          beginLogin: async ctx => {
            capturedDir = ctx.dir;
            ctx.onWaiting({ url: SYNTH_URL });
            return {
              done: doneGate.promise,
              cancel: async () => {},
              cleanup: () => new Promise<void>(() => {}),
            };
          },
        },
      }),
    });
    activeFacades.push(facade);

    const flow = facade.startLogin({ kind: 'claude', route: { place: 'host' }, label: 'Item3' });
    await waitFor(() => facade.getLogin(flow.flowId)?.status === 'waiting');
    doneGate.resolve({
      dir: capturedDir,
      identityHash: sha('item3'),
      commitAccount: makeCommitAccount(db, 'claude'),
    });

    const done = await waitFor(() => {
      const v = facade.getLogin(flow.flowId);
      return v && v.status === 'done' ? v : null;
    });
    expect(done.warning).toMatch(/超时/);
    expect(logs.some(m => m.includes('post-login-cleanup-incomplete'))).toBe(true);
    expect(db.get({ family: 'claude', id: done.accountId! })).toBeTruthy();
  });

  it('第 4 项：cancel 抛错或超时后仍调用 cleanup，且确认不了进程结束时保留带标记暂存目录', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    const vmCtrl = createFakeVmHost('stopped');
    const vmLifecycle = createTrackedVmLifecycle(vmCtrl.host);

    // 4a：cancel 抛错
    let cleanupCallsA = 0;
    let dirA = '';
    const facadeA = createAccountFacade({
      ...createBaseFacadeDeps(db, { vmLifecycle, cleanupTimeoutMs: 50 }),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: {
          beginLogin: async ctx => {
            dirA = ctx.dir;
            ctx.onWaiting({ url: SYNTH_URL });
            return {
              done: new Promise<AdapterLoginOutcome>(() => {}),
              cancel: async () => { throw new Error('kill failed'); },
              cleanup: async () => { cleanupCallsA += 1; },
            };
          },
        },
      }),
    });
    activeFacades.push(facadeA);

    const fA = facadeA.startLogin({ kind: 'claude', route: { place: 'vm', via: 'direct' }, label: 'Item4a' });
    await waitFor(() => facadeA.getLogin(fA.flowId)?.status === 'waiting');
    const rA = await facadeA.cancelLogin(fA.flowId);
    expect(rA.status).toBe('failed');
    expect(cleanupCallsA).toBe(1);
    expect(vmLifecycle.activeLeases()).toBe(0);
    expect(fs.existsSync(dirA)).toBe(true);
    expect(hasStagingMarker(dirA)).toBe(true);

    // 4b：cancel 超时挂住
    let cleanupCallsB = 0;
    let dirB = '';
    const facadeB = createAccountFacade({
      ...createBaseFacadeDeps(db, { vmLifecycle, cleanupTimeoutMs: 40 }),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: {
          beginLogin: async ctx => {
            dirB = ctx.dir;
            ctx.onWaiting({ url: SYNTH_URL });
            return {
              done: new Promise<AdapterLoginOutcome>(() => {}),
              cancel: () => new Promise<void>(() => {}),
              cleanup: async () => { cleanupCallsB += 1; },
            };
          },
        },
      }),
    });
    activeFacades.push(facadeB);

    const fB = facadeB.startLogin({ kind: 'claude', route: { place: 'vm', via: 'direct' }, label: 'Item4b' });
    await waitFor(() => facadeB.getLogin(fB.flowId)?.status === 'waiting');
    const rB = await facadeB.cancelLogin(fB.flowId);
    expect(rB.status).toBe('failed');
    expect(cleanupCallsB).toBe(1);
    expect(vmLifecycle.activeLeases()).toBe(0);
    expect(fs.existsSync(dirB)).toBe(true);
    expect(hasStagingMarker(dirB)).toBe(true);
    await vmLifecycle.shutdown();
  });

  it('第 5 项：并发两次 updateLoginRoute 第二次被拒；旧尝试晚到的 lease 只释放自己不破坏新尝试', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    // 5a：并发两次 updateLoginRoute
    const driver = createDeferredDriver();
    const facadeA = createAccountFacade({
      ...createBaseFacadeDeps(db, {
        checkRoute: route =>
          route.place === 'vm' && route.via === 'node'
            ? { ok: false, code: 'node-down', reason: '节点离线' }
            : { ok: true },
      }),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: { beginLogin: driver.beginLogin },
      }),
    });
    activeFacades.push(facadeA);

    const fA = facadeA.startLogin({ kind: 'claude', route: { place: 'vm', via: 'node', nodeId: 'n1' }, label: 'Item5a' });
    await waitFor(() => facadeA.getLogin(fA.flowId)?.status === 'node-down');

    const p1 = facadeA.updateLoginRoute(fA.flowId, { place: 'host' });
    await expect(facadeA.updateLoginRoute(fA.flowId, { place: 'vm', via: 'direct' })).rejects.toThrow(/节点不可用/);
    await p1;
    await facadeA.cancelLogin(fA.flowId);

    // 5b：旧尝试在 acquire 挂起期间被取消，晚到返回后释放自己拿到的 lease
    const acquireGate = createManualDeferred<VmLease>();
    const acquireEntered = createManualDeferred<void>();
    let lateLeaseReleased = false;
    const fakeVmLifecycle: VmLifecycle = {
      async acquire() {
        acquireEntered.resolve();
        return acquireGate.promise;
      },
      status: () => ({ kind: 'wsl2', state: 'running' }),
      onStatus: () => () => {},
      policy: () => ({ resident: false, idleMinutes: 10 }),
      setPolicy: async () => {},
      start: async () => {},
      stop: async () => {},
      shutdown: async () => {},
    };
    const facadeB = createAccountFacade({
      ...createBaseFacadeDeps(db, { vmLifecycle: fakeVmLifecycle }),
      adapterDeps: createFullAdapterDeps(root, db),
    });
    activeFacades.push(facadeB);

    const fB = facadeB.startLogin({ kind: 'claude', route: { place: 'vm', via: 'direct' }, label: 'Item5b' });
    await acquireEntered.promise;
    await facadeB.cancelLogin(fB.flowId);
    acquireGate.resolve({
      release() {
        lateLeaseReleased = true;
      },
    });
    await waitFor(() => lateLeaseReleased);
    expect(lateLeaseReleased).toBe(true);
  });

  it('第 6 项：activeStagingDirs 与 cleanupStagingDirs 在大小写不同路径下仍准确避让活跃目录', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    const driver = createDeferredDriver();
    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: { beginLogin: driver.beginLogin },
      }),
    });
    activeFacades.push(facade);

    const f = facade.startLogin({ kind: 'claude', route: { place: 'host' }, label: 'Item6' });
    const d = await waitFor(() => driver.logins[0]);
    const hostRoot = path.join(root, 'claude', 'host');
    const dirName = path.basename(d.ctx.dir);

    // 直接传入 facade.activeStagingDirs()
    const res1 = cleanupStagingDirs({
      roots: [hostRoot],
      family: 'claude',
      db,
      activeDirs: facade.activeStagingDirs(),
    });
    expect(res1.cleaned).toEqual([]);
    expect(res1.skipped.some(s => s.name === dirName && s.reason === 'active-login')).toBe(true);
    expect(fs.existsSync(d.ctx.dir)).toBe(true);

    // 传入大小写反转的路径（模拟 Windows 盘符或目录名大小写差异）
    const flipped = d.ctx.dir.replace(/^[a-zA-Z]:/, m => (m === m.toUpperCase() ? m.toLowerCase() : m.toUpperCase()));
    const res2 = cleanupStagingDirs({
      roots: [hostRoot],
      family: 'claude',
      db,
      activeDirs: new Set([flipped]),
    });
    expect(res2.cleaned).toEqual([]);
    expect(res2.skipped.some(s => s.name === dirName && s.reason === 'active-login')).toBe(true);
    expect(fs.existsSync(d.ctx.dir)).toBe(true);

    await facade.cancelLogin(f.flowId);
  });

  it('第 7 项：dispose 等待挂起的 commitPromise 受 cleanupTimeoutMs 上限保护，超时返回且不删目录', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    const logs: string[] = [];
    const driver = createDeferredDriver();
    const bindingEntered = createManualDeferred<void>();

    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db, {
        cleanupTimeoutMs: 40,
        log: msg => logs.push(msg),
        setNetworkBinding: () => {
          bindingEntered.resolve();
          return new Promise<void>(() => {});
        },
      }),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: { beginLogin: driver.beginLogin },
      }),
    });

    const f = facade.startLogin({ kind: 'claude', route: { place: 'vm', via: 'direct' }, label: 'Item7' });
    const d = await waitFor(() => driver.logins[0]);
    d.resolve({ dir: d.ctx.dir, identityHash: sha('item7'), commitAccount: makeCommitAccount(db, 'claude') });
    await bindingEntered.promise;

    const startedAt = Date.now();
    await facade.dispose();
    expect(Date.now() - startedAt).toBeLessThan(1000);
    expect(logs.some(m => m.includes('dispose-commit-timeout'))).toBe(true);
    expect(fs.existsSync(d.ctx.dir)).toBe(true);
  });

  it('第 8/9 项：同账号并发重登抛出 LoginInProgressFault，登录期间移除/换位置/重复替换均被拒绝，换位置自提交排除自身', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    const driver = createDeferredDriver();
    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: { beginLogin: driver.beginLogin },
      }),
    });
    activeFacades.push(facade);

    const accDir = path.join(root, 'claude', 'host', 'acc89');
    fs.mkdirSync(accDir, { recursive: true });
    const idHash = sha('acc89-id');
    db.write([{ op: 'add', family: 'claude', place: 'host', account: { id: 'acc89', dir: accDir, label: 'A89', createdAt: 1, identityHash: idHash } }]);

    // 发起换位置流程（host -> vm）
    const reloc = await facade.setRoute('acc89', { place: 'vm', via: 'direct' }, 'claude');
    expect(reloc.status).toBe('login-started');
    if (reloc.status !== 'login-started') throw new Error('expected login-started');
    const relocFlowId = reloc.flow.flowId;
    const dReloc = await waitFor(() => driver.logins[0]);

    // 第 8 项：再对同一账号发起重登，拒绝且可取到 LoginInProgressInfo
    let caught: unknown;
    try {
      facade.startLogin({ kind: 'claude', accountId: 'acc89', route: { place: 'host' } });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(LoginInProgressFault);
    expect(getLoginInProgressInfo(caught)).toEqual({
      code: 'login-in-progress',
      flowId: relocFlowId,
      message: expect.stringContaining(relocFlowId),
    });

    // 第 9 项：previewRemove / remove / setRoute 均拒绝并带出进行中流程
    const preview = facade.previewRemove('acc89', 'claude');
    expect(preview.canRemove).toBe(false);
    expect(preview.reasons.some(r => r.includes(relocFlowId))).toBe(true);
    await expect(facade.remove('acc89', 'claude')).rejects.toThrow(new RegExp(relocFlowId));
    await expect(facade.setRoute('acc89', { place: 'vm', via: 'direct' }, 'claude')).rejects.toThrow(new RegExp(relocFlowId));

    // 第 9 项：另一笔新登录命中 duplicate 指向 acc89，在 reloc 进行期间拒绝替换
    const fDup = facade.startLogin({ kind: 'claude', route: { place: 'vm', via: 'direct' }, label: 'Dup89' });
    const dDup = await waitFor(() => driver.logins[1]);
    dDup.resolve({ dir: dDup.ctx.dir, identityHash: idHash, commitAccount: makeCommitAccount(db, 'claude') });
    await waitFor(() => facade.getLogin(fDup.flowId)?.status === 'duplicate');
    await expect(facade.resolveDuplicate(fDup.flowId, 'use-new')).rejects.toThrow(new RegExp(relocFlowId));
    await facade.resolveDuplicate(fDup.flowId, 'discard');

    // 第 9 项：换位置流程自己提交时排除自身 flowId，正常完成
    dReloc.resolve({ dir: dReloc.ctx.dir, identityHash: idHash, commitAccount: makeCommitAccount(db, 'claude') });
    const relocDone = await waitFor(() => {
      const v = facade.getLogin(relocFlowId);
      return v && v.status === 'done' ? v : null;
    });
    expect(relocDone.accountId).toBeTruthy();
  });

  it('第 10 项：setRoute 目标处已有可见活跃同身份账号时返回 duplicate（不启 VM 不建目录）；onDuplicate 切换并校验目标停用', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    let vmAcquireCount = 0;
    const vmCtrl = createFakeVmHost('stopped');
    const baseVm = createTrackedVmLifecycle(vmCtrl.host);
    const countingVm: VmLifecycle = {
      ...baseVm,
      acquire(use, opts) {
        vmAcquireCount += 1;
        return baseVm.acquire(use, opts);
      },
    };

    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db, { vmLifecycle: countingVm }),
      adapterDeps: createFullAdapterDeps(root, db),
    });
    activeFacades.push(facade);

    const sameHash = sha('item10-same');
    const dirH = path.join(root, 'claude', 'host', 'acch10');
    const dirV = path.join(root, 'claude', 'vm', 'accv10');
    fs.mkdirSync(dirH, { recursive: true });
    fs.mkdirSync(dirV, { recursive: true });
    db.write([
      { op: 'add', family: 'claude', place: 'host', account: { id: 'acch10', dir: dirH, label: 'H10', createdAt: 1, identityHash: sameHash } },
      { op: 'add', family: 'claude', place: 'vm', account: { id: 'accv10', dir: dirV, label: 'V10', createdAt: 2, identityHash: sameHash } },
      { op: 'active', family: 'claude', id: 'acch10' },
    ]);

    // 未带 onDuplicate：立即返回 duplicate，不启 VM、不建目录
    const resDup = await facade.setRoute('acch10', { place: 'vm', via: 'direct' }, 'claude');
    expect(resDup).toEqual({ status: 'duplicate', existingAccountId: 'accv10', existingPlace: 'vm' });
    expect(vmAcquireCount).toBe(0);
    expect(facade.activeStagingDirs().size).toBe(0);

    // 目标账号处于停用且原账号为默认账号 → 给出清晰中文错误
    db.write([{ op: 'patch', key: { family: 'claude', id: 'accv10' }, patch: { disabled: true } }]);
    await expect(
      facade.setRoute('acch10', { place: 'vm', via: 'direct' }, 'claude', { onDuplicate: 'use-existing' }),
    ).rejects.toThrow(/已停用/);

    // 启用目标账号后带 onDuplicate: 'use-existing' → 单事务切换到 accv10
    db.write([{ op: 'patch', key: { family: 'claude', id: 'accv10' }, patch: { disabled: false } }]);
    const resSwitch = await facade.setRoute('acch10', { place: 'vm', via: 'direct' }, 'claude', { onDuplicate: 'use-existing' });
    expect(resSwitch).toEqual({
      status: 'restored',
      accountId: 'accv10',
      previousAccountId: 'acch10',
      route: { place: 'vm', via: 'direct' },
    });
    expect(db.get({ family: 'claude', id: 'acch10' })?.movedTo).toBe('accv10');
    expect(db.snapshot().active.claude).toBe('accv10');
    await baseVm.shutdown();
  });

  it('第 11 项：换位置登录身份不一致时失败并删暂存目录、原账号不变；任一方无身份时允许', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    const driver = createDeferredDriver();
    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: { beginLogin: driver.beginLogin },
      }),
    });
    activeFacades.push(facade);

    const dirH = path.join(root, 'claude', 'host', 'acc11h');
    fs.mkdirSync(dirH, { recursive: true });
    db.write([
      { op: 'add', family: 'claude', place: 'host', account: { id: 'acc11h', dir: dirH, label: 'H11', createdAt: 1, identityHash: sha('user-a') } },
    ]);

    // 身份不一致 → 失败且删暂存目录、原账号不变
    const r1 = await facade.setRoute('acc11h', { place: 'vm', via: 'direct' }, 'claude');
    if (r1.status !== 'login-started') throw new Error('expected login-started');
    const d1 = await waitFor(() => driver.logins[0]);
    d1.resolve({ dir: d1.ctx.dir, identityHash: sha('user-b'), commitAccount: makeCommitAccount(db, 'claude') });
    const f1 = await waitFor(() => {
      const v = facade.getLogin(r1.flow.flowId);
      return v && v.status === 'failed' ? v : null;
    });
    expect(f1.error).toContain('登录的不是同一个账号');
    expect(fs.existsSync(d1.ctx.dir)).toBe(false);
    expect(db.get({ family: 'claude', id: 'acc11h' })?.removedAt).toBeNull();

    // 新登录无身份（identityHash === null）→ 允许完成
    const r2 = await facade.setRoute('acc11h', { place: 'vm', via: 'direct' }, 'claude');
    if (r2.status !== 'login-started') throw new Error('expected login-started');
    const d2 = await waitFor(() => driver.logins[1]);
    d2.resolve({ dir: d2.ctx.dir, identityHash: null, commitAccount: makeCommitAccount(db, 'claude') });
    const f2 = await waitFor(() => {
      const v = facade.getLogin(r2.flow.flowId);
      return v && v.status === 'done' ? v : null;
    });
    expect(f2.accountId).toBeTruthy();
  });

  it('第 12 项：换位置登录期间目标处并发新增同身份账号，登录成功后停在 duplicate 而不抛错', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    const driver = createDeferredDriver();
    const vmCtrl = createFakeVmHost('stopped');
    const vmLifecycle = createTrackedVmLifecycle(vmCtrl.host);
    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db, { vmLifecycle }),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: { beginLogin: driver.beginLogin },
      }),
    });
    activeFacades.push(facade);

    const sameHash = sha('item12-race');
    const dirH = path.join(root, 'claude', 'host', 'acc12h');
    fs.mkdirSync(dirH, { recursive: true });
    db.write([
      { op: 'add', family: 'claude', place: 'host', account: { id: 'acc12h', dir: dirH, label: 'H12', createdAt: 1, identityHash: sameHash } },
    ]);

    const reloc = await facade.setRoute('acc12h', { place: 'vm', via: 'direct' }, 'claude');
    if (reloc.status !== 'login-started') throw new Error('expected login-started');
    const d = await waitFor(() => driver.logins[0]);

    // 登录期间，目标处并发写入了同身份账号
    const dirV = path.join(root, 'claude', 'vm', 'acc12v');
    fs.mkdirSync(dirV, { recursive: true });
    db.write([
      { op: 'add', family: 'claude', place: 'vm', account: { id: 'acc12v', dir: dirV, label: 'V12', createdAt: 2, identityHash: sameHash } },
    ]);

    d.resolve({ dir: d.ctx.dir, identityHash: sameHash, commitAccount: makeCommitAccount(db, 'claude') });
    const dupView = await waitFor(() => {
      const v = facade.getLogin(reloc.flow.flowId);
      return v && v.status === 'duplicate' ? v : null;
    });
    expect(dupView.duplicate?.existingAccountId).toBe('acc12v');
    expect(vmLifecycle.activeLeases()).toBe(0);
    expect(fs.existsSync(d.ctx.dir)).toBe(true);

    await facade.resolveDuplicate(reloc.flow.flowId, 'discard');
    expect(fs.existsSync(d.ctx.dir)).toBe(false);
    await vmLifecycle.shutdown();
  });

  it('第 13 项：relogin 与 setRoute 恢复绝不回落到 rootDir；default 走 defaultAccountDir，非 default 缺 dir 报错', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    const defaultHome = path.join(root, 'claude-real-default');
    fs.mkdirSync(defaultHome, { recursive: true });
    const inspectedDirs: string[] = [];
    const driver = createDeferredDriver();

    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: {
          defaultAccountDir: () => defaultHome,
          beginLogin: driver.beginLogin,
          inspectDir: async dir => {
            inspectedDirs.push(dir);
            return { loggedIn: true, identityHash: sha('def13') };
          },
        },
      }),
    });
    activeFacades.push(facade);

    // 13a：重登 default 必须传入 defaultAccountDir，绝不是 rootDir('host')
    const fRelogin = facade.startLogin({ kind: 'claude', accountId: 'default', route: { place: 'host' } });
    const d = await waitFor(() => driver.logins[0]);
    expect(d.ctx.dir).toBe(defaultHome);
    expect(d.ctx.dir).not.toBe(path.join(root, 'claude', 'host'));
    await facade.cancelLogin(fRelogin.flowId);

    // 13b：换回本机检查隐藏 default 必须传入 defaultAccountDir
    const vmDir = path.join(root, 'claude', 'vm', 'vm13acc');
    fs.mkdirSync(vmDir, { recursive: true });
    db.write([
      { op: 'patch', key: { family: 'claude', id: 'default' }, patch: { identityHash: sha('def13') } },
      { op: 'add', family: 'claude', place: 'vm', account: { id: 'vm13acc', dir: vmDir, label: 'V13', createdAt: 1, identityHash: sha('def13') } },
      { op: 'replaceMoved', from: { family: 'claude', id: 'default' }, to: { family: 'claude', id: 'vm13acc' }, at: 2, hideIdentity: sha('def13') },
    ]);
    const restored = await facade.setRoute('vm13acc', { place: 'host' }, 'claude');
    expect(restored.status).toBe('restored');
    expect(inspectedDirs).toEqual([defaultHome]);

    // 13c：非默认账号 dir 为空时直接报错，绝不回落到 rootDir
    const brokenDir = path.join(root, 'claude', 'host', 'broken13');
    fs.mkdirSync(brokenDir, { recursive: true });
    db.write([
      { op: 'add', family: 'claude', place: 'host', account: { id: 'broken13', dir: brokenDir, label: 'B13', createdAt: 3 } },
    ]);
    // 模拟旧库脏行：构造缺少 dir 的快照
    const origSnap = db.snapshot.bind(db);
    const snapSpy = vi.spyOn(db, 'snapshot').mockImplementation(() => {
      const s = origSnap();
      return {
        ...s,
        accounts: s.accounts.map(a => (a.id === 'broken13' ? { ...a, dir: undefined as unknown as string } : a)),
      };
    });
    try {
      expect(() => facade.startLogin({ kind: 'claude', accountId: 'broken13', route: { place: 'host' } })).toThrow(/缺少目录路径/);
    } finally {
      snapSpy.mockRestore();
    }
  });

  it('第 14/15 项：VM 先写网络绑定后写库失败时，新账号清绑定、重登恢复原绑定', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    const bindings = new Map<string, Route>();
    const cleared: AccountRef[] = [];
    const driver = createDeferredDriver();
    const routeResolver = createDefaultRouteResolver(db, bindings);

    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db, {
        routeResolver,
        setNetworkBinding: (ref, route) => {
          bindings.set(`${ref.type}:${ref.accountId}`, { ...route });
        },
        clearNetworkBinding: ref => {
          cleared.push(ref);
          bindings.delete(`${ref.type}:${ref.accountId}`);
        },
      }),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: { beginLogin: driver.beginLogin },
      }),
    });
    activeFacades.push(facade);

    // 15a：新账号写库失败 → 清除本次新写的网络绑定
    const fNew = facade.startLogin({ kind: 'claude', route: { place: 'vm', via: 'node', nodeId: 'n1' }, label: 'RollbackNew' });
    const dNew = await waitFor(() => driver.logins[0]);
    dNew.resolve({
      dir: dNew.ctx.dir,
      identityHash: sha('rb-new'),
      commitAccount: () => { throw new Error('sqlite busy'); },
    });
    await waitFor(() => facade.getLogin(fNew.flowId)?.status === 'failed');
    expect(cleared.some(r => r.accountId === dNew.ctx.accountId)).toBe(true);
    expect(bindings.has(`claude:${dNew.ctx.accountId}`)).toBe(false);

    // 15b：VM 重登改出口后写库失败 → 恢复原网络绑定
    const vmDir = path.join(root, 'claude', 'vm', 'vm15acc');
    fs.mkdirSync(vmDir, { recursive: true });
    db.write([{ op: 'add', family: 'claude', place: 'vm', account: { id: 'vm15acc', dir: vmDir, label: 'VM15', createdAt: 1 } }]);
    bindings.set('claude:vm15acc', { place: 'vm', via: 'node', nodeId: 'n1' });

    const fRelogin = facade.startLogin({ kind: 'claude', accountId: 'vm15acc', route: { place: 'vm', via: 'direct' } });
    const dRelogin = await waitFor(() => driver.logins[1]);
    dRelogin.resolve({
      dir: vmDir,
      identityHash: sha('rb-relogin'),
      commitAccount: () => { throw new Error('sqlite write failed'); },
    });
    await waitFor(() => facade.getLogin(fRelogin.flowId)?.status === 'failed');
    expect(bindings.get('claude:vm15acc')).toEqual({ place: 'vm', via: 'node', nodeId: 'n1' });
  });
});

describe('AccountFacade 返工3（第 1–3 项）', () => {
  it('第 1 项：换位置遇目标处重复账号，选改用本次新登录时单事务替换两个旧账号，属性以原账号为准且默认与委派默认不丢', async () => {
    const root = createTempDir();
    tempRoots.push(root);
    const db = createFileDb(path.join(root, 'r3-item1.sqlite'));
    openDbs.push(db);

    const bindings = new Map<string, Route>();
    const runningMap = new Map<string, number>();
    const driver = createDeferredDriver();

    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db, {
        routeResolver: createDefaultRouteResolver(db, bindings),
        checkUsage: key => ({ ...makeDefaultUsage(), running: runningMap.get(key.id) ?? 0 }),
        setNetworkBinding: (ref, route) => { bindings.set(`${ref.type}:${ref.accountId}`, { ...route }); },
        clearNetworkBinding: ref => { bindings.delete(`${ref.type}:${ref.accountId}`); },
      }),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: { beginLogin: driver.beginLogin },
      }),
    });
    activeFacades.push(facade);

    // 1a：原账号是默认+委派默认（分组 grpA、maxRuns=4、shown=true），目标处重复账号已停用（分组 grpB、maxRuns=9）
    const origDir = path.join(root, 'claude', 'host', 'orig1a');
    const dupDir = path.join(root, 'claude', 'vm', 'dup1a');
    fs.mkdirSync(origDir, { recursive: true });
    fs.mkdirSync(dupDir, { recursive: true });
    db.write([
      { op: 'displayGroup', value: { family: 'claude', id: 'grpA', name: '组A', position: 1 } },
      { op: 'displayGroup', value: { family: 'claude', id: 'grpB', name: '组B', position: 2 } },
      {
        op: 'add',
        family: 'claude',
        place: 'host',
        account: { id: 'orig1a', dir: origDir, label: 'Orig1A', createdAt: 1, identityHash: sha('r3-1a') },
      },
      { op: 'patch', key: { family: 'claude', id: 'orig1a' }, patch: { displayGroup: 'grpA', maxRuns: 4 } },
      { op: 'active', family: 'claude', id: 'orig1a' },
      { op: 'delegate', group: 'claude', id: 'orig1a' },
      { op: 'shown', key: { family: 'claude', id: 'orig1a' }, shown: true },
    ]);

    const res1a = await facade.setRoute('orig1a', { place: 'vm', via: 'node', nodeId: 'n1' }, 'claude');
    expect(res1a.status).toBe('login-started');
    if (res1a.status !== 'login-started') return;
    const d1a = await waitFor(() => driver.logins[0]);

    // 登录期间目标处出现同身份已停用账号 dup1a
    db.write([
      {
        op: 'add',
        family: 'claude',
        place: 'vm',
        account: { id: 'dup1a', dir: dupDir, label: 'Dup1A', createdAt: 2, identityHash: sha('r3-1a') },
      },
      { op: 'patch', key: { family: 'claude', id: 'dup1a' }, patch: { displayGroup: 'grpB', maxRuns: 9, disabled: true } },
    ]);
    d1a.resolve({
      dir: d1a.ctx.dir,
      identityHash: sha('r3-1a'),
      commitAccount: makeCommitAccount(db, 'claude'),
    });
    await waitFor(() => facade.getLogin(res1a.flow.flowId)?.status === 'duplicate');

    // 任一待替换账号在用时拒绝且保持 duplicate 状态
    runningMap.set('dup1a', 1);
    await expect(facade.resolveDuplicate(res1a.flow.flowId, 'use-new')).rejects.toThrow(/无法替换/);
    expect(facade.getLogin(res1a.flow.flowId)?.status).toBe('duplicate');
    runningMap.delete('dup1a');

    runningMap.set('orig1a', 1);
    await expect(facade.resolveDuplicate(res1a.flow.flowId, 'use-new')).rejects.toThrow(/无法替换/);
    expect(facade.getLogin(res1a.flow.flowId)?.status).toBe('duplicate');
    runningMap.delete('orig1a');

    // 均空闲后提交：同一事务替换 orig1a 和 dup1a
    const done1a = await facade.resolveDuplicate(res1a.flow.flowId, 'use-new');
    expect(done1a.status).toBe('done');
    const newId1a = done1a.accountId!;
    const snap1a = db.snapshot(true);
    const rowOrig = snap1a.accounts.find(a => a.id === 'orig1a');
    const rowDup = snap1a.accounts.find(a => a.id === 'dup1a');
    const rowNew = snap1a.accounts.find(a => a.id === newId1a);
    expect(rowOrig?.removedAt).not.toBeNull();
    expect(rowOrig?.movedTo).toBe(newId1a);
    expect(rowDup?.removedAt).not.toBeNull();
    expect(rowDup?.movedTo).toBe(newId1a);
    expect(db.resolveMovedTo({ family: 'claude', id: 'orig1a' }).id).toBe(newId1a);
    expect(db.resolveMovedTo({ family: 'claude', id: 'dup1a' }).id).toBe(newId1a);
    expect(rowNew?.removedAt).toBeNull();
    expect(rowNew?.place).toBe('vm');
    expect(rowNew?.displayGroup).toBe('grpA');
    expect(rowNew?.maxRuns).toBe(4);
    expect(rowNew?.disabled).toBe(false);
    expect(rowNew?.shown).toBe(true);
    expect(snap1a.active.claude).toBe(newId1a);
    expect(snap1a.delegateDefaults.claude).toBe(newId1a);
    expect(bindings.get(`claude:${newId1a}`)).toEqual({ place: 'vm', via: 'node', nodeId: 'n1' });

    // 1b：原账号已停用、目标处重复账号是默认+委派默认 → 不整单失败且新账号不变成停用的默认账号
    const origDirB = path.join(root, 'claude', 'host', 'orig1b');
    const dupDirB = path.join(root, 'claude', 'vm', 'dup1b');
    fs.mkdirSync(origDirB, { recursive: true });
    fs.mkdirSync(dupDirB, { recursive: true });
    db.write([
      {
        op: 'add',
        family: 'claude',
        place: 'host',
        account: { id: 'orig1b', dir: origDirB, label: 'Orig1B', createdAt: 3, identityHash: sha('r3-1b') },
      },
      { op: 'patch', key: { family: 'claude', id: 'orig1b' }, patch: { displayGroup: 'grpA', maxRuns: 2, disabled: true } },
    ]);
    const res1b = await facade.setRoute('orig1b', { place: 'vm', via: 'direct' }, 'claude');
    expect(res1b.status).toBe('login-started');
    if (res1b.status !== 'login-started') return;
    const d1b = await waitFor(() => driver.logins[1]);

    db.write([
      {
        op: 'add',
        family: 'claude',
        place: 'vm',
        account: { id: 'dup1b', dir: dupDirB, label: 'Dup1B', createdAt: 4, identityHash: sha('r3-1b') },
      },
      { op: 'patch', key: { family: 'claude', id: 'dup1b' }, patch: { displayGroup: 'grpB', maxRuns: 7 } },
      { op: 'active', family: 'claude', id: 'dup1b' },
      { op: 'delegate', group: 'claude', id: 'dup1b' },
    ]);
    d1b.resolve({
      dir: d1b.ctx.dir,
      identityHash: sha('r3-1b'),
      commitAccount: makeCommitAccount(db, 'claude'),
    });
    await waitFor(() => facade.getLogin(res1b.flow.flowId)?.status === 'duplicate');

    const done1b = await facade.resolveDuplicate(res1b.flow.flowId, 'use-new');
    expect(done1b.status).toBe('done');
    const newId1b = done1b.accountId!;
    const snap1b = db.snapshot(true);
    const rowNew1b = snap1b.accounts.find(a => a.id === newId1b);
    expect(rowNew1b?.disabled).toBe(false);
    expect(rowNew1b?.displayGroup).toBe('grpA');
    expect(rowNew1b?.maxRuns).toBe(2);
    expect(snap1b.active.claude).toBe(newId1b);
    expect(snap1b.delegateDefaults.claude).toBe(newId1b);
    expect(snap1b.accounts.find(a => a.id === 'orig1b')?.movedTo).toBe(newId1b);
    expect(snap1b.accounts.find(a => a.id === 'dup1b')?.movedTo).toBe(newId1b);

    // 1c：选放弃 → 原账号与目标处重复账号均保持不变，新建暂存目录被清理
    const origDirC = path.join(root, 'claude', 'host', 'orig1c');
    const dupDirC = path.join(root, 'claude', 'vm', 'dup1c');
    fs.mkdirSync(origDirC, { recursive: true });
    fs.mkdirSync(dupDirC, { recursive: true });
    db.write([
      { op: 'add', family: 'claude', place: 'host', account: { id: 'orig1c', dir: origDirC, label: 'Orig1C', createdAt: 5, identityHash: sha('r3-1c') } },
    ]);
    const res1c = await facade.setRoute('orig1c', { place: 'vm', via: 'direct' }, 'claude');
    expect(res1c.status).toBe('login-started');
    if (res1c.status !== 'login-started') return;
    const d1c = await waitFor(() => driver.logins[2]);
    db.write([
      { op: 'add', family: 'claude', place: 'vm', account: { id: 'dup1c', dir: dupDirC, label: 'Dup1C', createdAt: 6, identityHash: sha('r3-1c') } },
    ]);
    d1c.resolve({
      dir: d1c.ctx.dir,
      identityHash: sha('r3-1c'),
      commitAccount: makeCommitAccount(db, 'claude'),
    });
    await waitFor(() => facade.getLogin(res1c.flow.flowId)?.status === 'duplicate');

    const disc = await facade.resolveDuplicate(res1c.flow.flowId, 'discard');
    expect(disc.status).toBe('failed');
    expect(fs.existsSync(d1c.ctx.dir)).toBe(false);
    const snap1c = db.snapshot();
    expect(snap1c.accounts.find(a => a.id === 'orig1c')?.removedAt).toBeNull();
    expect(snap1c.accounts.find(a => a.id === 'dup1c')?.removedAt).toBeNull();
  });

  it('第 2 项：setRoute 恢复旧登录等异步后与 setNetworkBinding 后均重查，并发 setRoute 只成功一次，finalizeCommit 写绑定后重查失败撤回绑定', async () => {
    const root = createTempDir();
    tempRoots.push(root);
    const db = createFileDb(path.join(root, 'r3-item2.sqlite'));
    openDbs.push(db);

    const bindings = new Map<string, Route>();
    const runningMap = new Map<string, number>();
    const driver = createDeferredDriver();

    let inspectGate: { promise: Promise<void>; release: () => void } | null = null;
    let inspectEntered = 0;
    let bindingGate: { promise: Promise<void>; release: () => void } | null = null;
    let bindingEntered = 0;

    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db, {
        routeResolver: createDefaultRouteResolver(db, bindings),
        checkUsage: key => ({ ...makeDefaultUsage(), running: runningMap.get(key.id) ?? 0 }),
        setNetworkBinding: async (ref, route) => {
          bindings.set(`${ref.type}:${ref.accountId}`, { ...route });
          if (bindingGate) {
            bindingEntered += 1;
            await bindingGate.promise;
          }
        },
        clearNetworkBinding: ref => {
          bindings.delete(`${ref.type}:${ref.accountId}`);
        },
      }),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: {
          beginLogin: driver.beginLogin,
          inspectDir: async () => {
            if (inspectGate) {
              inspectEntered += 1;
              await inspectGate.promise;
            }
            return { loggedIn: true, identityHash: null };
          },
        },
      }),
    });
    activeFacades.push(facade);

    // 2a：同一账号两次并发 setRoute（恢复旧登录路径），inspectDir 挂起后放行，只能有一次成功且不破坏网络绑定
    const hostDirA = path.join(root, 'claude', 'host', 'host2a');
    const vmOldDirA = path.join(root, 'claude', 'vm', 'vmold2a');
    fs.mkdirSync(hostDirA, { recursive: true });
    fs.mkdirSync(vmOldDirA, { recursive: true });
    db.write([
      { op: 'add', family: 'claude', place: 'host', account: { id: 'host2a', dir: hostDirA, label: 'H2A', createdAt: 1, identityHash: sha('r3-2a') } },
      { op: 'add', family: 'claude', place: 'vm', account: { id: 'vmold2a', dir: vmOldDirA, label: 'VO2A', createdAt: 2, identityHash: sha('r3-2a') } },
      { op: 'remove', key: { family: 'claude', id: 'vmold2a' }, at: 10 },
    ]);

    let releaseInspect!: () => void;
    inspectGate = { promise: new Promise<void>(r => { releaseInspect = r; }), release: () => releaseInspect() };
    const settledP = Promise.allSettled([
      facade.setRoute('host2a', { place: 'vm', via: 'direct' }, 'claude'),
      facade.setRoute('host2a', { place: 'vm', via: 'direct' }, 'claude'),
    ]);
    await waitFor(() => inspectEntered === 1);
    inspectGate.release();
    inspectGate = null;

    const settled = await settledP;
    const okCount = settled.filter(s => s.status === 'fulfilled').length;
    const errCount = settled.filter(s => s.status === 'rejected').length;
    expect(okCount).toBe(1);
    expect(errCount).toBe(1);
    expect(db.resolveMovedTo({ family: 'claude', id: 'host2a' }).id).toBe('vmold2a');
    expect(bindings.get('claude:vmold2a')).toEqual({ place: 'vm', via: 'direct' });

    // 2a-2：inspectDir 等待期间原账号开始运行 → 写网络绑定前重查即拒绝，不改绑定也不写库
    const hostDirD = path.join(root, 'claude', 'host', 'host2d');
    const vmOldDirD = path.join(root, 'claude', 'vm', 'vmold2d');
    fs.mkdirSync(hostDirD, { recursive: true });
    fs.mkdirSync(vmOldDirD, { recursive: true });
    db.write([
      { op: 'add', family: 'claude', place: 'host', account: { id: 'host2d', dir: hostDirD, label: 'H2D', createdAt: 7, identityHash: sha('r3-2d') } },
      { op: 'add', family: 'claude', place: 'vm', account: { id: 'vmold2d', dir: vmOldDirD, label: 'VO2D', createdAt: 8, identityHash: sha('r3-2d') } },
      { op: 'remove', key: { family: 'claude', id: 'vmold2d' }, at: 30 },
    ]);
    let releaseInspectD!: () => void;
    inspectEntered = 0;
    inspectGate = { promise: new Promise<void>(r => { releaseInspectD = r; }), release: () => releaseInspectD() };
    const pD = facade.setRoute('host2d', { place: 'vm', via: 'direct' }, 'claude');
    await waitFor(() => inspectEntered === 1);
    runningMap.set('host2d', 1);
    inspectGate.release();
    inspectGate = null;
    await expect(pD).rejects.toThrow(/无法换位置|正在执行/);
    runningMap.delete('host2d');
    expect(bindings.has('claude:vmold2d')).toBe(false);
    expect(db.snapshot(true).accounts.find(a => a.id === 'host2d')?.removedAt).toBeNull();

    // 2b：setRoute 恢复旧登录在 setNetworkBinding 等待期间原账号开始运行 → 写库前重查拒绝，不写库且撤回网络绑定
    const hostDirB = path.join(root, 'claude', 'host', 'host2b');
    const vmOldDirB = path.join(root, 'claude', 'vm', 'vmold2b');
    fs.mkdirSync(hostDirB, { recursive: true });
    fs.mkdirSync(vmOldDirB, { recursive: true });
    db.write([
      { op: 'add', family: 'claude', place: 'host', account: { id: 'host2b', dir: hostDirB, label: 'H2B', createdAt: 3, identityHash: sha('r3-2b') } },
      { op: 'add', family: 'claude', place: 'vm', account: { id: 'vmold2b', dir: vmOldDirB, label: 'VO2B', createdAt: 4, identityHash: sha('r3-2b') } },
      { op: 'remove', key: { family: 'claude', id: 'vmold2b' }, at: 20 },
    ]);

    let releaseBindB!: () => void;
    bindingEntered = 0;
    bindingGate = { promise: new Promise<void>(r => { releaseBindB = r; }), release: () => releaseBindB() };
    const pB = facade.setRoute('host2b', { place: 'vm', via: 'node', nodeId: 'n1' }, 'claude');
    await waitFor(() => bindingEntered === 1);
    expect(bindings.get('claude:vmold2b')).toEqual({ place: 'vm', via: 'node', nodeId: 'n1' });
    runningMap.set('host2b', 1);
    bindingGate.release();
    bindingGate = null;

    await expect(pB).rejects.toThrow(/无法换位置|正在执行/);
    runningMap.delete('host2b');
    expect(bindings.has('claude:vmold2b')).toBe(false);
    const snap2b = db.snapshot(true);
    expect(snap2b.accounts.find(a => a.id === 'host2b')?.removedAt).toBeNull();
    expect(snap2b.accounts.find(a => a.id === 'vmold2b')?.removedAt).not.toBeNull();

    // 2c：finalizeCommit 里 setNetworkBinding 等待期间待替换原账号开始运行 → 重查失败，不写库且撤回绑定
    const hostDirC = path.join(root, 'claude', 'host', 'host2c');
    fs.mkdirSync(hostDirC, { recursive: true });
    db.write([
      { op: 'add', family: 'claude', place: 'host', account: { id: 'host2c', dir: hostDirC, label: 'H2C', createdAt: 5, identityHash: sha('r3-2c') } },
    ]);
    const res2c = await facade.setRoute('host2c', { place: 'vm', via: 'node', nodeId: 'n2' }, 'claude');
    expect(res2c.status).toBe('login-started');
    if (res2c.status !== 'login-started') return;
    const d2c = await waitFor(() => driver.logins[0]);

    let releaseBindC!: () => void;
    bindingEntered = 0;
    bindingGate = { promise: new Promise<void>(r => { releaseBindC = r; }), release: () => releaseBindC() };
    d2c.resolve({
      dir: d2c.ctx.dir,
      identityHash: sha('r3-2c'),
      commitAccount: makeCommitAccount(db, 'claude'),
    });
    await waitFor(() => bindingEntered === 1);
    expect(bindings.has(`claude:${d2c.ctx.accountId}`)).toBe(true);
    runningMap.set('host2c', 1);
    bindingGate.release();
    bindingGate = null;

    await waitFor(() => facade.getLogin(res2c.flow.flowId)?.status === 'failed');
    runningMap.delete('host2c');
    expect(bindings.has(`claude:${d2c.ctx.accountId}`)).toBe(false);
    const snap2c = db.snapshot();
    expect(snap2c.accounts.find(a => a.id === 'host2c')?.removedAt).toBeNull();
    expect(snap2c.accounts.find(a => a.id === d2c.ctx.accountId)).toBeUndefined();
  });

  it('第 3 项：换位置流程 updateRoute 拒绝改回原账号所在位置（以数据库为准），仍允许同目标位置切换出口', async () => {
    const root = createTempDir();
    tempRoots.push(root);
    const db = createFileDb(path.join(root, 'r3-item3.sqlite'));
    openDbs.push(db);

    const bindings = new Map<string, Route>();
    const driver = createDeferredDriver();
    let routeOk = false;

    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db, {
        routeResolver: createDefaultRouteResolver(db, bindings),
        checkRoute: route =>
          route.place === 'vm' && route.via === 'node' && !routeOk
            ? { ok: false, reason: '节点暂不可用', code: 'node-down' }
            : { ok: true },
        setNetworkBinding: (ref, route) => { bindings.set(`${ref.type}:${ref.accountId}`, { ...route }); },
        clearNetworkBinding: ref => { bindings.delete(`${ref.type}:${ref.accountId}`); },
      }),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: { beginLogin: driver.beginLogin },
      }),
    });
    activeFacades.push(facade);

    const hostDir = path.join(root, 'claude', 'host', 'host3');
    fs.mkdirSync(hostDir, { recursive: true });
    db.write([
      { op: 'add', family: 'claude', place: 'host', account: { id: 'host3', dir: hostDir, label: 'H3', createdAt: 1, identityHash: sha('r3-3') } },
    ]);

    const res = await facade.setRoute('host3', { place: 'vm', via: 'node', nodeId: 'bad-node' }, 'claude');
    expect(res.status).toBe('login-started');
    if (res.status !== 'login-started') return;
    await waitFor(() => facade.getLogin(res.flow.flowId)?.status === 'node-down');

    // 尝试改回原账号所在的 host：必须拒绝并提示取消换位置
    await expect(facade.updateLoginRoute(res.flow.flowId, { place: 'host' })).rejects.toThrow(/取消换位置/);
    expect(facade.getLogin(res.flow.flowId)?.status).toBe('node-down');
    expect(driver.logins.length).toBe(0);

    // 仍在目标位置 vm 改直连出口：允许并顺利完成换位置
    routeOk = true;
    await facade.updateLoginRoute(res.flow.flowId, { place: 'vm', via: 'direct' });
    const d3 = await waitFor(() => driver.logins[0]);
    d3.resolve({
      dir: d3.ctx.dir,
      identityHash: sha('r3-3'),
      commitAccount: makeCommitAccount(db, 'claude'),
    });
    await waitFor(() => facade.getLogin(res.flow.flowId)?.status === 'done');
    const done = facade.getLogin(res.flow.flowId)!;
    expect(db.resolveMovedTo({ family: 'claude', id: 'host3' }).id).toBe(done.accountId);
    expect(bindings.get(`claude:${done.accountId}`)).toEqual({ place: 'vm', via: 'direct' });
  });
});
