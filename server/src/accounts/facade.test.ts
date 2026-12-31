import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ACCOUNT_KINDS,
  ACCOUNT_KIND_ENGINE,
  MAIN_ENGINE_IDS,
  supportsVm,
  ACCOUNT_KIND_FAMILY,
  type AccountFamily,
  type AccountKind,
  type AccountPlace,
  type AccountRef,
  type AccountUsage,
  type LoginFlowEvent,
  type Route,
} from '@cosyee/shared';
import { EngineFault, fault, type VmHost, type VmStatus } from '../engine/contract.js';
import { sanitize } from '../workspaces.js';
import { createVmLifecycle, type VmLease, type VmLifecycle } from '../vm/lifecycle.js';
import { createDefaultAdapters, type DefaultAdaptersDeps } from './adapters/index.js';
import {
  createAccountFacade,
  getLoginInProgressInfo,
  LoginInProgressFault,
  type AccountFacade,
  type AccountFacadeBaseDeps,
  type RawNetworkBinding,
} from './facade.js';
import { AccountDatabase, type AccountChange } from './database.js';
import { Accounts } from './index.js';
import { DshAccounts } from './dsh.js';
import { createAccountPurge } from './account-purge.js';
import { createManagementSources, createManagerAdapterDeps } from './adapters/managers.js';
import { DEFAULT_CODEBUDDY_MODEL_MAP } from '../codebuddy/anthropic.js';
import { StateStore } from '../workspaces.js';
import { setActiveConfigDir } from '../paths.js';
import { createServer } from 'node:http';
import { createManageRoutes, loginPush } from './manageRoutes.js';
import { API_FILE } from './api-config.js';
import { replaceAuthFiles } from './fs.js';
import { sanitizeLoginMessage } from './loginFlow.js';
import { cleanupStagingDirs, commitStagedAccount, hasStagingMarker, LOGIN_STAGING_MARKER } from './loginStaging.js';
import { createRouteResolver } from './route.js';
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
  resolve(outcome: Omit<AdapterLoginOutcome, 'canCompareIdentity' | 'sameIdentity'>): void;
  reject(err: unknown): void;
  submittedCodes: string[];
  cancelled: boolean;
  cleanedUp: boolean;
}

function createDeferredDriver(db: AccountDatabase, opts?: { hangCancel?: boolean; hangCleanup?: boolean }) {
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
      resolve: outcome => res(Object.assign(outcome, {
        canCompareIdentity: ctx.kind !== 'api',
        sameIdentity: (id: string) => !!outcome.identityHash && db.get({ family: ACCOUNT_KIND_FAMILY[ctx.kind], id })?.identityHash === outcome.identityHash,
      })),
      reject: rej,
      submittedCodes: [],
      cancelled: false,
      cleanedUp: false,
    };
    logins.push(entry);
    ctx.onWaiting({
      url: SYNTH_URL,
      userCode: 'USER-1234',
      authCode: ctx.kind === 'agy' ? 'required' : ctx.kind === 'claude' ? 'optional' : 'none',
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
    vmId?: string;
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
        place: params.place, vmId: params.vmId,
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
    refreshPolicy: () => inner.refreshPolicy(),
    setPolicy: p => inner.setPolicy(p),
    start: () => inner.start(),
    stop: () => inner.stop(),
    beginShutdown: () => inner.beginShutdown(),
    shutdown: () => inner.shutdown(),
    activeUses: () => inner.activeUses(),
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

function rawBindingReader(bindingsMap: Map<string, Route>): (ref: AccountRef) => RawNetworkBinding {
  return ref => {
    const r = bindingsMap.get(`${ref.type}:${ref.accountId}`);
    if (!r || r.place !== 'vm' || r.via === 'unset') return { status: 'none' };
    return { status: 'bound', route: r };
  };
}

import { LoginTargets } from './loginTargets.js';

function createBaseFacadeDeps(
  db: AccountDatabase,
  overrides: Partial<AccountFacadeBaseDeps> = {},
): AccountFacadeBaseDeps {
  const vmCtrl = createFakeVmHost('stopped');
  const defaultVm = createTrackedVmLifecycle(vmCtrl.host);
  return {
    db,
    loginTargets: overrides.loginTargets ?? new LoginTargets(() => {}),
    management: {
      dedupe: async () => ({ removed: 0, skipped: 0 }),
      modelMapOptions: async () => ({ source: { label: 'test', autoUpdates: false }, models: [] }),
      saveGroupModelMap: async () => {},
      previewApiModels: async () => ({ url: '', models: [] }),
      localImports: () => [],
    },
    updateLimit: () => {},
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
    readNetworkBinding: overrides.readNetworkBinding ?? (() => ({ status: 'none' })),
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
      isDirProtected: () => false,
      reloginProblem: () => null,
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
      setResetProbe: () => {},
    };
  };

  return {
    claude: mergeDefined(
      {
        ...baseFor('claude'),
        defaultAccountDir: () => path.join(root, 'claude', 'default-home'),
        resetProbe: () => ({ ok: true }),
      },
      overrides.claude,
    ),
    api: mergeDefined(
      {
        ...baseFor('api'),
        setApiTag: () => {},
        updateModelMap: () => ({ ok: true }),
      },
      overrides.api,
    ),
    kiro: mergeDefined(
      {
        ...baseFor('kiro'),
        updateModelMap: async () => {},
        serviceStatus: () => ({ running: false }),
        serviceStart: () => ({ running: true }),
        serviceStop: () => ({ running: false }),
      },
      overrides.kiro,
    ),
    agy: mergeDefined(
      {
        ...baseFor('agy'),
        resetProbe: () => ({ ok: true }),
      },
      overrides.agy,
    ),
    codex: mergeDefined(
      {
        ...baseFor('codex'),
        defaultAccountDir: () => path.join(root, 'codex', 'default-home'),
        resetProbe: () => ({ ok: true }),
      },
      overrides.codex,
    ),
    pi: mergeDefined(
      {
        ...baseFor('pi'),
        modelsView: async () => ({ range: 'auto', models: [] }),
        manageModels: () => ({ ok: true }),
      },
      overrides.pi,
    ),
    codebuddy: mergeDefined(
      {
        ...baseFor('codebuddy'),
        createMain: () => ({ ok: true }),
      },
      overrides.codebuddy,
    ),
    dsh: mergeDefined(
      {
        ...baseFor('dsh'),
      },
      overrides.dsh,
    ),
  };
}

const tempRoots: string[] = [];
const openDbs: AccountDatabase[] = [];
const activeFacades: AccountFacade[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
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

it('七类引擎均声明登录环境，能否启动只由登记表决定', () => {
  const root = createTempDir(), db = createMemoryDb();
  tempRoots.push(root); openDbs.push(db);
  const adapters = createDefaultAdapters(createFullAdapterDeps(root, db));
  const types = new Set<string>();
  for (const kind of ACCOUNT_KINDS) {
    const adapter = adapters[kind];
    const type = ACCOUNT_KIND_ENGINE[kind];
    expect(adapter.capabilities().places.includes('vm')).toBe(supportsVm(type));
    if (kind === 'api') { expect(adapter.vmLogin('apiKey')).toBeNull(); continue; }
    types.add(type);
    for (const method of adapter.capabilities().loginMethods) {
      if (!method.places.includes('vm')) continue;
      const spec = adapter.vmLogin(method.id)!;
      expect(spec.command).toBeTruthy();
      expect(spec.site).toBeTypeOf('function');
      expect(spec.args).toBeTypeOf('function');
      expect(['vm', 'none']).toContain(spec.browser);
      expect(spec.port).toBeNull();
      if (kind === 'pi') expect(spec).toMatchObject({ browser: method.id === 'oauth' ? 'vm' : 'none', port: null });
      else if (kind === 'dsh') expect(spec).toMatchObject({ browser: 'none', port: null });
      else if (supportsVm(type) && kind !== 'codex') expect(spec).toMatchObject({ browser: 'vm', port: null });
    }
  }
  expect(types).toEqual(new Set(MAIN_ENGINE_IDS));
  expect(() => adapters.codex.vmLogin('chatgpt')).toThrow(/本机浏览器/);
  expect(() => adapters.dsh.vmLogin('account')).toThrow(/本机浏览器/);
  expect(adapters.codex.vmLogin('deviceAuth')).toMatchObject({ browser: 'vm', port: null });
  expect(adapters.codex.vmLogin('apiKey')).toMatchObject({ browser: 'none', port: null });
});

it('管理列表只展示实际登录的本机身份，保留登录失效的手动账号', () => {
  const root = createTempDir(), db = createMemoryDb();
  tempRoots.push(root); openDbs.push(db);
  const facade = createAccountFacade({ ...createBaseFacadeDeps(db), adapterDeps: createFullAdapterDeps(root, db) });
  activeFacades.push(facade);
  expect(facade.list()).toEqual([]);
  for (const family of ['claude', 'codex', 'agy'] as const) {
    const key = { family, id: 'default' };
    db.write([{ op: 'observe', key, generation: db.get(key)!.generation, value: { at: 1, login: { status: 'loggedIn' } } }]);
  }
  expect(facade.list().map(a => a.kind).sort()).toEqual(['claude', 'codex']);
  expect(facade.list('agy')).toEqual([]);
  const key = { family: 'agy', id: 'manual01' } as const;
  db.write([
    { op: 'add', family: key.family, place: 'host', account: { id: key.id, dir: path.join(root, key.id), createdAt: 1, label: '' } },
    { op: 'active', family: key.family, id: key.id },
    { op: 'observe', key, generation: 1, value: { at: 2, login: { status: 'invalid' } } },
  ]);
  expect(facade.list('agy')).toMatchObject([{ id: key.id, loggedIn: false, isDefault: true }]);
  db.write([{ op: 'remove', key, at: 3 }]);
  expect(facade.list('agy')).toEqual([]);
});

it('跨族同 ID 不共享委派默认和当前账号', () => {
  const root = createTempDir(), db = createMemoryDb();
  tempRoots.push(root); openDbs.push(db);
  const id = 'same0001';
  for (const family of ['claude', 'dsh'] as const) db.write([{ op: 'add', family, place: 'host',
    account: { id, dir: path.join(root, family), createdAt: 1, label: '' } }]);
  db.write([{ op: 'delegate', group: 'dsh', id }, { op: 'active', family: 'dsh', id }]);
  const facade = createAccountFacade({ ...createBaseFacadeDeps(db), adapterDeps: createFullAdapterDeps(root, db) });
  activeFacades.push(facade);
  expect(facade.list('dsh').find(a => a.id === id)).toMatchObject({ isDefault: true, delegateDefaults: ['dsh'] });
  expect(facade.list('claude').find(a => a.id === id)).toMatchObject({ isDefault: false, delegateDefaults: [] });
});

it('管理 HTTP：真实桥接主账号的生命周期与 Claude、DSH 去重', async () => {
  const root = createTempDir(), dirs = path.join(root, 'accounts');
  tempRoots.push(root);
  vi.stubEnv('COSYEE_ACCOUNTS_DIR', dirs);
  vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(root, 'base'));
  fs.mkdirSync(path.join(root, 'base'));
  fs.writeFileSync(path.join(root, 'base', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'mock', refreshToken: 'mock' } }));
  fs.writeFileSync(path.join(root, 'base', '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'local' } }));
  const file = path.join(root, 'state.json');
  fs.writeFileSync(file, JSON.stringify({ accounts: { list: [], active: null, sessions: {} } }));
  const store = new StateStore(file, { file: file + '.sqlite' });
  const db = store.accountDb;
  const accounts = new Accounts({ store, running: () => 0, stop: async () => {}, onChanged: () => {},
    codebuddyBaseUrl: () => 'http://127.0.0.1:1/codebuddy', codebuddyInfo: () => ({ name: 'source', loggedIn: true }),
    resolveClaude: () => 'fake', runTest: async () => ({ ok: true, ms: 1, model: 'm' }), fetchCliModels: async () => null });
  const dsh = new DshAccounts({ store, running: () => 0 });
  const sources = { accounts, dsh, accountDb: db } as unknown as Parameters<typeof createManagementSources>[0];
  const { api, claude } = createManagerAdapterDeps(sources);
  const facade = createAccountFacade({ ...createBaseFacadeDeps(db), management: createManagementSources(sources),
    adapterDeps: createFullAdapterDeps(root, db, { api, claude }), purgeAccount: createAccountPurge(db, { inspect: () => ({
      root: dirs, protectedDirs: [], running: false, loggingIn: false, shared: false, sourceBound: false,
      ownsDirectory: true, external: 'localOnly',
    }) }) });
  const handle = createManageRoutes({ facade, beginAccountMutation: () => (res, { value }) => res.end(JSON.stringify({ value })) });
  const server = createServer((req, res) => { void handle(req, res, new URL(req.url!, 'http://localhost'), 'session'); });
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('未监听');
    const call = async (url: string, body?: object, status = 200) => {
      const res = await fetch(`http://127.0.0.1:${addr.port}/api/manage/${url}`, {
        method: body ? 'POST' : 'GET', body: JSON.stringify(body), headers: { 'x-cosyee-ui-client': sha('owner') },
      });
      expect(res.status, url).toBe(status);
      return res.json();
    };
    const source = 'buddy001';
    db.write([{ op: 'add', family: 'codebuddy', place: 'host', account: {
      id: source, label: '', dir: path.join(root, source), createdAt: 1, source: 'browser',
    } }]);
    accounts.registerModelMapSource({ id: 'codebuddy', label: 'CodeBuddy', autoUpdates: false,
      match: c => !!c.codebuddy, list: async () => ['m'], restore: id => accounts.replaceModelMap(id, DEFAULT_CODEBUDDY_MODEL_MAP) });
    const id = await accounts.addCodeBuddyMain(source, '', SYNTH_API_KEY, DEFAULT_CODEBUDDY_MODEL_MAP);
    const key = { family: 'claude', id } as const, prefix = `accounts/api/${id}/`;
    expect(await call('accounts')).toContainEqual(expect.objectContaining({ id, kind: 'api', reloginProblem: '由 CodeBuddy 账号生成，请到来源账号重新登录' }));
    expect(await call('api-models', { id }, 400)).toEqual({ error: 'CodeBuddy 主代理账号不能通过 API 账号接口修改' });
    expect(await call('logins', { kind: 'api', accountId: id, route: { place: 'host' }, method: 'apiKey' }, 400))
      .toEqual({ error: '由 CodeBuddy 账号生成，请到来源账号重新登录' });
    expect(await call('logins', { kind: 'api', accountId: 'default', route: { place: 'host' }, method: 'apiKey' }, 400)).toEqual({ error: '账号请求参数不合法' });
    expect(await call(`model-map?kind=api&id=${id}`)).toMatchObject({ models: ['m'] });
    await call(prefix + 'actions/model-map', { models: { fallback: 'm' } });
    for (const models of [
      { fallback: 'm', alias: { sonnet: { id: 'bad id' } } },
      { fallback: 'bad id', extra: [{ id: 'ok' }] },
      { fallback: 'm', extra: [{ id: 'ok' }, { id: 'bad id' }] },
      { extra: [{ id: 'ok' }, { id: 'ok' }] },
      { extra: Array.from({ length: 31 }, (_, i) => ({ id: `m-${i}` })) },
    ]) {
      for (const result of [await call(prefix + 'actions/model-map', { models }, 400),
        await call('model-map', { tag: 'team', models }, 400)]) {
        expect(result).toMatchObject({ error: expect.stringContaining('模型 ID') });
      }
    }
    await call(prefix + 'actions/api-tag', { tag: 'team' });
    await call(prefix + 'label', { label: 'bridge' });
    await call(prefix + 'max-runs', { maxRuns: 3 });
    await call(prefix + 'shown', { shown: false });
    expect(db.get(key)?.shown).toBe(false);
    await call(prefix + 'shown', { shown: true });
    await call('active', { kind: 'api', accountId: id });
    await call('delegate-default', { group: 'api', accountId: id });
    expect(await call('accounts?kind=api')).toContainEqual(expect.objectContaining({ id, isDefault: true, delegateDefaults: ['api'] }));
    await call('delegate-default', { group: 'api', accountId: null });
    await call('active', { kind: 'api', accountId: null });
    await call(prefix + 'disabled', { disabled: true });
    expect(await call(prefix + 'test', {})).toMatchObject({ ok: true });
    expect(db.get(key)).toMatchObject({ label: 'bridge', disabled: true, maxRuns: 3, api: { tag: 'team', models: { fallback: 'm' } } });
    await call(prefix + 'remove', {});
    expect(db.get(key)?.removedAt).toEqual(expect.any(Number));
    await call(prefix + 'purge', { confirm: 'purge' });
    expect(db.hasReservedId(key)).toBe(true);
    expect(db.get({ family: 'codebuddy', id: source })?.removedAt).toBeNull();
    for (const family of ['claude', 'dsh'] as const) {
      const add = (id: string, createdAt: number) => {
        const dir = path.join(root, family, id);
        fs.mkdirSync(dir, { recursive: true });
        if (family === 'claude') {
          fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'mock', refreshToken: 'mock' } }));
          fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'same' } }));
        }
        db.write([{ op: 'add', directoryPlace: 'host', family, place: 'host', account: { id, dir, label: '', createdAt, identityHash: sha('same') } }]);
      };
      add('keep0001', 1); add('old00001', 2);
      const old = await (family === 'claude' ? accounts : dsh).dedupe();
      expect(old).toEqual({ removed: 1, skipped: 0 });
      expect(db.get({ family, id: 'old00001' })?.removedAt).toEqual(expect.any(Number));
      add('new00001', 3);
      expect((await call('dedupe', { family })).value).toEqual(old);
      expect(db.get({ family, id: 'new00001' })?.removedAt).toEqual(expect.any(Number));
      expect(db.get({ family, id: 'keep0001' })?.removedAt).toBeNull();
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await facade.dispose(); accounts.dispose(); dsh.dispose(); await store.idle(); store.closeAccounts();
    setActiveConfigDir(null); vi.unstubAllEnvs();
  }
});

it('登录广播不带错误和提示正文', () => {
  const event = { flowId: 'flow', error: SYNTH_EMAIL, warning: SYNTH_URL } as unknown as Parameters<typeof loginPush>[0];
  expect(loginPush(event)).toEqual({ t: 'accounts.login', event: { flowId: 'flow' } });
});

it('管理 HTTP：文件库、回执、权限、所有路由的参数边界及登录发起者', async () => {
  const root = createTempDir();
  tempRoots.push(root);
  const db = createFileDb(path.join(root, 'accounts.sqlite'));
  openDbs.push(db);
  const key = { family: 'claude' as const, id: 'acc1' };
  const dir = path.join(root, 'account');
  fs.mkdirSync(dir);
  db.setNodeBindingCheck(() => 'unreadable');
  db.write([{ op: 'add', family: 'claude', account: { id: key.id, dir, label: 'test', createdAt: 1 } }]);
  const driver = createDeferredDriver(db), updateLimit = vi.fn(), notify = vi.fn(), purge = vi.fn();
  const seen: string[] = [];
  let busy = false, unknown = false;
  const facade = createAccountFacade({
    ...createBaseFacadeDeps(db, {
      updateLimit, purgeAccount: purge, onDelegateDefaultChanged: notify,
      checkUsage: () => { if (unknown) throw new Error(SYNTH_EMAIL); return { ...makeDefaultUsage(), running: +busy }; },
      onLoginEvent: e => seen.push(JSON.stringify(loginPush(e))), log: s => seen.push(s),
    }),
    adapterDeps: createFullAdapterDeps(root, db, { claude: { beginLogin: driver.beginLogin } }),
  });
  activeFacades.push(facade);
  const handle = createManageRoutes({ facade, beginAccountMutation: () => (res, { value }) => {
    res.end(JSON.stringify({ value, delta: null, revision: db.revision }));
  } });
  const server = createServer((req, res) => { void handle(req, res, new URL(req.url!, 'http://localhost'), 'session'); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('未监听');
  const owner = sha('owner'), other = sha('other');
  const base = `http://127.0.0.1:${addr.port}/api/manage/`;
  async function call(url: string, body?: object, status = 200, ui = owner, agent = false) {
    const res = await fetch(base + url, { method: body ? 'POST' : 'GET', body: JSON.stringify(body),
      headers: { ...(ui && { 'x-cosyee-ui-client': ui }), ...(agent && { 'x-cosyee-agent-token': 'test' }) } });
    const raw = await res.text();
    expect(res.status, url).toBe(status);
    const result = JSON.parse(raw);
    if (!(ui === owner && status === 200 && result?.flowId)) seen.push(raw);
    return result;
  }
  async function check(url: string, body?: object) {
    await call(url, body, 403, owner, true);
    await call(body ? url : url + (url.includes('?') ? '&' : '?') + 'unexpected=1', body && { ...body, unexpected: 1 }, 400);
    return call(url, body);
  }
  const prefix = 'accounts/claude/acc1/';
  try {
    expect(await check('capabilities')).toHaveLength(8);
    await check('accounts?kind=claude'); await call('accounts?kind=invalid', undefined, 400);
    await call('accounts/claude/missing/removal', undefined, 404);
    await check('imports?kind=kiro');
    await call(prefix + 'place', { place: 'vm' }, 400);
    await check(prefix + 'place', { place: 'host' });
    await call(prefix + 'place', { place: 'host' }, 409);
    await check(prefix + 'route', { route: { place: 'host' } });
    await call(prefix + 'route', { route: { place: 'vm', vmId: 'legacy', via: 'direct' } }, 400, '');
    await call(prefix + 'route', { route: { place: 'vm', via: 'direct' } }, 400);
    await call(prefix + 'route', { route: { place: 'vm', vmId: 'legacy', via: 'unset' } }, 400);
    await call(prefix + 'route', { route: { place: 'host', vmId: 'legacy' } }, 400);
    await check(prefix + 'label', { label: 'new' });
    await call(prefix + 'label', { label: 'x'.repeat(4096) }, 413);
    await check(prefix + 'shown', { shown: false });
    await call(prefix + 'max-runs', { maxRuns: 65 }, 400);
    expect(await check(prefix + 'max-runs', { maxRuns: 64 })).toMatchObject({ revision: db.revision, delta: null });
    expect(updateLimit).toHaveBeenCalledWith(key, 64);
    await check('groups', { op: 'create', family: key.family, name: 'A' });
    const [{ groupId }] = await check('groups');
    await check(prefix + 'group', { groupId });
    await check('groups', { op: 'rename', groupId, family: key.family, name: 'B' });
    await check('groups', { op: 'delete', groupId, family: key.family });
    await call('groups', { op: 'delete', groupId, family: key.family }, 404);
    await check('active', { kind: key.family, accountId: null });
    busy = true; await call(prefix + 'disabled', { disabled: true }, 409); busy = false;
    unknown = true; await call(prefix + 'disabled', { disabled: true }, 409); unknown = false;
    await check(prefix + 'disabled', { disabled: true });
    const delegate = { group: key.family, accountId: key.id };
    await call('delegate-default', delegate, 400);
    await check(prefix + 'disabled', { disabled: false });
    await call('delegate-default', { ...delegate, group: 'api' }, 404);
    notify.mockClear(); await check('delegate-default', delegate); expect(notify).toHaveBeenCalledWith('claude');
    await check('delegate-default', { ...delegate, accountId: null });
    for (const family of new Set(Object.values(ACCOUNT_KIND_FAMILY))) await check('dedupe', { family });
    await check(prefix + 'test', {}); await check(prefix + 'models?refresh=1');
    for (const op of ['test', 'models'] as const) {
      let pending: AbortSignal | undefined;
      const waitForAbort = (_id: string, opts?: { signal?: AbortSignal }) => new Promise<never>((_, reject) => {
        pending = opts?.signal;
        pending?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
      const spy = op === 'test' ? vi.spyOn(facade, 'test').mockImplementation(waitForAbort)
        : vi.spyOn(facade, 'models').mockImplementation(waitForAbort);
      const ac = new AbortController();
      const request = fetch(base + prefix + op, { signal: ac.signal, method: op === 'test' ? 'POST' : 'GET' }).catch(() => null);
      await waitFor(() => pending);
      ac.abort(); await request; await waitFor(() => pending?.aborted);
      spy.mockRestore();
    }
    await check(prefix + 'actions/reset-probe-enabled', { enabled: true });
    await call(prefix + 'actions/service-stop', {}, 400);
    await check('model-map?tag=team'); await check('model-map', { tag: 'team', models: { fallback: 'm' } });
    await call('api-models', { baseUrl: '', apiKey: SYNTH_API_KEY }, 409);
    await check('api-models', { baseUrl: '', apiKey: SYNTH_API_KEY, place: 'host' });
    await call('api-models', { apiKey: 'x'.repeat(1024 * 1024) }, 413);
    const login = { kind: 'claude', route: { place: 'host' } };
    await call('logins', login, 400, '');
    const { flowId } = await check('logins', login);
    const path = `logins/${flowId}`;
    await waitFor(() => driver.logins[0]);
    expect((await check(path)).waiting.url === SYNTH_URL).toBe(true);
    expect((await check('logins'))[0].mine).toBe(true);
    expect((await call('logins', undefined, 200, other))[0].mine).toBe(false);
    expect((await call(path, undefined, 403, other)).code).toBe('login-owned-elsewhere');
    await call(path + '/code', { code: SYNTH_CODE }, 403, other);
    await check(path + '/code', { code: SYNTH_CODE });
    expect(driver.logins[0].submittedCodes).toHaveLength(1);
    await call(path + '/answer', { promptId: 'old', value: SYNTH_CODE }, 409);
    // 登录状态机各分支由下方门面用例覆盖，这里隔离 HTTP 分派与字段校验。
    const view = facade.getLogin(flowId)!;
    vi.spyOn(facade, 'getLogin').mockReturnValue({ ...view, waiting: { ...view.waiting!, prompt: { id: 'p', kind: 'text', message: '?' } } });
    for (const method of ['submitLoginAnswer', 'retryLogin', 'confirmInstallVm', 'updateLoginRoute', 'resolveDuplicate'] as const) {
      vi.spyOn(facade, method).mockResolvedValue(view);
    }
    await check(path + '/answer', { promptId: 'p', value: SYNTH_CODE });
    await check(path + '/install', {}); await check(path + '/retry', {});
    await check(path + '/route', { route: { place: 'host' } }); await check(path + '/duplicate', { decision: 'discard' });
    vi.restoreAllMocks();
    await call(path + '/cancel', { unknown: true }, 400); await call(path + '/cancel', {}, 200, other);
    expect(driver.logins[0].cancelled).toBe(true);
    await check(prefix + 'removal');
    await call(prefix + 'remove', { force: 'true' }, 400);
    const remove = vi.spyOn(facade, 'remove').mockResolvedValueOnce().mockResolvedValueOnce();
    await check(prefix + 'remove', { force: true });
    expect(remove).toHaveBeenLastCalledWith(key.id, 'claude', true);
    await check(prefix + 'remove', { force: false });
    expect(remove).toHaveBeenLastCalledWith(key.id, 'claude');
    await check(prefix + 'remove', {});
    expect(remove).toHaveBeenLastCalledWith(key.id, 'claude');
    await check(prefix + 'purge', { confirm: 'purge' }); expect(purge).toHaveBeenCalledTimes(1);
    for (const secret of [SYNTH_URL, SYNTH_EMAIL, SYNTH_CODE, SYNTH_API_KEY, owner, other]) expect(seen.some(s => s.includes(secret))).toBe(false);
  } finally {
    vi.restoreAllMocks();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

describe('真实管理器延迟提交', () => {
  it('API 在提交前不登记，重登在提交前不覆盖旧文件，失败时回滚', async () => {
    const root = createTempDir();
    tempRoots.push(root);
    const db = createMemoryDb();
    const store = Object.create(StateStore.prototype, { accountDb: { value: db } }) as StateStore;
    const onChanged = vi.fn();
    let processes = 0;
    const manager = new Accounts({ store, running: () => 0, processes: () => processes, stop: async () => {}, onChanged });
    let prepared: AdapterLoginOutcome | undefined;
    let gate = createManualDeferred();
    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db),
      adapterDeps: createFullAdapterDeps(root, db, {
        api: {
          reloginProblem: id => db.get({ family: 'claude', id })?.disabled ? '该账号已停用' : null,
          inspectDir: dir => manager.inspectApiDir(dir),
          beginLogin: async ctx => {
            const handle = await manager.beginApiLogin(ctx);
            return { ...handle, done: handle.done.then(async result => {
              prepared = result;
              await gate.promise;
              return result;
            }) };
          },
        },
      }),
    });
    try {
      const start = (accountId?: string) => facade.startLogin({
        kind: 'api', route: { place: 'host' }, method: 'apiKey', accountId,
        apiKey: accountId ? 'synthetic-next' : 'synthetic-first', extra: { authType: 'authToken', tag: 'group' },
      });
      const before = db.snapshot().accounts.length;
      const add = start();
      const staged = await waitFor(() => prepared);
      expect(db.snapshot().accounts).toHaveLength(before);
      expect(hasStagingMarker(staged.dir)).toBe(true);
      expect(onChanged).not.toHaveBeenCalled();
      gate.resolve();
      const id = await waitFor(() => facade.getLogin(add.flowId)?.accountId);
      expect(db.get({ family: 'claude', id })?.api).toMatchObject({ authType: 'authToken', tag: 'group' });
      expect(hasStagingMarker(staged.dir)).toBe(false);
      expect(onChanged).toHaveBeenCalledTimes(1);
      expect(facade.list('api')[0]?.reloginProblem).toBeNull();
      const key = { family: 'claude' as const, id };
      db.write([{ op: 'patch', key, patch: { disabled: true } }]);
      expect(facade.list('api')[0]?.reloginProblem).toBe('该账号已停用');
      db.write([{ op: 'patch', key, patch: { disabled: false } }]);
      const file = path.join(staged.dir, API_FILE);
      const original = fs.readFileSync(file);
      prepared = undefined;
      gate = createManualDeferred();
      const retry = start(id);
      await waitFor(() => prepared);
      expect(original.equals(fs.readFileSync(file))).toBe(true);
      const fail = vi.spyOn(db, 'write').mockImplementationOnce(() => { throw new Error('写入失败'); });
      gate.resolve();
      await waitFor(() => facade.getLogin(retry.flowId)?.status === 'failed');
      fail.mockRestore();
      expect(original.equals(fs.readFileSync(file))).toBe(true);
      expect(onChanged).toHaveBeenCalledTimes(1);
      prepared = undefined;
      gate = createManualDeferred();
      const restarted = start(id);
      await waitFor(() => prepared);
      processes = 1;
      gate.resolve();
      await waitFor(() => facade.getLogin(restarted.flowId)?.status === 'failed');
      expect(original.equals(fs.readFileSync(file))).toBe(true);
      expect(onChanged).toHaveBeenCalledTimes(1);
      processes = 0;
      const success = start(id);
      await waitFor(() => facade.getLogin(success.flowId)?.status === 'done');
      expect(original.equals(fs.readFileSync(file))).toBe(false);
      expect(onChanged).toHaveBeenCalledTimes(2);
      const edit = async (patch: { baseUrl?: string; apiKey?: string }) => {
        const flow = facade.startLogin({ kind: 'api', route: { place: 'host' }, accountId: id, ...patch });
        await waitFor(() => facade.getLogin(flow.flowId)?.status === 'done');
        return JSON.parse(fs.readFileSync(file, 'utf8'));
      };
      const custom = { baseUrl: 'https://api.example.invalid', apiKey: 'synthetic-custom' };
      expect(await edit(custom)).toMatchObject(custom);
      expect(await edit({})).toMatchObject(custom);
      expect(await edit({ baseUrl: '', apiKey: 'synthetic-official' })).toMatchObject({ baseUrl: '' });
      expect(() => facade.startLogin({ kind: 'api', route: { place: 'host' }, accountId: 'default' })).toThrow();
    } finally {
      gate.resolve();
      await facade.dispose();
      manager.dispose();
      db.close();
    }
  });

  it('第二次迁移失败整批回滚，再提交以第一项属性为准', () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);
    const family = 'claude' as const;
    const add = (id: string) => ({ op: 'add' as const, family,
      account: { id, label: id, dir: path.join(root, id), createdAt: 1 } });
    db.write([add('source01'), add('target01'),
      { op: 'patch', key: { family, id: 'source01' }, patch: { maxRuns: 3 } },
      { op: 'patch', key: { family, id: 'target01' }, patch: { maxRuns: 5 } }]);
    const fresh = add('fresh001');
    const commit = (second: string) => commitStagedAccount(db, fresh, [], {
      ...fresh.account, place: 'vm', vmId: 'legacy', identityHash: null,
      replaces: ['source01', second].map(id => ({ key: { family, id } })),
    });
    const before = db.snapshot();
    expect(() => commit('missing1')).toThrow();
    expect(db.snapshot()).toEqual(before);
    commit('target01');
    expect(db.get({ family, id: 'fresh001' })?.maxRuns).toBe(3);
    for (const id of ['source01', 'target01']) expect(db.get({ family, id })?.movedTo).toBe('fresh001');
  });
});

describe('AccountFacade 能力契约、必填依赖与委托语义（A2/A3/A11/B1/B5）', () => {
  it('B1/B5：capabilities 完整暴露各类型登录方式与字段、canMoveLocalDefault、引擎位置与强类型 runAction', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    const resetSpy = vi.fn().mockReturnValue({ cleared: true });
    const modelMapSpy = vi.fn().mockReturnValue({ updated: true });

    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: { resetProbe: resetSpy },
        api: { updateModelMap: modelMapSpy },
      }),
    });
    activeFacades.push(facade);

    const caps = facade.capabilities();
    expect(Object.keys(caps).sort()).toEqual([...ACCOUNT_KINDS].sort());
    for (const hostOnlyKind of ACCOUNT_KINDS.filter(k => !supportsVm(ACCOUNT_KIND_ENGINE[k]))) {
      expect(caps[hostOnlyKind].places).toEqual(['host']);
      expect(caps[hostOnlyKind].vmUnavailableReason).toBeTruthy();
    }
    for (const dualKind of ACCOUNT_KINDS.filter(k => supportsVm(ACCOUNT_KIND_ENGINE[k]))) {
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
      'startUrl',
    ]);
    expect(caps.kiro.loginMethods.find(m => m.id === 'kiroIde')!.places).toEqual(['host']);
    expect(caps.agy.loginMethods.map(m => m.id)).toEqual(['oauth']);
    expect(caps.agy.loginMethods[0]?.authCode).toBe('required');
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
      facade.runAction('api1', 'model-map', { kind: 'api', payload: { models: { fallback: 'm1' } } }),
    ).resolves.toEqual({ updated: true });
    expect(modelMapSpy).toHaveBeenCalledWith('api1', { models: { fallback: 'm1' } });
    await expect(
      facade.runAction('acc1', 'service-status', { kind: 'claude' }),
    ).rejects.toThrow(/未声明动作/);
  });

  it('A2：boundSessions > 0 不阻止移除与换位置（仍在 usage 返回），running > 0 才阻止', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    let running = 0;
    const boundSessions = 3;
    const forceRemove = vi.fn(async (_ref: AccountRef) => {});
    const removeSpy = vi.fn((id: string) => {
      db.write([{ op: 'remove', key: { family: 'claude', id }, at: Date.now() }]);
    });

    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db, {
        forceRemove, checkUsage: () => ({ running, boundSessions, isDefault: false, delegateDefault: [] }),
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
    await expect(facade.remove('acc1', 'claude', false)).rejects.toThrow(/正在使用/);
    expect(forceRemove).not.toHaveBeenCalled();
    await facade.remove('acc1', 'claude', true);
    expect(forceRemove).toHaveBeenCalledWith(expect.objectContaining({ type: 'claude', accountId: 'acc1' }));
    expect(removeSpy).not.toHaveBeenCalled();
    await expect(facade.setRoute('acc1', { place: 'vm', vmId: 'legacy', via: 'direct' }, 'claude')).rejects.toThrow(/正在使用/);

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
    const delegateChanged: string[] = [];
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
      const driver = createDeferredDriver(db);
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
      const fOk = facade.startLogin({ kind, route: { place: 'host' }, label: ` ${kind}\n${'长'.repeat(60)}` });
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
      expect(db.snapshot().accounts.find(a => a.id === okDone.accountId)?.label).toBe(`${kind} ${'长'.repeat(60)}`.slice(0, 40));
      expect(fs.existsSync(dOk.ctx.dir)).toBe(true);
      expect(hasStagingMarker(dOk.ctx.dir)).toBe(false);
      expect(vmLifecycle.activeLeases()).toBe(0);

      // 2. 失败
      const fFail = facade.startLogin({ kind, route: { place: 'host' }, label: `${kind}-fail` });
      const dFail = await waitFor(() => driver.logins[1]);
      const upstream = 'synthetic-upstream-diagnostic';
      dFail.reject(new Error(`auth failed for ${SYNTH_EMAIL} at ${SYNTH_URL} Bearer ${SYNTH_API_KEY} ${dFail.ctx.dir} ${upstream}`));
      const failView = await waitFor(() => {
        const v = facade.getLogin(fFail.flowId);
        return v && v.status === 'failed' ? v : null;
      });
      expect(failView.error).toBeTruthy();
      const views = [facade.list(kind), facade.listLogins(), okDone, failView];
      for (const value of [SYNTH_EMAIL, SYNTH_URL, SYNTH_API_KEY, dFail.ctx.dir, dOk.ctx.dir, upstream]) {
        const encoded = JSON.stringify(value).slice(1, -1);
        expect(JSON.stringify(views).includes(encoded), kind).toBe(false);
      }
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
    const claudeDriver = createDeferredDriver(db);
    const agyDriver = createDeferredDriver(db);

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
    const driver = createDeferredDriver(db);
    const sameHash = sha('local-default-identity');

    db.setPlace({ family: 'claude', id: 'default' }, 'host');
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
    const res1 = await facade.setRoute('default', { place: 'vm', vmId: 'legacy', via: 'direct' }, 'claude');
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
    db.setNodeBindingCheck(() => 'node');
    db.write([{ op: 'add', family: 'claude', directoryPlace: 'host', account: { id: 'legacy1', dir: accDir, label: 'Legacy', createdAt: 1 } }]);
    db.setNodeBindingCheck(undefined);
    expect(db.placeOf({ family: 'claude', id: 'legacy1' })).toBeNull();

    fs.rmdirSync(accDir);
    await expect(facade.setRoute('legacy1', { place: 'host' }, 'claude')).rejects.toThrow(/恢复目录/);
    expect(db.selectedPlace({ family: 'claude', id: 'legacy1' })).toBeNull();
    fs.mkdirSync(accDir);
    const res = await facade.setRoute('legacy1', { place: 'host' }, 'claude');
    expect(res).toEqual({ status: 'updated', accountId: 'legacy1', route: { place: 'host' } });
    expect(db.selectedPlace({ family: 'claude', id: 'legacy1' })).toBe('host');
  });

  it.each([
    ['host', 'vm'], ['vm', 'vm'], ['vm', 'host'], ['unknown-vm', 'vm'], ['unknown-vm', 'host'],
  ] as const)('旧目录 %s 显式选 %s：独立登录，取消或失败保持不可运行，回滚后可重试', async (source, destination) => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);
    const key = { family: 'claude', id: 'oldroute' } as const;
    const dir = path.join(root, 'claude', source === 'host' ? 'host' : 'vm', key.id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'marker'), 'synthetic');
    const identityHash = sha('oldroute');
    db.write([{ op: 'add', family: key.family, directoryPlace: source === 'host' ? 'host' : 'vm',
      account: { id: key.id, dir, label: 'Legacy', createdAt: 1, identityHash } }]);
    // 当前写接口禁止生成缺 vm_id 的行，模拟旧库升级后的原始状态。
    if (source === 'unknown-vm') db['db'].exec("UPDATE accounts SET place='vm' WHERE id='oldroute'");
    const before = db.get(key);
    const driver = createDeferredDriver(db);
    const setNetworkBinding = vi.fn(() => { expect(db.placeOf(key)).toBeNull(); });
    const clearNetworkBinding = vi.fn();
    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db, { setNetworkBinding, clearNetworkBinding }),
      adapterDeps: createFullAdapterDeps(root, db, { claude: { beginLogin: driver.beginLogin } }),
    });
    activeFacades.push(facade);
    const route: Route = destination === 'host' ? { place: 'host' } : { place: 'vm', vmId: 'legacy', via: 'direct' };
    for (const attempt of ['cancel', 'login-error', 'write-error', 'success']) {
      const index = driver.logins.length;
      const result = await facade.setRoute(key.id, route, key.family);
      if (result.status !== 'login-started') throw new Error('expected independent login');
      const login = await waitFor(() => driver.logins[index]);
      expect(login.ctx.dir).not.toBe(dir);
      expect(fs.existsSync(path.join(login.ctx.dir, 'marker'))).toBe(false);
      expect(db.placeOf(key)).toBeNull();
      if (source === 'host') {
        await expect(facade.setRoute(key.id, { place: 'host' }, key.family)).rejects.toThrow(/正在/);
        await expect(facade.confirmInitialPlace(key.id, 'host', key.family)).rejects.toThrow(/正在/);
      }
      if (attempt === 'cancel') await facade.cancelLogin(result.flow.flowId);
      else if (attempt === 'login-error') login.reject(new Error('synthetic login failure'));
      else login.resolve({ dir: login.ctx.dir, identityHash, commitAccount: makeCommitAccount(db, 'claude', {
        onBeforeWrite() { if (attempt === 'write-error') throw new Error('synthetic rollback'); },
      }) });
      const flow = await waitFor(() => {
        const value = facade.getLogin(result.flow.flowId);
        return value && (value.status === 'failed' || value.status === 'done') ? value : null;
      });
      if (attempt !== 'success') {
        expect(flow.status).toBe('failed');
        if (attempt === 'cancel') expect(login.cancelled).toBe(true);
        else expect(flow.error).toContain(attempt === 'write-error' ? 'synthetic rollback' : 'synthetic login failure');
        expect(db.get(key)).toEqual(before);
        expect(db.placeOf(key)).toBeNull();
        expect(db.readable(key)).toBeUndefined();
        expect(fs.existsSync(login.ctx.dir)).toBe(false);
        const writes = attempt === 'write-error' && destination === 'vm' ? 1 : 0;
        expect(setNetworkBinding).toHaveBeenCalledTimes(writes);
        expect(clearNetworkBinding).toHaveBeenCalledTimes(writes);
      } else {
        expect(flow.status).toBe('done');
        expect(db.get(key)?.movedTo).toBe(flow.accountId);
        expect(db.get({ ...key, id: flow.accountId! })).toMatchObject({ place: destination, dir: login.ctx.dir,
          ...(destination === 'vm' ? { vmId: 'legacy' } : {}) });
      }
      expect(fs.readFileSync(path.join(dir, 'marker'), 'utf8')).toBe('synthetic');
    }
  });

  it('A6：重登遇 node-down 后重试或同位置换出口仍沿用原目录，跨位置改出口被拒绝', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    const vmCtrl = createFakeVmHost('stopped');
    const vmLifecycle = createTrackedVmLifecycle(vmCtrl.host);
    const driver = createDeferredDriver(db);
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
    db.write([{ op: 'add', directoryPlace: 'vm', family: 'claude', place: 'vm', vmId: 'legacy', account: { id: 'vmacc1', dir: vmAccDir, label: 'VM', createdAt: 1 } }]);

    const flow = facade.startLogin({
      kind: 'claude',
      accountId: 'vmacc1',
      route: { place: 'vm', vmId: 'legacy', via: 'node', nodeId: 'n1' },
    });
    await waitFor(() => facade.getLogin(flow.flowId)?.status === 'node-down');

    // 重登不允许把 place 从 vm 改成 host
    await expect(facade.updateLoginRoute(flow.flowId, { place: 'host' })).rejects.toThrow(/跨位置/);

    // 同在 VM 改用直连后继续重登，仍传入原目录 vmAccDir
    await facade.updateLoginRoute(flow.flowId, { place: 'vm', vmId: 'legacy', via: 'direct' });
    const d = await waitFor(() => driver.logins[0]);
    expect(d.ctx.dir).toBe(vmAccDir);
    expect(d.ctx.accountId).toBe('vmacc1');
    await facade.cancelLogin(flow.flowId);
    await vmLifecycle.shutdown();
  });

  it.each(['host', 'b'] as const)('具名 VM：新增到 %s 时确认替换复核的是来源机', async destination => {
    const db = createMemoryDb(), root = createTempDir();
    openDbs.push(db); tempRoots.push(root);
    const key = { family: 'claude', id: 'original' } as const;
    const identityHash = sha('duplicate');
    db.write([{ op: 'add', family: key.family, place: 'vm', vmId: 'a', directoryPlace: 'vm',
      account: { id: key.id, dir: path.join(root, key.id), label: '', createdAt: 1, identityHash } }]);
    const driver = createDeferredDriver(db);
    const setNetworkBinding = vi.fn();
    const vm = createBaseFacadeDeps(db, { setNetworkBinding });
    const facade = createAccountFacade({ ...createBaseFacadeDeps(db), forVm: id => {
      if (id !== 'b') throw new Error('不应访问来源机');
      return vm;
    }, adapterDeps: createFullAdapterDeps(root, db, { claude: { beginLogin: driver.beginLogin } }) });
    activeFacades.push(facade);
    const route: Route = destination === 'host' ? { place: 'host' } : { place: 'vm', vmId: destination, via: 'direct' };
    const { flowId } = facade.startLogin({ kind: 'claude', route });
    const login = await waitFor(() => driver.logins[0]);
    login.resolve({ dir: login.ctx.dir, identityHash, commitAccount: makeCommitAccount(db, 'claude') });
    await waitFor(() => facade.getLogin(flowId)?.status === 'duplicate');
    expect(setNetworkBinding).not.toHaveBeenCalled();
    expect((await facade.resolveDuplicate(flowId, 'use-new')).status).toBe('done');
    expect(db.get(key)?.movedTo).toBe(login.ctx.accountId);
    expect(setNetworkBinding).toHaveBeenCalledTimes(destination === 'host' ? 0 : 1);
  });

  it('具名 VM：七引擎临时登录仅登记选中实例，取消撤销浏览器目标和租约', async () => {
    const db = createMemoryDb(), root = createTempDir();
    openDbs.push(db); tempRoots.push(root);
    const driver = createDeferredDriver(db);
    const adapters = createFullAdapterDeps(root, db);
    const vmLifecycle = createTrackedVmLifecycle(createFakeVmHost().host);
    const vm = createBaseFacadeDeps(db, { vmLifecycle });
    const legacy = createBaseFacadeDeps(db);
    const cases = [ ['claude', 'oauth'], ['agy', 'oauth'], ['kiro', 'builderId'], ['pi', 'oauth'],
      ['codebuddy', 'browser'], ['codex', 'deviceAuth'], ['dsh', 'apiKey'] ] as const;
    for (const [kind] of cases) adapters[kind].beginLogin = driver.beginLogin;
    const facade = createAccountFacade({ ...legacy, forVm: id => {
      if (id !== 'b') throw new Error('实例不存在');
      return vm;
    }, adapterDeps: adapters });
    activeFacades.push(facade);
    const route = { place: 'vm', vmId: 'b', via: 'node', nodeId: 'same' } as const;
    const acquire = vi.spyOn(vmLifecycle, 'acquire');
    for (const [kind, method] of [['codex', 'chatgpt'], ['dsh', 'account']] as const) {
      const { flowId } = facade.startLogin({ kind, method, route });
      await waitFor(() => facade.getLogin(flowId)?.status === 'failed');
      expect(facade.getLogin(flowId)?.error).toContain('本机浏览器');
    }
    expect(acquire).not.toHaveBeenCalled();
    expect(driver.logins).toHaveLength(0);
    for (const [kind, method] of cases) {
      const { flowId } = facade.startLogin({ kind, method, route });
      const login = await waitFor(() => driver.logins.find(l => l.ctx.flowId === flowId));
      const ref = { machine: 'local', type: ACCOUNT_KIND_ENGINE[kind], accountId: login.ctx.accountId };
      const target = vm.loginTargets.lookup(ref)!;
      expect(target.route).toEqual(route);
      expect(legacy.loginTargets.lookup(ref)).toBeUndefined();
      expect(facade.getLogin(flowId)?.waiting?.openIn).toEqual(kind === 'dsh' ? null : { profile: `login-${ref.type}-${ref.accountId}` });
      await facade.cancelLogin(flowId);
      expect(target.lifetime.aborted).toBe(true);
      expect(vm.loginTargets.lookup(ref)).toBeUndefined();
      expect(vmLifecycle.activeLeases()).toBe(0);
    }
  });

  it('具名 VM：临时登录、核验和绑定仅使用选中实例，跨机须另开登录', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);
    const driver = createDeferredDriver(db);
    const setNetworkBinding = vi.fn();
    const checkRoute = vi.fn(() => ({ ok: true as const }));
    const vm = createBaseFacadeDeps(db, { setNetworkBinding, checkRoute });
    const legacy = createBaseFacadeDeps(db, { setNetworkBinding: vi.fn() });
    const facade = createAccountFacade({
      ...legacy, forVm: id => {
        if (id === 'b') return vm;
        if (id === 'legacy') return legacy;
        throw fault('CONFLICT', '指定虚拟机不存在');
      },
      adapterDeps: createFullAdapterDeps(root, db, { claude: { beginLogin: driver.beginLogin } }),
    });
    activeFacades.push(facade);
    const route = { place: 'vm', vmId: 'b', via: 'node', nodeId: 'n1' } as const;
    for (const bad of [{ ...route, vmId: undefined }, { ...route, vmId: 'missing' }, { ...route, via: 'unset' as const }])
      expect(() => facade.startLogin({ kind: 'claude', route: bad })).toThrow();
    const flow = facade.startLogin({ kind: 'claude', route });
    const d = await waitFor(() => driver.logins[0]);
    const ref = { machine: 'local', type: 'claude', accountId: d.ctx.accountId } as const;
    expect(vm.loginTargets.lookup(ref)?.route).toEqual(route);
    expect(legacy.loginTargets.lookup(ref)).toBeUndefined();
    expect(checkRoute).toHaveBeenCalledWith(route, expect.any(AbortSignal));
    d.resolve({ dir: d.ctx.dir, identityHash: sha('vm-b'), commitAccount: makeCommitAccount(db, 'claude') });
    await waitFor(() => facade.getLogin(flow.flowId)?.status === 'done');
    expect(vm.loginTargets.lookup(ref)).toBeUndefined();
    expect(db.vmIdOf({ family: 'claude', id: ref.accountId })).toBe('b');
    expect(setNetworkBinding).toHaveBeenCalledWith(ref, route, expect.objectContaining({ permit: expect.anything() }));
    expect(legacy.setNetworkBinding).not.toHaveBeenCalled();
    const other = { ...route, vmId: 'legacy' };
    expect(() => facade.startLogin({ kind: 'claude', route: other, accountId: ref.accountId })).toThrow(/跨位置/);
    const moved = await facade.setRoute(ref.accountId, other, 'claude');
    expect(moved.status).toBe('login-started');
    if (moved.status === 'login-started') await facade.cancelLogin(moved.flow.flowId);
    expect(db.vmIdOf({ family: 'claude', id: ref.accountId })).toBe('b');
  });

  it('A7：VM 提交先写网络绑定再写库（绑定失败不写库）；写库后删暂存标记失败只记 warning 且保持 done', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    const vmCtrl = createFakeVmHost('stopped');
    const vmLifecycle = createTrackedVmLifecycle(vmCtrl.host);
    const driver = createDeferredDriver(db);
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
    const f1 = facade.startLogin({ kind: 'claude', route: { place: 'vm', vmId: 'legacy', via: 'direct' }, label: 'FailBind' });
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
    const f2 = facade.startLogin({ kind: 'claude', route: { place: 'vm', vmId: 'legacy', via: 'direct' }, label: 'WarnMarker' });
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
    const driver = createDeferredDriver(db);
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
    const f1 = facade.startLogin({ kind: 'claude', route: { place: 'vm', vmId: 'legacy', via: 'direct' }, label: 'Race1' });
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

    const f2 = facade.startLogin({ kind: 'claude', route: { place: 'vm', vmId: 'legacy', via: 'direct' }, label: 'Race2' });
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

  it.each([['另一位置在前', ['vm', 'host']], ['同位置在前', ['host', 'vm']]] as const)('两处都有同一身份时按同位置的账号拒绝新增：%s', async (_name, places) => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);
    const hash = sha('both-places');
    places.forEach((place, i) => {
      const dir = path.join(root, 'claude', place, `dup${place}`);
      fs.mkdirSync(dir, { recursive: true });
      db.write([{ op: 'add', family: 'claude', place, vmId: place === 'vm' ? 'legacy' : undefined, account: { id: `dup${place}`, dir, label: place, createdAt: i + 1, identityHash: hash } }]);
    });
    const driver = createDeferredDriver(db);
    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db),
      adapterDeps: createFullAdapterDeps(root, db, { claude: { beginLogin: driver.beginLogin } }),
    });
    activeFacades.push(facade);
    const { flowId } = facade.startLogin({ kind: 'claude', route: { place: 'host' } });
    const d = await waitFor(() => driver.logins[0]);
    d.resolve({ dir: d.ctx.dir, identityHash: hash, commitAccount: makeCommitAccount(db, 'claude') });
    await waitFor(() => ['failed', 'duplicate'].includes(facade.getLogin(flowId)?.status ?? ''));
    expect(facade.getLogin(flowId)).toMatchObject({ status: 'failed', error: '这个账号已经添加过了' });
  });

  it('句柄已返回但尚无提示时仍在正常等待，成功后也不标记正在停止', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);
    const events: LoginFlowEvent[] = [];
    const driver = createDeferredDriver(db);
    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db, { onLoginEvent: event => events.push(event) }),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: { beginLogin: ctx => driver.beginLogin({ ...ctx, onWaiting() {} }) },
      }),
    });
    activeFacades.push(facade);
    const { flowId } = facade.startLogin({ kind: 'claude', route: { place: 'host' } });
    await waitFor(() => facade.getLogin(flowId)?.status === 'waiting');
    expect(facade.getLogin(flowId)?.waiting).toBeUndefined();
    expect(facade.getLogin(flowId)?.stopping).toBe(false);
    expect(facade.listLogins()).toMatchObject([{ stopping: false, hasWaitingPrompt: false }]);
    expect(events.at(-1)).toMatchObject({ status: 'waiting', stopping: false, hasWaitingPrompt: false });
    const d = driver.logins[0]!;
    d.resolve({ dir: d.ctx.dir, identityHash: sha('normal'), commitAccount: makeCommitAccount(db, 'claude') });
    await waitFor(() => facade.getLogin(flowId)?.status === 'done');
    expect(facade.getLogin(flowId)?.stopping).toBe(false);
    expect(events.at(-1)).toMatchObject({ status: 'done', stopping: false });
  });

  it.each(['取消', '超时', '放弃重复'])('结束阶段立即撤掉提示但保留账号锁：%s', async mode => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);
    const events: LoginFlowEvent[] = [];
    const driver = createDeferredDriver(db);
    let release!: () => void;
    const cleanup = new Promise<void>(resolve => { release = resolve; });
    const duplicate = mode === '放弃重复';
    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db, {
        loginTimeoutMs: mode === '超时' ? 200 : 5000,
        cleanupTimeoutMs: duplicate ? 300 : 2000,
        onLoginEvent: event => events.push(event),
      }),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: { beginLogin: async ctx => ({ ...await driver.beginLogin(ctx), cleanup: () => cleanup }) },
      }),
    });
    activeFacades.push(facade);
    const id = 'pending1';
    const identityHash = sha(id);
    const seed = (accountId: string, place: 'host' | 'vm') => {
      const dir = path.join(root, 'claude', place, accountId);
      fs.mkdirSync(dir, { recursive: true });
      db.write([{ op: 'add', family: 'claude', place, vmId: place === 'vm' ? 'legacy' : undefined, account: { id: accountId, dir, label: '', createdAt: 1, identityHash } }]);
    };
    seed(id, 'host');
    const relogin = () => facade.startLogin({ kind: 'claude', accountId: id, route: { place: 'host' } });
    const start = duplicate ? await facade.setRoute(id, { place: 'vm', vmId: 'legacy', via: 'direct' }, 'claude') : null;
    if (start && start.status !== 'login-started') throw new Error('应启动换位置登录');
    const { flowId } = start ? start.flow : relogin();
    const d = await waitFor(() => driver.logins[0]);
    if (duplicate) {
      seed('pending2', 'vm');
      d.resolve({ dir: d.ctx.dir, identityHash, commitAccount: makeCommitAccount(db, 'claude') });
    }
    const status = duplicate ? 'duplicate' : 'waiting';
    await waitFor(() => facade.getLogin(flowId)?.status === status);
    expect(events.at(-1)).toMatchObject({ status, stopping: false, hasWaitingPrompt: !duplicate, hasDuplicate: duplicate });
    expect(facade.getLogin(flowId)?.stopping).toBe(false);
    expect(facade.listLogins()).toMatchObject([{ stopping: false }]);
    const before = events.length;
    const finish = duplicate ? facade.resolveDuplicate(flowId, 'discard')
      : mode === '取消' ? facade.cancelLogin(flowId) : undefined;
    try {
      if (!finish) await waitFor(() => events.length > before);
      d.ctx.onWaiting({ authCode: 'optional', url: SYNTH_URL });
      const view = facade.getLogin(flowId)!;
      expect(view.status).toBe(status);
      expect(view.waiting).toBeUndefined();
      expect(view.duplicate).toBeUndefined();
      expect(view.error ?? null).toBeNull();
      expect(view.stopping).toBe(true);
      const cleared = { status, stopping: true, hasWaitingPrompt: false, hasDuplicate: false, updatedAt: view.updatedAt };
      expect(facade.listLogins()).toMatchObject([cleared]);
      expect(events.slice(before)).toMatchObject([{ ...cleared, error: null }]);
      expect(relogin).toThrow();
      await expect(facade.submitLoginCode(flowId, 'late')).rejects.toMatchObject({ code: 'CONFLICT' });
      await expect(facade.submitLoginAnswer(flowId, 'late')).rejects.toMatchObject({ code: 'CONFLICT' });
      await expect(facade.resolveDuplicate(flowId, 'use-new')).rejects.toMatchObject({ code: 'CONFLICT' });
    } finally {
      release();
      await finish;
    }
    await waitFor(() => facade.getLogin(flowId)?.status === 'failed');
    const error = duplicate ? '已放弃本次新登录，保留原有账号' : mode === '取消' ? '用户已取消登录' : '登录超时，已自动取消';
    expect(events.slice(before)).toMatchObject([
      { status, stopping: true, hasWaitingPrompt: false, hasDuplicate: false, error: null },
      { status: 'failed', stopping: false, hasWaitingPrompt: false, hasDuplicate: false, error },
    ]);
    expect(facade.getLogin(flowId)).toMatchObject({ stopping: false, error });
    expect(facade.listLogins()).toEqual([]);
  });

  it('A9：cancel/cleanup 超时不卡死，释放 VM 占用并保留带标记暂存目录留待启动清理', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    const vmCtrl = createFakeVmHost('stopped');
    const vmLifecycle = createTrackedVmLifecycle(vmCtrl.host);
    const hangDriver = createDeferredDriver(db, { hangCancel: true });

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

    const f = facade.startLogin({ kind: 'claude', route: { place: 'vm', vmId: 'legacy', via: 'direct' }, label: 'Hang' });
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
    const driver = createDeferredDriver(db);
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
    const f = facade.startLogin({ kind: 'claude', route: { place: 'vm', vmId: 'legacy', via: 'node', nodeId: 'n1' }, label: 'LeaseTest' });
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
    const fRestart = facade.startLogin({ kind: 'claude', route: { place: 'vm', vmId: 'legacy', via: 'direct' }, label: 'RestartTest' });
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
        { op: 'add', family: 'claude', place: 'vm', vmId: 'legacy', account: { id: 'acc02', dir: d2, label: 'A2', createdAt: 2 } },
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
            ctx.onWaiting({ url: SYNTH_URL, authCode: 'optional' });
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
      canCompareIdentity: true, sameIdentity: () => false,
      dir: stagedDir,
      identityHash: sha('item1'),
      commitAccount: makeCommitAccount(db, 'claude', { onBeforeWrite: () => { commitCount += 1; } }),
    });

    // 等 runAttempt 进入登录后 cleanup 挂起点
    await cleanupEntered.promise;
    expect(facade.getLogin(flow.flowId)?.waiting).toBeUndefined();
    expect(facade.listLogins()).toMatchObject([{ flowId: flow.flowId, hasWaitingPrompt: false }]);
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

    const driver = createDeferredDriver(db);
    let commitCount = 0;
    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: { beginLogin: driver.beginLogin },
      }),
    });
    activeFacades.push(facade);

    const flow = facade.startLogin({ kind: 'claude', route: { place: 'vm', vmId: 'legacy', via: 'direct' }, label: 'Item2' });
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
    await expect(pConfirm).rejects.toMatchObject({ code: 'CONFLICT' });
    expect((await pCancel).status).toBe('failed');
    expect(facade.getLogin(flow.flowId)?.status).toBe('failed');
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
            ctx.onWaiting({ url: SYNTH_URL, authCode: 'optional' });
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
      canCompareIdentity: true, sameIdentity: () => false,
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
            ctx.onWaiting({ url: SYNTH_URL, authCode: 'optional' });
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

    const fA = facadeA.startLogin({ kind: 'claude', route: { place: 'vm', vmId: 'legacy', via: 'direct' }, label: 'Item4a' });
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
            ctx.onWaiting({ url: SYNTH_URL, authCode: 'optional' });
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

    const fB = facadeB.startLogin({ kind: 'claude', route: { place: 'vm', vmId: 'legacy', via: 'direct' }, label: 'Item4b' });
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
    const driver = createDeferredDriver(db);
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

    const fA = facadeA.startLogin({ kind: 'claude', route: { place: 'vm', vmId: 'legacy', via: 'node', nodeId: 'n1' }, label: 'Item5a' });
    await waitFor(() => facadeA.getLogin(fA.flowId)?.status === 'node-down');

    const p1 = facadeA.updateLoginRoute(fA.flowId, { place: 'host' });
    await expect(facadeA.updateLoginRoute(fA.flowId, { place: 'vm', vmId: 'legacy', via: 'direct' })).rejects.toThrow(/节点不可用/);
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
      refreshPolicy: async () => {},
      setPolicy: async () => {},
      start: async () => {},
      stop: async () => {},
      beginShutdown: () => {},
      shutdown: async () => {},
      activeUses: () => 0,
    };
    const facadeB = createAccountFacade({
      ...createBaseFacadeDeps(db, { vmLifecycle: fakeVmLifecycle }),
      adapterDeps: createFullAdapterDeps(root, db),
    });
    activeFacades.push(facadeB);

    const fB = facadeB.startLogin({ kind: 'claude', route: { place: 'vm', vmId: 'legacy', via: 'direct' }, label: 'Item5b' });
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

    const driver = createDeferredDriver(db);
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
    const driver = createDeferredDriver(db);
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

    const f = facade.startLogin({ kind: 'claude', route: { place: 'vm', vmId: 'legacy', via: 'direct' }, label: 'Item7' });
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

    const driver = createDeferredDriver(db);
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
    const reloc = await facade.setRoute('acc89', { place: 'vm', vmId: 'legacy', via: 'direct' }, 'claude');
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
    await expect(facade.setRoute('acc89', { place: 'vm', vmId: 'legacy', via: 'direct' }, 'claude')).rejects.toThrow(new RegExp(relocFlowId));

    // 第 9 项：另一笔新登录命中 duplicate 指向 acc89，在 reloc 进行期间拒绝替换
    const fDup = facade.startLogin({ kind: 'claude', route: { place: 'vm', vmId: 'legacy', via: 'direct' }, label: 'Dup89' });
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
      { op: 'add', family: 'claude', place: 'vm', vmId: 'legacy', account: { id: 'accv10', dir: dirV, label: 'V10', createdAt: 2, identityHash: sameHash } },
      { op: 'active', family: 'claude', id: 'acch10' },
    ]);

    // 未带 onDuplicate：立即返回 duplicate，不启 VM、不建目录
    const resDup = await facade.setRoute('acch10', { place: 'vm', vmId: 'legacy', via: 'direct' }, 'claude');
    expect(resDup).toEqual({ status: 'duplicate', existingAccountId: 'accv10', existingPlace: 'vm' });
    expect(vmAcquireCount).toBe(0);
    expect(facade.activeStagingDirs().size).toBe(0);

    // 目标账号处于停用且原账号为默认账号 → 给出清晰中文错误
    db.write([{ op: 'patch', key: { family: 'claude', id: 'accv10' }, patch: { disabled: true } }]);
    await expect(
      facade.setRoute('acch10', { place: 'vm', vmId: 'legacy', via: 'direct' }, 'claude', { onDuplicate: 'use-existing' }),
    ).rejects.toThrow(/已停用/);

    // 启用目标账号后带 onDuplicate: 'use-existing' → 单事务切换到 accv10
    db.write([{ op: 'patch', key: { family: 'claude', id: 'accv10' }, patch: { disabled: false } }]);
    const resSwitch = await facade.setRoute('acch10', { place: 'vm', vmId: 'legacy', via: 'direct' }, 'claude', { onDuplicate: 'use-existing' });
    expect(resSwitch).toEqual({
      status: 'restored',
      accountId: 'accv10',
      previousAccountId: 'acch10',
      route: { place: 'vm', vmId: 'legacy', via: 'direct' },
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

    const driver = createDeferredDriver(db);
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
    const r1 = await facade.setRoute('acc11h', { place: 'vm', vmId: 'legacy', via: 'direct' }, 'claude');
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
    const r2 = await facade.setRoute('acc11h', { place: 'vm', vmId: 'legacy', via: 'direct' }, 'claude');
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

    const driver = createDeferredDriver(db);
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

    const reloc = await facade.setRoute('acc12h', { place: 'vm', vmId: 'legacy', via: 'direct' }, 'claude');
    if (reloc.status !== 'login-started') throw new Error('expected login-started');
    const d = await waitFor(() => driver.logins[0]);

    // 登录期间，目标处并发写入了同身份账号
    const dirV = path.join(root, 'claude', 'vm', 'acc12v');
    fs.mkdirSync(dirV, { recursive: true });
    db.write([
      { op: 'add', family: 'claude', place: 'vm', vmId: 'legacy', account: { id: 'acc12v', dir: dirV, label: 'V12', createdAt: 2, identityHash: sameHash } },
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
    const driver = createDeferredDriver(db);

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

    db.setPlace({ family: 'claude', id: 'default' }, 'host');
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
      { op: 'add', family: 'claude', place: 'vm', vmId: 'legacy', account: { id: 'vm13acc', dir: vmDir, label: 'V13', createdAt: 1, identityHash: sha('def13') } },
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
    const driver = createDeferredDriver(db);
    const routeResolver = createDefaultRouteResolver(db, bindings);

    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db, {
        routeResolver,
        readNetworkBinding: rawBindingReader(bindings),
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
    const fNew = facade.startLogin({ kind: 'claude', route: { place: 'vm', vmId: 'legacy', via: 'node', nodeId: 'n1' }, label: 'RollbackNew' });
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
    db.write([{ op: 'add', directoryPlace: 'vm', family: 'claude', place: 'vm', vmId: 'legacy', account: { id: 'vm15acc', dir: vmDir, label: 'VM15', createdAt: 1 } }]);
    bindings.set('claude:vm15acc', { place: 'vm', vmId: 'legacy', via: 'node', nodeId: 'n1' });

    const fRelogin = facade.startLogin({ kind: 'claude', accountId: 'vm15acc', route: { place: 'vm', vmId: 'legacy', via: 'direct' } });
    const dRelogin = await waitFor(() => driver.logins[1]);
    dRelogin.resolve({
      dir: vmDir,
      identityHash: sha('rb-relogin'),
      commitAccount: () => { throw new Error('sqlite write failed'); },
    });
    await waitFor(() => facade.getLogin(fRelogin.flowId)?.status === 'failed');
    expect(bindings.get('claude:vm15acc')).toEqual({ place: 'vm', vmId: 'legacy', via: 'node', nodeId: 'n1' });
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
    const driver = createDeferredDriver(db);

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

    const res1a = await facade.setRoute('orig1a', { place: 'vm', vmId: 'legacy', via: 'node', nodeId: 'n1' }, 'claude');
    expect(res1a.status).toBe('login-started');
    if (res1a.status !== 'login-started') return;
    const d1a = await waitFor(() => driver.logins[0]);

    // 登录期间目标处出现同身份已停用账号 dup1a
    db.write([
      {
        op: 'add',
        family: 'claude',
        place: 'vm', vmId: 'legacy',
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
    expect(bindings.get(`claude:${newId1a}`)).toEqual({ place: 'vm', vmId: 'legacy', via: 'node', nodeId: 'n1' });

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
    const res1b = await facade.setRoute('orig1b', { place: 'vm', vmId: 'legacy', via: 'direct' }, 'claude');
    expect(res1b.status).toBe('login-started');
    if (res1b.status !== 'login-started') return;
    const d1b = await waitFor(() => driver.logins[1]);

    db.write([
      {
        op: 'add',
        family: 'claude',
        place: 'vm', vmId: 'legacy',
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
    const res1c = await facade.setRoute('orig1c', { place: 'vm', vmId: 'legacy', via: 'direct' }, 'claude');
    expect(res1c.status).toBe('login-started');
    if (res1c.status !== 'login-started') return;
    const d1c = await waitFor(() => driver.logins[2]);
    db.write([
      { op: 'add', family: 'claude', place: 'vm', vmId: 'legacy', account: { id: 'dup1c', dir: dupDirC, label: 'Dup1C', createdAt: 6, identityHash: sha('r3-1c') } },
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
    const driver = createDeferredDriver(db);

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
    vi.stubEnv('COSYEE_HOME', root);
    const hostDirA = path.join(root, 'claude', 'host', 'host2a');
    const vmOldDirA = path.join(root, 'engine-isolated', 'accounts', 'claude', 'vmold2a');
    fs.mkdirSync(hostDirA, { recursive: true });
    fs.mkdirSync(vmOldDirA, { recursive: true });
    db.write([
      { op: 'add', family: 'claude', place: 'host', account: { id: 'host2a', dir: hostDirA, label: 'H2A', createdAt: 1, identityHash: sha('r3-2a') } },
      { op: 'add', family: 'claude', place: 'vm', vmId: 'legacy', account: { id: 'vmold2a', dir: vmOldDirA, label: 'VO2A', createdAt: 2, identityHash: sha('r3-2a') } },
      { op: 'remove', key: { family: 'claude', id: 'vmold2a' }, at: 10 },
    ]);

    let releaseInspect!: () => void;
    inspectGate = { promise: new Promise<void>(r => { releaseInspect = r; }), release: () => releaseInspect() };
    const settledP = Promise.allSettled([
      facade.setRoute('host2a', { place: 'vm', vmId: 'legacy', via: 'direct' }, 'claude'),
      facade.setRoute('host2a', { place: 'vm', vmId: 'legacy', via: 'direct' }, 'claude'),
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
    expect(bindings.get('claude:vmold2a')).toEqual({ place: 'vm', vmId: 'legacy', via: 'direct' });

    // 2a-2：inspectDir 等待期间原账号开始运行 → 写网络绑定前重查即拒绝，不改绑定也不写库
    const hostDirD = path.join(root, 'claude', 'host', 'host2d');
    const vmOldDirD = path.join(root, 'engine-isolated', 'accounts', 'claude', 'vmold2d');
    fs.mkdirSync(hostDirD, { recursive: true });
    fs.mkdirSync(vmOldDirD, { recursive: true });
    db.write([
      { op: 'add', family: 'claude', place: 'host', account: { id: 'host2d', dir: hostDirD, label: 'H2D', createdAt: 7, identityHash: sha('r3-2d') } },
      { op: 'add', family: 'claude', place: 'vm', vmId: 'legacy', account: { id: 'vmold2d', dir: vmOldDirD, label: 'VO2D', createdAt: 8, identityHash: sha('r3-2d') } },
      { op: 'remove', key: { family: 'claude', id: 'vmold2d' }, at: 30 },
    ]);
    let releaseInspectD!: () => void;
    inspectEntered = 0;
    inspectGate = { promise: new Promise<void>(r => { releaseInspectD = r; }), release: () => releaseInspectD() };
    const pD = facade.setRoute('host2d', { place: 'vm', vmId: 'legacy', via: 'direct' }, 'claude');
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
    const vmOldDirB = path.join(root, 'engine-isolated', 'accounts', 'claude', 'vmold2b');
    fs.mkdirSync(hostDirB, { recursive: true });
    fs.mkdirSync(vmOldDirB, { recursive: true });
    db.write([
      { op: 'add', family: 'claude', place: 'host', account: { id: 'host2b', dir: hostDirB, label: 'H2B', createdAt: 3, identityHash: sha('r3-2b') } },
      { op: 'add', family: 'claude', place: 'vm', vmId: 'legacy', account: { id: 'vmold2b', dir: vmOldDirB, label: 'VO2B', createdAt: 4, identityHash: sha('r3-2b') } },
      { op: 'remove', key: { family: 'claude', id: 'vmold2b' }, at: 20 },
    ]);

    let releaseBindB!: () => void;
    bindingEntered = 0;
    bindingGate = { promise: new Promise<void>(r => { releaseBindB = r; }), release: () => releaseBindB() };
    const pB = facade.setRoute('host2b', { place: 'vm', vmId: 'legacy', via: 'node', nodeId: 'n1' }, 'claude');
    await waitFor(() => bindingEntered === 1);
    expect(bindings.get('claude:vmold2b')).toEqual({ place: 'vm', vmId: 'legacy', via: 'node', nodeId: 'n1' });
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
    const res2c = await facade.setRoute('host2c', { place: 'vm', vmId: 'legacy', via: 'node', nodeId: 'n2' }, 'claude');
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
    const driver = createDeferredDriver(db);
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

    const res = await facade.setRoute('host3', { place: 'vm', vmId: 'legacy', via: 'node', nodeId: 'bad-node' }, 'claude');
    expect(res.status).toBe('login-started');
    if (res.status !== 'login-started') return;
    await waitFor(() => facade.getLogin(res.flow.flowId)?.status === 'node-down');

    // 尝试改回原账号所在的 host：必须拒绝并提示取消换位置
    await expect(facade.updateLoginRoute(res.flow.flowId, { place: 'host' })).rejects.toThrow(/取消换位置/);
    expect(facade.getLogin(res.flow.flowId)?.status).toBe('node-down');
    expect(driver.logins.length).toBe(0);

    // 仍在目标位置 vm 改直连出口：允许并顺利完成换位置
    routeOk = true;
    await facade.updateLoginRoute(res.flow.flowId, { place: 'vm', vmId: 'legacy', via: 'direct' });
    const d3 = await waitFor(() => driver.logins[0]);
    d3.resolve({
      dir: d3.ctx.dir,
      identityHash: sha('r3-3'),
      commitAccount: makeCommitAccount(db, 'claude'),
    });
    await waitFor(() => facade.getLogin(res.flow.flowId)?.status === 'done');
    const done = facade.getLogin(res.flow.flowId)!;
    expect(db.resolveMovedTo({ family: 'claude', id: 'host3' }).id).toBe(done.accountId);
    expect(bindings.get(`claude:${done.accountId}`)).toEqual({ place: 'vm', vmId: 'legacy', via: 'direct' });
  });
});

describe('AccountFacade 返工4（第 1–10 项与 2048 种子随机交错）', () => {
  const activeFacades: AccountFacade[] = [];
  const tempRoots: string[] = [];
  const openDbs: AccountDatabase[] = [];

  afterEach(async () => {
    while (activeFacades.length > 0) {
      await activeFacades.pop()!.dispose();
    }
    while (openDbs.length > 0) {
      try { openDbs.pop()!.close(); } catch { /* ignore */ }
    }
    while (tempRoots.length > 0) {
      const dir = tempRoots.pop()!;
      if (dir.includes('cosyee-')) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('第 1 项：setRoute 恢复旧登录与改用已有账号在异步等待期间发生候选 ABA 或原账号身份变更时必须拒绝且不脏写绑定', async () => {
    const root = createTempDir();
    tempRoots.push(root);
    const db = createFileDb(path.join(root, 'r4-item1.sqlite'));
    openDbs.push(db);

    const bindings = new Map<string, Route>();
    let inspectGate: { promise: Promise<void>; release: () => void } | null = null;
    let inspectEntered = 0;

    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db, {
        routeResolver: createDefaultRouteResolver(db, bindings),
        readNetworkBinding: rawBindingReader(bindings),
        setNetworkBinding: (ref, route) => { bindings.set(`${ref.type}:${ref.accountId}`, { ...route }); },
        clearNetworkBinding: ref => { bindings.delete(`${ref.type}:${ref.accountId}`); },
      }),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: {
          inspectDir: async () => {
            if (inspectGate) {
              inspectEntered += 1;
              await inspectGate.promise;
            }
            return { loggedIn: true, identityHash: sha('id-A') };
          },
        },
      }),
    });
    activeFacades.push(facade);

    // 1a：候选 ABA（检查期间候选被恢复、换身份 B、再软移除）→ 写绑定前重查必须拒绝且原绑定保留
    const hostA = path.join(root, 'claude', 'host', 'host1a');
    vi.stubEnv('COSYEE_HOME', root);
    const vmCand = path.join(root, 'engine-isolated', 'accounts', 'claude', 'vmcand1a');
    fs.mkdirSync(hostA, { recursive: true });
    fs.mkdirSync(vmCand, { recursive: true });
    db.write([
      { op: 'add', family: 'claude', place: 'host', account: { id: 'host1a', dir: hostA, label: 'H1A', createdAt: 1, identityHash: sha('id-A') } },
      { op: 'add', family: 'claude', place: 'vm', vmId: 'legacy', account: { id: 'vmcand1a', dir: vmCand, label: 'VC1A', createdAt: 2, identityHash: sha('id-A') } },
      { op: 'remove', key: { family: 'claude', id: 'vmcand1a' }, at: 10 },
    ]);
    bindings.set('claude:vmcand1a', { place: 'vm', vmId: 'legacy', via: 'node', nodeId: 'old-n' });

    let release1a!: () => void;
    inspectGate = { promise: new Promise<void>(r => { release1a = r; }), release: () => release1a() };
    const p1a = facade.setRoute('host1a', { place: 'vm', vmId: 'legacy', via: 'direct' }, 'claude');
    await waitFor(() => inspectEntered === 1);
    // 候选发生 ABA：恢复 → 改成身份 B → 再次软移除
    db.write([
      { op: 'restore', key: { family: 'claude', id: 'vmcand1a' }, place: 'vm', vmId: 'legacy' },
      { op: 'patch', key: { family: 'claude', id: 'vmcand1a' }, patch: { identityHash: sha('id-B') } },
      { op: 'remove', key: { family: 'claude', id: 'vmcand1a' }, at: 20 },
    ]);
    inspectGate.release();
    inspectGate = null;

    await expect(p1a).rejects.toThrow(/身份已变更/);
    expect(bindings.get('claude:vmcand1a')).toEqual({ place: 'vm', vmId: 'legacy', via: 'node', nodeId: 'old-n' });
    expect(db.snapshot(true).accounts.find(a => a.id === 'host1a')?.removedAt).toBeNull();

    // 1b：检查目录期间原账号身份被改成 B → 不得把身份 A 的旧目录恢复给已变成身份 B 的原账号
    const hostB = path.join(root, 'claude', 'host', 'host1b');
    const vmCandB = path.join(root, 'engine-isolated', 'accounts', 'claude', 'vmcand1b');
    fs.mkdirSync(hostB, { recursive: true });
    fs.mkdirSync(vmCandB, { recursive: true });
    db.write([
      { op: 'add', family: 'claude', place: 'host', account: { id: 'host1b', dir: hostB, label: 'H1B', createdAt: 3, identityHash: sha('id-A') } },
      { op: 'add', family: 'claude', place: 'vm', vmId: 'legacy', account: { id: 'vmcand1b', dir: vmCandB, label: 'VC1B', createdAt: 4, identityHash: sha('id-A') } },
      { op: 'remove', key: { family: 'claude', id: 'vmcand1b' }, at: 30 },
    ]);
    let release1b!: () => void;
    inspectEntered = 0;
    inspectGate = { promise: new Promise<void>(r => { release1b = r; }), release: () => release1b() };
    const p1b = facade.setRoute('host1b', { place: 'vm', vmId: 'legacy', via: 'direct' }, 'claude');
    await waitFor(() => inspectEntered === 1);
    db.write([{ op: 'patch', key: { family: 'claude', id: 'host1b' }, patch: { identityHash: sha('id-B') } }]);
    inspectGate.release();
    inspectGate = null;

    await expect(p1b).rejects.toThrow(/身份已变更/);
    expect(bindings.has('claude:vmcand1b')).toBe(false);
    expect(db.snapshot(true).accounts.find(a => a.id === 'vmcand1b')?.removedAt).not.toBeNull();
  });

  it('第 2 项：换位置与重复替换写库前必须核对被替换账号的位置与身份，任一变化即拒绝并回滚绑定', async () => {
    const root = createTempDir();
    tempRoots.push(root);
    const db = createFileDb(path.join(root, 'r4-item2.sqlite'));
    openDbs.push(db);

    const bindings = new Map<string, Route>();
    const driver = createDeferredDriver(db);

    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db, {
        routeResolver: createDefaultRouteResolver(db, bindings),
        readNetworkBinding: rawBindingReader(bindings),
        setNetworkBinding: (ref, route) => { bindings.set(`${ref.type}:${ref.accountId}`, { ...route }); },
        clearNetworkBinding: ref => { bindings.delete(`${ref.type}:${ref.accountId}`); },
      }),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: { beginLogin: driver.beginLogin },
      }),
    });
    activeFacades.push(facade);

    // 2a：换位置登录期间，原账号位置在库里被改成 vm → 提交前核对位置不符直接失败
    const host2a = path.join(root, 'claude', 'host', 'host2a');
    fs.mkdirSync(host2a, { recursive: true });
    db.write([
      { op: 'add', family: 'claude', place: 'host', account: { id: 'host2a', dir: host2a, label: 'H2A', createdAt: 1, identityHash: sha('id-2a') } },
    ]);
    const r2a = await facade.setRoute('host2a', { place: 'vm', vmId: 'legacy', via: 'direct' }, 'claude');
    expect(r2a.status).toBe('login-started');
    if (r2a.status !== 'login-started') return;
    const d2a = await waitFor(() => driver.logins[0]);
    db.setPlace({ family: 'claude', id: 'host2a' }, 'vm', 'legacy');
    d2a.resolve({
      dir: d2a.ctx.dir,
      identityHash: sha('id-2a'),
      commitAccount: makeCommitAccount(db, 'claude'),
    });
    await waitFor(() => facade.getLogin(r2a.flow.flowId)?.status === 'failed');
    expect(facade.getLogin(r2a.flow.flowId)?.error).toMatch(/位置已变更/);
    expect(bindings.has(`claude:${d2a.ctx.accountId}`)).toBe(false);

    // 2b：重复替换确认前，已有账号身份被改走 → resolveDuplicate 失败收尾而非误替他人账号
    const hostDup = path.join(root, 'claude', 'host', 'hostdup2b');
    fs.mkdirSync(hostDup, { recursive: true });
    db.write([
      { op: 'add', family: 'claude', place: 'host', account: { id: 'hostdup2b', dir: hostDup, label: 'Dup2B', createdAt: 2, identityHash: sha('id-2b') } },
    ]);
    const f2b = facade.startLogin({ kind: 'claude', route: { place: 'vm', vmId: 'legacy', via: 'direct' }, label: 'New2B' });
    const d2b = await waitFor(() => driver.logins[1]);
    d2b.resolve({
      dir: d2b.ctx.dir,
      identityHash: sha('id-2b'),
      commitAccount: makeCommitAccount(db, 'claude'),
    });
    await waitFor(() => facade.getLogin(f2b.flowId)?.status === 'duplicate');
    db.write([{ op: 'patch', key: { family: 'claude', id: 'hostdup2b' }, patch: { identityHash: sha('id-other') } }]);

    await expect(facade.resolveDuplicate(f2b.flowId, 'use-new')).rejects.toThrow(/身份已变更/);
    expect(facade.getLogin(f2b.flowId)?.status).toBe('failed');
    expect(db.snapshot().accounts.find(a => a.id === 'hostdup2b')?.removedAt).toBeNull();
  });

  it('第 3 项：原始绑定读写与回滚（旧绑定不可读拒绝、恢复旧绑定不误清、写失败回滚、回滚失败明确提示）', async () => {
    const root = createTempDir();
    tempRoots.push(root);
    const db = createFileDb(path.join(root, 'r4-item3.sqlite'));
    openDbs.push(db);

    const bindings = new Map<string, Route>();
    let readOverride: ((ref: AccountRef) => RawNetworkBinding) | null = null;
    let failSetOnNext = false;
    let failRollback = false;
    let setCalls = 0;
    let clearCalls = 0;

    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db, {
        routeResolver: createDefaultRouteResolver(db, bindings),
        readNetworkBinding: ref => (readOverride ? readOverride(ref) : rawBindingReader(bindings)(ref)),
        setNetworkBinding: (ref, route) => {
          setCalls += 1;
          if (failSetOnNext) {
            failSetOnNext = false;
            // 模拟写一半已污染后抛错
            bindings.set(`${ref.type}:${ref.accountId}`, { ...route });
            throw new Error('disk full');
          }
          if (failRollback) {
            throw new Error('rollback io error');
          }
          bindings.set(`${ref.type}:${ref.accountId}`, { ...route });
        },
        clearNetworkBinding: ref => {
          clearCalls += 1;
          if (failRollback) throw new Error('clear io error');
          bindings.delete(`${ref.type}:${ref.accountId}`);
        },
      }),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: {
          inspectDir: async () => ({ loggedIn: true, identityHash: sha('id-3') }),
        },
      }),
    });
    activeFacades.push(facade);

    const vmDir = path.join(root, 'claude', 'vm', 'vm03');
    fs.mkdirSync(vmDir, { recursive: true });
    db.write([
      { op: 'add', family: 'claude', place: 'vm', vmId: 'legacy', account: { id: 'vm03', dir: vmDir, label: 'VM3', createdAt: 1, identityHash: sha('id-3') } },
    ]);
    bindings.set('claude:vm03', { place: 'vm', vmId: 'legacy', via: 'node', nodeId: 'n-old' });

    // 3a：readNetworkBinding 返回 unreadable → 直接拒绝，绝不写也不清空
    readOverride = () => ({ status: 'unreadable', reason: '配置文件损坏' });
    await expect(facade.setRoute('vm03', { place: 'vm', vmId: 'legacy', via: 'direct' }, 'claude')).rejects.toThrow(/不可读/);
    expect(setCalls).toBe(0);
    expect(clearCalls).toBe(0);
    expect(bindings.get('claude:vm03')).toEqual({ place: 'vm', vmId: 'legacy', via: 'node', nodeId: 'n-old' });
    readOverride = null;

    // 3b：setNetworkBinding 本身抛错 → 自动恢复原绑定 n-old，而非残留 direct 或清空
    failSetOnNext = true;
    await expect(facade.setRoute('vm03', { place: 'vm', vmId: 'legacy', via: 'direct' }, 'claude')).rejects.toThrow(/disk full/);
    expect(bindings.get('claude:vm03')).toEqual({ place: 'vm', vmId: 'legacy', via: 'node', nodeId: 'n-old' });
    expect(clearCalls).toBe(0);

    // 3c：回滚本身也失败 → 抛出含“网络出口未能恢复，请检查”的错误
    failSetOnNext = true;
    failRollback = true;
    await expect(facade.setRoute('vm03', { place: 'vm', vmId: 'legacy', via: 'direct' }, 'claude')).rejects.toThrow(/网络出口未能恢复，请检查/);
    failRollback = false;
  });

  it('第 5 项：登录结束清理超时后放弃或取消绝不删目录且不重复调 cleanup；迟到完成后才可删', async () => {
    const root = createTempDir();
    tempRoots.push(root);
    const db = createFileDb(path.join(root, 'r4-item5.sqlite'));
    openDbs.push(db);

    let cleanupCalls = 0;
    let releaseCleanup!: () => void;
    let cleanupPromise = new Promise<void>(r => { releaseCleanup = r; });

    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db, { cleanupTimeoutMs: 60 }),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: {
          beginLogin: async ctx => {
            let res!: (v: AdapterLoginOutcome) => void;
            const done = new Promise<AdapterLoginOutcome>(r => { res = r; });
            ctx.onWaiting({ url: SYNTH_URL, authCode: 'optional' });
            queueMicrotask(() => {
              res({
                canCompareIdentity: true,
                sameIdentity: id => db.get({ family: 'claude', id })?.identityHash === sha('id-5'),
                dir: ctx.dir,
                identityHash: sha('id-5'),
                commitAccount: makeCommitAccount(db, 'claude'),
              });
            });
            return {
              done,
              cancel() {},
              cleanup() {
                cleanupCalls += 1;
                return cleanupPromise;
              },
            };
          },
        },
      }),
    });
    activeFacades.push(facade);

    // 已有另一处同身份账号，使登录完成后停在 duplicate
    const hostExist = path.join(root, 'claude', 'host', 'exist5');
    fs.mkdirSync(hostExist, { recursive: true });
    db.write([
      { op: 'add', family: 'claude', place: 'host', account: { id: 'exist5', dir: hostExist, label: 'E5', createdAt: 1, identityHash: sha('id-5') } },
    ]);

    const flow = facade.startLogin({ kind: 'claude', route: { place: 'vm', vmId: 'legacy', via: 'direct' }, label: 'New5' });
    await waitFor(() => facade.getLogin(flow.flowId)?.status === 'duplicate');
    const stagedDir = [...facade.activeStagingDirs()][0]!;
    expect(stagedDir).toBeTruthy();
    expect(cleanupCalls).toBe(1);

    // cleanup 尚未完成时放弃 → 不得删目录，不得重复调用 cleanup，目录保留标记留给启动清理
    await facade.resolveDuplicate(flow.flowId, 'discard');
    expect(cleanupCalls).toBe(1);
    expect(fs.existsSync(stagedDir)).toBe(true);
    expect(hasStagingMarker(stagedDir)).toBe(true);
    expect(facade.activeStagingDirs().size).toBe(0);

    // 迟到释放旧 cleanup 后，再开一个新流程，等待 cleanup 完成后再放弃 → 目录被安全删除
    releaseCleanup();
    cleanupPromise = Promise.resolve();
    const flow2 = facade.startLogin({ kind: 'claude', route: { place: 'vm', vmId: 'legacy', via: 'direct' }, label: 'New5b' });
    await waitFor(() => facade.getLogin(flow2.flowId)?.status === 'duplicate');
    const stagedDir2 = [...facade.activeStagingDirs()][0]!;
    await facade.resolveDuplicate(flow2.flowId, 'discard');
    expect(fs.existsSync(stagedDir2)).toBe(false);
  });

  it('第 6 项：dispose 幂等、拒绝所有新操作、超时后绝不写库且虚拟机占用归零', async () => {
    const root = createTempDir();
    tempRoots.push(root);
    const db = createFileDb(path.join(root, 'r4-item6.sqlite'));
    openDbs.push(db);

    const vmCtrl = createFakeVmHost('stopped');
    const vmLifecycle = createTrackedVmLifecycle(vmCtrl.host);
    const bindings = new Map<string, Route>();
    const driver = createDeferredDriver(db);
    let releaseBinding!: () => void;
    let bindingEntered = false;
    const bindingGate = new Promise<void>(r => { releaseBinding = r; });

    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db, {
        vmLifecycle,
        cleanupTimeoutMs: 60,
        routeResolver: createDefaultRouteResolver(db, bindings),
        readNetworkBinding: rawBindingReader(bindings),
        setNetworkBinding: async (ref, route) => {
          bindingEntered = true;
          bindings.set(`${ref.type}:${ref.accountId}`, { ...route });
          await bindingGate;
        },
        clearNetworkBinding: ref => { bindings.delete(`${ref.type}:${ref.accountId}`); },
      }),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: { beginLogin: driver.beginLogin },
      }),
    });

    const f = facade.startLogin({ kind: 'claude', route: { place: 'vm', vmId: 'legacy', via: 'direct' }, label: 'Disp6' });
    const d = await waitFor(() => driver.logins[0]);
    d.resolve({
      dir: d.ctx.dir,
      identityHash: sha('id-6'),
      commitAccount: makeCommitAccount(db, 'claude'),
    });
    await waitFor(() => bindingEntered);

    // 重复调用 dispose 返回同一个 Promise
    const p1 = facade.dispose();
    const p2 = facade.dispose();
    expect(p1).toBe(p2);
    await p1;

    // dispose 返回后虚拟机占用必须归零
    expect(vmLifecycle.activeLeases()).toBe(0);

    // 关闭后拒绝所有变更入口
    expect(() => facade.startLogin({ kind: 'claude', route: { place: 'host' } })).toThrow(/关闭/);
    await expect(facade.setRoute('any', { place: 'host' }, 'claude')).rejects.toThrow(/关闭/);
    await expect(facade.submitLoginCode(f.flowId, '123')).rejects.toThrow(/关闭/);
    await expect(facade.submitLoginAnswer(f.flowId, 'x')).rejects.toThrow(/关闭/);
    await expect(facade.confirmInstallVm(f.flowId)).rejects.toThrow(/关闭/);
    await expect(facade.retryLogin(f.flowId)).rejects.toThrow(/关闭/);
    await expect(facade.updateLoginRoute(f.flowId, { place: 'host' })).rejects.toThrow(/关闭/);
    await expect(facade.resolveDuplicate(f.flowId, 'use-new')).rejects.toThrow(/关闭/);

    // 放行超时前挂住的 setNetworkBinding：醒来后严禁写库，且保留带标记目录留待启动清理
    releaseBinding();
    await new Promise(r => setTimeout(r, 40));
    expect(db.snapshot().accounts.find(a => a.id === d.ctx.accountId)).toBeUndefined();
    expect(bindings.has(`claude:${d.ctx.accountId}`)).toBe(false);
    expect(fs.existsSync(d.ctx.dir)).toBe(true);
    expect(hasStagingMarker(d.ctx.dir)).toBe(true);
  });

  it('第 7 项：脱敏正反例表与事件/提示/抛错全链路脱敏', async () => {
    // 敏感样本必须被抹掉（先脱敏再截断，尾部敏感信息也不能漏出）
    const secrets = [
      { input: 'failed Bearer eyJabc123456.eyJdef123456.sig123456789', forbid: ['eyJabc', 'sig123'] },
      { input: 'header Basic dXNlcjpwYXNzMTIz', forbid: ['dXNlcjpwYXNzMTIz'] },
      { input: 'callback cosyee://auth/cb?code=XYZ999 and vscode://ext/cb?t=1', forbid: ['cosyee://', 'vscode://', 'XYZ999'] },
      { input: 'key sk-ant-secret12345678 ksk_abcd12345678 ghp_tok123456789 AIzaSyAbCdEfGhIjKlMnOpQr', forbid: ['sk-ant-', 'ksk_abcd', 'ghp_tok', 'AIzaSy'] },
      { input: '{"password":"my-secret","refresh_token":"rt-999","client_secret":"cs-888","cookie":"sid=abc"}', forbid: ['my-secret', 'rt-999', 'cs-888', 'sid=abc'] },
      { input: '读取 C:\\Users\\dane\\My Docs\\测试账号\\cred.json，权限不足', forbid: ['C:\\Users', 'dane', 'cred.json'] },
      { input: '打不开 C:\\Program Files (x86)\\张三, 备份\\cred.json', forbid: ['Program Files', '张三', '备份', 'cred.json'] },
      { input: '访问 \\\\wsl$\\Ubuntu\\home\\alice\\.claude\\a.json 失败', forbid: ['\\\\wsl$', 'alice', '.claude'] },
      { input: '读取 /home/alice/my dir/secret.txt 或 ~/private/key.pem 失败', forbid: ['/home/alice', '~/private', 'secret.txt', 'key.pem'] },
      { input: `${'a'.repeat(230)} Bearer tok_after_240_chars_secret`, forbid: ['tok_after_240'] },
    ];
    for (const s of secrets) {
      const out = sanitizeLoginMessage(s.input);
      for (const f of s.forbid) {
        expect(out).not.toContain(f);
      }
    }

    // 正常运维信息不得被误抹
    const normals = [
      '代理返回 HTTP 403，请检查节点',
      '区域 us-east-1 连接超时',
      '节点 日本节点-01 不可用',
      '上次同步于 2026-12-25，进度 1/2',
    ];
    for (const n of normals) {
      expect(sanitizeLoginMessage(n)).toBe(n);
    }

    // 全链路检查：waiting.prompt.title / waiting.progress 脱敏而保留 url/userCode；事件与列表不含敏感信息
    const root = createTempDir();
    tempRoots.push(root);
    const db = createFileDb(path.join(root, 'r4-item7.sqlite'));
    openDbs.push(db);
    const events: LoginFlowEvent[] = [];

    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db, { onLoginEvent: e => events.push(e) }),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: {
          beginLogin: async ctx => {
            ctx.onWaiting({
              url: SYNTH_URL,
              authCode: 'optional',
              userCode: 'CODE-88',
              progress: '正在读取 C:\\Users\\dane\\secret\\token.json (Bearer tok_999999)',
              prompt: {
                id: 'p1',
                kind: 'text',
                message: '请输入 cosyee://cb?code=12345 的结果',
                placeholder: '不要泄露 user@example.com',
              },
            });
            return {
              done: new Promise<AdapterLoginOutcome>(() => {}),
              cancel() {},
            };
          },
        },
      }),
    });
    activeFacades.push(facade);

    const flow = facade.startLogin({ kind: 'claude', route: { place: 'host' } });
    const view = await waitFor(() => facade.getLogin(flow.flowId)?.status === 'waiting' ? facade.getLogin(flow.flowId) : null);
    expect(view.waiting?.url).toBe(SYNTH_URL);
    expect(view.waiting?.userCode).toBe('CODE-88');
    expect(view.waiting?.progress).not.toContain('dane');
    expect(view.waiting?.progress).not.toContain('tok_999999');
    expect(view.waiting?.prompt?.message).not.toContain('cosyee://');
    expect(view.waiting?.prompt?.placeholder).not.toContain('user@example.com');
    expect(JSON.stringify(events)).not.toContain('dane');
    expect(JSON.stringify(events)).not.toContain(SYNTH_URL);
  });

  it('第 8 项：resolveDuplicate 写绑定期间被替换账号变忙（busy）时回滚绑定、保持 duplicate 状态、保留目录并允许稍后重试成功', async () => {
    const root = createTempDir();
    tempRoots.push(root);
    const db = createFileDb(path.join(root, 'r4-item8.sqlite'));
    openDbs.push(db);

    const bindings = new Map<string, Route>();
    const runningMap = new Map<string, number>();
    const driver = createDeferredDriver(db);
    let bindGate: { promise: Promise<void>; release: () => void } | null = null;
    let bindEntered = 0;

    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db, {
        routeResolver: createDefaultRouteResolver(db, bindings),
        checkUsage: key => ({ ...makeDefaultUsage(), running: runningMap.get(key.id) ?? 0 }),
        readNetworkBinding: rawBindingReader(bindings),
        setNetworkBinding: async (ref, route) => {
          bindings.set(`${ref.type}:${ref.accountId}`, { ...route });
          if (bindGate) {
            bindEntered += 1;
            await bindGate.promise;
          }
        },
        clearNetworkBinding: ref => { bindings.delete(`${ref.type}:${ref.accountId}`); },
      }),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: { beginLogin: driver.beginLogin },
      }),
    });
    activeFacades.push(facade);

    const hostDir = path.join(root, 'claude', 'host', 'dup8');
    fs.mkdirSync(hostDir, { recursive: true });
    db.write([
      { op: 'add', family: 'claude', place: 'host', account: { id: 'dup8', dir: hostDir, label: 'D8', createdAt: 1, identityHash: sha('id-8') } },
    ]);

    const f = facade.startLogin({ kind: 'claude', route: { place: 'vm', vmId: 'legacy', via: 'node', nodeId: 'n8' }, label: 'New8' });
    const d = await waitFor(() => driver.logins[0]);
    d.resolve({
      dir: d.ctx.dir,
      identityHash: sha('id-8'),
      commitAccount: makeCommitAccount(db, 'claude'),
    });
    await waitFor(() => facade.getLogin(f.flowId)?.status === 'duplicate');

    // 第一次 resolveDuplicate：在 setNetworkBinding 期间 dup8 开始运行（busy）
    let releaseBind!: () => void;
    bindGate = { promise: new Promise<void>(r => { releaseBind = r; }), release: () => releaseBind() };
    const pFirst = facade.resolveDuplicate(f.flowId, 'use-new');
    await waitFor(() => bindEntered === 1);
    runningMap.set('dup8', 1);
    bindGate.release();
    bindGate = null;

    await expect(pFirst).rejects.toThrow(/正在使用|正在执行/);
    // 必须保持 duplicate、回滚绑定、保留目录与标记
    expect(facade.getLogin(f.flowId)?.status).toBe('duplicate');
    expect(bindings.has(`claude:${d.ctx.accountId}`)).toBe(false);
    expect(fs.existsSync(d.ctx.dir)).toBe(true);
    expect(hasStagingMarker(d.ctx.dir)).toBe(true);

    // 停止运行后再次 resolveDuplicate：必须能正常成功提交
    runningMap.delete('dup8');
    const res = await facade.resolveDuplicate(f.flowId, 'use-new');
    expect(res.status).toBe('done');
    expect(bindings.get(`claude:${d.ctx.accountId}`)).toEqual({ place: 'vm', vmId: 'legacy', via: 'node', nodeId: 'n8' });
    expect(db.resolveMovedTo({ family: 'claude', id: 'dup8' }).id).toBe(d.ctx.accountId);
  });

  /** 主会话补丁用例共用：可在读绑定、写绑定处挂起 */
  function createGatedFacade(name: string) {
    const root = createTempDir();
    tempRoots.push(root);
    const db = createFileDb(path.join(root, `${name}.sqlite`));
    openDbs.push(db);
    const bindings = new Map<string, Route>();
    const running = new Map<string, number>();
    const driver = createDeferredDriver(db);
    const gate = { read: null as Promise<void> | null, write: null as Promise<void> | null, reads: 0, writes: 0 };
    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db, {
        cleanupTimeoutMs: 60,
        routeResolver: createDefaultRouteResolver(db, bindings),
        checkUsage: key => ({ ...makeDefaultUsage(), running: running.get(key.id) ?? 0 }),
        readNetworkBinding: async ref => {
          gate.reads += 1;
          if (gate.read) await gate.read;
          return rawBindingReader(bindings)(ref);
        },
        setNetworkBinding: async (ref, route) => {
          gate.writes += 1;
          bindings.set(`${ref.type}:${ref.accountId}`, { ...route });
          if (gate.write) await gate.write;
        },
        clearNetworkBinding: ref => { bindings.delete(`${ref.type}:${ref.accountId}`); },
      }),
      adapterDeps: createFullAdapterDeps(root, db, { claude: { beginLogin: driver.beginLogin } }),
    });
    activeFacades.push(facade);
    const addAccount = (id: string, place: AccountPlace, identity?: string) => {
      const dir = path.join(root, 'claude', place, id);
      fs.mkdirSync(dir, { recursive: true });
      db.write([{
        op: 'add', family: 'claude', place, vmId: place === 'vm' ? 'legacy' : undefined,
        account: { id, dir, label: id, createdAt: 1, ...(identity ? { identityHash: sha(identity) } : {}) },
      }]);
    };
    return { db, bindings, running, driver, gate, facade, addAccount };
  }

  it('主会话补丁：发起时没有身份的原账号中途有了身份，而新登录读不到身份时拒绝替换', async () => {
    const t = createGatedFacade('r4-main1');
    t.addAccount('noid1', 'host');
    const r = await t.facade.setRoute('noid1', { place: 'vm', vmId: 'legacy', via: 'direct' }, 'claude');
    if (r.status !== 'login-started') throw new Error(r.status);
    const d = await waitFor(() => t.driver.logins[0]);
    t.db.write([{ op: 'patch', key: { family: 'claude', id: 'noid1' }, patch: { identityHash: sha('someone') } }]);
    d.resolve({ dir: d.ctx.dir, identityHash: null, commitAccount: makeCommitAccount(t.db, 'claude') });
    await waitFor(() => t.facade.getLogin(r.flow.flowId)?.status === 'failed');
    expect(t.facade.getLogin(r.flow.flowId)?.error).toMatch(/身份已变更/);
    expect(t.db.snapshot().accounts.map(a => a.id)).toContain('noid1');
    expect(t.gate.writes).toBe(0);
  });

  it('主会话补丁：读旧绑定期间服务关闭或账号被移除，绝不写新绑定', async () => {
    const t = createGatedFacade('r4-main2');
    t.addAccount('vmr1', 'vm');
    t.addAccount('vmr2', 'vm');
    for (const id of ['vmr1', 'vmr2']) t.bindings.set(`claude:${id}`, { place: 'vm', vmId: 'legacy', via: 'node', nodeId: 'old' });
    let release!: () => void;
    t.gate.read = new Promise<void>(r => { release = r; });
    const removed = t.facade.setRoute('vmr1', { place: 'vm', vmId: 'legacy', via: 'direct' }, 'claude');
    const closed = t.facade.setRoute('vmr2', { place: 'vm', vmId: 'legacy', via: 'direct' }, 'claude');
    const settled = Promise.allSettled([removed, closed]);
    await waitFor(() => t.gate.reads === 2);
    t.db.write([{ op: 'remove', key: { family: 'claude', id: 'vmr1' }, at: 5 }]);
    const closing = t.facade.dispose();
    release();
    await closing;
    expect((await settled).map(x => x.status)).toEqual(['rejected', 'rejected']);
    expect(t.gate.writes).toBe(0);
    expect(t.bindings.get('claude:vmr2')).toEqual({ place: 'vm', vmId: 'legacy', via: 'node', nodeId: 'old' });
  });

  it('主会话补丁：提交因占用退回确认页时，并发确认拿到可重试错误，期间的取消不丢', async () => {
    const t = createGatedFacade('r4-main3');
    t.addAccount('dupm3', 'host', 'id-m3');
    const f = t.facade.startLogin({ kind: 'claude', route: { place: 'vm', vmId: 'legacy', via: 'direct' }, label: 'M3' });
    const d = await waitFor(() => t.driver.logins[0]);
    d.resolve({ dir: d.ctx.dir, identityHash: sha('id-m3'), commitAccount: makeCommitAccount(t.db, 'claude') });
    await waitFor(() => t.facade.getLogin(f.flowId)?.status === 'duplicate');
    let release!: () => void;
    t.gate.write = new Promise<void>(r => { release = r; });
    const confirms = Promise.allSettled([
      t.facade.resolveDuplicate(f.flowId, 'use-new'),
      t.facade.resolveDuplicate(f.flowId, 'use-new'),
    ]);
    await waitFor(() => t.gate.writes === 1);
    t.running.set('dupm3', 1);
    const cancelled = t.facade.cancelLogin(f.flowId);
    release();
    for (const res of await confirms) {
      expect(res).toMatchObject({ status: 'rejected', reason: { code: 'CONFLICT', error: { retryable: true } } });
    }
    expect((await cancelled).status).toBe('failed');
    expect(fs.existsSync(d.ctx.dir)).toBe(false);
    expect(t.bindings.size).toBe(0);
    expect(t.db.snapshot().accounts.map(a => a.id)).toContain('dupm3');
  });

  it('第 9 项：虚拟机内改出口互斥、允许运行中改出口、中途被删回滚绑定且阻止并发重登', async () => {
    const root = createTempDir();
    tempRoots.push(root);
    const db = createFileDb(path.join(root, 'r4-item9.sqlite'));
    openDbs.push(db);

    const bindings = new Map<string, Route>();
    const runningMap = new Map<string, number>();
    let bindGate: { promise: Promise<void>; release: () => void } | null = null;
    let bindEntered = 0;

    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db, {
        routeResolver: createDefaultRouteResolver(db, bindings),
        checkUsage: key => ({ ...makeDefaultUsage(), running: runningMap.get(key.id) ?? 0 }),
        readNetworkBinding: rawBindingReader(bindings),
        setNetworkBinding: async (ref, route) => {
          bindings.set(`${ref.type}:${ref.accountId}`, { ...route });
          if (bindGate) {
            bindEntered += 1;
            await bindGate.promise;
          }
        },
        clearNetworkBinding: ref => { bindings.delete(`${ref.type}:${ref.accountId}`); },
      }),
      adapterDeps: createFullAdapterDeps(root, db),
    });
    activeFacades.push(facade);

    const vmDir = path.join(root, 'claude', 'vm', 'vm09');
    fs.mkdirSync(vmDir, { recursive: true });
    db.write([
      { op: 'add', family: 'claude', place: 'vm', vmId: 'legacy', account: { id: 'vm09', dir: vmDir, label: 'VM9', createdAt: 1 } },
    ]);
    bindings.set('claude:vm09', { place: 'vm', vmId: 'legacy', via: 'node', nodeId: 'n1' });

    // 运行中也允许改出口，但并发第二次改出口和并发重登必须被拒绝
    runningMap.set('vm09', 2);
    let release1!: () => void;
    bindGate = { promise: new Promise<void>(r => { release1 = r; }), release: () => release1() };
    const pBoth = Promise.allSettled([
      facade.setRoute('vm09', { place: 'vm', vmId: 'legacy', via: 'direct' }, 'claude'),
      facade.setRoute('vm09', { place: 'vm', vmId: 'legacy', via: 'node', nodeId: 'n2' }, 'claude'),
    ]);
    await waitFor(() => bindEntered === 1);
    expect(() => facade.startLogin({ kind: 'claude', accountId: 'vm09', route: { place: 'vm', vmId: 'legacy', via: 'direct' } })).toThrow(/切换网络出口|换位置/);
    bindGate.release();
    bindGate = null;

    const both = await pBoth;
    expect(both[0].status).toBe('fulfilled');
    expect(both[1].status).toBe('rejected');
    expect(bindings.get('claude:vm09')).toEqual({ place: 'vm', vmId: 'legacy', via: 'direct' });

    // 改出口中途账号被软移除 → 必须回滚到原绑定 direct
    let release2!: () => void;
    bindEntered = 0;
    bindGate = { promise: new Promise<void>(r => { release2 = r; }), release: () => release2() };
    const pRemoved = facade.setRoute('vm09', { place: 'vm', vmId: 'legacy', via: 'node', nodeId: 'n3' }, 'claude');
    await waitFor(() => bindEntered === 1);
    db.write([{ op: 'remove', key: { family: 'claude', id: 'vm09' }, at: 100 }]);
    bindGate.release();
    bindGate = null;
    await expect(pRemoved).rejects.toThrow(/已移除|已不存在|已变更|换走/);
    expect(bindings.get('claude:vm09')).toEqual({ place: 'vm', vmId: 'legacy', via: 'direct' });
  });

  it('第 10 项：能力表与七管理器真实约束核对（api 认证头与默认 baseUrl、kiro 方式与位置、claude 可选手动授权码）', async () => {
    const root = createTempDir();
    tempRoots.push(root);
    const db = createFileDb(path.join(root, 'r4-item10.sqlite'));
    openDbs.push(db);

    const seenApiBaseUrls: Array<string | undefined> = [];
    const claudeDriver = createDeferredDriver(db);

    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: { beginLogin: claudeDriver.beginLogin },
        api: {
          beginLogin: async ctx => {
            seenApiBaseUrls.push(ctx.baseUrl);
            return {
              done: Promise.resolve({
                dir: ctx.dir,
                identityHash: null,
                canCompareIdentity: false, sameIdentity: () => false,
                commitAccount: makeCommitAccount(db, 'api'),
              }),
              cancel() {},
            };
          },
        },
      }),
    });
    activeFacades.push(facade);

    const caps = facade.capabilities();
    // api：authType 选项与 claude/accounts/index.ts saveApi 一致为 ['apiKey', 'authToken']
    const apiMethod = caps.api.loginMethods.find(m => m.id === 'apiKey')!;
    const authTypeField = apiMethod.fields.find(f => f.name === 'authType')!;
    expect(authTypeField.options?.map(o => o.value)).toEqual(['apiKey', 'authToken']);

    // api：省略 baseUrl 时适配器入口自动补齐为 ''（对应 saveApi(baseUrl='')）
    const apiFlow = facade.startLogin({ kind: 'api', route: { place: 'host' }, apiKey: 'sk-test-12345678' });
    await waitFor(() => facade.getLogin(apiFlow.flowId)?.status === 'done');
    expect(seenApiBaseUrls[0]).toBe('');

    // kiro：apiKey 仅支持 host；idc.region 非必填；builderId 带可选 region
    const kiroApi = caps.kiro.loginMethods.find(m => m.id === 'apiKey')!;
    expect(kiroApi.places).toEqual(['host']);
    const kiroIdc = caps.kiro.loginMethods.find(m => m.id === 'idc')!;
    expect(kiroIdc.fields.find(f => f.name === 'region')?.required).toBe(false);
    const kiroBuilder = caps.kiro.loginMethods.find(m => m.id === 'builderId')!;
    expect(kiroBuilder.fields.find(f => f.name === 'region')).toMatchObject({ name: 'region', required: false });

    expect(caps.claude.loginMethods[0]?.authCode).toBe('optional');
    const cFlow = facade.startLogin({ kind: 'claude', route: { place: 'host' } });
    const cLogin = await waitFor(() => claudeDriver.logins[0]);
    await facade.submitLoginCode(cFlow.flowId, 'OPTIONAL_CLAUDE_CODE');
    expect(cLogin.submittedCodes).toEqual(['OPTIONAL_CLAUDE_CODE']);
    await facade.cancelLogin(cFlow.flowId);
  });

  it('2048 种子随机交错测试：覆盖改身份/改位置/启停运行/候选恢复/改标记/清理卡住/绑定失败/关闭，五条不变量零违例', async () => {
    // 确定性线性同余 PRNG
    const makeRng = (seed: number) => {
      let s = (seed >>> 0) || 1;
      return () => {
        s = (Math.imul(1664525, s) + 1013904223) >>> 0;
        return s / 0x100000000;
      };
    };

    const baseRoot = createTempDir();
    tempRoots.push(baseRoot);
    const TOTAL_SEEDS = 2048;

    for (let seed = 1; seed <= TOTAL_SEEDS; seed += 1) {
      const rng = makeRng(seed);
      const iterRoot = path.join(baseRoot, `s${seed}`);
      const hostRoot = path.join(iterRoot, 'claude', 'host');
      const vmRoot = path.join(iterRoot, 'claude', 'vm');
      fs.mkdirSync(hostRoot, { recursive: true });
      fs.mkdirSync(vmRoot, { recursive: true });

      const db = createMemoryDb();
      const bindings = new Map<string, Route>();
      const runningMap = new Map<string, number>();
      const vmCtrl = createFakeVmHost('running');
      const vmLifecycle = createTrackedVmLifecycle(vmCtrl.host, { kind: 'wsl2', state: 'running' });

      const originDir = path.join(hostRoot, 'orig0001');
      const candDir = path.join(vmRoot, 'cand0001');
      fs.mkdirSync(originDir, { recursive: true });
      fs.mkdirSync(candDir, { recursive: true });

      const idA = sha(`seed-${seed}-A`);
      const idB = sha(`seed-${seed}-B`);
      const hasOldBinding = rng() < 0.5;
      const oldCandRoute: Route = { place: 'vm', vmId: 'legacy', via: 'node', nodeId: 'old-node' };
      if (hasOldBinding) bindings.set('claude:cand0001', oldCandRoute);

      db.write([
        { op: 'add', family: 'claude', place: 'host', account: { id: 'orig0001', dir: originDir, label: 'O', createdAt: 1, identityHash: idA } },
        { op: 'add', family: 'claude', place: 'vm', vmId: 'legacy', account: { id: 'cand0001', dir: candDir, label: 'C', createdAt: 2, identityHash: idA } },
        { op: 'remove', key: { family: 'claude', id: 'cand0001' }, at: 10 },
      ]);

      const hangCleanup = rng() < 0.2;
      const failBindOnce = rng() < 0.2;
      let bindFailedAlready = false;
      let disposedNow = false;
      let dbWriteAfterDispose = false;
      const origWrite = db.write.bind(db);
      db.write = (changes: AccountChange[]) => {
        if (disposedNow) dbWriteAfterDispose = true;
        return origWrite(changes);
      };

      const tamperMarker = rng() < 0.2;
      const mutateOriginIdentity = rng() < 0.25;
      const mutateOriginPlace = rng() < 0.15;
      const setBusyDuringOp = rng() < 0.25;
      const restoreCandMidway = rng() < 0.2;
      const disposeMidway = rng() < 0.2;
      const candValid = rng() < 0.5;

      const driver = createDeferredDriver(db, { hangCleanup });
      const facade = createAccountFacade({
        ...createBaseFacadeDeps(db, {
          vmLifecycle,
          cleanupTimeoutMs: 5,
          routeResolver: createDefaultRouteResolver(db, bindings),
          checkUsage: key => ({ ...makeDefaultUsage(), running: runningMap.get(key.id) ?? 0 }),
          readNetworkBinding: rawBindingReader(bindings),
          setNetworkBinding: async (ref, route) => {
            await Promise.resolve();
            if (failBindOnce && !bindFailedAlready) {
              bindFailedAlready = true;
              throw new Error('injected-bind-fail');
            }
            bindings.set(`${ref.type}:${ref.accountId}`, { ...route });
          },
          clearNetworkBinding: ref => { bindings.delete(`${ref.type}:${ref.accountId}`); },
        }),
        adapterDeps: createFullAdapterDeps(iterRoot, db, {
          claude: {
            beginLogin: driver.beginLogin,
            inspectDir: async () => {
              await Promise.resolve();
              if (mutateOriginIdentity) {
                origWrite([{ op: 'patch', key: { family: 'claude', id: 'orig0001' }, patch: { identityHash: idB } }]);
              }
              if (mutateOriginPlace) {
                db.setPlace({ family: 'claude', id: 'orig0001' }, 'vm', 'legacy');
              }
              if (setBusyDuringOp) {
                runningMap.set('orig0001', 1);
              }
              if (restoreCandMidway) {
                origWrite([{ op: 'restore', key: { family: 'claude', id: 'cand0001' }, place: 'vm', vmId: 'legacy' }]);
              }
              return { loggedIn: candValid, identityHash: idA };
            },
          },
        }),
      });

      const routeP = facade.setRoute('orig0001', { place: 'vm', vmId: 'legacy', via: 'direct' }, 'claude');
      if (disposeMidway) {
        await Promise.resolve();
        await facade.dispose();
        disposedNow = true;
      }

      const routeRes = await routeP.then(
        v => ({ ok: true as const, v }),
        () => ({ ok: false as const }),
      );

      let stagedDirSeen: string | null = null;
      if (routeRes.ok && routeRes.v.status === 'login-started') {
        const flowId = routeRes.v.flow.flowId;
        await Promise.resolve();
        await Promise.resolve();
        const d = driver.logins[0];
        if (d) {
          stagedDirSeen = d.ctx.dir;
          if (tamperMarker && fs.existsSync(path.join(stagedDirSeen, LOGIN_STAGING_MARKER))) {
            fs.writeFileSync(path.join(stagedDirSeen, LOGIN_STAGING_MARKER), '{bad', 'utf8');
          }
          if (rng() < 0.5) {
            await facade.cancelLogin(flowId);
          } else {
            d.resolve({
              dir: d.ctx.dir,
              identityHash: rng() < 0.8 ? idA : idB,
              commitAccount: makeCommitAccount(db, 'claude'),
            });
            await Promise.resolve();
            await Promise.resolve();
          }
        }
      }

      if (!disposedNow) {
        await facade.dispose();
        disposedNow = true;
      }

      // 不变量 1：任何时刻数据库写入不会发生在 dispose 返回之后
      expect(dbWriteAfterDispose, `seed=${seed} db write after dispose`).toBe(false);
      // 不变量 2：dispose 返回后虚拟机占用必须归零
      expect(vmLifecycle.activeLeases(), `seed=${seed} vm lease leaked`).toBe(0);
      // 不变量 3：原账号与候选目录（非本次暂存目录）绝不被误删
      expect(fs.existsSync(originDir), `seed=${seed} originDir deleted`).toBe(true);
      expect(fs.existsSync(candDir), `seed=${seed} candDir deleted`).toBe(true);
      // 不变量 4：若被篡改标记或清理挂住，暂存目录不得被误删
      if (stagedDirSeen && (tamperMarker || hangCleanup) && !db.snapshot(true).accounts.some(a => a.dir === stagedDirSeen)) {
        expect(fs.existsSync(stagedDirSeen), `seed=${seed} unconfirmed/tampered dir deleted`).toBe(true);
      }
      // 不变量 5：若候选未被恢复且原本有旧绑定，旧绑定不得被误清
      const snapFinal = db.snapshot(true);
      const candRow = snapFinal.accounts.find(a => a.id === 'cand0001');
      if (candRow && candRow.removedAt !== null && hasOldBinding) {
        expect(bindings.get('claude:cand0001'), `seed=${seed} old candidate binding clobbered`).toEqual(oldCandRoute);
      }

      db.close();
    }
  }, 60_000);
});

describe('返工 5：独立复核必修项与补测', () => {
  const tempRoots: string[] = [];
  const openDbs: AccountDatabase[] = [];
  const activeFacades: AccountFacade[] = [];

  afterEach(async () => {
    while (activeFacades.length > 0) {
      const f = activeFacades.pop()!;
      await f.dispose().catch(() => {});
    }
    while (openDbs.length > 0) {
      try { openDbs.pop()!.close(); } catch { /* ignore */ }
    }
    while (tempRoots.length > 0) {
      const dir = tempRoots.pop()!;
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  function makeGate() {
    let release!: () => void;
    const wait = new Promise<void>(r => { release = r; });
    return { wait, release };
  }

  function createReviewRig(opts: { cleanupTimeoutMs?: number } = {}) {
    const root = createTempDir();
    tempRoots.push(root);
    const db = createFileDb(path.join(root, 'r5.sqlite'));
    openDbs.push(db);
    const bindings = new Map<string, Route>();
    const events: LoginFlowEvent[] = [];
    const driver = createDeferredDriver(db);
    const ctrl: {
      busy: string;
      expired: boolean;
      inspected: boolean;
      writes: number;
      read: ReturnType<typeof makeGate> | null;
      bind: ReturnType<typeof makeGate> | null;
      acquire: ReturnType<typeof makeGate> | null;
      inspect: ReturnType<typeof makeGate> | null;
      clean: ReturnType<typeof makeGate> | null;
    } = {
      busy: '',
      expired: false,
      inspected: false,
      writes: 0,
      read: null,
      bind: null,
      acquire: null,
      inspect: null,
      clean: null,
    };

    const vmCtrl = createFakeVmHost('running');
    const vmLifecycle = createTrackedVmLifecycle(vmCtrl.host, { kind: 'wsl2', state: 'running' });
    const origAcquire = vmLifecycle.acquire.bind(vmLifecycle);
    vmLifecycle.acquire = async (...args) => {
      if (ctrl.acquire) await ctrl.acquire.wait;
      return origAcquire(...args);
    };

    const hash = sha('r5-identity');
    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db, {
        vmLifecycle,
        cleanupTimeoutMs: opts.cleanupTimeoutMs ?? 80,
        routeResolver: createDefaultRouteResolver(db, bindings),
        checkUsage: key => ({ ...makeDefaultUsage(), running: key.id === ctrl.busy ? 1 : 0 }),
        readNetworkBinding: async ref => {
          if (ctrl.read) await ctrl.read.wait;
          return rawBindingReader(bindings)(ref);
        },
        setNetworkBinding: async (ref, r) => {
          ctrl.writes += 1;
          bindings.set(`${ref.type}:${ref.accountId}`, { ...r });
          if (ctrl.bind) await ctrl.bind.wait;
        },
        clearNetworkBinding: ref => { bindings.delete(`${ref.type}:${ref.accountId}`); },
        onLoginEvent: e => events.push(e),
      }),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: {
          beginLogin: async ctx => {
            const handle = await driver.beginLogin(ctx);
            return {
              ...handle,
              cleanup: () => ctrl.clean?.wait,
            };
          },
          inspectDir: async () => {
            ctrl.inspected = true;
            if (ctrl.inspect) await ctrl.inspect.wait;
            return { loggedIn: !ctrl.expired, identityHash: hash };
          },
        },
      }),
    });
    activeFacades.push(facade);

    const add = (id = 'orig', place: AccountPlace = 'host', identityHash: string | null = hash) => {
      const dir = path.join(root, 'claude', place, id);
      fs.mkdirSync(dir, { recursive: true });
      db.write([{
        op: 'add', directoryPlace: place,
        family: 'claude',
        place, vmId: place === 'vm' ? 'legacy' : undefined,
        account: { id, dir, label: id, createdAt: 1, ...(identityHash ? { identityHash } : {}) },
      }]);
      return dir;
    };

    const finish = (identityHash: string | null = hash) => {
      const d = driver.logins[0];
      d?.resolve({
        dir: d.ctx.dir,
        identityHash,
        commitAccount: makeCommitAccount(db, 'claude'),
      });
    };

    return { root, db, bindings, events, driver, ctrl, vmLifecycle, facade, add, finish, hash };
  }

  const tick = () => new Promise<void>(r => setImmediate(r));

  it('第 1 项：使用目标处已有账号时按被写账号互斥，并发改出口与移除被拒绝且不冲掉成功绑定', async () => {
    const r = createReviewRig();
    r.add('orig', 'host');
    r.add('other', 'vm');
    const vmDirect: Route = { place: 'vm', vmId: 'legacy', via: 'direct' };
    const vmNode: Route = { place: 'vm', vmId: 'legacy', via: 'node', nodeId: 'n-keep' };

    const g = r.ctrl.bind = makeGate();
    const a = r.facade.setRoute('orig', vmDirect, 'claude', { onDuplicate: 'use-existing' }).catch(e => e);
    await tick();
    r.ctrl.bind = null;

    // other 已被使用已有账号流程占用，并发改出口和移除都必须被拒绝（可重试 CONFLICT）
    const bErr = await r.facade.setRoute('other', vmNode, 'claude').catch(e => e);
    expect(bErr).toBeInstanceOf(EngineFault);
    expect(bErr.code).toBe('CONFLICT');
    expect(bErr.error.retryable).toBe(true);
    await expect(r.facade.remove('other', 'claude')).rejects.toThrow(/正在使用|正在换位置|切换网络出口/);

    // 放行 a 并让 orig 变忙触发回滚：回滚只还原 a 写前的空绑定，不会误伤成功的并发写入
    r.ctrl.busy = 'orig';
    g.release();
    const aRes = await a;
    expect(aRes).toBeInstanceOf(EngineFault);
    expect(r.bindings.has('claude:other')).toBe(false);

    // 反向场景：other 正在改出口时，orig 使用已有账号也必须立即被可重试 CONFLICT 拒绝且不动绑定
    r.ctrl.busy = '';
    const g2 = r.ctrl.bind = makeGate();
    const b2 = r.facade.setRoute('other', vmNode, 'claude');
    await tick();
    r.ctrl.bind = null;
    const a2Err = await r.facade.setRoute('orig', vmDirect, 'claude', { onDuplicate: 'use-existing' }).catch(e => e);
    expect(a2Err).toBeInstanceOf(EngineFault);
    expect(a2Err.code).toBe('CONFLICT');
    expect(a2Err.error.retryable).toBe(true);
    g2.release();
    await expect(b2).resolves.toMatchObject({ status: 'updated', accountId: 'other' });
    expect(r.bindings.get('claude:other')).toEqual(vmNode);
  });

  for (const pt of ['read', 'bind'] as const) {
    it(`第 2 项：dispose 等待提交超时（卡在 ${pt}）时立即置为唯一 failed 终态，醒来不写库且仅回滚绑定`, async () => {
      const r = createReviewRig({ cleanupTimeoutMs: 60 });
      const vmDirect: Route = { place: 'vm', vmId: 'legacy', via: 'direct' };
      const flowId = r.facade.startLogin({ kind: 'claude', route: vmDirect }).flowId;
      await tick();
      const g = r.ctrl[pt] = makeGate();
      r.finish();
      await tick();

      await r.facade.dispose();
      // dispose 返回那一刻必须已经进入 failed 终态、退出进行中列表、释放 VM 占用、发且只发一次终态事件
      expect(r.facade.getLogin(flowId)?.status).toBe('failed');
      expect(r.facade.listLogins()).toHaveLength(0);
      expect(r.vmLifecycle.activeLeases()).toBe(0);
      expect(r.events.filter(e => e.status === 'done' || e.status === 'failed')).toHaveLength(1);
      if (pt === 'read') {
        expect(r.bindings.size).toBe(0);
      }

      // 放行挂起的读/写绑定：醒来后严禁写库、不再发终态事件、已写绑定回滚为空、目录保留带标记
      g.release();
      await tick();
      await tick();
      const d = r.driver.logins[0]!.ctx.dir;
      expect(r.db.snapshot().accounts.filter(a => a.dir)).toHaveLength(0);
      expect(r.bindings.size).toBe(0);
      expect(r.vmLifecycle.activeLeases()).toBe(0);
      expect(hasStagingMarker(d)).toBe(true);
      expect(r.facade.getLogin(flowId)?.status).toBe('failed');
      expect(r.facade.listLogins()).toHaveLength(0);
      expect(r.events.filter(e => e.status === 'done' || e.status === 'failed')).toHaveLength(1);
    });
  }

  for (const pt of ['read', 'bind'] as const) {
    it(`第 3 项：关闭超时叠加提交中取消（卡在 ${pt}）时目录一律保留带标记`, async () => {
      const r = createReviewRig({ cleanupTimeoutMs: 60 });
      const vmDirect: Route = { place: 'vm', vmId: 'legacy', via: 'direct' };
      const flowId = r.facade.startLogin({ kind: 'claude', route: vmDirect }).flowId;
      await tick();
      const g = r.ctrl[pt] = makeGate();
      r.finish();
      await tick();

      const cancelP = r.facade.cancelLogin(flowId);
      await r.facade.dispose();
      g.release();
      await cancelP;
      await tick();

      const d = r.driver.logins[0]!.ctx.dir;
      expect(fs.existsSync(d)).toBe(true);
      expect(hasStagingMarker(d)).toBe(true);
      expect(r.facade.getLogin(flowId)?.status).toBe('failed');
      expect(r.events.filter(e => e.status === 'done' || e.status === 'failed')).toHaveLength(1);
    });
  }

  for (const pt of ['acquire', 'inspect'] as const) {
    it(`第 4 项：候选账号在 ${pt} 期间变化且旧登录已失效时直接拒绝，不再检查目录也不转新登录`, async () => {
      const r = createReviewRig();
      r.add('orig', 'host');
      r.add('other', 'vm');
      r.db.write([{ op: 'remove', key: { family: 'claude', id: 'other' }, at: 9 }]);
      r.ctrl.expired = true;

      const g = r.ctrl[pt] = makeGate();
      const p = r.facade.setRoute('orig', { place: 'vm', vmId: 'legacy', via: 'direct' }, 'claude').then(
        z => z.status,
        () => 'rejected',
      );
      await tick();
      r.db.write([{ op: 'restore', key: { family: 'claude', id: 'other' }, place: 'vm', vmId: 'legacy', identityHash: sha('changed') }]);
      g.release();

      const res = await p;
      expect(res).toBe('rejected');
      if (pt === 'acquire') {
        expect(r.ctrl.inspected).toBe(false);
      }
      expect(r.facade.listLogins()).toHaveLength(0);
    });
  }

  /** 重登提交：账号行已存在，只更新身份 */
  const reloginCommit = (db: AccountDatabase) => (params: { id: string; identityHash: string | null }) => {
    db.write([{ op: 'patch', key: { family: 'claude', id: params.id }, patch: { identityHash: params.identityHash } }]);
    return params.id;
  };

  it('返工 6：取得账号占用后任何一步抛错都归还占用，之后仍能改出口', async () => {
    for (const issue of ['读取登录结果抛错', '名称不是文字'] as const) {
      const r = createReviewRig();
      r.add('orig', 'vm');
      const vmDirect: Route = { place: 'vm', vmId: 'legacy', via: 'direct' };
      const vmNode: Route = { place: 'vm', vmId: 'legacy', via: 'node', nodeId: 'n1' };
      const { flowId } = r.facade.startLogin({
        kind: 'claude',
        route: vmDirect,
        accountId: 'orig',
        ...(issue === '名称不是文字' ? { label: 23 as unknown as string } : {}),
      });
      await waitFor(() => r.driver.logins[0]);
      const d = r.driver.logins[0]!;
      const commitAccount = reloginCommit(r.db);
      d.resolve(issue === '读取登录结果抛错'
        ? { get dir(): string { throw new Error('adapter read failure'); }, identityHash: r.hash, commitAccount }
        : { dir: d.ctx.dir, identityHash: r.hash, commitAccount });
      await waitFor(() => ['done', 'failed'].includes(r.facade.getLogin(flowId)?.status ?? ''));
      expect(r.facade.getLogin(flowId)?.status, issue).toBe(issue === '读取登录结果抛错' ? 'failed' : 'done');
      expect(r.vmLifecycle.activeLeases(), issue).toBe(0);
      await expect(r.facade.setRoute('orig', vmNode, 'claude'), issue).resolves.toMatchObject({ status: 'updated' });
    }
  });

  it('重登换凭据：换入途中同步写库，写库失败、没写库都恢复旧凭据，写库后收尾出错仍算成功', async () => {
    for (const step of ['成功', '写库失败', '没有写库', '收尾失败', '重复写库'] as const) {
      const r = createReviewRig();
      r.add('orig', 'vm');
      const target = createTempDir();
      const fresh = createTempDir();
      tempRoots.push(target, fresh);
      fs.writeFileSync(path.join(target, 'auth.json'), 'old');
      fs.writeFileSync(path.join(fresh, 'auth.json'), 'new');
      const read = () => fs.readFileSync(path.join(target, 'auth.json'), 'utf8');
      const { flowId } = r.facade.startLogin({ kind: 'claude', route: { place: 'vm', vmId: 'legacy', via: 'direct' }, accountId: 'orig' });
      await waitFor(() => r.driver.logins[0]);
      const d = r.driver.logins[0]!;
      let commits = 0;
      let seen = '';
      d.resolve({
        dir: d.ctx.dir,
        identityHash: r.hash,
        commitAccount: params => {
          commits += 1;
          seen = read();
          if (step === '写库失败') throw new Error('sqlite busy');
          return reloginCommit(r.db)(params);
        },
        swapCredentials: async commit => {
          await replaceAuthFiles(fresh, target, ['auth.json'], 'auth.json', () => {
            if (step === '没有写库') throw new Error('未写库');
            commit();
            if (step === '重复写库') expect(commit).toThrow('不能重复');
          });
          if (step === '收尾失败') throw new Error('cleanup failed');
        },
      });
      await waitFor(() => ['done', 'failed'].includes(r.facade.getLogin(flowId)?.status ?? ''));
      const ok = step !== '写库失败' && step !== '没有写库';
      expect(r.facade.getLogin(flowId)?.status, step).toBe(ok ? 'done' : 'failed');
      expect(read(), step).toBe(ok ? 'new' : 'old');
      expect(commits, step).toBe(step === '没有写库' ? 0 : 1);
      if (commits) expect(seen, step).toBe('new');
      expect(r.facade.getLogin(flowId)?.warning ?? null, step).toBe(step === '收尾失败' ? '账号已保存，但登录凭据的收尾清理失败' : null);
      expect(r.vmLifecycle.activeLeases(), step).toBe(0);
    }
  });

  it('重登换凭据期间服务关闭超时：不写库并恢复旧凭据', async () => {
    const r = createReviewRig({ cleanupTimeoutMs: 60 });
    r.add('orig', 'vm');
    const { flowId } = r.facade.startLogin({ kind: 'claude', route: { place: 'vm', vmId: 'legacy', via: 'direct' }, accountId: 'orig' });
    await waitFor(() => r.driver.logins[0]);
    const d = r.driver.logins[0]!;
    const gate = makeGate();
    let file = 'old';
    let commits = 0;
    d.resolve({
      dir: d.ctx.dir,
      identityHash: r.hash,
      commitAccount: () => { commits += 1; },
      swapCredentials: async commit => {
        file = 'new';
        await gate.wait;
        try { commit(); } catch (err) { file = 'old'; throw err; }
      },
    });
    await waitFor(() => file === 'new');
    await r.facade.dispose();
    gate.release();
    await waitFor(() => file === 'old');
    expect(commits).toBe(0);
    expect(r.facade.getLogin(flowId)?.status).toBe('failed');
  });

  it('返工 6：账号被占用时改出口、移除、重登、换位置一律可稍后重试，登录占用带流程编号', async () => {
    const r = createReviewRig();
    r.add('other', 'vm');
    const vmDirect: Route = { place: 'vm', vmId: 'legacy', via: 'direct' };
    const vmNode: Route = { place: 'vm', vmId: 'legacy', via: 'node', nodeId: 'n1' };
    const attempts = () => [
      () => r.facade.setRoute('other', vmNode, 'claude'),
      () => r.facade.setRoute('other', { place: 'host' }, 'claude'),
      () => r.facade.remove('other', 'claude'),
      async () => r.facade.startLogin({ kind: 'claude', route: vmDirect, accountId: 'other' }),
    ];
    const expectAllBusy = async (stage: string) => {
      const errs: unknown[] = [];
      for (const act of attempts()) {
        const err = await act().then(() => null, (e: unknown) => e);
        expect(err, stage).toMatchObject({ code: 'CONFLICT', error: { retryable: true } });
        errs.push(err);
      }
      return errs;
    };

    // 登录进行中
    const { flowId } = r.facade.startLogin({ kind: 'claude', route: vmDirect, accountId: 'other' });
    await waitFor(() => r.driver.logins[0]);
    const waiting = await expectAllBusy('登录进行中');
    expect(getLoginInProgressInfo(waiting[0])?.flowId).toBe(flowId);
    expect(getLoginInProgressInfo(waiting[3])?.flowId).toBe(flowId);

    // 重登提交期间（停在写出口）
    const g = r.ctrl.bind = makeGate();
    const d = r.driver.logins[0]!;
    d.resolve({ dir: d.ctx.dir, identityHash: r.hash, commitAccount: reloginCommit(r.db) });
    await waitFor(() => r.ctrl.writes === 1);
    await expectAllBusy('重登提交期间');
    r.ctrl.bind = null;
    g.release();
    await waitFor(() => r.facade.getLogin(flowId)?.status === 'done');

    // 运行中只挡移除、换位置，不挡改出口
    r.ctrl.busy = 'other';
    await expect(r.facade.remove('other', 'claude')).rejects.toMatchObject({ code: 'CONFLICT', error: { retryable: true } });
    await expect(r.facade.setRoute('other', { place: 'host' }, 'claude')).rejects.toMatchObject({ code: 'CONFLICT', error: { retryable: true } });
    await expect(r.facade.setRoute('other', vmNode, 'claude')).resolves.toMatchObject({ status: 'updated' });
  });

  it('第 5 项：脱敏截到整条消息末尾，覆盖路径/UNC/POSIX/~/协议/认证头/凭据键与跨行JSON，普通提示与登录/注册不误隐藏', async () => {
    const cases: Array<[string, string]> = [
      ['drive', 'C:\\space (x),a\\sample'],
      ['leaf', 'C:\\x\\abc,SENTINEL'],
      ['unc-bs', '\\\\host\\share (x)\\SENTINEL'],
      ['unc-fs', '//host/share (x)/SENTINEL'],
      ['posix', '打开 /etc/secret/SENTINEL 失败'],
      ['tilde', '读取 ~/private/SENTINEL 失败'],
      ['json-escaped', JSON.stringify({ password: 'hi"SENTINEL' })],
      ['json-escaped-quotes', 'body {\\"token\\":\\"hi\\"SENTINEL\\"}'],
      ['json-multiline-real', '{"password":"line1\nSENTINEL_LINE2\nSENTINEL_LINE3"}\n请稍后重试'],
      ['json-multiline-escaped', '{"password":"line1\\nSENTINEL_ESCAPED"}'],
      ['callback', 'cosyee://synthetic/?a=(x)&b=SENTINEL'],
      ['scheme', 'Bearer ABCD'],
      ['auth-header', '请求头 Authorization: SECRET_VAL'],
      ['email', '账号 user.name@example.com 异常'],
      ['prefix', '凭据 sk-ant-SENTINEL 或 ghp_SENTINEL'],
      ['kv-comma', '错误 token=abc,SENTINEL'],
      // 返工 6：复核逐个找到的漏网格式
      ['posix-single', '读取 /SENTINEL'],
      ['posix-han', '失败 /私有目录/SENTINEL'],
      ['posix-after-han', '读取/home/SENTINEL失败'],
      ['posix-after-han-any', '读取/data1/SENTINEL失败'],
      ['tilde-user', '读取 ~alice/SENTINEL'],
      ['env-home', '读取 $HOME/SENTINEL'],
      ['unc-han', '错误 \\\\主机\\文件\\SENTINEL'],
      ['json-quote-newline', '失败 {"token":"abc\\"z\nSENTINEL"}'],
      ['json-nested-newline', `错误 ${JSON.stringify(JSON.stringify({ token: 'a"b\nSENTINEL' })).replace('\\\\n', '\n')}`],
      ['long-scheme', '失败 veryveryveryverylongprotocol://host?a=SENTINEL'],
      ['plain-newline', '失败 token=abc\nSENTINEL'],
      ['fullwidth-colon', '失败 password：SENTINEL'],
      ['han-key', '失败 密码：SENTINEL'],
    ];
    for (const [name, sample] of cases) {
      const out = sanitizeLoginMessage(sample, '默认失败提示');
      expect(out, `case=${name}`).not.toMatch(/SENTINEL|sample|ABCD|SECRET_VAL|example\.com/);
    }

    // 整行被截断没有可读文字时回落到该操作的默认中文提示
    expect(sanitizeLoginMessage('C:\\space (x),sub\\SENTINEL', '切换运行位置或网络出口失败')).toBe(
      '切换运行位置或网络出口失败',
    );
    expect(sanitizeLoginMessage('Bearer ABCD', '登录失败')).toBe('登录失败');
    expect(sanitizeLoginMessage('{"password":"secret"}', '登录失败')).toBe('登录失败');

    // 前面有可读文字时保留前缀，之后整条都不再显示
    expect(sanitizeLoginMessage('读取 C:\\x\\abc,SENTINEL 失败', '登录失败')).toBe('读取 [已隐藏]');
    expect(sanitizeLoginMessage('第一行正常\n第二行 token=abc,SENTINEL\n第三行正常', '登录失败')).toBe(
      '第一行正常\n第二行 [已隐藏]',
    );

    // 反例：普通中文提示与含“/”的“登录/注册”不能被误隐藏
    const normals = [
      '虚拟机启动超时，请重试',
      '请先完成登录/注册后再试',
      '登录/注册 1/2 HTTP 403 虚拟机启动超时，请重试',
      '代理返回 HTTP 403，请检查节点',
      '区域 us-east-1 连接超时',
      '节点 日本节点-01 不可用',
      '上次同步于 2026-12-25，进度 1/2',
    ];
    for (const text of normals) {
      expect(sanitizeLoginMessage(text, '登录失败')).toBe(text);
    }

    // setRoute 抛错脱敏验证
    const r = createReviewRig();
    r.add('orig', 'vm');
    vi.spyOn(r.db, 'snapshot').mockImplementationOnce(() => {
      throw new Error('C:\\space (x),sub\\SENTINEL');
    });
    const err = await r.facade.setRoute('orig', { place: 'vm', vmId: 'legacy', via: 'direct' }, 'claude').catch(e => e);
    expect(err.message).toBe('切换运行位置或网络出口失败');
    expect(err.message).not.toContain('SENTINEL');
  });

  it('第 6 项：七个管理器（八种账号类型）能力表逐类、逐登录方式、逐字段（含必填）全量对照', () => {
    const root = createTempDir();
    tempRoots.push(root);
    const db = createMemoryDb();
    openDbs.push(db);
    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db),
      adapterDeps: createFullAdapterDeps(root, db),
    });
    activeFacades.push(facade);

    const caps = facade.capabilities();
    type ExpectedField = { name: string; type: string; required: boolean; options?: readonly string[] };
    type ExpectedMethod = {
      id: string;
      places: readonly AccountPlace[];
      needsApiKey?: boolean;
      fields: readonly ExpectedField[];
    };
    type ExpectedCap = {
      family: AccountFamily;
      places: readonly AccountPlace[];
      canMoveLocalDefault: boolean;
      supportsQuota: boolean;
      supportsRelogin: boolean;
      supportsTest: boolean;
      supportsModels: boolean;
      actions: readonly string[];
      loginMethods: readonly ExpectedMethod[];
    };

    const expected: Record<AccountKind, ExpectedCap> = {
      claude: {
        family: 'claude',
        places: ['host', 'vm'],
        canMoveLocalDefault: true,
        supportsQuota: true,
        supportsRelogin: true,
        supportsTest: true,
        supportsModels: true,
        actions: ['reset-probe', 'reset-probe-enabled'],
        loginMethods: [
          { id: 'oauth', places: ['host', 'vm'], fields: [{ name: 'label', type: 'text', required: false }] },
        ],
      },
      api: {
        family: 'claude',
        places: ['host', 'vm'],
        canMoveLocalDefault: false,
        supportsQuota: false,
        supportsRelogin: true,
        supportsTest: true,
        supportsModels: true,
        actions: ['model-map', 'api-tag'],
        loginMethods: [
          {
            id: 'apiKey',
            places: ['host', 'vm'],
            needsApiKey: true,
            fields: [
              { name: 'apiKey', type: 'secret', required: true },
              { name: 'baseUrl', type: 'url', required: false },
              { name: 'authType', type: 'select', required: false, options: ['apiKey', 'authToken'] },
              { name: 'label', type: 'text', required: false },
              { name: 'tag', type: 'text', required: false },
              { name: 'models', type: 'json', required: false },
            ],
          },
        ],
      },
      kiro: {
        family: 'claude',
        places: ['host', 'vm'],
        canMoveLocalDefault: false,
        supportsQuota: true,
        supportsRelogin: true,
        supportsTest: true,
        supportsModels: true,
        actions: ['model-map', 'service-status', 'service-start', 'service-stop'],
        loginMethods: [
          { id: 'google', places: ['host', 'vm'], fields: [{ name: 'label', type: 'text', required: false }] },
          { id: 'github', places: ['host', 'vm'], fields: [{ name: 'label', type: 'text', required: false }] },
          {
            id: 'builderId',
            places: ['host', 'vm'],
            fields: [
              { name: 'region', type: 'text', required: false },
              { name: 'label', type: 'text', required: false },
            ],
          },
          {
            id: 'idc',
            places: ['host', 'vm'],
            fields: [
              { name: 'startUrl', type: 'url', required: true },
              { name: 'region', type: 'text', required: false },
              { name: 'label', type: 'text', required: false },
            ],
          },
          { id: 'kiroIde', places: ['host'], fields: [{ name: 'label', type: 'text', required: false }] },
          { id: 'kiroCli', places: ['host'], fields: [{ name: 'label', type: 'text', required: false }] },
          {
            id: 'apiKey',
            places: ['host'],
            needsApiKey: true,
            fields: [
              { name: 'apiKey', type: 'secret', required: true },
              { name: 'label', type: 'text', required: false },
            ],
          },
        ],
      },
      agy: {
        family: 'agy',
        places: ['host', 'vm'],
        canMoveLocalDefault: false,
        supportsQuota: true,
        supportsRelogin: true,
        supportsTest: true,
        supportsModels: true,
        actions: ['reset-probe', 'reset-probe-enabled'],
        loginMethods: [
          {
            id: 'oauth',
            places: ['host', 'vm'],
            fields: [{ name: 'label', type: 'text', required: false }],
          },
        ],
      },
      codex: {
        family: 'codex',
        places: ['host', 'vm'],
        canMoveLocalDefault: true,
        supportsQuota: true,
        supportsRelogin: true,
        supportsTest: true,
        supportsModels: true,
        actions: ['reset-probe', 'reset-probe-enabled'],
        loginMethods: [
          { id: 'chatgpt', places: ['host'], fields: [{ name: 'label', type: 'text', required: false }] },
          { id: 'deviceAuth', places: ['host', 'vm'], fields: [{ name: 'label', type: 'text', required: false }] },
          {
            id: 'apiKey',
            places: ['host', 'vm'],
            needsApiKey: true,
            fields: [
              { name: 'apiKey', type: 'secret', required: true },
              { name: 'label', type: 'text', required: false },
            ],
          },
        ],
      },
      pi: {
        family: 'pi',
        places: supportsVm('pi') ? ['host', 'vm'] : ['host'],
        canMoveLocalDefault: false,
        supportsQuota: false,
        supportsRelogin: true,
        supportsTest: true,
        supportsModels: true,
        actions: ['manage-models', 'models-view'],
        loginMethods: [
          {
            id: 'oauth',
            places: supportsVm('pi') ? ['host', 'vm'] : ['host'],
            fields: [
              { name: 'provider', type: 'text', required: true },
              { name: 'label', type: 'text', required: false },
            ],
          },
          {
            id: 'apiKey',
            places: supportsVm('pi') ? ['host', 'vm'] : ['host'],
            needsApiKey: true,
            fields: [
              { name: 'provider', type: 'text', required: true },
              { name: 'apiKey', type: 'secret', required: true },
              { name: 'label', type: 'text', required: false },
            ],
          },
          {
            id: 'custom',
            places: supportsVm('pi') ? ['host', 'vm'] : ['host'],
            needsApiKey: true,
            fields: [
              { name: 'baseUrl', type: 'url', required: true },
              { name: 'apiKey', type: 'secret', required: true },
              { name: 'models', type: 'json', required: false },
              { name: 'label', type: 'text', required: false },
            ],
          },
        ],
      },
      codebuddy: {
        family: 'codebuddy',
        places: supportsVm('codebuddy') ? ['host', 'vm'] : ['host'],
        canMoveLocalDefault: false,
        supportsQuota: true,
        supportsRelogin: true,
        supportsTest: true,
        supportsModels: true,
        actions: ['create-main'],
        loginMethods: [
          { id: 'browser', places: supportsVm('codebuddy') ? ['host', 'vm'] : ['host'], fields: [{ name: 'label', type: 'text', required: false }] },
          { id: 'importLocal', places: ['host'], fields: [{ name: 'label', type: 'text', required: false }] },
        ],
      },
      dsh: {
        family: 'dsh',
        places: supportsVm('dsh') ? ['host', 'vm'] : ['host'],
        canMoveLocalDefault: false,
        supportsQuota: true,
        supportsRelogin: true,
        supportsTest: true,
        supportsModels: true,
        actions: [],
        loginMethods: [
          { id: 'account', places: ['host'], fields: [{ name: 'label', type: 'text', required: false }] },
          {
            id: 'apiKey',
            places: supportsVm('dsh') ? ['host', 'vm'] : ['host'],
            needsApiKey: true,
            fields: [
              { name: 'apiKey', type: 'secret', required: true },
              { name: 'baseUrl', type: 'url', required: false },
              { name: 'label', type: 'text', required: false },
            ],
          },
        ],
      },
    };

    expect(Object.keys(caps).sort()).toEqual([...ACCOUNT_KINDS].sort());
    for (const kind of ACCOUNT_KINDS) {
      const actual = caps[kind];
      for (const method of actual.loginMethods) {
        expect(method.authCode).toBe(kind === 'claude' ? 'optional' : kind === 'agy' ? 'required' : 'none');
      }
      const projected: ExpectedCap = {
        family: actual.family,
        places: actual.places,
        canMoveLocalDefault: actual.canMoveLocalDefault,
        supportsQuota: actual.supportsQuota,
        supportsRelogin: actual.supportsRelogin,
        supportsTest: actual.supportsTest,
        supportsModels: actual.supportsModels,
        actions: actual.actions.map(a => a.name),
        loginMethods: actual.loginMethods.map(m => ({
          id: m.id,
          places: m.places,
          ...(m.needsApiKey !== undefined ? { needsApiKey: m.needsApiKey } : {}),
          fields: m.fields.map(f => ({
            name: f.name,
            type: f.type,
            required: f.required,
            ...(f.options !== undefined ? { options: f.options.map(o => o.value) } : {}),
          })),
        })),
      };
      expect(projected, `kind=${kind}`).toEqual(expected[kind]);
    }
  });

  it('随机交叉压力测试：两笔不同发起账号竞争同一目标账号绑定 × 关闭超时 × 提交中取消', async () => {
    const baseRoot = createTempDir();
    tempRoots.push(baseRoot);
    const SEEDS = 120;
    const vmDirect: Route = { place: 'vm', vmId: 'legacy', via: 'direct' };
    const vmNodeA: Route = { place: 'vm', vmId: 'legacy', via: 'node', nodeId: 'n-a' };
    const vmNodeB: Route = { place: 'vm', vmId: 'legacy', via: 'node', nodeId: 'n-b' };

    for (let seed = 1; seed <= SEEDS; seed += 1) {
      let x = (seed * 2654435761) >>> 0;
      const rand = (n: number) => {
        x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
        return Math.floor((x / 0x100000000) * n);
      };

      const iterRoot = path.join(baseRoot, `r5s${seed}`);
      fs.mkdirSync(iterRoot, { recursive: true });
      const db = createMemoryDb();
      const bindings = new Map<string, Route>();
      const events: LoginFlowEvent[] = [];
      const vmCtrl = createFakeVmHost('running');
      const vmLifecycle = createTrackedVmLifecycle(vmCtrl.host, { kind: 'wsl2', state: 'running' });
      const driver = createDeferredDriver(db);
      const hash = sha(`r5-seed-${seed}`);

      let disposedDone = false;
      let dbWriteAfterDispose = false;
      const origWrite = db.write.bind(db);
      db.write = (changes: AccountChange[]) => {
        if (disposedDone) dbWriteAfterDispose = true;
        return origWrite(changes);
      };

      const scenario = rand(3); // 0: 双发起竞争同一目标绑定; 1: 登录提交卡住 + dispose 超时 + cancel; 2: 候选恢复中途变化
      const hangRead = rand(2) === 0;
      let busyId = '';
      let gateObj: ReturnType<typeof makeGate> | null = null;
      let gateArmed = false;

      const facade = createAccountFacade({
        ...createBaseFacadeDeps(db, {
          vmLifecycle,
          cleanupTimeoutMs: 12,
          routeResolver: createDefaultRouteResolver(db, bindings),
          checkUsage: key => ({ ...makeDefaultUsage(), running: key.id === busyId ? 1 : 0 }),
          readNetworkBinding: async ref => {
            if (gateArmed && hangRead && gateObj) {
              gateArmed = false;
              await gateObj.wait;
            }
            return rawBindingReader(bindings)(ref);
          },
          setNetworkBinding: async (ref, r) => {
            bindings.set(`${ref.type}:${ref.accountId}`, { ...r });
            if (gateArmed && !hangRead && gateObj) {
              gateArmed = false;
              await gateObj.wait;
            }
          },
          clearNetworkBinding: ref => { bindings.delete(`${ref.type}:${ref.accountId}`); },
          onLoginEvent: e => events.push(e),
        }),
        adapterDeps: createFullAdapterDeps(iterRoot, db, {
          claude: {
            beginLogin: driver.beginLogin,
            inspectDir: async () => ({ loggedIn: false, identityHash: hash }),
          },
        }),
      });

      const addAcc = (id: string, place: AccountPlace) => {
        const d = path.join(iterRoot, 'claude', place, id);
        fs.mkdirSync(d, { recursive: true });
        origWrite([{
          op: 'add',
          family: 'claude',
          place, vmId: place === 'vm' ? 'legacy' : undefined,
          account: { id, dir: d, label: id, createdAt: 1, identityHash: hash },
        }]);
      };

      if (scenario === 0) {
        addAcc('orig1', 'host');
        addAcc('target', 'vm');
        const g = gateObj = makeGate();
        gateArmed = true;
        const p1 = facade.setRoute('orig1', vmNodeA, 'claude', { onDuplicate: 'use-existing' }).catch(() => null);
        await tick();
        const p2 = facade.setRoute('target', vmNodeB, 'claude').catch(() => null);
        if (rand(2) === 0) busyId = 'orig1';
        g.release();
        const [r1, r2] = await Promise.all([p1, p2]);
        await facade.dispose();
        disposedDone = true;
        // 若任一方成功返回，其写入的绑定绝不能被另一方回滚冲掉
        if (r2?.status === 'updated') {
          expect(bindings.get('claude:target'), `seed=${seed} r2 binding lost`).toEqual(vmNodeB);
        }
        if (r1?.status === 'restored') {
          expect(bindings.get('claude:target'), `seed=${seed} r1 binding lost`).toEqual(vmNodeA);
        }
        expect(!(r1?.status === 'restored' && r2?.status === 'updated'), `seed=${seed} both succeeded`).toBe(true);
      } else if (scenario === 1) {
        const flowId = facade.startLogin({ kind: 'claude', route: vmDirect }).flowId;
        await tick();
        const g = gateObj = makeGate();
        gateArmed = true;
        const d = driver.logins[0]!;
        d.resolve({ dir: d.ctx.dir, identityHash: hash, commitAccount: makeCommitAccount(db, 'claude') });
        await tick();
        const cancelAlso = rand(2) === 0;
        const cancelP = cancelAlso ? facade.cancelLogin(flowId).catch(() => null) : Promise.resolve(null);
        await facade.dispose();
        disposedDone = true;
        // dispose 超时那一刻必须已终态、列表为空、VM 占用归零
        expect(facade.getLogin(flowId)?.status, `seed=${seed} status`).toBe('failed');
        expect(facade.listLogins(), `seed=${seed} list`).toHaveLength(0);
        expect(vmLifecycle.activeLeases(), `seed=${seed} leases`).toBe(0);
        g.release();
        await cancelP;
        await tick();
        await tick();
        expect(events.filter(e => e.status === 'done' || e.status === 'failed'), `seed=${seed} terminal count`).toHaveLength(1);
        expect(hasStagingMarker(d.ctx.dir), `seed=${seed} dir deleted after dispose timeout`).toBe(true);
        expect(bindings.size, `seed=${seed} leaked binding`).toBe(0);
      } else {
        addAcc('orig2', 'host');
        addAcc('cand2', 'vm');
        origWrite([{ op: 'remove', key: { family: 'claude', id: 'cand2' }, at: 5 }]);
        const p = facade.setRoute('orig2', vmDirect, 'claude').then(z => z.status, () => 'rejected');
        origWrite([{ op: 'restore', key: { family: 'claude', id: 'cand2' }, place: 'vm', vmId: 'legacy', identityHash: sha('mut') }]);
        await p;
        await facade.dispose();
        disposedDone = true;
      }

      expect(dbWriteAfterDispose, `seed=${seed} db write after dispose`).toBe(false);
      expect(vmLifecycle.activeLeases(), `seed=${seed} final leases`).toBe(0);
      expect(facade.listLogins(), `seed=${seed} final list`).toHaveLength(0);
      db.close();
    }
  }, 55_000);
});
